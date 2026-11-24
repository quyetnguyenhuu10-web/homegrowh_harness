//! Event-driven stdio transport for the external native Session Tool Executor.
//! Dedicated blocking pipe threads and a blocking OS process wait. EOF is not exit.
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::WireValue as W,
};
use std::{
    io::{self, BufRead, BufReader, Read, Write},
    path::Path,
    process::{Command, Stdio},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::{mpsc, oneshot, watch};
use tokio_util::sync::CancellationToken;
pub type R<T> = Result<T, WireHhError>;
fn fault(op: &str, kind: &str, msg: &str) -> WireHhError {
    HhError::new("chat_workspace", op, kind, msg).into()
}
fn ioerr(op: &str, e: &io::Error) -> WireHhError {
    HhError::from_std_error("chat_workspace", op, e).into()
}
#[derive(Debug, Clone, PartialEq)]
pub struct ExitReceipt {
    pub code: Option<i32>,
    pub success: bool,
    pub stderr: String,
}
type WriteRequest = (String, oneshot::Sender<R<()>>);
#[cfg(windows)]
struct ProcessHandle(std::os::windows::io::OwnedHandle);
#[cfg(windows)]
impl ProcessHandle {
    fn terminate(&self) -> R<()> {
        use std::os::windows::io::AsRawHandle;
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn TerminateProcess(process: *mut std::ffi::c_void, code: u32) -> i32;
        }
        // Duplicated owned handle remains valid even if wait thread has exited.
        if unsafe { TerminateProcess(self.0.as_raw_handle(), 1) } == 0 {
            return Err(ioerr(
                "tool_executor_terminate",
                &io::Error::last_os_error(),
            ));
        }
        Ok(())
    }
}
pub struct NativeExecutorProcess {
    input: Option<mpsc::UnboundedSender<WriteRequest>>,
    output: mpsc::UnboundedReceiver<R<W>>,
    exit: watch::Receiver<Option<R<ExitReceipt>>>,
    #[cfg(windows)]
    handle: ProcessHandle,
}
impl NativeExecutorProcess {
    #[cfg(not(windows))]
    pub fn launch(_executable: &Path, _standalone: bool) -> R<Self> {
        Err(fault(
            "tool_executor_start",
            "unavailable",
            "Native executor process supervision is currently implemented for Windows only",
        ))
    }
    #[cfg(windows)]
    pub fn launch(executable: &Path, standalone: bool) -> R<Self> {
        use std::os::windows::{io::AsHandle, process::CommandExt};
        let mut cmd = Command::new(executable);
        if !standalone {
            cmd.args(["--", "session_tool_executor_v2"]);
        }
        let mut child = cmd
            .creation_flags(0x08000000)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| ioerr("tool_executor_start", &e))?;
        let handle = match child.as_handle().try_clone_to_owned() {
            Ok(h) => ProcessHandle(h),
            Err(e) => {
                let mut error = ioerr("tool_executor_start", &e);
                if let Err(e) = child.kill() {
                    error.causes.push(ioerr("tool_executor_terminate", &e));
                }
                if let Err(e) = child.wait() {
                    error.causes.push(ioerr("tool_executor_wait", &e));
                }
                return Err(error);
            }
        };
        let mut stdin = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");
        let mut stderr = child.stderr.take().expect("piped stderr");
        let (input, mut requests) = mpsc::unbounded_channel::<WriteRequest>();
        let (out, output) = mpsc::unbounded_channel();
        let (exit_tx, exit) = watch::channel(None);
        let tail = Arc::new(Mutex::new(Vec::<u8>::new()));
        let err_tail = tail.clone();
        let stderr_thread = std::thread::spawn(move || -> R<()> {
            let mut buf = [0; 4096];
            loop {
                let n = stderr
                    .read(&mut buf)
                    .map_err(|e| ioerr("tool_executor_stderr", &e))?;
                if n == 0 {
                    return Ok(());
                }
                let mut t = err_tail.lock().expect("stderr tail");
                t.extend_from_slice(&buf[..n]);
                let excess = t.len().saturating_sub(16384);
                t.drain(..excess);
            }
        });
        std::thread::spawn(move || {
            while let Some((line, answer)) = requests.blocking_recv() {
                let r = stdin
                    .write_all(line.as_bytes())
                    .and_then(|_| stdin.write_all(b"\n"))
                    .and_then(|_| stdin.flush())
                    .map_err(|e| ioerr("tool_executor_write", &e));
                let failed = r.is_err();
                let _ = answer.send(r);
                if failed {
                    break;
                }
            }
        });
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) => break,
                    Ok(_) => {
                        let result =
                            W::parse_js(line.trim_end_matches(['\r', '\n'])).map_err(|e| {
                                let mut err: WireHhError = HhError::from_std_error(
                                    "chat_workspace",
                                    "tool_executor_decode",
                                    &e,
                                )
                                .into();
                                err.data.push(W::String(line.clone().into()));
                                err
                            });
                        if out.send(result).is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        let _ = out.send(Err(ioerr("tool_executor_read", &e)));
                        break;
                    }
                }
            }
        });
        std::thread::spawn(move || {
            let r = child
                .wait()
                .map_err(|e| ioerr("tool_executor_wait", &e))
                .and_then(|status| {
                    // stderr is a real pipe; preserve errors and drain after actual exit.
                    let stderr_result = stderr_thread.join().map_err(|_| {
                        fault(
                            "tool_executor_stderr",
                            "state_error",
                            "Native stderr reader panicked",
                        )
                    })?;
                    stderr_result?;
                    let bytes = tail.lock().expect("stderr tail");
                    let text = String::from_utf8_lossy(&bytes);
                    let stderr = text
                        .chars()
                        .rev()
                        .take(4096)
                        .collect::<Vec<_>>()
                        .into_iter()
                        .rev()
                        .collect();
                    Ok(ExitReceipt {
                        code: status.code(),
                        success: status.success(),
                        stderr,
                    })
                });
            exit_tx.send_replace(Some(r));
        });
        Ok(Self {
            input: Some(input),
            output,
            exit,
            handle,
        })
    }
    pub async fn write(&self, packet: &W, stop: &CancellationToken) -> R<()> {
        let (tx, rx) = oneshot::channel();
        let input = self.input.as_ref().ok_or_else(|| {
            fault(
                "tool_executor_write",
                "state_error",
                "Native stdin is closed",
            )
        })?;
        if stop.is_cancelled() {
            return Err(fault("tool_executor_write", "cancelled", "Send is closing"));
        }
        input.send((packet.to_json(), tx)).map_err(|_| {
            fault(
                "tool_executor_write",
                "state_error",
                "Native stdin writer stopped",
            )
        })?;
        tokio::select! {biased; _=stop.cancelled()=>Err(fault("tool_executor_write","cancelled","Send is closing")),r=rx=>r.map_err(|_|fault("tool_executor_write","state_error","Native stdin writer stopped"))?}
    }
    pub async fn read(&mut self, stop: &CancellationToken) -> R<W> {
        tokio::select! {biased; _=stop.cancelled()=>Err(fault("tool_executor_read","cancelled","Send is closing")),v=self.output.recv()=>v.ok_or_else(||fault("tool_executor_read","state_error","Native stdout reached EOF before expected reply"))?}
    }
    pub async fn wait_exit(&mut self) -> R<ExitReceipt> {
        loop {
            if let Some(r) = self.exit.borrow_and_update().clone() {
                return r;
            }
            self.exit.changed().await.map_err(|_| {
                fault(
                    "tool_executor_wait",
                    "state_error",
                    "Process waiter stopped without exit receipt",
                )
            })?;
        }
    }
    pub async fn shutdown(&mut self) -> R<ExitReceipt> {
        self.input.take();
        match tokio::time::timeout(Duration::from_secs(5), self.wait_exit()).await {
            Ok(r) => r,
            Err(_) => {
                #[cfg(windows)]
                {
                    // One termination on deadline, not a readiness/status loop.
                    if let Err(e) = self.handle.terminate() {
                        if let Some(r) = self.exit.borrow().clone() {
                            return r;
                        }
                        return Err(e);
                    }
                    self.wait_exit().await
                }
                #[cfg(not(windows))]
                {
                    Err(fault(
                        "tool_executor_close",
                        "timeout",
                        "Native process did not exit",
                    ))
                }
            }
        }
    }
}
impl Drop for NativeExecutorProcess {
    fn drop(&mut self) {
        self.input.take();
        #[cfg(windows)]
        if self.exit.borrow().is_none() {
            let _ = self.handle.terminate();
        }
    }
}
