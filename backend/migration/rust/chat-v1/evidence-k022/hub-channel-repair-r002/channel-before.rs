//! Direct Chat-owned client of the Native Message Hub pipe protocol.
//! No CLI receive loop, no readiness probe or automatic command replay.
//! Native server remains the authoritative registry/queue/receipt peer.
use super::{
    error_contract::{HhError, WireHhError},
    message_hub_wire::{self, FrameKind, HubFrame, MAX_FRAME_BYTES, Operation},
};
use std::{
    collections::{HashMap, VecDeque},
    io,
    sync::{Arc, Mutex as SyncMutex},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::{Mutex, oneshot, watch},
    task::JoinHandle,
};
use tokio_util::sync::CancellationToken;
type R<T> = Result<T, HhError>;
type Reader = Box<dyn AsyncRead + Send + Unpin>;
type Writer = Box<dyn AsyncWrite + Send + Unpin>;
fn fault(op: &str, kind: &str, msg: &str) -> HhError {
    HhError::new("message_hub", op, kind, msg)
}
fn io_error(op: &str, api: &str, e: &io::Error) -> HhError {
    let mut result = fault(op, "system_error", &format!("{api} failed"));
    result.data.push(serde_json::json!({"api":api,"code":e.raw_os_error(),"category":"system","message":e.to_string()}));
    result
}
fn hh(e: WireHhError) -> HhError {
    HhError {
        source: String::from_utf16_lossy(&e.source.utf16()),
        operation: String::from_utf16_lossy(&e.operation.utf16()),
        kind: String::from_utf16_lossy(&e.kind.utf16()),
        message: String::from_utf16_lossy(&e.message.utf16()),
        data: e
            .data
            .iter()
            .map(|v| serde_json::from_str(&v.to_json()).expect("Native JSON diagnostic"))
            .collect(),
        causes: e.causes.into_iter().map(hh).collect(),
    }
}
fn text(bytes: &[u8], op: &str) -> R<String> {
    String::from_utf8(bytes.to_vec()).map_err(|e| {
        let mut result = HhError::from_std_error("message_hub", op, &e);
        result.data.push(serde_json::json!({"bytes":bytes}));
        result
    })
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HubMessage {
    pub kind: FrameKind,
    pub message_id: String,
    pub address: String,
    pub status: String,
    pub payload: Vec<u8>,
}
struct Pending {
    op: Operation,
    registration: Option<String>,
    reply: oneshot::Sender<R<HubFrame>>,
}
struct State {
    failure: Option<HhError>,
    next: u64,
    pending: HashMap<u64, Pending>,
    handles: HashMap<String, String>,
    inbox: HashMap<String, VecDeque<HubFrame>>,
}
struct Shared {
    state: SyncMutex<State>,
    changed: watch::Sender<u64>,
    stop: CancellationToken,
}
impl Shared {
    fn notify(&self) {
        self.changed.send_modify(|n| *n = n.wrapping_add(1));
    }
    fn fail(&self, e: HhError) {
        let mut s = self.state.lock().expect("hub state");
        if s.failure.is_none() {
            s.failure = Some(e.clone());
            for (_, p) in s.pending.drain() {
                let _ = p.reply.send(Err(e.clone()));
            }
        }
        drop(s);
        self.stop.cancel();
        self.notify();
    }
    fn check(&self) -> R<()> {
        match &self.state.lock().expect("hub state").failure {
            Some(e) => Err(e.clone()),
            None => Ok(()),
        }
    }
}
struct Inner {
    shared: Arc<Shared>,
    writer: Mutex<Option<Writer>>,
    reader: Mutex<Option<JoinHandle<()>>>,
    receive_gate: Mutex<()>,
}
impl Drop for Inner {
    fn drop(&mut self) {
        self.shared.stop.cancel();
    }
}
#[derive(Clone)]
pub struct HubClient(Arc<Inner>);
async fn read_frame(reader: &mut Reader) -> R<HubFrame> {
    let mut header = [0; 4];
    reader
        .read_exact(&mut header)
        .await
        .map_err(|e| io_error("read_frame", "ReadFile", &e))?;
    let len = u32::from_le_bytes(header) as usize;
    if len == 0 || len > MAX_FRAME_BYTES {
        return Err(fault(
            "read_frame",
            "protocol_error",
            "Frame size exceeds limit",
        ));
    }
    let mut body = vec![0; len];
    reader
        .read_exact(&mut body)
        .await
        .map_err(|e| io_error("read_frame", "ReadFile", &e))?;
    message_hub_wire::decode_body(&body).map_err(hh)
}
fn accept(shared: &Shared, frame: HubFrame) -> R<()> {
    let mut s = shared.state.lock().expect("hub state");
    match frame.kind {
        FrameKind::Result => {
            let pending = s.pending.remove(&frame.request_id).ok_or_else(|| {
                fault(
                    "read_frame",
                    "protocol_error",
                    "Unknown Message Hub request identity",
                )
            })?;
            if frame.operation != pending.op {
                let e = fault(
                    "read_frame",
                    "protocol_error",
                    "Mismatched Message Hub result operation",
                );
                let _ = pending.reply.send(Err(e.clone()));
                return Err(e);
            }
            if frame.ok && frame.error.is_none() && pending.op == Operation::Register {
                let handle = text(&frame.handle, "register")?;
                let address = pending.registration.ok_or_else(|| {
                    fault("register", "protocol_error", "Missing registration address")
                })?;
                if handle.is_empty()
                    || s.handles.contains_key(&handle)
                    || s.handles.values().any(|v| v == &address)
                {
                    let e = fault(
                        "register",
                        "protocol_error",
                        "Invalid or duplicate native handle",
                    );
                    let _ = pending.reply.send(Err(e.clone()));
                    return Err(e);
                }
                // Publish ownership before dispatching any subsequent data.
                s.handles.insert(handle, address);
            }
            let _ = pending.reply.send(Ok(frame));
        }
        FrameKind::Data | FrameKind::Receipt => {
            let address = text(&frame.address, "read_frame")?;
            // Native can deliver immediately after registration, before its
            // result is processed by the awaiting local caller.
            if !s.handles.values().any(|v| v == &address)
                && !s
                    .pending
                    .values()
                    .any(|p| p.registration.as_ref() == Some(&address))
            {
                return Err(fault(
                    "read_frame",
                    "protocol_error",
                    "Message for unowned address",
                ));
            }
            let queue = s.inbox.entry(address).or_default();
            if queue.len() >= 4096 {
                return Err(fault(
                    "read_frame",
                    "buffer_full",
                    "Local Hub inbox exceeds capacity",
                ));
            }
            queue.push_back(frame);
        }
        _ => {
            return Err(fault(
                "read_frame",
                "protocol_error",
                "Unexpected IPC frame kind",
            ));
        }
    }
    drop(s);
    shared.notify();
    Ok(())
}
async fn reader_loop(mut reader: Reader, shared: Arc<Shared>) {
    loop {
        let frame =
            tokio::select! {biased;_=shared.stop.cancelled()=>return,r=read_frame(&mut reader)=>r};
        if let Err(e) = frame.and_then(|f| accept(&shared, f)) {
            shared.fail(e);
            return;
        }
    }
}
#[cfg(windows)]
async fn connect_stream(endpoint: &str) -> R<(Reader, Writer)> {
    use std::time::{Duration, Instant};
    use tokio::net::windows::named_pipe::ClientOptions;
    if endpoint.is_empty() || endpoint.contains('\0') {
        return Err(fault("connect", "invalid_argument", "Invalid endpoint"));
    }
    let start = Instant::now();
    let deadline = start + Duration::from_secs(5);
    let wide: Vec<u16> = endpoint.encode_utf16().chain(Some(0)).collect();
    loop {
        match ClientOptions::new().open(endpoint) {
            Ok(pipe) => {
                let (r, w) = tokio::io::split(pipe);
                return Ok((Box::new(r), Box::new(w)));
            }
            Err(e) if e.raw_os_error() == Some(231) => {
                let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                    return Err(io_error("connect", "CreateFileW", &e));
                };
                if remaining.is_zero() {
                    return Err(io_error("connect", "CreateFileW", &e));
                }
                let name = wide.clone();
                let ms = remaining.as_millis().max(1).min(5000) as u32;
                // OS availability wait, never a timer-driven status query.
                tokio::task::spawn_blocking(move || {
                    #[link(name = "kernel32")]
                    unsafe extern "system" {
                        fn WaitNamedPipeW(name: *const u16, timeout: u32) -> i32;
                    }
                    if unsafe { WaitNamedPipeW(name.as_ptr(), ms) } == 0 {
                        Err(io_error(
                            "connect",
                            "WaitNamedPipeW",
                            &io::Error::last_os_error(),
                        ))
                    } else {
                        Ok(())
                    }
                })
                .await
                .map_err(|e| HhError::from_std_error("message_hub", "connect", &e))??;
            }
            Err(e) => return Err(io_error("connect", "CreateFileW", &e)),
        }
    }
}
#[cfg(unix)]
async fn connect_stream(endpoint: &str) -> R<(Reader, Writer)> {
    let s = tokio::net::UnixStream::connect(endpoint)
        .await
        .map_err(|e| io_error("connect", "connect", &e))?;
    let (r, w) = tokio::io::split(s);
    Ok((Box::new(r), Box::new(w)))
}
impl HubClient {
    pub async fn connect(endpoint: &str) -> R<Self> {
        let (r, w) = connect_stream(endpoint).await?;
        Ok(Self::from_stream(r, w))
    }
    fn from_stream(reader: Reader, writer: Writer) -> Self {
        let (changed, _) = watch::channel(0);
        let shared = Arc::new(Shared {
            state: SyncMutex::new(State {
                failure: None,
                next: 1,
                pending: HashMap::new(),
                handles: HashMap::new(),
                inbox: HashMap::new(),
            }),
            changed,
            stop: CancellationToken::new(),
        });
        let join = tokio::spawn(reader_loop(reader, shared.clone()));
        Self(Arc::new(Inner {
            shared,
            writer: Mutex::new(Some(writer)),
            reader: Mutex::new(Some(join)),
            receive_gate: Mutex::new(()),
        }))
    }
    async fn write(&self, frame: &HubFrame) -> R<()> {
        let bytes = message_hub_wire::encode_frame(frame).map_err(hh)?;
        let mut guard = self.0.writer.lock().await;
        self.0.shared.check()?;
        let writer = guard
            .as_mut()
            .ok_or_else(|| fault("write_frame", "closed", "Connection closed"))?;
        // Cancelling a partial frame poisons the connection. It cannot be used
        // for another command or replayed as if the first did not happen.
        struct WriteFence<'a> {
            state: &'a Shared,
            completed: bool,
        }
        impl Drop for WriteFence<'_> {
            fn drop(&mut self) {
                if !self.completed {
                    self.state.fail(fault(
                        "write_frame",
                        "state_error",
                        "Frame write interrupted; delivery uncertain",
                    ));
                }
            }
        }
        let mut fence = WriteFence {
            state: &self.0.shared,
            completed: false,
        };
        let result = tokio::select! {biased;_=self.0.shared.stop.cancelled()=>Err(fault("write_frame","closed","Connection closed")),v=writer.write_all(&bytes)=>v.map_err(|e|io_error("write_frame","WriteFile",&e))};
        fence.completed = true;
        if let Err(e) = &result {
            self.0.shared.fail(e.clone());
        }
        result
    }
    async fn command(&self, mut frame: HubFrame) -> R<HubFrame> {
        let rx = {
            let mut s = self.0.shared.state.lock().expect("hub state");
            if let Some(e) = &s.failure {
                return Err(e.clone());
            }
            frame.request_id = s.next;
            s.next = s.next.checked_add(1).ok_or_else(|| {
                fault("command", "state_error", "Message Hub request ID exhausted")
            })?;
            let registration = if frame.operation == Operation::Register {
                Some(text(&frame.address, "register")?)
            } else {
                None
            };
            let (tx, rx) = oneshot::channel();
            s.pending.insert(
                frame.request_id,
                Pending {
                    op: frame.operation,
                    registration,
                    reply: tx,
                },
            );
            rx
        };
        if let Err(e) = self.write(&frame).await {
            self.0.shared.fail(e.clone());
            return Err(e);
        }
        let response = rx
            .await
            .map_err(|_| fault("command", "closed", "Connection closed before result"))??;
        if !response.ok {
            return Err(response
                .error
                .as_ref()
                .map(|e| hh(e.to_wire()))
                .unwrap_or_else(|| fault("command", "protocol_error", "Missing remote error")));
        }
        if response.error.is_some() {
            return Err(fault(
                "command",
                "protocol_error",
                "Successful Hub result contains error",
            ));
        }
        Ok(response)
    }
    pub async fn register(&self, address: &str) -> R<String> {
        let this = self.clone();
        let address = address.to_owned();
        tokio::spawn(async move {
            let mut frame = HubFrame::command(Operation::Register, 0);
            frame.address = address.as_bytes().to_vec();
            let result = this.command(frame).await?;
            let handle = text(&result.handle, "register")?;
            if handle.is_empty() {
                return Err(fault("register", "protocol_error", "Missing native handle"));
            }
            Ok(handle)
        })
        .await
        .map_err(|e| HhError::from_std_error("message_hub", "register", &e))?
    }
    pub async fn send(
        &self,
        address: &str,
        payload: &[u8],
        reply_address: Option<&str>,
    ) -> R<String> {
        let this = self.clone();
        let mut frame = HubFrame::command(Operation::Send, 0);
        frame.address = address.as_bytes().to_vec();
        frame.payload = payload.to_vec();
        frame.reply_address = reply_address.unwrap_or_default().as_bytes().to_vec();
        tokio::spawn(async move {
            let reply = this.command(frame).await?;
            let id = text(&reply.message_id, "send")?;
            if id.is_empty() {
                return Err(fault("send", "protocol_error", "Missing native message ID"));
            }
            Ok(id)
        })
        .await
        .map_err(|e| HhError::from_std_error("message_hub", "send", &e))?
    }
    pub async fn unregister(&self, handle: &str) -> R<()> {
        let this = self.clone();
        let handle = handle.to_owned();
        tokio::spawn(async move {
            if !this
                .0
                .shared
                .state
                .lock()
                .expect("hub state")
                .handles
                .contains_key(&handle)
            {
                return Err(fault("unregister", "permission_denied", "Unknown handle"));
            }
            let mut frame = HubFrame::command(Operation::Unregister, 0);
            frame.handle = handle.as_bytes().to_vec();
            this.command(frame).await?;
            let mut s = this.0.shared.state.lock().expect("hub state");
            if let Some(a) = s.handles.remove(&handle) {
                s.inbox.remove(&a);
            }
            drop(s);
            this.0.shared.notify();
            Ok(())
        })
        .await
        .map_err(|e| HhError::from_std_error("message_hub", "unregister", &e))?
    }
    pub async fn receive(&self, handle: &str) -> R<HubMessage> {
        let _gate = self.0.receive_gate.lock().await;
        let mut changed = self.0.shared.changed.subscribe();
        let (address, frame) = loop {
            let ready = {
                let s = self.0.shared.state.lock().expect("hub state");
                let address = s
                    .handles
                    .get(handle)
                    .ok_or_else(|| fault("receive", "permission_denied", "Unknown handle"))?;
                if let Some(e) = &s.failure {
                    return Err(e.clone());
                }
                s.inbox
                    .get(address)
                    .and_then(|q| q.front())
                    .map(|f| (address.clone(), f.clone()))
            };
            if let Some(f) = ready {
                break f;
            }
            changed
                .changed()
                .await
                .map_err(|_| fault("receive", "closed", "Connection closed"))?;
        };
        if frame.kind == FrameKind::Data {
            let mut ack = HubFrame::command(Operation::Ack, 0);
            ack.address = b"ipc.control".to_vec();
            ack.message_id = frame.message_id.clone();
            self.write(&ack).await?;
        }
        let mut s = self.0.shared.state.lock().expect("hub state");
        let queue = s
            .inbox
            .get_mut(&address)
            .ok_or_else(|| fault("receive", "closed", "Address unregistered"))?;
        if queue.front() != Some(&frame) {
            return Err(fault(
                "receive",
                "protocol_error",
                "Hub inbox changed during acknowledgement",
            ));
        }
        queue.pop_front();
        Ok(HubMessage {
            kind: frame.kind,
            message_id: text(&frame.message_id, "receive")?,
            address,
            status: text(&frame.status, "receive")?,
            payload: frame.payload,
        })
    }
    pub async fn close_join(&self) -> R<()> {
        self.0
            .shared
            .fail(fault("close", "closed", "Connection closed"));
        let mut reader = self.0.reader.lock().await;
        if let Some(join) = reader.take() {
            join.await
                .map_err(|e| HhError::from_std_error("message_hub", "close", &e))?;
        }
        self.0.writer.lock().await.take();
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn correlation_and_actual_ack_bytes() {
        let (a, b) = tokio::io::duplex(8192);
        let (r, w) = tokio::io::split(a);
        let client = HubClient::from_stream(Box::new(r), Box::new(w));
        let server = tokio::spawn(async move {
            let (r, mut w) = tokio::io::split(b);
            let mut r: Reader = Box::new(r);
            let registration = read_frame(&mut r).await.unwrap();
            assert_eq!(registration.operation, Operation::Register);
            let mut result = HubFrame::command(Operation::Register, registration.request_id);
            result.kind = FrameKind::Result;
            result.handle = b"handle-1".to_vec();
            w.write_all(&message_hub_wire::encode_frame(&result).unwrap())
                .await
                .unwrap();
            let mut data = HubFrame::command(Operation::None, 0);
            data.kind = FrameKind::Data;
            data.address = b"test".to_vec();
            data.message_id = b"message-1".to_vec();
            data.payload = vec![0, 255];
            w.write_all(&message_hub_wire::encode_frame(&data).unwrap())
                .await
                .unwrap();
            let ack = read_frame(&mut r).await.unwrap();
            assert_eq!(ack.operation, Operation::Ack);
            assert_eq!(ack.message_id, b"message-1");
            assert_eq!(ack.address, b"ipc.control");
        });
        let handle = client.register("test").await.unwrap();
        let message = client.receive(&handle).await.unwrap();
        assert_eq!(message.payload, vec![0, 255]);
        server.await.unwrap();
        client.close_join().await.unwrap();
    }
}
