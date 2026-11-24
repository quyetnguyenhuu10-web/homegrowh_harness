//! Opt-in physical integration of the Chat MCP manager, Native peer, actual Hub
//! and an isolated newline-JSON-RPC Node stdio fixture. Not independent parity.
#![cfg(windows)]

use hh_chat_backend::{
    backend::mcp_manager::{McpManager, McpPeer},
    dependencies::{
        error_contract::HhError,
        message_hub_wire::{FrameKind, HubFrame, MAX_FRAME_BYTES, Operation, decode_body},
        native_mcp_peer::{NativeMcpPeer, NativeMcpPeerOptions},
    },
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    ffi::c_void,
    fs::{self, File},
    io::{self, Read},
    os::windows::{io::AsRawHandle, process::CommandExt},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex, mpsc},
    thread,
    time::Duration,
};

const DEADLINE: Duration = Duration::from_secs(20);
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[link(name = "kernel32")]
unsafe extern "system" {
    fn WaitForSingleObject(handle: *mut c_void, timeout: u32) -> u32;
}

fn sha(path: &Path) -> String {
    let mut f = File::open(path).expect("read executable");
    let mut digest = Sha256::new();
    let mut buf = [0; 65536];
    loop {
        let n = f.read(&mut buf).expect("hash executable");
        if n == 0 {
            break;
        }
        digest.update(&buf[..n]);
    }
    format!("{:x}", digest.finalize())
}
struct Executable {
    path: PathBuf,
    before: String,
}
impl Executable {
    fn selected() -> Self {
        let path = PathBuf::from(
            std::env::var_os("HH_NATIVE_EXECUTABLE").expect("set HH_NATIVE_EXECUTABLE"),
        )
        .canonicalize()
        .expect("installed Native");
        let before = sha(&path);
        eprintln!("Native {} SHA256 before={before}", path.display());
        Self { path, before }
    }
    fn verify(&self) {
        let after = sha(&self.path);
        eprintln!("Native SHA256 after={after}");
        assert_eq!(self.before, after);
    }
}
impl Drop for Executable {
    fn drop(&mut self) {
        // Emit physical identity even if a test assertion fails; never double-panic.
        if thread::panicking() {
            eprintln!(
                "Native SHA256 after failure={}",
                std::panic::catch_unwind(|| sha(&self.path))
                    .unwrap_or_else(|_| "UNAVAILABLE".into())
            );
        }
    }
}

fn read_ready(mut input: impl Read) -> io::Result<HubFrame> {
    let mut len = [0; 4];
    input.read_exact(&mut len)?;
    let size = u32::from_le_bytes(len) as usize;
    if size == 0 || size > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid Hub frame size",
        ));
    }
    let mut body = vec![0; size];
    input.read_exact(&mut body)?;
    decode_body(&body).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("{e:?}")))
}
struct Hub {
    child: Child,
    drain: Option<thread::JoinHandle<io::Result<Vec<u8>>>>,
    exited: bool,
}
impl Hub {
    fn start(executable: &Path, endpoint: &str) -> Self {
        let child = Command::new(executable)
            .args(["--", "message_hub_server", endpoint, "4"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("launch private Native Hub");
        let mut hub = Self {
            child,
            drain: None,
            exited: false,
        };
        let mut stdout = hub.child.stdout.take().expect("Hub stdout");
        let (send, recv) = mpsc::sync_channel(1);
        hub.drain = Some(thread::spawn(move || {
            let _ = send.send(read_ready(&mut stdout));
            let mut tail = vec![];
            stdout.read_to_end(&mut tail).map(|_| tail)
        }));
        let frame = recv
            .recv_timeout(DEADLINE)
            .expect("Hub ready deadline")
            .expect("actual Hub ready frame");
        assert_eq!(frame.kind, FrameKind::Ready);
        assert_eq!(frame.operation, Operation::None);
        assert_eq!(frame.request_id, 0);
        assert!(frame.ok, "Hub startup failure: {:?}", frame.error);
        assert_eq!(frame.address, endpoint.as_bytes());
        assert_eq!(frame.workers, 4);
        assert!(frame.error.is_none());
        eprintln!(
            "Native Hub ready pid={} endpoint={endpoint}",
            hub.child.id()
        );
        hub
    }
    fn close(&mut self) {
        drop(self.child.stdin.take().expect("Hub stdin"));
        let wait = unsafe {
            WaitForSingleObject(
                self.child.as_raw_handle().cast(),
                DEADLINE.as_millis() as u32,
            )
        };
        assert_eq!(wait, 0, "Hub did not exit on EOF: {wait:#x}");
        let status = self.child.wait().expect("collect Hub exit");
        self.exited = true;
        let tail = self
            .drain
            .take()
            .unwrap()
            .join()
            .expect("stdout reader")
            .expect("stdout EOF");
        assert!(tail.is_empty(), "unexpected Hub output: {tail:?}");
        eprintln!("Native Hub exit={status}");
        assert!(status.success());
    }
}
impl Drop for Hub {
    fn drop(&mut self) {
        if !self.exited {
            // This fixture owns exactly this child; no process enumeration/polling.
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
        if let Some(drain) = self.drain.take() {
            let _ = drain.join();
        }
    }
}

// The protocol behavior is derived from package/mcp_runtime/tests/stdio_fixture.cpp.
// The script is a real subprocess reached through Native stdio, not a peer mock.
// Trace is appended before replies, so completed calls prove physical requests.
const STDIO_FIXTURE: &str = r#"
const readline = require('node:readline');
const fs = require('node:fs');
const trace = process.argv[2];
const methods = [];
const input = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
input.on('line', line => {
  const req = JSON.parse(line);
  fs.appendFileSync(trace, JSON.stringify(req) + '\n');
  methods.push(req.method);
  if (!Object.hasOwn(req, 'id')) return;
  let result, error;
  if (req.method === 'initialize') {
    result = {protocolVersion:'2025-11-25', capabilities:{tools:{}},
      serverInfo:{name:'native-fixture',version:'1'}};
  } else if (req.method === 'tools/list') {
    result = req.params.cursor === 'page-two'
      ? {tools:[{name:'second',inputSchema:{type:'object'}}]}
      : {tools:[{name:'echo',inputSchema:{type:'object'}}],nextCursor:'page-two'};
  } else if (req.method === 'tools/call') {
    if (req.params.name === 'failure') {
      error = {code:-32602,message:'original fixture error',data:{retained:42}};
    } else {
      result = {content:[{type:'text',text:JSON.stringify({arguments:req.params.arguments,methods})}]};
    }
  } else {
    error = {code:-32601,message:'unexpected fixture method'};
  }
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,...(error ? {error} : {result})}) + '\n');
});
"#;
struct Fixture {
    dir: PathBuf,
    node: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        let node = if let Some(path) = std::env::var_os("HH_MCP_NODE") {
            PathBuf::from(path)
        } else {
            let out = Command::new("where.exe")
                .arg("node.exe")
                .output()
                .expect("resolve Node");
            assert!(out.status.success(), "Node required; set HH_MCP_NODE");
            let stdout = String::from_utf8(out.stdout).expect("Node path");
            PathBuf::from(stdout.lines().next().expect("Node path").trim())
        };
        assert!(
            node.is_absolute() && node.is_file(),
            "actual Node executable required: {node:?}"
        );
        eprintln!("Node fixture executable={}", node.display());
        let dir = std::env::temp_dir().join(format!("hh-native-mcp-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).expect("isolated directory");
        let fixture = Self { dir, node };
        fs::write(fixture.dir.join("fixture.cjs"), STDIO_FIXTURE).unwrap();
        fixture
    }
    fn path(&self) -> PathBuf {
        self.dir.join("mcp.toml")
    }
    fn trace(&self) -> PathBuf {
        self.dir.join("rpc.jsonl")
    }
    fn entry(&self) -> Value {
        json!({"name":"Physical fixture","description":"Native stdio","authentication":"none",
            "protocolVersion":"2025-11-25","connection":{"kind":"stdio","command":self.node,
            "args":[self.dir.join("fixture.cjs"),self.trace()],"cwd":self.dir}})
    }
    fn requests(&self) -> Vec<Value> {
        fs::read_to_string(self.trace())
            .expect("physical trace")
            .lines()
            .map(|l| serde_json::from_str(l).expect("recorded MCP request"))
            .collect()
    }
    fn persisted(&self, id: &str) -> bool {
        // Read actual TOML independently of mcp_config::read.
        let doc: toml::Table = toml::from_str(&fs::read_to_string(self.path()).unwrap()).unwrap();
        doc["mcpServers"][id]["connected"].as_bool().unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

#[derive(Clone, Default)]
struct Observed {
    catalogs: Arc<Mutex<Vec<Value>>>,
    errors: Arc<Mutex<Vec<HhError>>>,
}
async fn open(
    fixture: &Fixture,
    native: &Path,
    endpoint: &str,
    observed: &Observed,
) -> (Arc<McpManager>, Arc<NativeMcpPeer>) {
    let capture = Arc::new(Mutex::new(None));
    let slot = capture.clone();
    let catalogs = observed.catalogs.clone();
    let errors = observed.errors.clone();
    let endpoint = endpoint.to_owned();
    let executable = native.to_owned();
    let manager = McpManager::open(
        fixture.path(),
        Arc::new(move |value| {
            catalogs.lock().unwrap().push(value);
            Ok(())
        }),
        Arc::new(move |error| {
            errors.lock().unwrap().push(error);
        }),
        move |on_event, on_error| async move {
            let peer = Arc::new(
                NativeMcpPeer::start(NativeMcpPeerOptions {
                    endpoint,
                    executable,
                    arguments: None,
                    on_event,
                    on_error,
                })
                .await?,
            );
            *slot.lock().unwrap() = Some(peer.clone());
            Ok(peer as Arc<dyn McpPeer>)
        },
    )
    .await
    .expect("manager with actual Native ready");
    let peer = capture
        .lock()
        .unwrap()
        .take()
        .expect("captured actual peer");
    manager.check_ready().unwrap();
    assert_eq!(manager.route().endpoint, peer.route().endpoint);
    assert_eq!(manager.route().address, peer.route().address);
    (manager, peer)
}
fn connected(snapshot: &Value, id: &str) -> bool {
    snapshot["servers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["id"] == id)
        .expect("configured server")["connected"]
        .as_bool()
        .unwrap()
}
async fn native_list(peer: &NativeMcpPeer) -> Value {
    peer.request("list", Value::Null)
        .await
        .expect("actual Native list")
}
async fn tools(peer: &NativeMcpPeer, id: &str) -> Value {
    peer.request("tools", json!({"server_id":id}))
        .await
        .expect("actual Native tools")
}
fn assert_catalogs(observed: &Observed) {
    let catalogs = observed.catalogs.lock().unwrap();
    assert!(!catalogs.is_empty());
    assert!(
        catalogs
            .windows(2)
            .all(|w| w[0]["revision"].as_u64().unwrap() < w[1]["revision"].as_u64().unwrap())
    );
    for value in catalogs.iter() {
        eprintln!("catalog {value}");
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "physical Native executable and Node; set HH_NATIVE_EXECUTABLE (and optionally HH_MCP_NODE)"]
async fn installed_native_mcp_manager_stdio_lifecycle() {
    let native = Executable::selected();
    let fixture = Fixture::new();
    let endpoint = format!(r"\\.\pipe\hh-native-mcp-{}", uuid::Uuid::new_v4());
    let mut hub = Hub::start(&native.path, &endpoint);
    tokio::time::timeout(Duration::from_secs(120), async {
        let first = Observed::default();
        let (manager, peer) = open(&fixture, &native.path, &endpoint, &first).await;
        assert_eq!(manager.list().await.unwrap()["servers"], json!([]));
        assert_eq!(native_list(&peer).await, json!({"servers":[]}));
        assert!(!fixture.path().exists());
        let added = manager.create(&fixture.entry()).await.unwrap();
        let id = added["servers"][0]["id"].as_str().unwrap().to_owned();
        assert!(!connected(&added, &id));
        assert!(!fixture.persisted(&id));
        assert!(!fixture.trace().exists(), "create must not launch fixture");
        assert_eq!(native_list(&peer).await, json!({"servers":[]}));
        assert!(manager.create(&fixture.entry()).await.is_err());
        let error = manager.connect("missing-id", true).await.unwrap_err();
        assert_eq!(error.message, "MCP is not configured");
        assert!(connected(&manager.connect(&id, true).await.unwrap(), &id));
        assert!(fixture.persisted(&id));
        assert_eq!(native_list(&peer).await["servers"][0]["id"], id);
        let discovered = tools(&peer, &id).await;
        assert_eq!(discovered["server_name"], "Physical fixture");
        assert_eq!(discovered["server_id"], id);
        assert_eq!(
            discovered["tools"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v["name"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["echo", "second"]
        );
        let generation = discovered["generation"].as_str().unwrap().to_owned();
        let args = json!({"text":"hello Native 世界","number":42,"nested":{"empty":[]}});
        let reply = peer
            .request(
                "call",
                json!({"server_id":id,"generation":generation,"name":"echo","arguments":args}),
            )
            .await
            .unwrap();
        let echo: Value =
            serde_json::from_str(reply["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(echo["arguments"], args);
        assert_eq!(
            echo["methods"],
            json!([
                "initialize",
                "notifications/initialized",
                "tools/list",
                "tools/list",
                "tools/call"
            ])
        );
        let requests = fixture.requests();
        assert_eq!(
            requests
                .iter()
                .filter(|v| v["method"] == "tools/list")
                .count(),
            2
        );
        assert_eq!(
            requests
                .iter()
                .filter(|v| v["method"] == "tools/list")
                .last()
                .unwrap()["params"]["cursor"],
            "page-two"
        );
        let failure = peer
            .request(
                "call",
                json!({"server_id":id,"generation":generation,"name":"failure","arguments":{}}),
            )
            .await
            .unwrap_err();
        eprintln!(
            "Native RPC failure {}",
            serde_json::to_value(&failure).unwrap()
        );
        assert_eq!(failure.source, "mcp_server");
        assert_eq!(failure.kind, "json_rpc_error");
        assert_eq!(failure.message, "original fixture error");
        assert_eq!(
            failure.data[0]["response"]["error"],
            json!({"code":-32602,"message":"original fixture error","data":{"retained":42}})
        );
        assert!(!connected(&manager.connect(&id, false).await.unwrap(), &id));
        assert!(!fixture.persisted(&id));
        assert_eq!(native_list(&peer).await, json!({"servers":[]}));
        let failure = peer
            .request("tools", json!({"server_id":id}))
            .await
            .unwrap_err();
        assert_eq!(failure.kind, "not_connected");
        assert!(connected(&manager.connect(&id, true).await.unwrap(), &id));
        let stale = peer
            .request(
                "call",
                json!({"server_id":id,"generation":generation,"name":"echo","arguments":{}}),
            )
            .await
            .unwrap_err();
        assert_eq!(stale.kind, "stale_generation");
        let fresh = tools(&peer, &id).await;
        assert_ne!(fresh["generation"], generation);
        assert!(fixture.persisted(&id));
        manager.close().await.expect("Native graceful shutdown");
        manager.close().await.expect("idempotent manager close");
        assert!(manager.check_ready().is_err());
        assert!(manager.list().await.is_err());
        assert!(peer.check_ready().is_err());
        assert_catalogs(&first);
        // Expected failures may independently arrive on the Native event route.
        for e in first.errors.lock().unwrap().iter() {
            eprintln!("Native observer error {}", serde_json::to_value(e).unwrap());
            assert!(matches!(
                e.kind.as_str(),
                "json_rpc_error" | "not_connected" | "stale_generation"
            ));
        }
        drop(manager);
        drop(peer);
        let before_restore = fixture
            .requests()
            .iter()
            .filter(|v| v["method"] == "initialize")
            .count();
        assert_eq!(before_restore, 2);
        let second = Observed::default();
        let (manager, peer) = open(&fixture, &native.path, &endpoint, &second).await;
        assert!(
            !connected(&manager.list().await.unwrap(), &id),
            "saved choice is not readiness"
        );
        assert_eq!(native_list(&peer).await, json!({"servers":[]}));
        manager.restore().await.expect("restore saved connection");
        manager
            .restore()
            .await
            .expect("restore is once per manager");
        assert!(connected(&manager.list().await.unwrap(), &id));
        assert_eq!(native_list(&peer).await["servers"][0]["id"], id);
        let restored = tools(&peer, &id).await;
        assert_ne!(restored["generation"], fresh["generation"]);
        assert_eq!(
            fixture
                .requests()
                .iter()
                .filter(|v| v["method"] == "initialize")
                .count(),
            before_restore + 1
        );
        manager.connect(&id, false).await.unwrap();
        assert!(!fixture.persisted(&id));
        manager
            .close()
            .await
            .expect("restored Native graceful shutdown");
        assert_catalogs(&second);
        assert!(
            second.errors.lock().unwrap().is_empty(),
            "unexpected observer errors"
        );
    })
    .await
    .expect("physical MCP test deadline");
    hub.close();
    native.verify();
}
