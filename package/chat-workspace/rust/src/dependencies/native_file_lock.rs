//! Chat-owned JSONL client of the installed Native file-lock capability.
//! One child, one FIFO, one actual exit receipt. Blocking OS pipes live on
//! dedicated threads, never a periodic status/readiness probe.
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireText, WireValue as W},
};
use std::{
    collections::VecDeque,
    io::{self, BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, Mutex, Weak, mpsc},
    thread,
};
use tokio::sync::{oneshot, watch};

pub type LockResult<T> = Result<T, WireHhError>;
type R<T> = LockResult<T>;
const SOURCE: &str = "desktop_file_lock";
const LIMIT: usize = 16 * 1024 * 1024;
fn fault(op: &str, kind: &str, message: &str) -> WireHhError {
    HhError::new(SOURCE, op, kind, message).into()
}
fn io_fault(op: &str, path: &Path, e: &io::Error) -> WireHhError {
    let mut e: WireHhError = HhError::from_std_error(SOURCE, op, e).into();
    e.data.push(serde_json::json!({"path":path}).into());
    e
}
fn st(s: &str) -> W {
    W::String(s.into())
}
fn obj<const N: usize>(p: [(&str, W); N]) -> W {
    W::Object(p.into_iter().map(|(k, v)| (k.into(), v)).collect())
}
fn aggregate(op: &str, message: &str, a: WireHhError, b: WireHhError) -> WireHhError {
    let mut e = fault(op, "dependency_error", message);
    e.causes = vec![a, b];
    e
}
fn protocol(path: &Path, line: &str, message: &str, cause: Option<WireHhError>) -> WireHhError {
    let mut e = fault("read_output", "protocol_error", message);
    e.data
        .push(serde_json::json!({"path":path,"line":line}).into());
    if let Some(c) = cause {
        e.causes.push(c)
    }
    e
}
/// Native contention is classification only; the client never retries.
pub fn is_file_lock_contention(e: &WireHhError) -> bool {
    e.source == "file_lock"
        && e.operation == "open"
        && e.kind == "system_error"
        && e.data.iter().any(|v| {
            let api = v.get("api").and_then(W::as_str);
            let code = v
                .get("code")
                .and_then(W::as_number)
                .and_then(|n| n.safe_u64());
            if cfg!(windows) {
                api == Some("CreateFileW") && matches!(code, Some(32 | 33))
            } else if cfg!(target_os = "linux") {
                api == Some("flock") && code == Some(11)
            } else {
                false
            }
        })
}
fn reply(path: &Path, line: &str) -> R<W> {
    let v = W::parse_js(line).map_err(|c| {
        protocol(
            path,
            line,
            "Invalid native file lock response",
            Some(HhError::from_std_error(SOURCE, "decode_reply", &c).into()),
        )
    })?;
    let valid = v.as_object().is_some_and(|o| o.len() == 2)
        && v.get("value").is_some()
        && v.get("error").is_some();
    if !valid {
        return Err(protocol(
            path,
            line,
            "Native reply violates value/error contract",
            None,
        ));
    }
    let error = v.get("error").unwrap();
    if error.is_null() {
        return Ok(v.get("value").unwrap().clone());
    }
    if !v.get("value").unwrap().is_null() {
        return Err(protocol(
            path,
            line,
            "Native reply violates value/error contract",
            None,
        ));
    }
    Err(WireHhError::from_http_json(error.clone()).map_err(|c| {
        protocol(
            path,
            line,
            "Native reply violates value/error contract",
            Some(HhError::from_std_error(SOURCE, "decode_reply", &c).into()),
        )
    })?)
}
struct Request {
    op: &'static str,
    payload: W,
    answer: Option<oneshot::Sender<R<W>>>,
}
enum Event {
    Request(Request),
    Line(String),
    OutputError(io::Error),
    OutputEof,
}
struct Inner {
    sender: Mutex<Option<mpsc::Sender<Event>>>,
    exited: watch::Receiver<Option<R<()>>>,
    path: PathBuf,
}
impl Drop for Inner {
    fn drop(&mut self) {
        if let Some(sender) = self.sender.get_mut().expect("native admission lock").take() {
            let _ = sender.send(Event::Request(Request {
                op: "close",
                payload: obj([("operation", st("close"))]),
                answer: None,
            }));
        }
    }
}
#[derive(Clone)]
pub struct NativeFileLock(Arc<Inner>);
#[derive(Clone)]
pub struct WeakNativeFileLock(Weak<Inner>);
impl WeakNativeFileLock {
    pub fn upgrade(&self) -> Option<NativeFileLock> {
        self.0.upgrade().map(NativeFileLock)
    }
}
impl NativeFileLock {
    pub fn downgrade(&self) -> WeakNativeFileLock {
        WeakNativeFileLock(Arc::downgrade(&self.0))
    }
    pub async fn open(executable: &Path, path: &Path) -> R<Self> {
        if executable.as_os_str().is_empty() || path.as_os_str().is_empty() {
            return Err(fault(
                "open",
                "validation_error",
                "A nonempty executable and file path are required",
            ));
        }
        let path_text = path.to_str().filter(|p| !p.contains('\0')).ok_or_else(|| {
            fault(
                "open",
                "validation_error",
                "A nonempty file path is required",
            )
        })?;
        let (sender, events) = mpsc::channel();
        let (exit, exited) = watch::channel(None);
        let (opened_tx, opened) = oneshot::channel();
        let exe = executable.to_owned();
        let p = path.to_owned();
        let open = Request {
            op: "open",
            payload: obj([("operation", st("open")), ("path", st(path_text))]),
            answer: Some(opened_tx),
        };
        let reader_events = sender.clone();
        thread::Builder::new()
            .name("chat-native-file-lock".into())
            .spawn(move || {
                let result = run_child(&exe, &p, reader_events, events, open);
                let _ = exit.send(Some(result));
            })
            .map_err(|e| io_fault("spawn", path, &e))?;
        let lock = Self(Arc::new(Inner {
            sender: Mutex::new(Some(sender)),
            exited,
            path: path.to_owned(),
        }));
        match opened.await {
            Ok(Ok(_)) => Ok(lock),
            Ok(Err(e)) => match lock.exit_receipt().await {
                Ok(()) => Err(e),
                Err(cleanup) if cleanup == e => Err(e),
                Err(cleanup) => Err(aggregate(
                    "open",
                    "Opening and closing the native file lock both failed",
                    e,
                    cleanup,
                )),
            },
            Err(_) => {
                let receipt = lock.exit_receipt().await;
                Err(receipt.err().unwrap_or_else(|| {
                    fault(
                        "open",
                        "process_error",
                        "Native file lock exited before opening",
                    )
                }))
            }
        }
    }
    async fn exit_receipt(&self) -> R<()> {
        let mut r = self.0.exited.clone();
        loop {
            if let Some(result) = r.borrow_and_update().clone() {
                return result;
            }
            if r.changed().await.is_err() {
                return Err(fault(
                    "process_exit",
                    "process_error",
                    "Native file lock exit receipt missing",
                ));
            }
        }
    }
    pub fn is_closing(&self) -> bool {
        self.0
            .sender
            .lock()
            .expect("native admission lock")
            .is_none()
    }
    async fn request(&self, op: &'static str, payload: W) -> R<W> {
        let (tx, rx) = oneshot::channel();
        let sent = {
            let g = self.0.sender.lock().expect("native admission lock");
            let sender = g
                .as_ref()
                .ok_or_else(|| fault(op, "state_error", "File lock is closing or closed"))?;
            sender
                .send(Event::Request(Request {
                    op,
                    payload,
                    answer: Some(tx),
                }))
                .is_ok()
        };
        if sent && let Ok(result) = rx.await {
            return result;
        }
        let result = self.exit_receipt().await;
        Err(result
            .err()
            .unwrap_or_else(|| fault(op, "state_error", "Native file lock process is closed")))
    }
    pub async fn read(&self) -> R<WireText> {
        let value = self
            .request("read", obj([("operation", st("read"))]))
            .await?;
        value.as_text().cloned().ok_or_else(|| {
            let mut e = fault(
                "read",
                "protocol_error",
                "Native read returned non-string value",
            );
            e.data.push(obj([
                ("path", st(&self.0.path.to_string_lossy())),
                ("value", value),
            ]));
            e
        })
    }
    pub async fn write(&self, text: WireText) -> R<()> {
        self.request(
            "write",
            obj([("operation", st("write")), ("text", W::String(text))]),
        )
        .await
        .map(|_| ())
    }
    pub async fn restore(&self) -> R<()> {
        self.request("restore", obj([("operation", st("restore"))]))
            .await
            .map(|_| ())
    }
    pub async fn commit(&self) -> R<()> {
        self.request("commit", obj([("operation", st("commit"))]))
            .await
            .map(|_| ())
    }
    /// Idempotent admission of close; all callers await actual child exit,
    /// even when native close returned an error.
    pub async fn close(&self) -> R<()> {
        {
            let mut g = self.0.sender.lock().expect("native admission lock");
            if let Some(sender) = g.take() {
                let _ = sender.send(Event::Request(Request {
                    op: "close",
                    payload: obj([("operation", st("close"))]),
                    answer: None,
                }));
            }
        }
        self.exit_receipt().await
    }
}
fn output_reader(stdout: impl Read, events: mpsc::Sender<Event>) {
    let mut r = BufReader::new(stdout);
    let mut line = vec![];
    loop {
        let bytes = match r.fill_buf() {
            Ok(b) => b,
            Err(e) => {
                let _ = events.send(Event::OutputError(e));
                return;
            }
        };
        if bytes.is_empty() {
            if !line.is_empty() {
                let _ = events.send(Event::OutputError(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "Incomplete native JSONL reply",
                )));
            } else {
                let _ = events.send(Event::OutputEof);
            }
            return;
        }
        let end = bytes.iter().position(|b| *b == b'\n');
        let len = end.map_or(bytes.len(), |i| i + 1);
        if line.len().saturating_add(len) > LIMIT {
            let _ = events.send(Event::OutputError(io::Error::new(
                io::ErrorKind::InvalidData,
                "Native reply exceeds 16 MiB",
            )));
            return;
        }
        line.extend_from_slice(&bytes[..len]);
        r.consume(len);
        if end.is_some() {
            line.pop();
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            match String::from_utf8(std::mem::take(&mut line)) {
                Ok(line) => {
                    if events.send(Event::Line(line)).is_err() {
                        return;
                    }
                }
                Err(e) => {
                    let _ = events.send(Event::OutputError(io::Error::new(
                        io::ErrorKind::InvalidData,
                        e,
                    )));
                    return;
                }
            }
        }
    }
}
fn process_exit(path: &Path, status: std::process::ExitStatus, stderr: &[u8]) -> WireHhError {
    let mut e = fault(
        "process_exit",
        "process_error",
        "Native file lock process exited",
    );
    let text = String::from_utf8_lossy(stderr);
    #[cfg(unix)]
    let signal = {
        use std::os::unix::process::ExitStatusExt;
        status.signal()
    };
    #[cfg(not(unix))]
    let signal: Option<i32> = None;
    e.data.push(
        serde_json::json!({"path":path,"code":status.code(),"signal":signal,"stderr":text}).into(),
    );
    if let Ok(v) = W::parse_js(&text) {
        if let Ok(c) = WireHhError::from_http_json(v.clone()) {
            e.causes.push(c)
        } else if let Some(c) = v
            .get("error")
            .and_then(|v| WireHhError::from_http_json(v.clone()).ok())
        {
            e.causes.push(c)
        }
    }
    e
}
fn run_child(
    exe: &Path,
    path: &Path,
    events: mpsc::Sender<Event>,
    rx: mpsc::Receiver<Event>,
    open: Request,
) -> R<()> {
    let mut cmd = Command::new(exe);
    cmd.args(["--", "file_lock"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let mut child = cmd.spawn().map_err(|e| io_fault("spawn", path, &e))?;
    let mut stdin = child.stdin.take().expect("piped stdin");
    let stdout = child.stdout.take().expect("piped stdout");
    let mut stderr = child.stderr.take().expect("piped stderr");
    let output = thread::spawn(move || output_reader(stdout, events));
    let diagnostics = thread::spawn(move || {
        let mut b = vec![];
        let r = stderr.read_to_end(&mut b);
        (b, r)
    });
    let mut queue = VecDeque::from([open]);
    let mut pending: Option<Request> = None;
    let mut failure = None;
    let mut closing = false;
    let mut open_rejected = false;
    let mut early_eof = false;
    loop {
        if pending.is_none()
            && let Some(req) = queue.pop_front()
        {
            let mut bytes = req.payload.to_json().into_bytes();
            bytes.push(b'\n');
            if let Err(e) = stdin.write_all(&bytes).and_then(|_| stdin.flush()) {
                pending = Some(req);
                failure = Some(io_fault("write_input", path, &e));
                break;
            }
            pending = Some(req);
        }
        match rx.recv() {
            Ok(Event::Request(req)) => queue.push_back(req),
            Ok(Event::Line(line)) => {
                let Some(mut req) = pending.take() else {
                    failure = Some(protocol(path, &line, "Unsolicited native reply", None));
                    break;
                };
                let result = reply(path, &line);
                let fatal = result
                    .as_ref()
                    .err()
                    .is_some_and(|e| e.source == SOURCE && e.operation == "read_output");
                if fatal {
                    failure = result.as_ref().err().cloned();
                }
                if req.op == "open" && result.is_err() {
                    open_rejected = true;
                }
                if req.op == "close" {
                    closing = true;
                    if let Err(e) = &result {
                        failure = Some(e.clone());
                    }
                }
                if let Some(answer) = req.answer.take() {
                    let _ = answer.send(result);
                }
                if fatal || open_rejected || closing {
                    break;
                }
            }
            Ok(Event::OutputError(e)) => {
                failure = Some(io_fault("read_output", path, &e));
                break;
            }
            Ok(Event::OutputEof) | Err(_) => {
                early_eof = true;
                break;
            }
        }
    }
    // Closing stdin is the Native EOF rollback path, not a fabricated close
    // ACK. Wait for the process and its actual stderr before settling close.
    drop(stdin);
    let status = child.wait().map_err(|e| io_fault("process_exit", path, &e));
    let _ = output.join();
    let (stderr, stderr_result) = diagnostics.join().unwrap_or_else(|_| {
        (
            vec![],
            Err(io::Error::other("Native stderr reader panicked")),
        )
    });
    let exit_error = match status {
        Ok(status) if !status.success() || early_eof && !closing && !open_rejected => {
            Some(process_exit(path, status, &stderr))
        }
        Ok(_) => None,
        Err(e) => Some(e),
    };
    for e in exit_error.into_iter().chain(
        stderr_result
            .err()
            .map(|e| io_fault("read_stderr", path, &e)),
    ) {
        failure = Some(match failure.take() {
            Some(a) if a != e => aggregate(
                "close",
                "Closing the lock and its process both failed",
                a,
                e,
            ),
            Some(a) => a,
            None => e,
        });
    }
    if early_eof && !closing && !open_rejected && failure.is_none() {
        failure = Some(fault(
            "process_exit",
            "process_error",
            "Native file lock process exited",
        ));
    }
    if let Some(mut req) = pending
        && let Some(answer) = req.answer.take()
    {
        let _ = answer.send(Err(failure.clone().unwrap_or_else(|| {
            fault(
                req.op,
                "process_error",
                "Native file lock closed before reply",
            )
        })));
    }
    for mut req in queue {
        if let Some(answer) = req.answer.take() {
            let _ = answer.send(Err(failure.clone().unwrap_or_else(|| {
                fault(req.op, "state_error", "Native file lock process is closed")
            })));
        }
    }
    // Dropping rx releases any not-yet-admitted callers; they observe this
    // same final exit result through watch, rather than assuming success.
    failure.map_or(Ok(()), Err)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_native_envelope_and_original_error() {
        let p = Path::new("repo.json");
        assert_eq!(
            reply(p, r#"{"value":"ok","error":null}"#).unwrap().as_str(),
            Some("ok")
        );
        let raw = r#"{"value":null,"error":{"source":"file_lock","operation":"open","type":"system_error","message":"denied","data":[{"api":"CreateFileW","code":32}],"causes":[]}}"#;
        let e = reply(p, raw).unwrap_err();
        assert_eq!(e.source, "file_lock");
        assert_eq!(is_file_lock_contention(&e), cfg!(windows));
        assert!(reply(p, r#"{"value":true,"error":null,"extra":1}"#).is_err());
    }
    #[tokio::test]
    async fn missing_native_executable_is_real_failure() {
        let p = std::env::temp_dir().join(format!("missing-lock-{}", uuid::Uuid::new_v4()));
        let e = NativeFileLock::open(&p, &p).await.err().unwrap();
        assert_eq!(e.operation, "spawn");
        assert_eq!(e.kind, "system_error");
    }
    #[test]
    fn framed_stdout_does_not_accept_incomplete_reply() {
        let (tx, rx) = mpsc::channel();
        output_reader(&b"abc\r\ndef"[..], tx);
        assert!(matches!(rx.recv().unwrap(),Event::Line(s) if s=="abc"));
        assert!(
            matches!(rx.recv().unwrap(),Event::OutputError(e) if e.kind()==io::ErrorKind::UnexpectedEof)
        );
    }
}
