//! Rust-owned lifetime of one externally executed JS plugin. The adapter
//! does not own catalog, resident maps, registration or control policy.
use crate::error::{HhError, HostResult, fault, system, unwrap_envelope};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use subtle::ConstantTimeEq;
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    process::{Child, Command},
    sync::{Mutex, mpsc, oneshot, watch},
    task::JoinHandle,
};
use uuid::Uuid;

const MAX_FRAME: usize = 16 * 1024 * 1024;
const MAX_PENDING: usize = 64;
fn issue(message: &str) -> HhError {
    fault("extension_process", message, vec![])
}

#[derive(Clone)]
pub struct ExecutionConfig {
    pub root: PathBuf,
    pub node: PathBuf,
    pub runtime_config: PathBuf,
    pub worker_script: PathBuf,
}
#[derive(Clone)]
pub struct PluginWorker {
    inner: Arc<LogicalWorker>,
    pub manifest: Value,
}
struct LogicalWorker {
    config: ExecutionConfig,
    manifest_path: PathBuf,
    ordering: String,
    electron: bool,
    restartable: bool,
    closed: AtomicBool,
    session: Mutex<WorkerSession>,
}
#[derive(Clone)]
struct WorkerSession {
    inner: Arc<WorkerInner>,
    manifest: Value,
}
struct WorkerInner {
    requests: mpsc::Sender<Call>,
    stop: watch::Sender<bool>,
    task: Mutex<Option<JoinHandle<HostResult<()>>>>,
}
struct Call {
    api: String,
    input: Value,
    reply: oneshot::Sender<HostResult<Value>>,
}

async fn frame(
    reader: &mut (impl AsyncBufRead + Unpin),
    buffer: &mut Vec<u8>,
) -> HostResult<Option<Value>> {
    // Persist partial bytes across cancellation; never accept a truncated
    // frame or allocate an unbounded read_until buffer.
    loop {
        let available = reader
            .fill_buf()
            .await
            .map_err(|e| system("extension_process_read", e, Value::Null))?;
        if available.is_empty() {
            return if buffer.is_empty() {
                Ok(None)
            } else {
                Err(issue("Truncated extension process frame"))
            };
        }
        let newline = available.iter().position(|byte| *byte == b'\n');
        let n = newline.map_or(available.len(), |i| i + 1);
        if buffer.len().saturating_add(n) > MAX_FRAME {
            return Err(issue("Oversized extension process frame"));
        }
        buffer.extend_from_slice(&available[..n]);
        reader.consume(n);
        if newline.is_some() {
            let parsed = serde_json::from_slice(buffer)
                .map_err(|_| issue("Invalid extension process frame"));
            buffer.clear();
            return parsed.map(Some);
        }
    }
}
async fn reap(child: &mut Child) -> HostResult<()> {
    if child
        .try_wait()
        .map_err(|e| system("extension_process_wait", e, Value::Null))?
        .is_none()
    {
        child
            .kill()
            .await
            .map_err(|e| system("extension_process_kill", e, Value::Null))?;
    }
    child
        .wait()
        .await
        .map_err(|e| system("extension_process_wait", e, Value::Null))?;
    Ok(())
}

impl WorkerSession {
    pub async fn start(
        config: &ExecutionConfig,
        manifest: &Path,
        ordering: &str,
        electron: bool,
    ) -> HostResult<Self> {
        if !manifest.is_absolute() || !matches!(ordering, "serial" | "parallel") {
            return Err(issue("Invalid extension execution configuration"));
        }
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(|e| system("extension_process_bind", e, Value::Null))?;
        let port = listener
            .local_addr()
            .map_err(|e| system("extension_process_bind", e, Value::Null))?
            .port();
        let grant = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let executable = if electron {
            config
                .root
                .join("host/desktop/node_modules/electron/dist/electron.exe")
        } else {
            config.node.clone()
        };
        let mut command = Command::new(executable);
        command
            .arg(&config.worker_script)
            .arg(manifest)
            .arg(ordering)
            .arg(port.to_string())
            .current_dir(&config.root)
            .env("HH_PLUGIN_EXECUTION_GRANT", &grant)
            .env("HH_RUNTIME_CONFIG_PATH", &config.runtime_config)
            .env_remove("HH_HOST_RUNTIME_TOKEN")
            .env_remove("HH_HOST_RUNTIME_WEB_TOKEN")
            .env_remove("HH_HOST_RUNTIME_URL")
            .env_remove("HH_CHAT_EXTENSION_HOST_TOKEN")
            .env_remove("HH_ROOT_API_TOKEN")
            .env_remove("HH_CHAT_HOST_GRANT")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .kill_on_drop(true);
        if electron {
            command.env_remove("ELECTRON_RUN_AS_NODE");
        } else {
            command.env("ELECTRON_RUN_AS_NODE", "1");
        }
        #[cfg(windows)]
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW for managed workers
        let mut child = command
            .spawn()
            .map_err(|e| system("extension_process_spawn", e, json!({"manifest":manifest})))?;
        let startup = async {
            let (socket, _) = tokio::select! {
                incoming = listener.accept() => incoming.map_err(|e|system("extension_process_accept",e,Value::Null))?,
                status = child.wait() => return Err(issue(&format!("Extension process exited before ready ({status:?})"))),
            };
            drop(listener);
            let (read, write) = socket.into_split();
            let mut reader = BufReader::new(read);
            let mut buffer = Vec::new();
            let packet = tokio::select! {
                p = frame(&mut reader,&mut buffer) => p?.ok_or_else(||issue("Extension process disconnected before ready"))?,
                status = child.wait() => return Err(issue(&format!("Extension process exited before ready ({status:?})"))),
            };
            let authenticated = packet
                .get("grant")
                .and_then(Value::as_str)
                .is_some_and(|value| {
                    value.len() == grant.len()
                        && bool::from(value.as_bytes().ct_eq(grant.as_bytes()))
                });
            if packet.get("type").and_then(Value::as_str) != Some("ready") || !authenticated {
                return Err(issue("Invalid extension process ready proof"));
            }
            let manifest = unwrap_envelope(
                packet.get("result").cloned().unwrap_or(Value::Null),
                "extension_process_ready",
            )?;
            Ok((reader, write, manifest))
        };
        let started = tokio::time::timeout(Duration::from_secs(30), startup)
            .await
            .unwrap_or_else(|_| Err(issue("Extension process startup timed out")));
        let (mut reader, mut write, manifest) = match started {
            Ok(value) => value,
            Err(error) => {
                let _ = reap(&mut child).await;
                return Err(error);
            }
        };
        let (requests, mut queue) = mpsc::channel::<Call>(MAX_PENDING);
        let (stop, mut stopped) = watch::channel(false);
        let task = tokio::spawn(async move {
            let mut pending: HashMap<String, oneshot::Sender<HostResult<Value>>> = HashMap::new();
            let mut buffer = Vec::new();
            let outcome: HostResult<()> = loop {
                tokio::select! {
                    biased;
                    _ = stopped.changed() => break Ok(()),
                    packet = frame(&mut reader,&mut buffer) => {
                        let packet = match packet {Ok(Some(p))=>p, Ok(None)=>break Err(issue("Extension process disconnected")),Err(e)=>break Err(e)};
                        if packet.get("type").and_then(Value::as_str)!=Some("reply") {break Err(issue("Invalid extension process reply"));}
                        let Some(id)=packet.get("id").and_then(Value::as_str) else {break Err(issue("Missing extension reply identity"));};
                        let Some(reply)=pending.remove(id) else {break Err(issue("Unknown extension reply identity"));};
                        let result = unwrap_envelope(packet.get("result").cloned().unwrap_or(Value::Null),"extension_process_reply");
                        let _=reply.send(result);
                    }
                    status = child.wait() => break Err(issue(&format!("Extension process exited ({status:?})"))),
                    call = queue.recv(), if pending.len()<MAX_PENDING => {
                        let Some(call)=call else {break Ok(());};
                        let id=Uuid::new_v4().to_string();
                        let mut bytes=serde_json::to_vec(&json!({"type":"invoke","id":id,"api":call.api,"input":call.input})).expect("JSON value serialization");
                        bytes.push(b'\n');
                        if bytes.len()>MAX_FRAME {let _=call.reply.send(Err(issue("Oversized extension request")));continue;}
                        pending.insert(id,call.reply);
                        let sent=tokio::select! {
                            _=stopped.changed()=>break Ok(()),
                            sent=write.write_all(&bytes)=>sent,
                        };
                        if let Err(e)=sent {break Err(system("extension_process_write",e,Value::Null));}
                    }
                }
            };
            let error = outcome
                .clone()
                .err()
                .unwrap_or_else(|| issue("Extension process buffer is closed"));
            // Publish the terminal state before waking any failed caller, so
            // its next explicit invocation cannot enter this dead session.
            queue.close();
            for (_, reply) in pending {
                let _ = reply.send(Err(error.clone()));
            }
            while let Ok(call) = queue.try_recv() {
                let _ = call.reply.send(Err(error.clone()));
            }
            drop(write);
            drop(reader);
            // A disconnect is an explicit terminal result. Never resend a
            // mutation with an unknown outcome to a newly spawned process.
            // Invocation/transport failures have already been delivered to
            // their callers. Close proves physical reap, and must not replay
            // an old invocation error as a new cleanup failure.
            reap(&mut child).await
        });
        Ok(Self {
            inner: Arc::new(WorkerInner {
                requests,
                stop,
                task: Mutex::new(Some(task)),
            }),
            manifest,
        })
    }
    pub fn is_closed(&self) -> bool {
        self.inner.requests.is_closed()
    }
    pub async fn invoke(&self, api: &str, input: Value) -> HostResult<Value> {
        if !input.is_object() {
            return Err(issue("Plugin API input must be an object"));
        }
        let (reply, receive) = oneshot::channel();
        self.inner
            .requests
            .send(Call {
                api: api.into(),
                input,
                reply,
            })
            .await
            .map_err(|_| issue("Extension process buffer is closed"))?;
        receive
            .await
            .map_err(|_| issue("Extension process disconnected"))?
    }
    pub async fn close(&self) -> HostResult<()> {
        let _ = self.inner.stop.send(true);
        let mut task = self.inner.task.lock().await;
        if let Some(task) = task.take() {
            task.await
                .map_err(|e| issue(&format!("Extension process task failed: {e}")))??;
        }
        Ok(())
    }
}

impl PluginWorker {
    pub async fn start(
        config: &ExecutionConfig,
        manifest: &Path,
        ordering: &str,
        electron: bool,
    ) -> HostResult<Self> {
        Self::start_with_policy(config, manifest, ordering, electron, false).await
    }
    pub async fn start_with_policy(
        config: &ExecutionConfig,
        manifest: &Path,
        ordering: &str,
        electron: bool,
        restartable: bool,
    ) -> HostResult<Self> {
        let session = WorkerSession::start(config, manifest, ordering, electron).await?;
        let description = session.manifest.clone();
        Ok(Self {
            manifest: description,
            inner: Arc::new(LogicalWorker {
                config: config.clone(),
                manifest_path: manifest.to_owned(),
                ordering: ordering.into(),
                electron,
                restartable,
                closed: AtomicBool::new(false),
                session: Mutex::new(session),
            }),
        })
    }
    pub fn is_closed(&self) -> bool {
        self.inner.closed.load(Ordering::Acquire)
    }
    pub async fn invoke(&self, api: &str, input: Value) -> HostResult<Value> {
        if self.is_closed() {
            return Err(issue("Extension process buffer is closed"));
        }
        let session = {
            let mut current = self.inner.session.lock().await;
            if self.is_closed() {
                return Err(issue("Extension process buffer is closed"));
            }
            if current.is_closed() && self.inner.restartable {
                // Explicit *next* call may start a fresh worker. The lost
                // request is never retried and the prior manifest must match.
                current.close().await?;
                let next = WorkerSession::start(
                    &self.inner.config,
                    &self.inner.manifest_path,
                    &self.inner.ordering,
                    self.inner.electron,
                )
                .await?;
                if next.manifest != self.manifest {
                    next.close().await?;
                    return Err(issue(
                        "Extension manifest changed outside staged replacement",
                    ));
                }
                if self.is_closed() {
                    next.close().await?;
                    return Err(issue("Extension process buffer is closed"));
                }
                *current = next;
            }
            current.clone()
        };
        session.invoke(api, input).await
    }
    pub async fn close(&self) -> HostResult<()> {
        self.inner.closed.store(true, Ordering::Release);
        self.inner.session.lock().await.close().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn lost_process_invocation_is_not_replayed_and_next_call_can_restart() {
        let root = std::env::temp_dir().join(format!("hh-execution-{}", Uuid::new_v4()));
        std::fs::create_dir_all(root.join("dist")).unwrap();
        let package = Path::new(env!("CARGO_MANIFEST_DIR"));
        let manifest = root.join("plugin.json");
        std::fs::copy(
            package.join("../../plugins/chat-workspace/plugin.json"),
            &manifest,
        )
        .unwrap();
        std::fs::write(
            root.join("dist/plugin.mjs"),
            r#"
import { appendFileSync } from 'node:fs';
export const plugin = { invoke({api}) {
  if (api === 3) { appendFileSync('mutation.log', 'called\n'); process.exit(23); }
  if (api === 1) return [process.pid];
  return {};
} };
"#,
        )
        .unwrap();
        let config = ExecutionConfig {
            root: root.clone(),
            node: PathBuf::from("node"),
            runtime_config: root.join("runtime.toml"),
            worker_script: package.join("runtime/execution_worker.mjs"),
        };
        let worker = PluginWorker::start_with_policy(&config, &manifest, "serial", false, true)
            .await
            .unwrap();
        let before = worker.invoke("get_error", json!({})).await.unwrap();
        assert!(worker.invoke("uninstall", json!({})).await.is_err());
        let after = worker.invoke("get_error", json!({})).await.unwrap();
        assert_ne!(
            before, after,
            "the next explicit call must use a fresh process"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("mutation.log")).unwrap(),
            "called\n"
        );
        worker.close().await.unwrap();
        assert!(worker.invoke("get_error", json!({})).await.is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
}
