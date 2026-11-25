//! Real standalone Rust Chat and Root executables + installed Native.
//! No production databases, external provider requests or fake Root/Native peers.
#![cfg(windows)]
use bytes::Bytes;
use hh_chat_backend::backend::root_endpoint_client::RootEndpointClient;
use http_body_util::{BodyExt, Full};
use hyper::{Method, Request, Response, body::Incoming, client::conn::http1, header};
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    ffi::c_void,
    fs::{self, File},
    io::{self, BufRead, BufReader, Read},
    os::windows::{io::AsRawHandle, process::CommandExt},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::mpsc,
    thread,
    time::Duration,
};
use tokio::{net::TcpStream, task::JoinHandle};
use tokio_util::sync::CancellationToken;
use url::Url;
const DEADLINE: Duration = Duration::from_secs(40);
const CID: &str = "fixture-chat-endpoint";
const VIEW: &str = "fixture-view";
const INDEX: &[u8] = b"<!doctype html><title>Isolated Chat fixture</title>";
#[link(name = "kernel32")]
unsafe extern "system" {
    fn WaitForSingleObject(handle: *mut c_void, timeout: u32) -> u32;
}
fn sha(path: &Path) -> String {
    let mut file = File::open(path).unwrap();
    let mut hash = Sha256::new();
    let mut buf = [0; 65536];
    loop {
        let n = file.read(&mut buf).unwrap();
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    format!("{:x}", hash.finalize())
}
struct Pin {
    path: PathBuf,
    before: String,
}
impl Pin {
    fn new(path: PathBuf, label: &str) -> Self {
        let path = path.canonicalize().expect("existing artifact");
        let before = sha(&path);
        eprintln!("{label}: {} SHA256 before={before}", path.display());
        Self { path, before }
    }
    fn env(name: &str) -> Self {
        Self::new(
            PathBuf::from(std::env::var_os(name).unwrap_or_else(|| panic!("set {name}"))),
            name,
        )
    }
    fn chat_binary() -> Self {
        let path = std::env::var_os("HH_CHAT_EXECUTABLE")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(env!("CARGO_BIN_EXE_hh-chat-backend")));
        Self::new(path, "Rust Chat binary")
    }
    fn verify(&self) {
        let after = sha(&self.path);
        eprintln!("{} SHA256 after={after}", self.path.display());
        assert_eq!(self.before, after);
    }
}
impl Drop for Pin {
    fn drop(&mut self) {
        if thread::panicking() {
            eprintln!(
                "{} SHA256 after failure={}",
                self.path.display(),
                std::panic::catch_unwind(|| sha(&self.path))
                    .unwrap_or_else(|_| "UNAVAILABLE".into())
            );
        }
    }
}
struct Fixture(PathBuf);
impl Fixture {
    fn new(native: &Path) -> Self {
        let base = std::env::temp_dir().join(format!("hh-chat-endpoint-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&base).unwrap();
        let fixture = Self(base);
        for path in [
            "app/configs",
            "root-app/configs",
            "cwd",
            "app/plugins/chat-workspace/dist/desktop",
            "metadata",
            "repo",
            "root-db",
            "home",
            "appdata",
            "localappdata",
            "tmp",
        ] {
            fs::create_dir_all(fixture.0.join(path)).unwrap();
        }
        let cfg = fixture.0.join("app/configs");
        let metadata = fixture.0.join("metadata");
        let repo = fixture.0.join("repo");
        // JSON quoted UTF-8 paths use TOML-compatible backslash escapes.
        let toml_path = |p: &Path| serde_json::to_string(&p.to_string_lossy()).unwrap();
        fs::write(cfg.join("chat-workspace.toml"),format!("[storage]\nworkspace_db_directory={}\n[startup]\ninitial_repository_path={}\ninitial_conversation_id='{CID}'\n",toml_path(&metadata),toml_path(&repo))).unwrap();
        let root_db = fixture.0.join("root-db");
        fs::write(
            fixture.0.join("root-app/configs/backend.toml"),
            format!(
                "[storage]\nconversation_root={}\ncatalog_db={}\n",
                toml_path(&root_db),
                toml_path(&root_db.join("catalog.sqlite"))
            ),
        )
        .unwrap();
        fs::write(cfg.join("runtimev2.toml"),format!("version=2\n[runtime]\ntool_result_timeout_ms=15000\n[runtime.tool_runtime_executable]\npath={}\n[runtime.session_runtime_executable]\npath={}\n[runtime.tool_definitions]\npath='tools.json'\n[permissions]\nnetwork_access=['none']\n",toml_path(native),toml_path(native))).unwrap();
        fs::write(cfg.join("tools.json"), "[]").unwrap();
        fs::write(
            cfg.join("providers.toml"),
            "[[provider]]\nid='fixture-provider'\ntransport='http_sse'\n",
        )
        .unwrap();
        // This is merely a required catalog string, never an actual credential.
        fs::write(cfg.join("settings.toml"),"active_model='fixture-model'\n[[model]]\nmodel_id='fixture-model'\nname='Fixture Model'\nprovider_id='fixture-provider'\nprotocol_id='fixture-protocol'\ncredential_id='unused-fixture-reference'\nactive_endpoint='https://example.invalid'\ncontext_limit=10000\ncompact_threshold=8000\ncompaction_prompt_path='prompt.txt'\nreasoning_efforts=['low']\nreasoning_effort='low'\n").unwrap();
        fs::write(cfg.join("prompt.txt"), "Fixture only; no Send.").unwrap();
        fs::write(cfg.join("model_protocol.json"),r#"{"protocols":{"fixture-protocol":{"transport_provider":"openai","request":{"endpoint":"/v1/chat/completions"}}}}"#).unwrap();
        fs::write(fixture.0.join("repo/hello.txt"), "isolated file\n").unwrap();
        fs::write(
            fixture
                .0
                .join("app/plugins/chat-workspace/dist/desktop/index.html"),
            INDEX,
        )
        .unwrap();
        fs::write(fixture.0.join("root-db/runtime.toml"), "").unwrap();
        fs::write(fixture.0.join("root-db/protocol.json"), "{}").unwrap();
        fixture
    }
    fn command(&self, executable: &Path) -> Command {
        let mut cmd = Command::new(executable);
        cmd.current_dir(self.0.join("cwd")).env_clear();
        for name in ["SYSTEMROOT", "WINDIR", "PATH"] {
            if let Some(value) = std::env::var_os(name) {
                cmd.env(name, value);
            }
        }
        for (name, path) in [
            ("HOME", "home"),
            ("USERPROFILE", "home"),
            ("APPDATA", "appdata"),
            ("LOCALAPPDATA", "localappdata"),
            ("TEMP", "tmp"),
            ("TMP", "tmp"),
        ] {
            cmd.env(name, self.0.join(path));
        }
        cmd.creation_flags(0x08000000)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        cmd
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn start_root(fixture: &Fixture, executable: &Path, composed: bool) -> (Process, String, String) {
    let token = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let root_db = fixture.0.join("root-db");
    let cfg = fixture.0.join("root-app/configs");
    let mut command = fixture.command(executable);
    command
        .args(["--host", "127.0.0.1", "--port", "0", "--supervised", "true"])
        .arg("--database-root")
        .arg(&root_db)
        .arg("--catalog-db")
        .arg(root_db.join("catalog.sqlite"))
        .env("HH_ROOT_API_TOKEN", &token);
    if composed {
        command
            .arg("--installation")
            .arg(fixture.0.join("root-app"))
            .arg("--runtime-config")
            .arg(cfg.join("runtimev2.toml"))
            .arg("--protocol-registry")
            .arg(cfg.join("model_protocol.json"));
    }
    let (root, ready) = Process::start(command, "Rust Root", "root_control_ready");
    let origin = ready["url"]
        .as_str()
        .expect("actual Root listener URL")
        .to_owned();
    let parsed = Url::parse(&origin).unwrap();
    assert_eq!(parsed.scheme(), "http");
    assert_eq!(parsed.host_str(), Some("127.0.0.1"));
    assert!(parsed.port().is_some_and(|p| p != 0));
    (root, origin, token)
}
fn node() -> PathBuf {
    if let Some(path) = std::env::var_os("HH_ROOT_NODE") {
        return PathBuf::from(path).canonicalize().unwrap();
    }
    let output = Command::new("where.exe").arg("node.exe").output().unwrap();
    assert!(
        output.status.success(),
        "Node required for existing Root artifact"
    );
    PathBuf::from(
        String::from_utf8(output.stdout)
            .unwrap()
            .lines()
            .next()
            .unwrap()
            .trim(),
    )
    .canonicalize()
    .unwrap()
}
struct Process {
    name: &'static str,
    child: Child,
    reader: Option<thread::JoinHandle<io::Result<Vec<u8>>>>,
    exited: bool,
}
impl Process {
    fn start(mut command: Command, name: &'static str, ready_type: &str) -> (Self, Value) {
        let child = command
            .spawn()
            .unwrap_or_else(|e| panic!("{name} launch: {e}"));
        let mut process = Self {
            name,
            child,
            reader: None,
            exited: false,
        };
        let mut stdout = BufReader::new(process.child.stdout.take().unwrap());
        let (tx, rx) = mpsc::sync_channel(1);
        let root_ready = ready_type == "root_control_ready";
        process.reader = Some(thread::spawn(move || {
            let mut line = String::new();
            let prelude = if root_ready {
                stdout.read_line(&mut line).and_then(|n| {
                    if n == 0 || !line.starts_with("G4 Root listener at ") {
                        Err(io::Error::other("missing Rust Root listener prelude"))
                    } else {
                        line.clear();
                        Ok(())
                    }
                })
            } else {
                Ok(())
            };
            let frame = prelude
                .and_then(|()| stdout.read_line(&mut line))
                .and_then(|n| {
                    if n == 0 {
                        Err(io::Error::new(
                            io::ErrorKind::UnexpectedEof,
                            "process exited before ready",
                        ))
                    } else {
                        serde_json::from_str::<Value>(&line).map_err(io::Error::other)
                    }
                });
            let _ = tx.send(frame);
            let mut tail = vec![];
            stdout.read_to_end(&mut tail).map(|_| tail)
        }));
        let frame = rx
            .recv_timeout(DEADLINE)
            .unwrap_or_else(|e| panic!("{name} readiness: {e}"))
            .unwrap();
        assert_eq!(frame["type"], ready_type);
        eprintln!("{name} actual readiness pid={}", process.child.id());
        (process, frame)
    }
    fn close(&mut self) {
        drop(self.child.stdin.take().expect("owned child stdin"));
        let wait = unsafe {
            WaitForSingleObject(
                self.child.as_raw_handle().cast(),
                DEADLINE.as_millis() as u32,
            )
        };
        assert_eq!(
            wait, 0,
            "{} failed to exit after stdin EOF: {wait:#x}",
            self.name
        );
        let status = self.child.wait().unwrap();
        self.exited = true;
        let tail = self.reader.take().unwrap().join().unwrap().unwrap();
        assert!(tail.is_empty(), "{} unexpected stdout: {tail:?}", self.name);
        eprintln!("{} stdin EOF exit={status}", self.name);
        assert_eq!(status.code(), Some(0));
    }
}
impl Drop for Process {
    fn drop(&mut self) {
        if !self.exited {
            // First request owned graceful shutdown (including Native children).
            drop(self.child.stdin.take());
            let wait = unsafe { WaitForSingleObject(self.child.as_raw_handle().cast(), 5000) };
            if wait != 0 {
                let _ = self.child.kill();
            }
            let _ = self.child.wait();
        }
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
    }
}
struct Http {
    response: Response<Incoming>,
    driver: JoinHandle<Result<(), hyper::Error>>,
}
impl Drop for Http {
    fn drop(&mut self) {
        self.driver.abort();
    }
}
impl Http {
    async fn open(
        origin: &Url,
        method: Method,
        path: &str,
        mime: Option<&str>,
        body: Bytes,
    ) -> Self {
        let address = origin.socket_addrs(|| None).unwrap()[0];
        let socket = TcpStream::connect(address).await.unwrap();
        let (mut sender, connection) = http1::handshake(TokioIo::new(socket)).await.unwrap();
        let driver = tokio::spawn(connection);
        let mut req = Request::builder()
            .method(method)
            .uri(path)
            .header(header::HOST, address.to_string());
        if let Some(mime) = mime {
            req = req.header(header::CONTENT_TYPE, mime);
        }
        let response = sender
            .send_request(req.body(Full::new(body)).unwrap())
            .await
            .unwrap();
        Self { response, driver }
    }
    async fn bytes(&mut self) -> Bytes {
        self.response.body_mut().collect().await.unwrap().to_bytes()
    }
    async fn packet(&mut self) -> Value {
        let status = self.response.status();
        let bytes = self.bytes().await;
        let result: Value = serde_json::from_slice(&bytes)
            .unwrap_or_else(|e| panic!("HTTP {status}: {e}: {bytes:?}"));
        assert_eq!(status.as_u16(), 200, "{result}");
        assert_eq!(result["error"], Value::Null, "{result}");
        result["value"].clone()
    }
}
async fn rpc(origin: &Url, request: Value) -> Value {
    Http::open(
        origin,
        Method::POST,
        "/v1/chat/requests",
        Some("application/json"),
        Bytes::from(json!({"request":request}).to_string()),
    )
    .await
    .packet()
    .await
}
async fn next_frame(sse: &mut Http, pending: &mut Vec<u8>) -> Vec<u8> {
    loop {
        if let Some(end) = pending.windows(2).position(|b| b == b"\n\n") {
            return pending.drain(..end + 2).collect();
        }
        let frame = sse
            .response
            .body_mut()
            .frame()
            .await
            .expect("SSE closed before expected event")
            .unwrap();
        if let Ok(data) = frame.into_data() {
            pending.extend_from_slice(&data);
        }
        assert!(
            pending.len() <= 1024 * 1024,
            "unexpected SSE fixture frame size"
        );
    }
}
#[tokio::test(flavor = "multi_thread")]
#[ignore = "actual standalone Rust Chat + composed Rust Root + Native; set HH_ROOT_EXECUTABLE, HH_NATIVE_EXECUTABLE, distinct HH_CHAT_SEND_PROTOCOL_FIXTURE and HH_ROOT_SEND_PROTOCOL_FIXTURE"]
async fn installed_chat_endpoint_smoke() {
    let root_binary = Pin::env("HH_ROOT_EXECUTABLE");
    let native = Pin::env("HH_NATIVE_EXECUTABLE");
    let chat_binary = Pin::chat_binary();
    let fixture = Fixture::new(&native.path);
    let registry = Pin::env("HH_CHAT_SEND_PROTOCOL_FIXTURE");
    let root_registry = Pin::env("HH_ROOT_SEND_PROTOCOL_FIXTURE");
    assert_ne!(registry.path, root_registry.path, "each owner supplies its registry");
    // Opening a view now uses the actual normalized history stream. The
    // catalog-only Root intentionally does not own that endpoint. Install
    // the same isolated protocol/runtimes as the Send fixtures, with an
    // unused loopback endpoint and no credential creation or provider call.
    prepare_send_config(&fixture, &native.path, "http://127.0.0.1:1",
        "unused-fixture-reference", &registry.path, &root_registry.path, false);
    let (mut root, root_origin, token) = start_root(&fixture, &root_binary.path, true);
    let token = token.as_str();
    let root_client = RootEndpointClient::new(&root_origin, Some(token)).unwrap();
    let cancel = CancellationToken::new();
    let mut chat_cmd = fixture.command(&chat_binary.path);
    chat_cmd
        .args(["--root-url", &root_origin])
        .env("HH_ROOT_API_TOKEN", token)
        .env("HH_CHAT_APP_ROOT", fixture.0.join("app"))
        .env("HH_CHAT_WORKSPACE_ROOT", fixture.0.join("metadata"))
        .env("HH_CHAT_INITIAL_REPOSITORY", fixture.0.join("repo"))
        .env("HH_CHAT_INITIAL_CONVERSATION_ID", CID)
        .env("HH_CHAT_NATIVE_EXECUTABLE", &native.path)
        .env("HH_CHAT_HTTP_PORT", "0");
    let (mut chat, ready) = Process::start(chat_cmd, "Rust Chat", "chat_control_ready");
    let origin = Url::parse(ready["url"].as_str().unwrap()).unwrap();
    assert_eq!(origin.scheme(), "http");
    assert_eq!(origin.host_str(), Some("127.0.0.1"));
    assert_eq!(origin.path(), "/v1/models");
    tokio::time::timeout(DEADLINE, async {
        assert_eq!(
            root_client.list_conversations(&cancel).await.unwrap(),
            json!([])
        );
        let mut index =
            Http::open(&origin, Method::GET, "/chat/index.html", None, Bytes::new()).await;
        assert_eq!(index.response.status().as_u16(), 200);
        assert_eq!(index.bytes().await, Bytes::from_static(INDEX));
        let mut sse = Http::open(&origin, Method::GET, "/chat/events", None, Bytes::new()).await;
        assert_eq!(sse.response.status().as_u16(), 200);
        assert!(
            sse.response.headers()[header::CONTENT_TYPE]
                .to_str()
                .unwrap()
                .starts_with("text/event-stream")
        );
        let mut pending = vec![];
        assert_eq!(next_frame(&mut sse, &mut pending).await, b": connected\n\n");
        let bootstrap = rpc(&origin, json!({"method":"bootstrap"})).await;
        assert_eq!(bootstrap["selectedId"], "", "{bootstrap}");
        assert_eq!(bootstrap["conversations"], json!([]));
        assert_eq!(root_client.list_conversations(&cancel).await.unwrap(), json!([]));
        assert_eq!(bootstrap["repositoryPaths"].as_array().unwrap().len(),1);
        let create=json!({"method":"create","repositoryPath":fixture.0.join("repo"),"intentId":"fixture-smoke-create"});
        let created=rpc(&origin,create.clone()).await;
        assert_eq!(rpc(&origin,create).await,created,"same intent must not create twice");
        let cid=created["id"].as_str().unwrap();
        assert_eq!(bootstrap["activeModelId"], "fixture-model");
        assert_eq!(bootstrap["models"][0]["model_id"], "fixture-model");
        assert_eq!(bootstrap["activeSends"], json!([]));
        // The renderer recovers preferences after SSE connects. Exercise the
        // browser-facing route, not just the privileged Host RPC.
        let preferences = Http::open(
            &origin,
            Method::POST,
            "/chat/api",
            Some("application/json"),
            Bytes::from_static(br#"{"request":{"method":"get_ui_preferences"}}"#),
        )
        .await
        .packet()
        .await;
        assert_eq!(preferences, bootstrap["uiPreferences"]);
        assert_eq!(
            root_client.list_conversations(&cancel).await.unwrap(),
            json!([{"id":cid,"title":"Cuộc trò chuyện mới"}])
        );
        assert_eq!(
            root_client
                .read_history(json!({"conversationId":cid}), &cancel)
                .await
                .unwrap(),
            json!({"events":[],"fragments":[]})
        );
        let _selection = rpc(
            &origin,
            json!({"method":"open","conversationId":cid,"viewId":VIEW}),
        )
        .await;
        // A real Chat view open emits the actual render event. No fixture
        // injects it; the source conversation-view owner reads Root history.
        loop {
            let frame = next_frame(&mut sse, &mut pending).await;
            if let Some(data) = frame
                .strip_prefix(b"data: ")
                .and_then(|f| f.strip_suffix(b"\n\n"))
            {
                let event: Value = serde_json::from_slice(data).unwrap();
                if event["type"] == "render"
                    && event["conversationId"] == cid
                    && event["viewId"] == VIEW
                {
                    break;
                }
            }
        }
        let sync = rpc(
            &origin,
            json!({"method":"resync","conversationId":cid,"viewId":VIEW}),
        )
        .await;
        assert_eq!(sync["conversationId"], cid);
        assert_eq!(sync["viewId"], VIEW);
        assert_eq!(sync["rows"], json!([]));
        assert_eq!(
            rpc(
                &origin,
                json!({"method":"release_view","conversationId":cid,"viewId":VIEW})
            )
            .await,
            Value::Bool(true)
        );
        let mcp = rpc(&origin, json!({"method":"mcp_list"})).await;
        assert_eq!(mcp["servers"], json!([]), "{mcp}");
        let mut fonts = Http::open(&origin, Method::GET, "/chat/fonts", None, Bytes::new()).await;
        assert_eq!(fonts.packet().await, json!([]));
        let bytes = Bytes::from_static(b"wOF2fixture");
        let expected_id = format!("{:x}", Sha256::digest(&bytes));
        let font = Http::open(
            &origin,
            Method::POST,
            "/chat/font-upload?name=Fixture.woff2",
            Some("application/octet-stream"),
            bytes.clone(),
        )
        .await
        .packet()
        .await;
        assert_eq!(font["id"], expected_id);
        let asset = format!("/chat/font/{expected_id}");
        let mut downloaded = Http::open(&origin, Method::GET, &asset, None, Bytes::new()).await;
        assert_eq!(downloaded.response.status().as_u16(), 200);
        assert_eq!(
            downloaded.response.headers()[header::CONTENT_TYPE],
            "font/woff2"
        );
        assert_eq!(downloaded.bytes().await, bytes);
        assert_eq!(
            Http::open(&origin, Method::DELETE, &asset, None, Bytes::new())
                .await
                .packet()
                .await,
            json!([])
        );
        // Keep the real SSE open until Chat stdin EOF; test server closes it.
        chat.close();
        let body = sse.response.body_mut();
        while let Some(frame) = body.frame().await {
            if frame.is_err() {
                break;
            }
        }
        assert!(fixture.0.join("metadata/workspace.sqlite").is_file());
        assert!(fixture.0.join("root-db/catalog.sqlite").is_file());
        assert_eq!(
            root_client
                .read_history(json!({"conversationId":cid}), &cancel)
                .await
                .unwrap(),
            json!({"events":[],"fragments":[]})
        );
    })
    .await
    .expect("standalone Chat HTTP/SSE failure deadline");
    root.close();
    root_binary.verify();
    native.verify();
    chat_binary.verify();
    registry.verify();
    root_registry.verify();
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "actual standalone Rust Chat with stopped Root and Native; set HH_ROOT_EXECUTABLE and HH_NATIVE_EXECUTABLE"]
async fn installed_chat_root_unavailable() {
    let root_binary = Pin::env("HH_ROOT_EXECUTABLE");
    let native = Pin::env("HH_NATIVE_EXECUTABLE");
    let chat_binary = Pin::chat_binary();
    let fixture = Fixture::new(&native.path);
    let (mut root, root_origin, token) = start_root(&fixture, &root_binary.path, false);
    root.close();
    let mut chat_cmd = fixture.command(&chat_binary.path);
    chat_cmd
        .args(["--root-url", &root_origin])
        .env("HH_ROOT_API_TOKEN", token)
        .env("HH_CHAT_APP_ROOT", fixture.0.join("app"))
        .env("HH_CHAT_NATIVE_EXECUTABLE", &native.path)
        .env("HH_CHAT_HTTP_PORT", "0");
    let (mut chat, ready) = Process::start(chat_cmd, "Rust Chat", "chat_control_ready");
    let origin = Url::parse(ready["url"].as_str().unwrap()).unwrap();
    tokio::time::timeout(DEADLINE, async {
        let local = rpc(&origin, json!({"method":"get_ui_preferences"})).await;
        assert!(local.is_object(), "{local}");
        let mut response = Http::open(
            &origin, Method::POST, "/v1/chat/requests", Some("application/json"),
            Bytes::from(json!({"request":{"method":"bootstrap"}}).to_string()),
        ).await;
        assert_eq!(response.response.status().as_u16(), 200);
        let packet: Value = serde_json::from_slice(&response.bytes().await).unwrap();
        assert!(packet["value"].is_null(), "{packet}");
        let error = packet["error"].as_object().expect("real Root transport error");
        for key in ["source", "operation", "type", "message", "data", "causes"] {
            assert!(error.contains_key(key), "{packet}");
        }
        assert_eq!(error["source"], "chat", "{packet}");
        assert!(error["data"].is_array() && error["causes"].is_array(), "{packet}");
        eprintln!("Unavailable Root actual response: {packet}");
        assert_eq!(rpc(&origin, json!({"method":"get_ui_preferences"})).await, local);
    }).await.expect("Root unavailable failure deadline");
    chat.close();
    root_binary.verify();
    native.verify();
    chat_binary.verify();
}

// A distinct physical Send test. The public JS tests use mock_chat and its
// shipped rule bundle; require an explicitly prepared test-only registry,
// never fall back to an installed/user configuration or credential.
const SEND_ID: &str = "fixture-native-send";
const SEND_TEXT: &str = "Isolated Chat provider request.";
const REPLY_TEXT: &str = "Physical Native loopback reply.";
const LIST_EXECUTE: &str = "list-execute";
const LIST_CHILD: &str = "list-execute/child/0";
const SYNTHETIC_TOKEN: &str = "synthetic-chat-rust-loopback-fixture";
const PROVIDER_LAUNCH: &str = r#"
import {createServer} from 'node:http';
import {appendFile} from 'node:fs/promises';
import {once} from 'node:events';
const [trace,reply,mode]=process.argv.slice(1);
const stopped=once(process.stdin,'end');
process.stdin.resume();
let count=0;
const provider=createServer(async (req,res)=>{
  try {
    if(req.method!=='POST'||req.url!=='/v1/chat/completions'){
      res.writeHead(404).end();return;
    }
    const chunks=[];let size=0;
    for await(const chunk of req){
      size+=chunk.length;
      if(size>1024*1024){res.writeHead(413).end();return;}
      chunks.push(chunk);
    }
    const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    await appendFile(trace,JSON.stringify(body)+'\n');
    ++count;
    const toolMode=mode==='list';
    if(count>(toolMode?2:1)){res.writeHead(409).end();return;}
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    if(toolMode&&count===1){
      const delta={tool_calls:[{index:0,id:'list-execute',type:'function',
        function:{name:'Execute',arguments:JSON.stringify({
          statusMessage:'Listing isolated conversations',
          calls:[{id:'list',tool:'ListConversations',data:{}}]
        })}}]};
      res.end('data: '+JSON.stringify({choices:[{index:0,delta}]})
        +'\n\ndata: '+JSON.stringify({choices:[{index:0,delta:{},finish_reason:'tool_calls'}],
          usage:{prompt_tokens:100,completion_tokens:10,total_tokens:110}})
        +'\n\ndata: [DONE]\n\n');return;
    }
    res.end('data: '+JSON.stringify({
      choices:[{index:0,delta:{content:reply}}],
      usage:{prompt_tokens:100,completion_tokens:10},
    })+'\n\ndata: [DONE]\n\n');
  }catch{res.writeHead(400).end();}
});
await new Promise((done,fail)=>{provider.once('error',fail);provider.listen(0,'127.0.0.1',done);});
try {
  process.stdout.write(JSON.stringify({type:'fixture_provider_ready',port:provider.address().port})+'\n');
  await stopped;
}finally{
  provider.closeAllConnections();
  await new Promise(done=>provider.close(done));
}
"#;

struct SyntheticCredential<'a> {
    fixture: &'a Fixture,
    native: &'a Path,
    signature: String,
    created: bool,
}
impl<'a> SyntheticCredential<'a> {
    fn new(fixture: &'a Fixture, native: &'a Path) -> Self {
        Self {
            fixture,
            native,
            signature: format!("hh/test/chat-rust-send-{}", uuid::Uuid::new_v4()),
            created: false,
        }
    }
    fn invoke(&self, operation: &str) -> io::Result<()> {
        use std::io::Write;
        let mut cmd = self.fixture.command(self.native);
        cmd.args(["--", "credential"]);
        let mut child = cmd.spawn()?;
        let mut input = json!({"operation":operation,"signature":self.signature});
        if operation == "set" {
            input["value"] = json!(SYNTHETIC_TOKEN);
        }
        let written = child
            .stdin
            .take()
            .unwrap()
            .write_all(input.to_string().as_bytes());
        let mut stdout = child.stdout.take().unwrap();
        let reader = thread::spawn(move || {
            let mut data = vec![];
            stdout.read_to_end(&mut data).map(|_| data)
        });
        let wait = unsafe { WaitForSingleObject(child.as_raw_handle().cast(), 10000) };
        if wait != 0 {
            let _ = child.kill();
            let _ = child.wait();
            let _ = reader.join();
            return Err(io::Error::other("synthetic credential process deadline"));
        }
        let status = child.wait()?;
        let raw = reader
            .join()
            .map_err(|_| io::Error::other("credential reader panicked"))??;
        written?;
        if !status.success() {
            return Err(io::Error::other("synthetic credential process failed"));
        }
        let value: Value = serde_json::from_slice(&raw).map_err(io::Error::other)?;
        if value["value"] != true
            || !(value["error"].is_null() || value["error"]["type"] == "success")
        {
            // Do not print credential process payloads, even for synthetic input.
            return Err(io::Error::other(format!(
                "synthetic credential {operation} rejected"
            )));
        }
        Ok(())
    }
    fn create(&mut self) {
        // Set the cleanup ownership flag before invocation, including ambiguous
        // process termination. The UUID namespace is ours alone.
        self.created = true;
        self.invoke("set")
            .expect("set unique synthetic fixture credential");
    }
    fn close(&mut self) {
        if self.created {
            self.invoke("erase")
                .expect("erase unique synthetic fixture credential");
            self.created = false;
        }
    }
}
impl Drop for SyntheticCredential<'_> {
    fn drop(&mut self) {
        if self.created {
            if let Err(e) = self.invoke("erase") {
                eprintln!(
                    "synthetic credential cleanup failed: {e}; signature={}",
                    self.signature
                );
            }
        }
    }
}
fn prepare_send_protocol(cfg: &Path, registry_path: &Path, owner: &str) {
    // The two explicitly supplied owner bundles are independent. Allow the
    // shipped configs/../assets layout, but never read outside the bundle.
    let source = registry_path
        .canonicalize()
        .expect("test-only protocol registry");
    let source_dir = source.parent().unwrap();
    let source_root = if source_dir.file_name().is_some_and(|n| n == "configs") {
        source_dir.parent().unwrap()
    } else {
        source_dir
    };
    let mut registry: Value = serde_json::from_slice(&fs::read(&source).unwrap()).unwrap();
    let mock = registry["protocols"]
        .get("mock_chat")
        .cloned()
        .expect("test registry must declare mock_chat");
    registry["protocols"] = json!({"mock_chat":mock});
    let mut n = 0usize;
    let mut copy_rule = |record: &mut Value, field: &str| {
        if let Some(relative) = record[field].as_str() {
            let path = source_dir
                .join(relative)
                .canonicalize()
                .expect("test-only protocol rule file");
            assert!(
                path.starts_with(source_root) && path.is_file(),
                "protocol rule escapes isolated bundle: {}",
                path.display()
            );
            n += 1;
            let destination = cfg.join(format!("{owner}-fixture-rule-{n}.json"));
            fs::copy(path, &destination).unwrap();
            record[field] = json!(destination.file_name().unwrap().to_str().unwrap());
        }
    };
    for field in ["database_events", "tool_results", "output_images"] {
        copy_rule(&mut registry, field);
    }
    for field in ["history", "usage", "tools_use"] {
        copy_rule(&mut registry["protocols"]["mock_chat"], field);
    }
    fs::write(
        cfg.join("model_protocol.json"),
        serde_json::to_vec(&registry).unwrap(),
    )
    .unwrap();
}
fn prepare_send_config(
    fixture: &Fixture,
    native: &Path,
    provider: &str,
    signature: &str,
    chat_registry: &Path,
    root_registry: &Path,
    tool_mode: bool,
) {
    let cfg = fixture.0.join("app/configs");
    let root_cfg = fixture.0.join("root-app/configs");
    prepare_send_protocol(&cfg, chat_registry, "chat");
    prepare_send_protocol(&root_cfg, root_registry, "root");
    let native = serde_json::to_string(&native.to_string_lossy()).unwrap();
    let root = serde_json::to_string(&fixture.0.to_string_lossy()).unwrap();
    // Native policy and test tool definitions are explicitly supplied deployment
    // inputs. Write each configuration independently, not by reading a peer.
    for owner_cfg in [&cfg, &root_cfg] {
        let mut runtime = format!("version=2\n[runtime]\nsession_timeout_ms=25000\ntool_result_timeout_ms=15000\n[runtime.tool_runtime_executable]\npath={native}\narguments=['--','tool_runtime']\n[runtime.session_runtime_executable]\npath={native}\narguments=['--','session_runtime_v2']\n[runtime.terminal_runtime_executable]\npath={native}\narguments=['--','terminal_runtime_v2']\n[runtime.native_terminal_launcher_executable]\npath={native}\n[runtime.tool_definitions]\npath='tools.json'\n[permissions]\nread_execute_roots=[{root}]\nnetwork_access=['none']\n");
        if tool_mode {
            fs::write(owner_cfg.join("tools.json"), include_bytes!("../standalone/assets/tools/tool_definitions.json")).unwrap();
            fs::write(owner_cfg.join("standard.json"), include_bytes!("../standalone/assets/tools/tool_groups/standard.json")).unwrap();
            runtime.push_str("\n[runtime.tool_groups]\nstandard={path='standard.json'}\n");
        } else {
            fs::write(owner_cfg.join("tools.json"), "[]").unwrap();
        }
        fs::write(owner_cfg.join("runtimev2.toml"), runtime).unwrap();
    }
    fs::write(
        cfg.join("providers.toml"),
        "[[provider]]\nid='hh-stress'\ntransport='http_sse'\n",
    )
    .unwrap();
    let endpoint = serde_json::to_string(&format!("{provider}/v1/chat/completions")).unwrap();
    fs::write(cfg.join("settings.toml"),format!("active_model='fixture-model'\n[[model]]\nmodel_id='fixture-model'\nname='Fixture Model'\nprovider_id='hh-stress'\nprotocol_id='mock_chat'\ncredential_id='{signature}'\nactive_endpoint={endpoint}\ncontext_limit=20000\ncompact_threshold=16000\ncompaction_prompt_path='prompt.txt'\nreasoning_efforts=[]\ninclude_thinking_in_history=false\n")).unwrap();
}
async fn authorized_root_events(origin: &Url, token: &str) -> Http {
    let address = origin.socket_addrs(|| None).unwrap()[0];
    let socket = TcpStream::connect(address).await.unwrap();
    let (mut sender, connection) = http1::handshake(TokioIo::new(socket)).await.unwrap();
    let driver = tokio::spawn(connection);
    let req = Request::builder()
        .method(Method::GET)
        .uri("/session-events")
        .header(header::HOST, address.to_string())
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Full::new(Bytes::new()))
        .unwrap();
    let response = sender.send_request(req).await.unwrap();
    assert_eq!(response.status().as_u16(), 200);
    Http { response, driver }
}
async fn next_event(sse: &mut Http, pending: &mut Vec<u8>) -> Value {
    loop {
        let frame = next_frame(sse, pending).await;
        if let Some(data) = frame
            .split(|b| *b == b'\n')
            .find_map(|line| line.strip_prefix(b"data: "))
        {
            return serde_json::from_slice(data).expect("actual SSE JSON");
        }
    }
}
#[tokio::test(flavor = "multi_thread")]
#[ignore = "physical Send via Rust Root/Chat, installed Native and local SSE provider; requires HH_ROOT_EXECUTABLE, HH_NATIVE_EXECUTABLE, distinct HH_CHAT_SEND_PROTOCOL_FIXTURE and HH_ROOT_SEND_PROTOCOL_FIXTURE"]
async fn installed_chat_endpoint_send() {
    run_installed_chat_endpoint_send(false).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "physical canonical Execute/ListConversations via independent Rust backends and installed Native; same explicit fixture as Send"]
async fn installed_chat_endpoint_conversation_tool() {
    run_installed_chat_endpoint_send(true).await;
}

async fn run_installed_chat_endpoint_send(tool_mode: bool) {
    let root_binary = Pin::env("HH_ROOT_EXECUTABLE");
    let native = Pin::env("HH_NATIVE_EXECUTABLE");
    let chat_binary = Pin::chat_binary();
    let registry = Pin::env("HH_CHAT_SEND_PROTOCOL_FIXTURE");
    let root_registry = Pin::env("HH_ROOT_SEND_PROTOCOL_FIXTURE");
    assert_ne!(registry.path, root_registry.path, "each owner supplies its registry");
    let fixture = Fixture::new(&native.path);
    let trace = fixture.0.join("provider-requests.jsonl");
    let mut provider_cmd = fixture.command(&node());
    provider_cmd
        .args(["--input-type=module", "-e", PROVIDER_LAUNCH, "--"])
        .arg(&trace)
        .arg(REPLY_TEXT)
        .arg(if tool_mode { "list" } else { "plain" });
    let (mut provider, provider_ready) = Process::start(
        provider_cmd,
        "Local provider fixture",
        "fixture_provider_ready",
    );
    let provider_origin = format!(
        "http://127.0.0.1:{}",
        provider_ready["port"].as_u64().unwrap()
    );
    let mut credential = SyntheticCredential::new(&fixture, &native.path);
    prepare_send_config(
        &fixture,
        &native.path,
        &provider_origin,
        &credential.signature,
        &registry.path,
        &root_registry.path,
        tool_mode,
    );
    credential.create();
    let (mut root, root_origin, token) = start_root(&fixture, &root_binary.path, true);
    let root_url = Url::parse(&root_origin).unwrap();
    let token = token.as_str();
    let root_client = RootEndpointClient::new(&root_origin, Some(token)).unwrap();
    let cancel = CancellationToken::new();
    let chat_command = |initial_id: &str| {
        let mut chat_cmd = fixture.command(&chat_binary.path);
        chat_cmd
        .args(["--root-url", &root_origin])
        .env("HH_ROOT_API_TOKEN", token)
        .env("HH_CHAT_APP_ROOT", fixture.0.join("app"))
        .env("HH_CHAT_WORKSPACE_ROOT", fixture.0.join("metadata"))
        .env("HH_CHAT_INITIAL_REPOSITORY", fixture.0.join("repo"))
        .env("HH_CHAT_INITIAL_CONVERSATION_ID", initial_id)
        .env("HH_CHAT_NATIVE_EXECUTABLE", &native.path)
        .env("HH_CHAT_HTTP_PORT", "0");
        chat_cmd
    };
    let (mut chat, ready) = Process::start(chat_command(CID), "Rust Chat", "chat_control_ready");
    let origin = Url::parse(ready["url"].as_str().unwrap()).unwrap();
    assert_eq!(origin.host_str(), Some("127.0.0.1"));
    tokio::time::timeout(Duration::from_secs(75),async{
        let bootstrap=rpc(&origin,json!({"method":"bootstrap"})).await;
        assert_eq!(bootstrap["selectedId"],"");
        assert_eq!(bootstrap["conversations"],json!([]));
        let created=rpc(&origin,json!({"method":"create","repositoryPath":fixture.0.join("repo"),"intentId":"fixture-send-create"})).await;
        let cid=created["id"].as_str().unwrap();
        let mut sse=Http::open(&origin,Method::GET,"/chat/events",None,Bytes::new()).await;
        assert_eq!(sse.response.status().as_u16(),200);
        let mut chat_pending=vec![];
        assert_eq!(next_frame(&mut sse,&mut chat_pending).await,b": connected\n\n");
        let _=rpc(&origin,json!({"method":"open","conversationId":cid,"viewId":VIEW})).await;
        let mut root_sse=authorized_root_events(&root_url,token).await;
        let admission=rpc(&origin,json!({"method":"send","input":{"type":"send","conversationId":cid,"id":SEND_ID,"text":SEND_TEXT,"items":{"model_id":"fixture-model"}}})).await;
        assert_eq!(admission,json!({"accepted":true,"sendId":SEND_ID,"conversationId":cid}));
        let mut root_pending=vec![];
        let mut eof=false;
        let mut accepted=false;
        let mut tool_finish=false;
        let mut dispatches=vec![];
        let finished=loop{
            let frame=next_event(&mut root_sse,&mut root_pending).await;
            if frame["sendId"]!=SEND_ID{continue;}
            assert_eq!(frame["conversationId"],cid);
            if frame["kind"]=="send_accepted" {
                assert_eq!(frame["receipt"]["result"]["state"],"request");
                accepted=true;
            }
            if frame["kind"]=="native_eof"{eof=true;}
            if frame["kind"]=="tool_request"&&frame["operation"]=="executor.tool_finish"{tool_finish=true;}
            if frame["kind"]=="tool_request"&&frame["operation"]=="executor.tool_dispatch" {
                dispatches.push(frame.clone());
            }
            if frame["kind"]=="send_finished"{break frame;}
        };
        assert_eq!(finished["status"],"completed","{finished}");
        assert!(eof,"Root did not observe Native EOF before durable seal");
        assert!(accepted,"Root did not emit actual Native acceptance");
        assert!(finished["throughPosition"].as_str().is_some_and(|s|s.parse::<u64>().is_ok_and(|v|v>0)),"{finished}");
        eprintln!("Root Native EOF and durable Send seal observed; tool_finish request={tool_finish}");
        let mut usage = None;
        loop{
            let frame=next_event(&mut sse,&mut chat_pending).await;
            if frame["type"]=="context_usage"&&frame["conversationId"]==cid {
                let current = frame["usage"].clone();
                assert_eq!(current["limit"],20000,"Native context limit must reach Chat");
                assert!(current["used"].as_u64().is_some(),"Native usage must be a safe unsigned count");
                usage = Some(current);
            }
            if frame["type"]=="send_persisted"&&frame["conversationId"]==cid&&frame["sendId"]==SEND_ID{
                assert_eq!(frame["throughPosition"],finished["throughPosition"]);break;
            }
        }
        let usage=usage.expect("actual Native context usage must reach Chat SSE");
        let snapshot=rpc(&origin,json!({"method":"resync","conversationId":cid,"viewId":VIEW})).await;
        assert_eq!(snapshot["usage"],usage,"resync must retain the last Native context usage");
        let requests=fs::read_to_string(&trace).expect("actual local provider received request");
        let entries=requests.lines().map(|line|serde_json::from_str::<Value>(line).unwrap()).collect::<Vec<_>>();
        assert_eq!(entries.len(),if tool_mode{2}else{1},"unexpected provider request count");
        assert!(entries[0].to_string().contains(SEND_TEXT),"provider request lacked original input");
        let guide=include_str!("../assets/GUIDE_TOOL.md").trim();
        for entry in &entries {
            assert!(entry["messages"].as_array().is_some_and(|messages|messages.iter().any(|m|m["role"]=="system"&&m["content"].as_str()==Some(guide))),"provider request did not carry exact Chat Guide in system context");
        }
        if tool_mode {
            assert_eq!(dispatches.len(),1,"canonical Execute must dispatch one child: {dispatches:?}");
            let dispatch=&dispatches[0];
            assert_eq!(dispatch["args"]["toolCallId"],LIST_CHILD);
            assert!(dispatch["args"]["turnId"].as_str().is_some_and(|s|!s.is_empty()));
            assert!(dispatch["args"]["toolIndex"].as_str().is_some_and(|s|!s.is_empty()));
            assert_eq!(dispatch["args"]["packet"]["call"]["function"]["name"],"ListConversations");
            let args=dispatch["args"]["packet"]["call"]["function"]["arguments"].as_str().unwrap();
            assert_eq!(serde_json::from_str::<Value>(args).unwrap(),json!({}));
            assert!(entries[0]["tools"].as_array().is_some_and(|tools|tools.iter().any(|t|t["function"]["name"]=="Execute")));
            let result=entries[1]["messages"].as_array().unwrap().iter().find(|m|m["role"]=="tool"&&m["tool_call_id"]==LIST_EXECUTE).expect("Native must forward the real Execute result");
            let text=result["content"].to_string();
            assert!(text.contains(cid)&&!text.contains("unavailable"),"real listing result: {result}");
            eprintln!("Canonical ListConversations dispatch: {dispatch}; actual provider result: {result}");
        } else {
            assert!(dispatches.is_empty());
        }
        let history=root_client.read_history(json!({"conversationId":cid}),&cancel).await.unwrap();
        let history_json=history.to_json();
        let history_value:Value=serde_json::from_str(&history_json).unwrap();
        assert!(history_value["events"].as_array().is_some_and(|events|events.iter().any(|event|event["type"]=="user_message"&&event["data"]["input_id"]==SEND_ID)),"{history_json}");
        assert!(history_json.contains(REPLY_TEXT),"durable Root history lacks actual provider reply: {history_json}");
        drop(root_sse);
        drop(sse);
        chat.close();
        let after=root_client.read_history(json!({"conversationId":cid}),&cancel).await.unwrap();
        assert_eq!(history,after,"durable history changed across Chat shutdown");
        if tool_mode {
            // The actual created ID is random. A stale explicit fixture ID
            // is not a request to restore recent selection; auto is.
            let (mut reopened, ready)=Process::start(chat_command("auto"),"Reopened Rust Chat","chat_control_ready");
            let origin=Url::parse(ready["url"].as_str().unwrap()).unwrap();
            let bootstrap=rpc(&origin,json!({"method":"bootstrap"})).await;
            assert_eq!(bootstrap["selectedId"],cid);
            let mut sse=Http::open(&origin,Method::GET,"/chat/events",None,Bytes::new()).await;
            let mut pending=vec![];
            assert_eq!(next_frame(&mut sse,&mut pending).await,b": connected\n\n");
            let _=rpc(&origin,json!({"method":"open","conversationId":cid,"viewId":VIEW})).await;
            loop {
                let event=next_event(&mut sse,&mut pending).await;
                if event["type"]=="render"&&event["conversationId"]==cid&&event["viewId"]==VIEW {break;}
            }
            let snapshot=rpc(&origin,json!({"method":"resync","conversationId":cid,"viewId":VIEW})).await;
            assert_eq!(snapshot["conversationId"],cid);
            assert!(snapshot["rows"].to_string().contains(REPLY_TEXT),"reopened Chat did not render durable reply: {snapshot}");
            drop(sse);
            reopened.close();
            let reopened_history=root_client.read_history(json!({"conversationId":cid}),&cancel).await.unwrap();
            assert_eq!(history,reopened_history);
            eprintln!("Reopened Chat rendered persisted reply and Root history was unchanged");
        }
    }).await.expect("physical Native Send completion deadline");
    root.close();
    provider.close();
    credential.close();
    root_binary.verify();
    native.verify();
    chat_binary.verify();
    registry.verify();
    root_registry.verify();
}
