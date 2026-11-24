//! Opt-in physical Native Session Tool Executor transport tests.
//! Isolated startup, catalog rejection, policy lease, grant and finish.
//! No external tool, terminal, computer or production runtime is invoked.
#![cfg(windows)]

use hh_chat_backend::dependencies::{
    json_wire::WireValue, native_session_tool_executor::NativeExecutorProcess,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio_util::sync::CancellationToken;

const DEADLINE: Duration = Duration::from_secs(20);

fn sha256(path: &Path) -> String {
    let mut reader = File::open(path).expect("open real Native executable");
    let mut hash = Sha256::new();
    let mut buffer = [0; 65536];
    loop {
        let n = reader
            .read(&mut buffer)
            .expect("read real Native executable");
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
    }
    format!("{:x}", hash.finalize())
}

struct NativeImage {
    path: PathBuf,
    hash: String,
}
impl NativeImage {
    fn open() -> Self {
        let path = std::path::absolute(
            std::env::var_os("HH_NATIVE_EXECUTABLE")
                .expect("set HH_NATIVE_EXECUTABLE to the installed multicall image"),
        )
        .expect("absolute Native executable path");
        assert!(
            path.is_file(),
            "not a Native executable: {}",
            path.display()
        );
        let hash = sha256(&path);
        eprintln!("native image={} pre_sha256={hash}", path.display());
        Self { path, hash }
    }

    fn assert_unchanged(&self) {
        let post = sha256(&self.path);
        eprintln!("native image={} post_sha256={post}", self.path.display());
        assert_eq!(post, self.hash);
    }
}

struct RuntimeFixture {
    root: PathBuf,
    workspace: PathBuf,
    runtime: PathBuf,
    conversation: String,
}
impl RuntimeFixture {
    fn new(image: &NativeImage) -> Self {
        let conversation = format!("hhk022{}", uuid::Uuid::new_v4().simple());
        let root = std::env::temp_dir().join(&conversation);
        fs::create_dir(&root).expect("create exclusive fixture root");
        let fixture = Self {
            workspace: root.join("workspace"),
            runtime: root.join("runtimev2.toml"),
            conversation,
            root,
        };
        fs::create_dir(&fixture.workspace).expect("create isolated workspace");
        // These are the minimum runtimev2 fields required by Native. All
        // executable roles explicitly refer to the same installed multicall
        // image, but no tool-worker/resident launch occurs in this test.
        let root = toml::Value::String(fixture.root.to_str().expect("Unicode fixture path").into());
        let executable =
            toml::Value::String(image.path.to_str().expect("Unicode Native path").into());
        // TOML root scalars must precede table headers; serializing an ordered
        // JSON object can put version under the last table.
        let config = format!(
            "version = 2\n[permissions]\nread_execute_roots = [{root}]\nnetwork_access = ['none']\n[runtime]\n\
             tool_runtime_executable = {{ path = {executable}, arguments = ['--', 'tool_runtime'] }}\n\
             terminal_runtime_executable = {{ path = {executable}, arguments = ['--', 'terminal_runtime_v2'] }}\n\
             native_terminal_launcher_executable = {{ path = {executable} }}\n"
        );
        let parsed: toml::Value = config.parse().expect("valid isolated TOML");
        assert_eq!(
            parsed.get("version").and_then(toml::Value::as_integer),
            Some(2)
        );
        fs::write(&fixture.runtime, &config).expect("write isolated runtime");
        eprintln!("isolated runtime TOML: {config}");
        fixture
    }

    fn init(&self) -> WireValue {
        json!({
            "version": 1,
            "operation": "init",
            "policy": {
                "workspace_path": self.workspace.to_str().unwrap(),
                "runtime_path": self.runtime.to_str().unwrap(),
                "network_access": "none",
                "host_loopback": false,
                "workspace_read_only": true,
                "write_paths": [],
                "filesystem_permissions": [],
                "tool_definitions": [],
                "tool_result_timeout_ms": 1000,
                "conversation_id": self.conversation
            }
        })
        .into()
    }
}
impl Drop for RuntimeFixture {
    fn drop(&mut self) {
        if let Err(error) = fs::remove_dir_all(&self.root) {
            eprintln!("fixture cleanup failed: {}: {error}", self.root.display());
            if !std::thread::panicking() {
                panic!("failed to clean isolated runtime fixture");
            }
        }
    }
}

fn value(frame: WireValue) -> Value {
    let text = frame.to_json();
    eprintln!("native frame: {text}");
    serde_json::from_str(&text).expect("Native JSONL frame")
}

#[tokio::test]
#[ignore = "physical Native executable; set HH_NATIVE_EXECUTABLE"]
async fn installed_native_rejects_non_init_and_exits_one() {
    let image = NativeImage::open();
    let mut process = NativeExecutorProcess::launch(&image.path, false)
        .expect("launch actual multicall Native executor");
    let stop = CancellationToken::new();

    let exchange = tokio::time::timeout(DEADLINE, async {
        process
            .write(
                &json!({"version": 1, "operation": "finish", "id": "tool.reply.1.0"}).into(),
                &stop,
            )
            .await?;
        process.read(&stop).await
    })
    .await;
    // The invalid first packet exits on its own. Wait for that exit before
    // closing stdin: this distinguishes Native exit 1 from a forced termination.
    let exited = tokio::time::timeout(DEADLINE, process.wait_exit()).await;
    let shutdown = tokio::time::timeout(DEADLINE, process.shutdown()).await;
    image.assert_unchanged();

    let actual = value(
        exchange
            .expect("startup response deadline")
            .expect("Native ready error"),
    );
    assert_eq!(
        actual,
        json!({
            "version": 1,
            "operation": "ready",
            "error": {
                "source": "session_tool_executor_v2",
                "operation": "init",
                "type": "validation_error",
                "message": "The first packet must initialize the native executor",
                "data": [],
                "causes": []
            }
        })
    );
    let exit = exited
        .expect("Native independent exit deadline")
        .expect("Native exit receipt");
    let shutdown = shutdown
        .expect("shutdown deadline")
        .expect("shutdown receipt");
    eprintln!("native invalid startup exit={exit:?}");
    assert_eq!(exit.code, Some(1));
    assert!(!exit.success);
    assert_eq!(shutdown, exit);
    let eof = tokio::time::timeout(DEADLINE, process.read(&stop))
        .await
        .expect("stdout EOF deadline")
        .expect_err("no second Native response");
    assert_eq!(eof.operation.as_str(), Some("tool_executor_read"));
    assert_eq!(
        eof.message.as_str(),
        Some("Native stdout reached EOF before expected reply")
    );
}

#[tokio::test]
#[ignore = "physical Native executable; set HH_NATIVE_EXECUTABLE"]
async fn installed_native_isolated_init_finish_eof_exit_zero() {
    let image = NativeImage::open();
    let fixture = RuntimeFixture::new(&image);
    let mut process = NativeExecutorProcess::launch(&image.path, false)
        .expect("launch actual multicall Native executor");
    let stop = CancellationToken::new();

    let exchange = tokio::time::timeout(DEADLINE, async {
        process.write(&fixture.init(), &stop).await?;
        let ready = process.read(&stop).await?;
        let ready_value = value(ready);
        if ready_value != json!({"version": 1, "operation": "ready", "error": null}) {
            return Ok((ready_value, None, None));
        }
        // A tool absent from the empty trusted catalog must fail before
        // starting any worker or accessing the workspace.
        process
            .write(
                &json!({
                    "version": 1, "operation": "execute", "id": "tool.reply.1.0",
                    "lane": "ordinary", "trusted_unsandboxed": false,
                    "call": {"id": "missing", "type": "function", "function": {
                        "name": "UnknownFixtureTool", "arguments": "{}"
                    }},
                    "turn_id": "1", "tool_index": "0"
                })
                .into(),
                &stop,
            )
            .await?;
        let rejected = value(process.read(&stop).await?);
        process
            .write(
                &json!({"version": 1, "operation": "finish", "id": "tool.reply.1.1"}).into(),
                &stop,
            )
            .await?;
        Ok::<_, hh_chat_backend::dependencies::error_contract::WireHhError>((
            ready_value,
            Some(rejected),
            Some(value(process.read(&stop).await?)),
        ))
    })
    .await;
    // shutdown closes stdin, waits for real child exit, and only terminates on
    // its own deadline. Native exit code zero rules out the forced exit code 1.
    let shutdown = tokio::time::timeout(DEADLINE, process.shutdown()).await;
    image.assert_unchanged();

    let (ready, rejected, finished) = exchange
        .expect("finish response deadline")
        .expect("Native finished reply");
    assert_eq!(
        ready,
        json!({"version": 1, "operation": "ready", "error": null})
    );
    assert_eq!(
        rejected.unwrap(),
        json!({
            "version": 1, "operation": "failed", "id": "tool.reply.1.0", "value": null,
            "error": {
                "source": "session_tool_executor_v2", "operation": "execute", "type": "validation_error",
                "message": "Tool is absent from the trusted execution catalog",
                "data": [{"tool": "UnknownFixtureTool"}], "causes": []
            }
        })
    );
    assert_eq!(
        finished.unwrap(),
        json!({
            "version": 1,
            "operation": "finished",
            "id": "tool.reply.1.1",
            "value": true,
            "error": null
        })
    );
    let exit = shutdown
        .expect("EOF shutdown deadline")
        .expect("Native exit receipt");
    eprintln!("native EOF exit={exit:?}");
    assert_eq!(exit.code, Some(0));
    assert!(exit.success);
    let eof = tokio::time::timeout(DEADLINE, process.read(&stop))
        .await
        .expect("stdout EOF deadline")
        .expect_err("no unexpected Native response");
    assert_eq!(eof.operation.as_str(), Some("tool_executor_read"));
    assert_eq!(
        eof.message.as_str(),
        Some("Native stdout reached EOF before expected reply")
    );
    assert_eq!(
        fs::read_dir(&fixture.workspace)
            .expect("isolated workspace")
            .count(),
        0,
        "init/finish must not produce workspace data"
    );
}

#[tokio::test]
#[ignore = "physical Native executor and file lock; set HH_NATIVE_EXECUTABLE"]
async fn installed_native_owner_lease_dispatch_grant_and_release() {
    use futures_util::future::BoxFuture;
    use hh_chat_backend::{
        backend::{
            presentation::SendIdentity,
            repository_permission_owner::{
                AccessChoice, RepositoryPermissionOwner, SendPermissionSelection,
            },
            repository_store::RepositoryStore,
            session_tool_executor::{
                ExecutorHooks, SessionToolExecutorOwner, TerminalGrant, ToolRoute,
            },
            tool_dispatch_policy::{ToolDispatchPolicyOwner, ToolPolicyOptions},
        },
        dependencies::{
            error_contract::WireHhError,
            native_file_lock::{NativeFileLock, is_file_lock_contention},
        },
    };
    use std::sync::Arc;
    struct NoInteractiveApproval;
    impl ExecutorHooks for NoInteractiveApproval {
        fn report(&self, error: WireHhError) {
            panic!("unexpected executor failure: {error:?}");
        }
        fn report_progress(
            &self,
            _: SendIdentity,
            _: ToolRoute,
            _: usize,
            _: Vec<WireValue>,
        ) -> BoxFuture<'_, Result<(), WireHhError>> {
            Box::pin(async { panic!("unexpected progress without a tool worker") })
        }
        fn approve_workspace(
            &self,
            _: SendIdentity,
            _: ToolRoute,
            _: String,
            _: Option<String>,
            _: CancellationToken,
        ) -> BoxFuture<'_, Result<Option<String>, WireHhError>> {
            Box::pin(async { panic!("unexpected interactive workspace approval") })
        }
        fn approve_terminal(
            &self,
            _: SendIdentity,
            _: ToolRoute,
            _: Vec<WireValue>,
            _: CancellationToken,
        ) -> BoxFuture<'_, Result<bool, WireHhError>> {
            Box::pin(async { panic!("unexpected terminal approval") })
        }
    }
    fn packet(index: u32, name: &str, call: &str) -> (ToolRoute, WireValue) {
        let route = ToolRoute {
            request_id: format!("tool.reply.1.{index}"),
            turn_id: "1".into(),
            tool_index: index.to_string(),
            tool_call_id: call.into(),
        };
        let packet = json!({
            "version": 1, "operation": "execute", "id": format!("tool.reply.1.{index}"),
            "lane": "ordinary", "turn_id": "1", "tool_index": index.to_string(),
            "call": {"id": call, "type": "function", "function": {"name": name, "arguments": "{}"}}
        })
        .into();
        (route, packet)
    }
    fn local_permission(reply: WireValue) -> Value {
        let reply = value(reply);
        assert_eq!(reply["operation"], "executed");
        assert!(reply["error"].is_null());
        let body: Value = serde_json::from_str(
            reply["value"]["result_message"]["content"]
                .as_str()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(body["results"][0]["ok"], true);
        body["results"][0]["value"].clone()
    }
    let image = NativeImage::open();
    let fixture = RuntimeFixture::new(&image);
    let mut config = fs::read_to_string(&fixture.runtime).unwrap();
    config.push_str("tool_definitions = { path = 'tools.json' }\ntool_result_timeout_ms = 1000\n");
    fs::write(&fixture.runtime, config).unwrap();
    fs::write(fixture.root.join("tools.json"), "[]").unwrap();
    let meta = fixture.root.join("meta");
    let perms = Arc::new(RepositoryPermissionOwner::new(true));
    let store = RepositoryStore::open(&meta, &image.path, perms.clone()).unwrap();
    let link = store
        .link(&fixture.conversation, &fixture.workspace, None)
        .await
        .unwrap();
    perms
        .save_send_permissions(
            &link,
            &image.path,
            &SendPermissionSelection {
                access: AccessChoice {
                    id: "none".into(),
                    network_access: "none".into(),
                },
                filesystem_mode: Some("workspace_ro_ask".into()),
                host_loopback: Some(false),
                read_only_folders: Some(vec![]),
            },
        )
        .await
        .unwrap();
    let committed = fs::read(&link.repository_file).unwrap();
    let policy = ToolDispatchPolicyOwner::new_with_workspace_root(
        ToolPolicyOptions {
            workspace_config_path: fixture.root.join("unused.toml"),
            runtime_config_path: fixture.runtime.clone(),
            native_executable: image.path.clone(),
            mcp: None,
            terminal_delta: None,
        },
        &meta,
        store.clone(),
        perms.clone(),
    )
    .unwrap();
    let executor = SessionToolExecutorOwner::new(
        policy.clone(),
        image.path.clone(),
        false,
        Arc::new(NoInteractiveApproval),
    )
    .unwrap();
    let id = SendIdentity::new(fixture.conversation.as_str(), "send-1").unwrap();
    let result = tokio::time::timeout(DEADLINE, async {
        let prepared = executor
            .prepare_send(id.clone(), link.model_directory.clone())
            .await
            .unwrap();
        assert_eq!(
            prepared.get("workspace_read_only"),
            Some(&WireValue::Bool(true))
        );
        let contention = NativeFileLock::open(&image.path, &link.repository_file)
            .await
            .err()
            .expect("actual competing native lock must fail");
        assert!(is_file_lock_contention(&contention), "{contention:?}");
        let (route, request) = packet(0, "UnknownFixtureTool", "missing");
        let first = executor
            .dispatch(id.clone(), route.clone(), request.clone())
            .await
            .unwrap();
        let rejected = value(first.clone());
        assert_eq!(rejected["operation"], "failed");
        assert_eq!(
            rejected["error"]["message"],
            "Tool is absent from the trusted execution catalog"
        );
        assert_eq!(
            executor.dispatch(id.clone(), route, request).await.unwrap(),
            first
        );
        let (route, changed) = packet(0, "AnotherUnknownTool", "missing");
        let error = executor
            .dispatch(id.clone(), route, changed)
            .await
            .unwrap_err();
        assert_eq!(
            error.message.as_str(),
            Some("Native request ID reused with different packet")
        );
        let (route, request) = packet(1, "SessionPermissions", "permissions-before");
        let before = local_permission(executor.dispatch(id.clone(), route, request).await.unwrap());
        assert_eq!(before["filesystem_access"], "read_only");
        // Real Native grant only changes an isolated in-memory policy; no
        // tool process is launched and no production path is granted.
        executor
            .grant_workspace(&id, fixture.workspace.to_str().unwrap().to_owned())
            .await
            .unwrap();
        let (route, request) = packet(2, "SessionPermissions", "permissions-after");
        let after = local_permission(executor.dispatch(id.clone(), route, request).await.unwrap());
        assert_eq!(after["filesystem_access"], "read_write");
        assert_eq!(
            after["additional_writable_directories"],
            json!([fixture.workspace])
        );
        let grant = TerminalGrant {
            turn_id: "1".into(), tool_index: "3".into(),
            tool_call_id: "approval-mismatch".into(), child_index: None,
            commands: vec![WireValue::String("fixture-not-executed".into())],
        };
        executor.grant_terminal(&id, grant.clone()).await.unwrap();
        let duplicate = executor.grant_terminal(&id, grant.clone()).await.unwrap_err();
        assert_eq!(duplicate.message.as_str(), Some("Terminal call was already approved"));
        // Deliberately mismatch the approved tool name; no Terminal execution.
        let (route, request) = packet(3, "UnknownFixtureTool", "approval-mismatch");
        let rejected = value(executor.dispatch(id.clone(), route, request).await.unwrap());
        assert_eq!(rejected, json!({
            "version": 1, "id": "tool.reply.1.3", "operation": "failed",
            "value": null, "events": [],
            "error": {"source": "chat_workspace", "operation": "grant_terminal",
                "type": "permission_denied", "message": "Approved terminal call identity or commands changed",
                "data": [{"callId": "approval-mismatch"}], "causes": []}
        }));
        let late = executor.grant_terminal(&id, grant).await.unwrap_err();
        assert_eq!(late.message.as_str(), Some("Approval arrived after this tool call was executed"));
        let finish: WireValue =
            json!({"version": 1, "operation": "finish", "id": "tool.reply.1.4"}).into();
        let receipt = value(executor.finish(id.clone(), finish.clone()).await.unwrap());
        assert_eq!(receipt["operation"], "finished");
        assert_eq!(receipt["value"], true);
        assert_eq!(
            value(executor.finish(id.clone(), finish).await.unwrap()),
            receipt
        );
    })
    .await;
    // Cleanup before reporting a deadline; release must await real process exit.
    executor.release_send(id.clone()).await.unwrap();
    executor.release_send(id).await.unwrap();
    executor.close().await.unwrap();
    policy.close().await.unwrap();
    assert_eq!(fs::read(&link.repository_file).unwrap(), committed);
    let released = NativeFileLock::open(&image.path, &link.repository_file)
        .await
        .expect("actual file lock reopened after release");
    released.close().await.unwrap();
    store.close().await.unwrap();
    perms.close_all().await.unwrap();
    image.assert_unchanged();
    result.expect("owner integration deadline");
    assert_eq!(fs::read_dir(&fixture.workspace).unwrap().count(), 0);
    eprintln!(
        "actual executor owner lease, grant ACK, dispatch replay, finish and native lock release: PASS"
    );
}
