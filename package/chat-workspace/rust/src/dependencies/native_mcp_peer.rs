//! Chat-owned physical MCP peer. Hub framing is binary; the Native MCP payload is UTF-8 JSON.
use super::{
    error_contract::HhError,
    message_hub_channel::{HubClient, HubMessage},
    message_hub_wire::FrameKind,
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::{Mutex as AsyncMutex, oneshot, watch},
    task::JoinHandle,
};
use tokio_util::sync::CancellationToken;

type R<T> = Result<T, HhError>;
const STARTUP_TIMEOUT: Duration = Duration::from_secs(15);
// A single owner deadline bounds the source's otherwise unbounded shutdown.
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(15);

pub struct NativeMcpPeerOptions {
    pub endpoint: String,
    pub executable: PathBuf,
    pub arguments: Option<Vec<String>>,
    pub on_event: Arc<dyn Fn(Value) + Send + Sync>,
    pub on_error: Arc<dyn Fn(HhError) + Send + Sync>,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NativeMcpRoute {
    pub endpoint: String,
    pub address: String,
}
fn mcp_error(op: &str, message: &str, data: Vec<Value>) -> HhError {
    let mut e = HhError::new("desktop_mcp", op, "validation_error", message);
    e.data = data;
    e
}
fn closed_error() -> HhError {
    mcp_error("close", "MCP service closed", vec![])
}
fn merge(result: R<()>, cleanup: R<()>) -> R<()> {
    match (result, cleanup) {
        (Ok(()), r) | (r, Ok(())) => r,
        (Err(a), Err(b)) => {
            let mut e = HhError::new(
                "desktop_mcp",
                "close",
                "aggregate_error",
                "MCP operation and cleanup failed",
            );
            e.causes = vec![a, b];
            Err(e)
        }
    }
}
struct State {
    sequence: u64,
    ready: bool,
    closing: bool,
    close_started: bool,
    exited: bool,
    terminal: Option<HhError>,
    startup: Option<oneshot::Sender<R<()>>>,
    pending: HashMap<String, oneshot::Sender<R<Value>>>,
}
struct Shared {
    state: Mutex<State>,
    on_event: Arc<dyn Fn(Value) + Send + Sync>,
    on_error: Arc<dyn Fn(HhError) + Send + Sync>,
}
impl Shared {
    fn fail(&self, issue: HhError) {
        let notify = {
            let mut s = self.state.lock().expect("MCP state");
            let first = s.terminal.is_none();
            if first {
                s.terminal = Some(issue.clone());
            }
            if let Some(ready) = s.startup.take() {
                let _ = ready.send(Err(issue.clone()));
            }
            for (_, pending) in s.pending.drain() {
                let _ = pending.send(Err(issue.clone()));
            }
            first && !s.closing
        };
        if notify {
            // A Rust callback panic must not prevent process exit or waiter cleanup.
            let _ =
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (self.on_error)(issue)));
        }
    }
    fn event(&self, event: Value) {
        if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (self.on_event)(event)))
            .is_err()
        {
            self.fail(HhError::new(
                "desktop_mcp",
                "receive",
                "exception",
                "MCP event callback panicked",
            ));
        }
    }
    fn ready(&self) {
        let mut s = self.state.lock().expect("MCP state");
        if s.terminal.is_none() && !s.exited && !s.closing {
            s.ready = true;
            if let Some(tx) = s.startup.take() {
                let _ = tx.send(Ok(()));
            }
        }
    }
    fn finish_pending(&self) {
        let mut s = self.state.lock().expect("MCP state");
        if let Some(tx) = s.startup.take() {
            let _ = tx.send(Err(closed_error()));
        }
        for (_, pending) in s.pending.drain() {
            let _ = pending.send(Err(closed_error()));
        }
    }
    fn check_ready(&self) -> R<()> {
        let s = self.state.lock().expect("MCP state");
        if let Some(e) = &s.terminal {
            return Err(e.clone());
        }
        if s.closing || s.exited {
            return Err(closed_error());
        }
        if !s.ready {
            return Err(mcp_error(
                "startup",
                "Native MCP service did not report ready",
                vec![],
            ));
        }
        Ok(())
    }
}
struct PendingGuard {
    shared: Arc<Shared>,
    id: String,
}
impl Drop for PendingGuard {
    fn drop(&mut self) {
        self.shared
            .state
            .lock()
            .expect("MCP state")
            .pending
            .remove(&self.id);
    }
}
fn request_bytes(id: &str, method: &str, events: &str, fields: Value) -> R<Vec<u8>> {
    let mut envelope = json!({"version":1,"id":id,"method":method,"reply_address":events});
    // Typed callers provide operation fields only. Reject envelope overrides:
    // otherwise the registered waiter cannot be correlated to its own request.
    if !fields.is_null() {
        let fields = fields.as_object().ok_or_else(|| {
            mcp_error(
                "request",
                "MCP request fields must be an object",
                vec![fields.clone()],
            )
        })?;
        let obj = envelope.as_object_mut().expect("MCP envelope");
        for (key, value) in fields {
            if obj.contains_key(key) {
                return Err(mcp_error(
                    "request",
                    "MCP request field overrides its envelope",
                    vec![json!({"field":key})],
                ));
            }
            obj.insert(key.clone(), value.clone());
        }
    }
    serde_json::to_vec(&envelope).map_err(|e| HhError::from_std_error("desktop_mcp", "service", &e))
}
enum Incoming {
    Receipt,
    DeliveryFailure(HhError),
    Ready(String),
    Event(Value),
    Reply(String, R<Value>),
}
fn decode(packet: HubMessage) -> R<Incoming> {
    if packet.kind == FrameKind::Receipt {
        return Ok(
            if matches!(packet.status.as_str(), "accepted" | "delivered") {
                Incoming::Receipt
            } else {
                Incoming::DeliveryFailure(mcp_error(
                    "delivery",
                    "MCP Hub delivery failed",
                    vec![json!({"status":packet.status,"message_id":packet.message_id})],
                ))
            },
        );
    }
    // JSON, not CBOR. The Hub codec already decoded the physical frame.
    let decoded: Value = serde_json::from_slice(&packet.payload).map_err(|e| {
        let mut err = HhError::from_std_error("desktop_mcp", "service", &e);
        err.data.push(json!({"bytes":packet.payload}));
        err
    })?;
    if !decoded.is_object() || decoded.get("version").and_then(Value::as_f64) != Some(1.0) {
        return Err(mcp_error("receive", "Invalid MCP Hub envelope", vec![]));
    }
    if let Some(event) = decoded.get("event").filter(|e| e.is_object()) {
        return Ok(
            if event.get("type").and_then(Value::as_str) == Some("ready") {
                Incoming::Ready(
                    event
                        .get("address")
                        .and_then(Value::as_str)
                        .ok_or_else(|| {
                            mcp_error(
                                "startup",
                                "Native MCP ready is missing its command address",
                                vec![event.clone()],
                            )
                        })?
                        .to_owned(),
                )
            } else {
                Incoming::Event(event.clone())
            },
        );
    }
    let (Some(id), Some(result)) = (
        decoded.get("id").and_then(Value::as_str),
        decoded.get("result").and_then(Value::as_object),
    ) else {
        return Err(mcp_error("receive", "Invalid MCP result envelope", vec![]));
    };
    match (result.get("value"), result.get("error")) {
        (Some(value), Some(Value::Null)) => Ok(Incoming::Reply(id.to_owned(), Ok(value.clone()))),
        (Some(Value::Null), Some(error)) => match HhError::from_wire(error.clone()) {
            Ok(error) => Ok(Incoming::Reply(id.to_owned(), Err(error))),
            Err(_) => Err(mcp_error(
                "receive",
                "MCP Result lost its original value/error contract",
                vec![decoded],
            )),
        },
        _ => Err(mcp_error(
            "receive",
            "MCP Result lost its original value/error contract",
            vec![decoded],
        )),
    }
}
async fn reader(
    hub: HubClient,
    handle: String,
    expected_address: String,
    shared: Arc<Shared>,
    stop: CancellationToken,
) {
    loop {
        let packet = tokio::select! {
            biased;
            _ = stop.cancelled() => return,
            packet = hub.receive(&handle) => packet,
        };
        match packet.and_then(decode) {
            Ok(Incoming::Receipt) => {}
            Ok(Incoming::DeliveryFailure(e)) => shared.fail(e),
            Ok(Incoming::Ready(address)) => {
                if address != expected_address {
                    shared.fail(mcp_error(
                        "startup",
                        "Native MCP ready command address mismatch",
                        vec![json!({"expected":expected_address,"actual":address})],
                    ));
                    return;
                }
                shared.ready();
            }
            Ok(Incoming::Event(event)) => shared.event(event),
            Ok(Incoming::Reply(id, result)) => {
                let waiter = shared.state.lock().expect("MCP state").pending.remove(&id);
                if let Some(waiter) = waiter {
                    let _ = waiter.send(result);
                }
            }
            Err(e) => {
                // A malformed/failed receive during shutdown cannot be
                // treated as a successful application response.
                shared.fail(e);
                return;
            }
        }
    }
}
#[derive(Clone)]
struct Exit {
    code: Option<i32>,
    diagnostics: String,
}
struct NativeProcess {
    exit: watch::Receiver<Option<R<Exit>>>,
    shared: Arc<Shared>,
    #[cfg(windows)]
    handle: std::os::windows::io::OwnedHandle,
}
impl NativeProcess {
    #[cfg(not(windows))]
    fn launch(_: &NativeMcpPeerOptions, _: &str, _: &str, _: &str, _: Arc<Shared>) -> R<Self> {
        Err(HhError::new(
            "desktop_mcp",
            "service",
            "unavailable",
            "Native MCP process supervision is implemented for Windows only",
        ))
    }
    #[cfg(windows)]
    fn launch(
        options: &NativeMcpPeerOptions,
        address: &str,
        events: &str,
        identity: &str,
        shared: Arc<Shared>,
    ) -> R<Self> {
        use std::{
            io::Read,
            os::windows::{io::AsHandle, process::CommandExt},
            process::{Command, Stdio},
        };
        let mut command = Command::new(&options.executable);
        if let Some(arguments) = &options.arguments {
            command.args(arguments);
        } else {
            command.args(["--", "mcp_client_runtime"]);
        }
        let mut child = command
            .args([options.endpoint.as_str(), address, events, identity, "2"])
            .creation_flags(0x08000000)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| {
                let mut err = HhError::from_std_error("desktop_mcp", "service", &e);
                err.data
                    .push(json!({"executable":options.executable,"api":"spawn"}));
                err
            })?;
        let handle = match child.as_handle().try_clone_to_owned() {
            Ok(handle) => handle,
            Err(e) => {
                let mut error = HhError::from_std_error("desktop_mcp", "service", &e);
                if let Err(e) = child.kill() {
                    error
                        .causes
                        .push(HhError::from_std_error("desktop_mcp", "service", &e));
                }
                if let Err(e) = child.wait() {
                    error
                        .causes
                        .push(HhError::from_std_error("desktop_mcp", "service", &e));
                }
                return Err(error);
            }
        };
        let mut stderr = child.stderr.take().expect("piped stderr");
        let stderr_thread = std::thread::spawn(move || -> (String, Option<HhError>) {
            let mut tail = Vec::new();
            let mut buf = [0u8; 4096];
            let error = loop {
                match stderr.read(&mut buf) {
                    Ok(0) => break None,
                    Ok(n) => {
                        tail.extend_from_slice(&buf[..n]);
                        let excess = tail.len().saturating_sub(4 * 65536);
                        tail.drain(..excess);
                    }
                    Err(e) => break Some(HhError::from_std_error("desktop_mcp", "service", &e)),
                }
            };
            let text = String::from_utf8_lossy(&tail);
            let units: Vec<u16> = text.encode_utf16().collect();
            let diagnostics = String::from_utf16_lossy(&units[units.len().saturating_sub(65536)..]);
            (diagnostics, error)
        });
        let (tx, exit) = watch::channel(None);
        let process_shared = shared.clone();
        std::thread::spawn(move || {
            let status = child
                .wait()
                .map_err(|e| HhError::from_std_error("desktop_mcp", "service", &e));
            // Drain stderr after real process exit, as Node's close event does.
            let (diagnostics, stderr_error) = stderr_thread.join().unwrap_or_else(|_| {
                (
                    String::new(),
                    Some(HhError::new(
                        "desktop_mcp",
                        "service",
                        "exception",
                        "Native MCP stderr reader panicked",
                    )),
                )
            });
            let result = match status {
                Ok(status) => Ok(Exit {
                    code: status.code(),
                    diagnostics,
                }),
                Err(mut e) => {
                    e.data.push(json!({"diagnostics":diagnostics}));
                    if let Some(cause) = stderr_error.clone() {
                        e.causes.push(cause);
                    }
                    Err(e)
                }
            };
            let notify = {
                let mut s = shared.state.lock().expect("MCP state");
                s.exited = true;
                !s.closing
            };
            let issue = if notify {
                let mut issue = match &result {
                    Ok(exit) => exit_error(exit),
                    Err(e) => e.clone(),
                };
                if result.is_ok() {
                    if let Some(e) = stderr_error.clone() {
                        issue.causes.push(e);
                    }
                }
                Some(issue)
            } else {
                None
            };
            let result = match (result, stderr_error) {
                (Ok(exit), Some(mut error)) => {
                    error
                        .data
                        .push(json!({"code":exit.code,"diagnostics":exit.diagnostics}));
                    Err(error)
                }
                (result, _) => result,
            };
            if let Some(issue) = issue {
                shared.fail(issue);
                shared.event(json!({"type":"closed"}));
            }
            tx.send_replace(Some(result));
        });
        Ok(Self {
            exit,
            handle,
            shared: process_shared,
        })
    }
    async fn wait(&self) -> R<Exit> {
        let mut rx = self.exit.clone();
        loop {
            if let Some(result) = rx.borrow_and_update().clone() {
                return result;
            }
            rx.changed().await.map_err(|_| {
                HhError::new(
                    "desktop_mcp",
                    "service",
                    "state_error",
                    "Native MCP process waiter stopped without exit receipt",
                )
            })?;
        }
    }
    fn terminate(&self) -> R<()> {
        if self.shared.state.lock().expect("MCP state").exited || self.exit.borrow().is_some() {
            return Ok(());
        }
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            #[link(name = "kernel32")]
            unsafe extern "system" {
                fn TerminateProcess(process: *mut std::ffi::c_void, code: u32) -> i32;
            }
            if unsafe { TerminateProcess(self.handle.as_raw_handle(), 1) } == 0 {
                if self.exit.borrow().is_some() {
                    return Ok(());
                }
                return Err(HhError::from_std_error(
                    "desktop_mcp",
                    "close",
                    &std::io::Error::last_os_error(),
                ));
            }
            Ok(())
        }
        #[cfg(not(windows))]
        Err(HhError::new(
            "desktop_mcp",
            "close",
            "unavailable",
            "Native MCP process termination is implemented for Windows only",
        ))
    }
}
impl Drop for NativeProcess {
    fn drop(&mut self) {
        if self.exit.borrow().is_none() {
            let _ = self.terminate();
        }
    }
}
fn exit_error(exit: &Exit) -> HhError {
    let mut issue = mcp_error(
        "service_exit",
        "Native MCP service exited",
        vec![json!({"code":exit.code,"signal":null,"diagnostics":exit.diagnostics})],
    );
    issue.causes = exit
        .diagnostics
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter_map(|value| HhError::from_wire(value).ok())
        .collect();
    issue
}
fn require_successful_exit(exit: Exit) -> R<()> {
    if exit.code == Some(0) {
        Ok(())
    } else {
        Err(exit_error(&exit))
    }
}
fn require_shutdown_receipt(value: Value) -> R<()> {
    if value == Value::Bool(true) {
        Ok(())
    } else {
        Err(mcp_error(
            "close",
            "Native MCP did not confirm shutdown",
            vec![value],
        ))
    }
}

struct Inner {
    identity: String,
    address: String,
    events: String,
    hub: HubClient,
    shared: Arc<Shared>,
    stop: CancellationToken,
    reader: AsyncMutex<Option<JoinHandle<()>>>,
    process: NativeProcess,
    closed: watch::Sender<Option<R<()>>>,
}
impl Inner {
    async fn request(&self, method: &str, fields: Value, shutdown: bool) -> R<Value> {
        let (id, rx, bytes) = {
            let mut s = self.shared.state.lock().expect("MCP state");
            if let Some(error) = &s.terminal {
                return Err(error.clone());
            }
            if s.exited || (!shutdown && (s.closing || !s.ready)) {
                return Err(closed_error());
            }
            s.sequence = s
                .sequence
                .checked_add(1)
                .ok_or_else(|| mcp_error("request", "MCP request sequence exhausted", vec![]))?;
            let id = format!("{}.{}", self.identity, s.sequence);
            let bytes = request_bytes(&id, method, &self.events, fields)?;
            let (tx, rx) = oneshot::channel();
            s.pending.insert(id.clone(), tx);
            (id, rx, bytes)
        };
        let _guard = PendingGuard {
            shared: self.shared.clone(),
            id: id.clone(),
        };
        // HubClient fences uncertain delivery if this await is cancelled.
        let sent = self
            .hub
            .send(&self.address, &bytes, Some(&self.events))
            .await;
        if let Err(error) = sent {
            if let Some(waiter) = self
                .shared
                .state
                .lock()
                .expect("MCP state")
                .pending
                .remove(&id)
            {
                let _ = waiter.send(Err(error));
            }
        }
        rx.await.map_err(|_| closed_error())?
    }
    async fn release_hub(&self) -> R<()> {
        self.stop.cancel();
        let hub = self.hub.close_join().await;
        let join = self.reader.lock().await.take();
        let reader = match join {
            Some(join) => join
                .await
                .map_err(|e| HhError::from_std_error("desktop_mcp", "close", &e)),
            None => Ok(()),
        };
        self.shared.finish_pending();
        merge(hub, reader)
    }
    async fn terminate_and_wait(&self) -> R<()> {
        self.process.terminate()?;
        self.process.wait().await.map(|_| ())
    }
    async fn shutdown(&self) -> R<()> {
        let (exited, terminal) = {
            let s = self.shared.state.lock().expect("MCP state");
            (s.exited, s.terminal.clone())
        };
        let graceful = async {
            if exited {
                let observed = self.process.wait().await.and_then(require_successful_exit);
                return merge(
                    Err(terminal.unwrap_or_else(|| {
                        mcp_error("close", "Native MCP exited before shutdown receipt", vec![])
                    })),
                    observed,
                );
            }
            let result = if let Some(error) = terminal {
                let bytes = request_bytes(
                    &format!("{}.shutdown", self.identity),
                    "shutdown",
                    &self.events,
                    Value::Null,
                )?;
                match self
                    .hub
                    .send(&self.address, &bytes, Some(&self.events))
                    .await
                {
                    Ok(_) => Err(error),
                    Err(send) => return merge(Err(error), Err(send)),
                }
            } else {
                self.request("shutdown", Value::Null, true)
                    .await
                    .and_then(require_shutdown_receipt)
            };
            // A native shutdown error still precedes the actual process exit.
            merge(
                result,
                self.process.wait().await.and_then(require_successful_exit),
            )
        };
        let result = match tokio::time::timeout(SHUTDOWN_TIMEOUT, graceful).await {
            Ok(result) => {
                if self.process.exit.borrow().is_none() {
                    merge(result, self.terminate_and_wait().await)
                } else {
                    result
                }
            }
            Err(_) => {
                let error = HhError::new(
                    "desktop_mcp",
                    "close",
                    "timeout",
                    "Native MCP service did not complete shutdown before the deadline",
                );
                merge(Err(error), self.terminate_and_wait().await)
            }
        };
        merge(result, self.release_hub().await)
    }
}
pub struct NativeMcpPeer {
    pub route: NativeMcpRoute,
    inner: Arc<Inner>,
}
impl NativeMcpPeer {
    pub async fn start(options: NativeMcpPeerOptions) -> R<Self> {
        let identity = uuid::Uuid::new_v4().to_string();
        let address = format!("mcp.{identity}.commands");
        let events = format!("mcp.{identity}.events");
        let hub = HubClient::connect(&options.endpoint).await?;
        let handle = match hub.register(&events).await {
            Ok(handle) => handle,
            Err(error) => {
                return match merge(Err(error), hub.close_join().await) {
                    Err(e) => Err(e),
                    Ok(()) => unreachable!(),
                };
            }
        };
        let (startup, ready) = oneshot::channel();
        let shared = Arc::new(Shared {
            state: Mutex::new(State {
                sequence: 0,
                ready: false,
                closing: false,
                close_started: false,
                exited: false,
                terminal: None,
                startup: Some(startup),
                pending: HashMap::new(),
            }),
            on_event: options.on_event.clone(),
            on_error: options.on_error.clone(),
        });
        let stop = CancellationToken::new();
        let process =
            match NativeProcess::launch(&options, &address, &events, &identity, shared.clone()) {
                Ok(process) => process,
                Err(error) => {
                    shared.fail(error.clone());
                    return match merge(Err(error), hub.close_join().await) {
                        Err(e) => Err(e),
                        Ok(()) => unreachable!(),
                    };
                }
            };
        // Register before spawning; Hub retains the ready packet even if the
        // process sends it before this reader task is scheduled.
        let reader = tokio::spawn(reader(
            hub.clone(),
            handle,
            address.clone(),
            shared.clone(),
            stop.clone(),
        ));
        let (closed, _) = watch::channel(None);
        let peer = Self {
            route: NativeMcpRoute {
                endpoint: options.endpoint,
                address: address.clone(),
            },
            inner: Arc::new(Inner {
                identity,
                address,
                events,
                hub,
                shared,
                stop,
                reader: AsyncMutex::new(Some(reader)),
                process,
                closed,
            }),
        };
        let result = match tokio::time::timeout(STARTUP_TIMEOUT, ready).await {
            Ok(Ok(r)) => r,
            Ok(Err(_)) => Err(closed_error()),
            Err(_) => {
                let error = mcp_error("startup", "Native MCP service did not report ready", vec![]);
                peer.inner.shared.fail(error.clone());
                Err(error)
            }
        }
        .and_then(|_| peer.check_ready());
        if let Err(error) = result {
            // Startup cancellation/timeout owns termination of this child.
            peer.inner.shared.state.lock().expect("MCP state").closing = true;
            let result = merge(Err(error), peer.inner.terminate_and_wait().await);
            return match merge(result, peer.inner.release_hub().await) {
                Err(e) => Err(e),
                Ok(()) => unreachable!(),
            };
        }
        Ok(peer)
    }
    pub fn route(&self) -> &NativeMcpRoute {
        &self.route
    }
    pub fn check_ready(&self) -> R<()> {
        self.inner.shared.check_ready()
    }
    pub async fn request(&self, method: &str, fields: Value) -> R<Value> {
        self.inner.request(method, fields, false).await
    }
    pub async fn close(&self) -> R<()> {
        let mut closed = self.inner.closed.subscribe();
        let start = {
            let mut state = self.inner.shared.state.lock().expect("MCP state");
            let start = !state.close_started;
            state.close_started = true;
            state.closing = true;
            start
        };
        if start {
            let inner = self.inner.clone();
            // Single close owner survives cancellation of any individual
            // close caller; concurrent close callers await the same result.
            tokio::spawn(async move {
                let result = inner.shutdown().await;
                inner.closed.send_replace(Some(result));
            });
        }
        loop {
            if let Some(result) = closed.borrow_and_update().clone() {
                return result;
            }
            closed.changed().await.map_err(|_| closed_error())?;
        }
    }
}
impl Drop for NativeMcpPeer {
    fn drop(&mut self) {
        let closing = {
            let mut s = self.inner.shared.state.lock().expect("MCP state");
            let closing = s.close_started;
            s.closing = true;
            closing
        };
        if !closing {
            self.inner.stop.cancel();
            self.inner.shared.finish_pending();
            let _ = self.inner.process.terminate();
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn packet(payload: Value) -> HubMessage {
        HubMessage {
            kind: FrameKind::Data,
            message_id: "native".into(),
            address: "events".into(),
            status: String::new(),
            payload: serde_json::to_vec(&payload).unwrap(),
        }
    }
    #[test]
    fn wire_reply_requires_correlation_and_preserves_nested_error() {
        let error = json!({"source":"native","operation":"call","type":"failed","message":"failed","data":[{"code":5}],"causes":[{"source":"os","operation":"open","type":"system_error","message":"denied","data":[],"causes":[]}]});
        let incoming = decode(packet(
            json!({"version":1,"id":"a.2","result":{"value":null,"error":error}}),
        ))
        .unwrap();
        let Incoming::Reply(id, Err(native)) = incoming else {
            panic!("expected native failure")
        };
        assert_eq!(id, "a.2");
        assert_eq!(serde_json::to_value(native).unwrap(), error);
        assert!(
            decode(packet(
                json!({"version":1,"id":"unknown","result":{"value":2,"error":error}})
            ))
            .is_err()
        );
        assert!(
            decode(packet(
                json!({"version":1,"id":"unknown","result":{"error":null}})
            ))
            .is_err()
        );
    }
    #[test]
    fn receipt_is_not_reply_and_request_uses_json() {
        let mut receipt = packet(json!({}));
        receipt.kind = FrameKind::Receipt;
        receipt.status = "accepted".into();
        assert!(matches!(
            decode(receipt.clone()).unwrap(),
            Incoming::Receipt
        ));
        receipt.status = "failed".into();
        assert!(matches!(
            decode(receipt).unwrap(),
            Incoming::DeliveryFailure(_)
        ));
        let bytes = request_bytes("a.1", "list", "events", json!({"server_id":"id"})).unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap(),
            json!({"version":1,"id":"a.1","method":"list","reply_address":"events","server_id":"id"})
        );
        assert!(request_bytes("a.1", "list", "events", json!({"id":"override"})).is_err());
        assert!(matches!(
            decode(packet(json!({"version":1,"event":{"type":"ready","address":"commands"}}))).unwrap(),
            Incoming::Ready(address) if address == "commands"
        ));
        assert!(decode(packet(json!({"version":1,"event":{"type":"ready"}}))).is_err());
    }
    #[test]
    fn shutdown_requires_true_and_zero_exit() {
        assert!(require_shutdown_receipt(Value::Bool(true)).is_ok());
        assert!(require_shutdown_receipt(Value::Null).is_err());
        assert!(require_shutdown_receipt(Value::Bool(false)).is_err());
        assert!(
            require_successful_exit(Exit {
                code: Some(0),
                diagnostics: String::new()
            })
            .is_ok()
        );
        assert!(
            require_successful_exit(Exit {
                code: Some(1),
                diagnostics: String::new()
            })
            .is_err()
        );
    }
}
