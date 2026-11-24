//! Chat-owned lifecycle of the installed Native Message Hub server.
//! Public source: lib/message_hub/executable/main.cpp and ts/hub-channel.ts.
//! No connection probing, process polling, or synthetic ready/exit receipt.
use super::{
    error_contract::{HhError, WireHhError},
    message_hub_wire::{FrameKind, HubFrame, MAX_FRAME_BYTES, Operation, decode_body},
};
use serde_json::json;
use std::{
    io::{self, Read},
    path::Path,
    time::Duration,
};

type R<T> = Result<T, HhError>;
const WORKERS: u32 = 4;
const STARTUP_DEADLINE: Duration = Duration::from_secs(20);
const SHUTDOWN_DEADLINE: Duration = Duration::from_secs(20);

fn fault(op: &str, kind: &str, msg: impl Into<String>) -> HhError {
    HhError::new("host_hub", op, kind, msg)
}
fn io_error(op: &str, api: &str, e: &io::Error) -> HhError {
    let mut err = HhError::from_std_error("host_hub", op, e);
    err.data.push(json!({"api":api}));
    err
}
fn wire_error(e: WireHhError) -> HhError {
    HhError {
        source: String::from_utf16_lossy(&e.source.utf16()),
        operation: String::from_utf16_lossy(&e.operation.utf16()),
        kind: String::from_utf16_lossy(&e.kind.utf16()),
        message: String::from_utf16_lossy(&e.message.utf16()),
        data: e
            .data
            .iter()
            .map(|v| {
                serde_json::from_str(&v.to_json())
                    .unwrap_or_else(|_| json!({"wire_json":v.to_json()}))
            })
            .collect(),
        causes: e.causes.into_iter().map(wire_error).collect(),
    }
}
fn read_ready(mut input: impl Read) -> R<HubFrame> {
    let mut header = [0; 4];
    input
        .read_exact(&mut header)
        .map_err(|e| io_error("ready", "read_length", &e))?;
    let size = u32::from_le_bytes(header) as usize;
    if size == 0 || size > MAX_FRAME_BYTES {
        let mut e = fault(
            "ready",
            "protocol_error",
            "Invalid Message Hub frame length",
        );
        e.data.push(json!({"size":size}));
        return Err(e);
    }
    let mut body = vec![0; size];
    input
        .read_exact(&mut body)
        .map_err(|e| io_error("ready", "read_body", &e))?;
    decode_body(&body).map_err(wire_error)
}
fn validate_ready(frame: HubFrame, endpoint: &str) -> R<()> {
    if frame.kind != FrameKind::Ready || frame.operation != Operation::None || frame.request_id != 0
    {
        return Err(fault(
            "ready",
            "protocol_error",
            "Invalid Message Hub ready frame identity",
        ));
    }
    if !frame.ok {
        return Err(frame
            .error
            .map(|e| wire_error(e.to_wire()))
            .unwrap_or_else(|| {
                fault(
                    "ready",
                    "protocol_error",
                    "Message Hub rejected startup without an error",
                )
            }));
    }
    if frame.address != endpoint.as_bytes()
        || frame.workers != WORKERS
        || frame.error.is_some()
        || !frame.handle.is_empty()
        || !frame.reply_address.is_empty()
        || !frame.message_id.is_empty()
        || !frame.status.is_empty()
        || !frame.payload.is_empty()
        || frame.timeout_ms != -1
    {
        let mut e = fault(
            "ready",
            "protocol_error",
            "Message Hub ready endpoint or fields do not match launch",
        );
        e.data.push(
            json!({"expected_endpoint":endpoint,"address":frame.address,"workers":frame.workers}),
        );
        if let Some(cause) = frame.error {
            e.causes.push(wire_error(cause.to_wire()));
        }
        return Err(e);
    }
    Ok(())
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::{
        ffi::c_void,
        os::windows::{
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
            process::CommandExt,
        },
        path::PathBuf,
        process::{Child, Command, ExitStatus, Stdio},
        sync::{Arc, Mutex},
        thread::{self, JoinHandle},
    };
    use tokio::sync::watch;

    const CREATE_NO_WINDOW: u32 = 0x08000000;
    const WAIT_OBJECT_0: u32 = 0;
    const WAIT_TIMEOUT: u32 = 258;
    const INFINITE: u32 = u32::MAX;
    const STDERR_UNITS: usize = 16384;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateEventW(
            attributes: *mut c_void,
            manual_reset: i32,
            initial_state: i32,
            name: *const u16,
        ) -> *mut c_void;
        fn SetEvent(event: *mut c_void) -> i32;
        fn WaitForMultipleObjects(
            count: u32,
            handles: *const *mut c_void,
            wait_all: i32,
            milliseconds: u32,
        ) -> u32;
        fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
    }

    #[derive(Clone, Default)]
    struct State {
        ready: bool,
        closing: bool,
        exited: bool,
        failure: Option<HhError>,
        done: Option<R<()>>,
    }
    struct Shared {
        stop: OwnedHandle,
        state: watch::Sender<State>,
    }
    impl Shared {
        fn new() -> R<Self> {
            // Unnamed, manual-reset event; only this owner has its handle.
            let handle = unsafe { CreateEventW(std::ptr::null_mut(), 1, 0, std::ptr::null()) };
            if handle.is_null() {
                return Err(io_error(
                    "open",
                    "CreateEventW",
                    &io::Error::last_os_error(),
                ));
            }
            let stop = unsafe { OwnedHandle::from_raw_handle(handle) };
            let (state, _) = watch::channel(State::default());
            Ok(Self { stop, state })
        }
        fn fail(&self, e: HhError) {
            self.state.send_modify(|s| {
                if s.failure.is_none() {
                    s.failure = Some(e);
                }
            });
        }
        fn request_close(&self) -> R<()> {
            self.state.send_modify(|s| s.closing = true);
            if unsafe { SetEvent(self.stop.as_raw_handle()) } == 0 {
                return Err(io_error("close", "SetEvent", &io::Error::last_os_error()));
            }
            Ok(())
        }
        fn finish(&self, mut result: R<()>) {
            self.state.send_modify(|s| {
                s.exited = true;
                if let Some(first) = s.failure.clone() {
                    result = match result {
                        Ok(()) => Err(first),
                        Err(e) if e == first => Err(first),
                        Err(e) => Err(HhError::aggregate(
                            "host_hub",
                            "close",
                            "Message Hub operation and cleanup failed",
                            vec![],
                            vec![first, e],
                        )),
                    };
                }
                s.done = Some(result);
            });
        }
        fn ready(&self) -> R<()> {
            let s = self.state.borrow();
            if let Some(e) = &s.failure {
                return Err(e.clone());
            }
            if s.closing || s.exited || s.done.is_some() {
                if let Some(Err(e)) = &s.done {
                    return Err(e.clone());
                }
                return Err(fault("ready", "closed", "Message Hub server has closed"));
            }
            if !s.ready {
                return Err(fault(
                    "ready",
                    "state_error",
                    "Message Hub server has not reported ready",
                ));
            }
            Ok(())
        }
    }

    // All threads are owned by this supervisor. If setup or unwinding fails,
    // kill/reap this child before joining its blocking pipe readers.
    struct Process {
        child: Child,
        reaped: bool,
        stdout: Option<JoinHandle<()>>,
        stderr: Option<JoinHandle<R<String>>>,
    }
    impl Drop for Process {
        fn drop(&mut self) {
            if !self.reaped {
                drop(self.child.stdin.take());
                let _ = self.child.kill();
                let _ = self.child.wait();
            }
            if let Some(t) = self.stdout.take() {
                let _ = t.join();
            }
            if let Some(t) = self.stderr.take() {
                let _ = t.join();
            }
        }
    }
    fn stdout_reader(mut stdout: impl Read, endpoint: &str, shared: &Shared) {
        match read_ready(&mut stdout).and_then(|f| validate_ready(f, endpoint)) {
            Ok(()) => shared.state.send_modify(|s| {
                if !s.exited && !s.closing && s.failure.is_none() {
                    s.ready = true;
                }
            }),
            Err(e) => {
                shared.fail(e);
            }
        }
        let mut buffer = [0u8; 4096];
        let mut unexpected = false;
        loop {
            match stdout.read(&mut buffer) {
                Ok(0) => break,
                Ok(n) if !unexpected => {
                    unexpected = true;
                    let mut e = fault(
                        "receive",
                        "protocol_error",
                        "Unexpected Message Hub server stdout after ready",
                    );
                    e.data.push(json!({"bytes":&buffer[..n]}));
                    shared.fail(e);
                    if let Err(e) = shared.request_close() {
                        shared.fail(e);
                    }
                }
                Ok(_) => {}
                Err(e) => {
                    shared.fail(io_error("receive", "read_stdout", &e));
                    if let Err(e) = shared.request_close() {
                        shared.fail(e);
                    }
                    break;
                }
            }
        }
    }
    fn stderr_reader(mut stderr: impl Read) -> R<String> {
        let mut tail = Vec::new();
        let mut buffer = [0u8; 4096];
        loop {
            let n = stderr
                .read(&mut buffer)
                .map_err(|e| io_error("process_exit", "read_stderr", &e))?;
            if n == 0 {
                break;
            }
            tail.extend_from_slice(&buffer[..n]);
            let excess = tail.len().saturating_sub(4 * STDERR_UNITS);
            tail.drain(..excess);
        }
        let units: Vec<u16> = String::from_utf8_lossy(&tail).encode_utf16().collect();
        Ok(String::from_utf16_lossy(
            &units[units.len().saturating_sub(STDERR_UNITS)..],
        ))
    }
    fn exit_error(executable: &Path, endpoint: &str, status: ExitStatus, stderr: &str) -> HhError {
        let mut e = fault(
            "process_exit",
            "dependency_error",
            "Message Hub process exited",
        );
        e.data.push(
            json!({"executable":executable,"args":["--","message_hub_server",endpoint,"4"],
            "code":status.code(),"signal":null,"stderr":stderr}),
        );
        e.causes = stderr
            .lines()
            .filter_map(|line| serde_json::from_str(line).ok())
            .filter_map(|v| HhError::from_wire(v).ok())
            .collect();
        e
    }
    fn combine(errors: Vec<HhError>) -> R<()> {
        match errors.len() {
            0 => Ok(()),
            1 => Err(errors.into_iter().next().unwrap()),
            _ => Err(HhError::aggregate(
                "host_hub",
                "close",
                "Message Hub process cleanup failed",
                vec![],
                errors,
            )),
        }
    }
    fn supervise(executable: PathBuf, endpoint: String, shared: &Arc<Shared>) -> R<()> {
        // Cancellation before process creation must not spawn a late child.
        if shared.state.borrow().closing {
            return Ok(());
        }
        let child = Command::new(&executable)
            .args(["--", "message_hub_server", &endpoint, "4"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| io_error("open", "spawn", &e))?;
        let mut p = Process {
            child,
            reaped: false,
            stdout: None,
            stderr: None,
        };
        let stdout = p.child.stdout.take().expect("piped stdout");
        let stderr = p.child.stderr.take().expect("piped stderr");
        let s = shared.clone();
        let address = endpoint.clone();
        p.stdout = Some(
            thread::Builder::new()
                .name("chat-hub-stdout".into())
                .spawn(move || stdout_reader(stdout, &address, &s))
                .map_err(|e| io_error("open", "spawn_stdout_reader", &e))?,
        );
        p.stderr = Some(
            thread::Builder::new()
                .name("chat-hub-stderr".into())
                .spawn(move || stderr_reader(stderr))
                .map_err(|e| io_error("open", "spawn_stderr_reader", &e))?,
        );

        let process = p.child.as_raw_handle();
        let handles = [process, shared.stop.as_raw_handle()];
        // A single blocking OS wait until either real process exit or owner
        // shutdown. Process wins a simultaneous signal; no EOF was sent yet.
        let wait = unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE) };
        let mut errors = Vec::new();
        let mut kill = false;
        let graceful = wait == WAIT_OBJECT_0 + 1;
        if graceful {
            // Exactly one graceful request: close the owned stdin pipe.
            drop(p.child.stdin.take());
            let wait =
                unsafe { WaitForSingleObject(process, SHUTDOWN_DEADLINE.as_millis() as u32) };
            if wait == WAIT_TIMEOUT {
                errors.push(fault(
                    "close",
                    "timeout",
                    "Message Hub did not exit after stdin EOF",
                ));
                kill = true;
            } else if wait != WAIT_OBJECT_0 {
                errors.push(io_error(
                    "close",
                    "WaitForSingleObject",
                    &io::Error::last_os_error(),
                ));
                kill = true;
            }
        } else if wait != WAIT_OBJECT_0 {
            errors.push(io_error(
                "process_exit",
                "WaitForMultipleObjects",
                &io::Error::last_os_error(),
            ));
            kill = true;
        }
        if kill {
            if let Err(e) = p.child.kill() {
                errors.push(io_error("close", "TerminateProcess", &e));
            }
        }
        // Collect real exit status. Child::wait is blocking; never try_wait.
        let status = p.child.wait();
        if status.is_ok() {
            p.reaped = true;
        }
        shared.state.send_modify(|s| s.exited = true);
        // On a wait failure the Process guard must kill before any reader join.
        let status = match status {
            Ok(status) => status,
            Err(e) => {
                errors.push(io_error("process_exit", "wait", &e));
                return combine(errors);
            }
        };
        drop(p.child.stdin.take());
        if p.stdout.take().unwrap().join().is_err() {
            errors.push(fault(
                "close",
                "exception",
                "Message Hub stdout reader panicked",
            ));
        }
        let diagnostics = match p.stderr.take().unwrap().join() {
            Ok(Ok(text)) => text,
            Ok(Err(e)) => {
                errors.push(e);
                String::new()
            }
            Err(_) => {
                errors.push(fault(
                    "close",
                    "exception",
                    "Message Hub stderr reader panicked",
                ));
                String::new()
            }
        };
        if !graceful || status.code() != Some(0) {
            errors.push(exit_error(&executable, &endpoint, status, &diagnostics));
        }
        combine(errors)
    }

    /// Unique pipe and owned installed Native server. A dropped startup or
    /// owner signals EOF shutdown and joins its supervisor even if the async
    /// caller/runtime is canceled. Explicit close is asynchronous.
    pub struct NativeMessageHubOwner {
        endpoint: String,
        shared: Arc<Shared>,
        supervisor: Mutex<Option<JoinHandle<()>>>,
    }
    impl NativeMessageHubOwner {
        pub async fn start(executable: &Path) -> R<Self> {
            let endpoint = format!(r"\\.\pipe\hh-chat-hub-{}", uuid::Uuid::new_v4());
            let shared = Arc::new(Shared::new()?);
            let s = shared.clone();
            let path = executable.to_path_buf();
            let address = endpoint.clone();
            let supervisor = thread::Builder::new()
                .name("chat-hub-owner".into())
                .spawn(move || {
                    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        supervise(path, address, &s)
                    }))
                    .unwrap_or_else(|_| {
                        Err(fault(
                            "process_exit",
                            "exception",
                            "Message Hub supervisor panicked",
                        ))
                    });
                    s.finish(result);
                })
                .map_err(|e| io_error("open", "spawn_supervisor", &e))?;
            let owner = Self {
                endpoint,
                shared,
                supervisor: Mutex::new(Some(supervisor)),
            };
            let mut state = owner.shared.state.subscribe();
            let wait = async {
                loop {
                    {
                        let s = state.borrow_and_update();
                        if let Some(e) = &s.failure {
                            return Err(e.clone());
                        }
                        if s.exited || s.done.is_some() {
                            if let Some(Err(e)) = &s.done {
                                return Err(e.clone());
                            }
                            // A process exit was signaled; await collected diagnostics.
                            if s.done.is_some() {
                                return Err(fault(
                                    "ready",
                                    "closed",
                                    "Message Hub exited before ready",
                                ));
                            }
                        } else if s.ready && !s.closing {
                            return Ok(());
                        }
                    }
                    state.changed().await.map_err(|_| {
                        fault("ready", "state_error", "Message Hub supervisor lost")
                    })?;
                }
            };
            let startup = match tokio::time::timeout(STARTUP_DEADLINE, wait).await {
                Ok(result) => result,
                Err(_) => Err(fault(
                    "ready",
                    "timeout",
                    "Message Hub did not report ready",
                )),
            };
            if let Err(e) = startup {
                owner.shared.fail(e.clone());
                return Err(owner.close().await.err().unwrap_or(e));
            }
            owner.check_ready()?;
            Ok(owner)
        }
        pub fn endpoint(&self) -> &str {
            &self.endpoint
        }
        pub fn check_ready(&self) -> R<()> {
            self.shared.ready()
        }
        fn join(&self) -> R<()> {
            if let Some(t) = self.supervisor.lock().expect("Hub supervisor owner").take() {
                t.join()
                    .map_err(|_| fault("close", "exception", "Message Hub supervisor panicked"))?;
            }
            Ok(())
        }
        pub async fn close(&self) -> R<()> {
            self.shared.request_close()?;
            let mut state = self.shared.state.subscribe();
            let result = loop {
                if let Some(result) = state.borrow_and_update().done.clone() {
                    break result;
                }
                state
                    .changed()
                    .await
                    .map_err(|_| fault("close", "state_error", "Message Hub supervisor lost"))?;
            };
            match (result, self.join()) {
                (Ok(()), r) | (r, Ok(())) => r,
                (Err(a), Err(b)) => Err(HhError::aggregate(
                    "host_hub",
                    "close",
                    "Message Hub operation and join failed",
                    vec![],
                    vec![a, b],
                )),
            }
        }
    }
    impl Drop for NativeMessageHubOwner {
        fn drop(&mut self) {
            // Signal first; then join the owned OS supervisor. This is a bounded
            // graceful wait + failure termination, not a timer polling loop.
            let _ = self.shared.request_close();
            let _ = self.join();
        }
    }
}
#[cfg(windows)]
pub use windows::NativeMessageHubOwner;

#[cfg(not(windows))]
pub struct NativeMessageHubOwner {
    _private: (),
}
#[cfg(not(windows))]
impl NativeMessageHubOwner {
    pub async fn start(_: &Path) -> R<Self> {
        Err(fault(
            "open",
            "unavailable",
            "Native Message Hub ownership is implemented for Windows only",
        ))
    }
    pub fn endpoint(&self) -> &str {
        unreachable!("owner cannot start on this platform")
    }
    pub fn check_ready(&self) -> R<()> {
        Err(fault(
            "ready",
            "unavailable",
            "Native Message Hub ownership is implemented for Windows only",
        ))
    }
    pub async fn close(&self) -> R<()> {
        self.check_ready()
    }
}

#[cfg(test)]
mod tests {
    use super::super::message_hub_wire::encode_frame;
    use super::*;
    #[test]
    fn ready_requires_native_identity_and_complete_frame() {
        let endpoint = r"\\.\pipe\fixture";
        let mut f = HubFrame::command(Operation::None, 0);
        f.kind = FrameKind::Ready;
        f.workers = 4;
        f.address = endpoint.as_bytes().to_vec();
        let bytes = encode_frame(&f).unwrap();
        assert!(validate_ready(read_ready(bytes.as_slice()).unwrap(), endpoint).is_ok());
        assert!(read_ready(&bytes[..bytes.len() - 1]).is_err());
        assert!(validate_ready(f.clone(), "other").is_err());
        f.request_id = 1;
        assert!(validate_ready(f, endpoint).is_err());
    }
}
