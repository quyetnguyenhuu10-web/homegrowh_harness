//! Real external Root public API process, not a synthetic HTTP oracle.
//! Uses the already-built public root.mjs artifact; no Root private code or
//! build, provider requests, Native Session execution, or production database.
#![cfg(windows)]

use hh_chat_backend::backend::root_endpoint_client::{RequestCancellation, RootEndpointClient};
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
use tokio_util::sync::CancellationToken;

const DEADLINE: Duration = Duration::from_secs(20);
#[link(name = "kernel32")]
unsafe extern "system" {
    fn WaitForSingleObject(handle: *mut c_void, timeout: u32) -> u32;
}

// Public launcher fixture: backend/tests/root-independent.test.mjs uses
// openRootBackend(config, { host, port: 0, token }, []) directly.
// The stock CLI has no event-driven ready output; this launcher reports the
// ACTUAL bound port returned by the same public API, then awaits stdin EOF.
// It never serves HTTP itself and does not fabricate any Root response.
const LAUNCH: &str = r#"
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
const [dist, dir] = process.argv.slice(1);
const {openRootBackend} = await import(pathToFileURL(dist).href);
const stopped = once(process.stdin,'end');
process.stdin.resume();
const token = randomBytes(32).toString('hex');
const service = await openRootBackend({
  databaseRoot:dir, catalogDbPath:join(dir,'catalog.sqlite'),
  runtimePath:join(dir,'runtime.toml'), protocolPath:join(dir,'protocol.json'),
  nativeExecutable:join(dir,'unused-session.exe')
}, {host:'127.0.0.1',port:0,token}, []);
try {
  process.stdout.write(JSON.stringify({type:'fixture_root_ready',port:service.port,token})+'\n');
  await stopped;
} finally {
  await service.close();
}
"#;

fn sha(path: &Path) -> String {
    let mut reader = File::open(path).expect("existing executable/artifact");
    let mut digest = Sha256::new();
    let mut buf = [0; 65536];
    loop {
        let n = reader.read(&mut buf).expect("read artifact");
        if n == 0 {
            break;
        }
        digest.update(&buf[..n]);
    }
    format!("{:x}", digest.finalize())
}
struct Pin {
    path: PathBuf,
    before: String,
}
impl Pin {
    fn selected(name: &str) -> Self {
        let path = PathBuf::from(std::env::var_os(name).unwrap_or_else(|| panic!("set {name}")))
            .canonicalize()
            .expect("existing artifact path");
        let before = sha(&path);
        eprintln!("{name}: {} SHA256 before={before}", path.display());
        Self { path, before }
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
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("hh-root-http-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&path).expect("isolated database/config directory");
        let fixture = Self(path);
        // No runtime/provider operation is exercised. The public API accepts
        // isolated empty runtime/protocol documents for catalog/history only.
        fs::write(fixture.0.join("runtime.toml"), "").unwrap();
        fs::write(fixture.0.join("protocol.json"), "{}").unwrap();
        fixture
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn node() -> PathBuf {
    if let Some(path) = std::env::var_os("HH_ROOT_NODE") {
        return PathBuf::from(path).canonicalize().expect("HH_ROOT_NODE");
    }
    let out = Command::new("where.exe")
        .arg("node.exe")
        .output()
        .expect("resolve Node");
    assert!(out.status.success(), "Node required; set HH_ROOT_NODE");
    let text = String::from_utf8(out.stdout).expect("Node path");
    PathBuf::from(text.lines().next().expect("Node path").trim())
        .canonicalize()
        .expect("Node executable")
}

struct Root {
    child: Child,
    stdout: Option<thread::JoinHandle<io::Result<Vec<u8>>>>,
    exited: bool,
    endpoint: String,
    token: String,
}
impl Root {
    fn start(dist: &Path, fixture: &Fixture) -> Self {
        let mut command = Command::new(node());
        command.current_dir(&fixture.0).env_clear();
        // Only OS process essentials, not caller configuration or credentials.
        for key in ["SYSTEMROOT", "WINDIR", "TEMP", "TMP", "PATH"] {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
        let child = command
            .args(["--input-type=module", "-e", LAUNCH, "--"])
            .arg(dist)
            .arg(&fixture.0)
            .creation_flags(0x08000000)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("launch actual public Root artifact");
        let mut root = Self {
            child,
            stdout: None,
            exited: false,
            endpoint: String::new(),
            token: String::new(),
        };
        let mut stdout = BufReader::new(root.child.stdout.take().expect("owned Root stdout"));
        let (send, recv) = mpsc::sync_channel(1);
        root.stdout = Some(thread::spawn(move || {
            let mut line = String::new();
            let ready = stdout.read_line(&mut line).and_then(|n| {
                if n == 0 {
                    Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "Root exited before ready",
                    ))
                } else {
                    serde_json::from_str::<Value>(&line).map_err(io::Error::other)
                }
            });
            let _ = send.send(ready);
            let mut tail = vec![];
            stdout.read_to_end(&mut tail).map(|_| tail)
        }));
        let frame = recv
            .recv_timeout(DEADLINE)
            .expect("Root public API readiness deadline")
            .expect("actual public Root ready frame");
        assert_eq!(frame["type"], "fixture_root_ready");
        let port = frame["port"]
            .as_u64()
            .filter(|p| (1..=65535).contains(p))
            .expect("actual bound Root port");
        root.token = frame["token"].as_str().expect("fixture API token").into();
        root.endpoint = format!("http://127.0.0.1:{port}");
        eprintln!(
            "Root public API ready pid={} endpoint={}",
            root.child.id(),
            root.endpoint
        );
        root
    }
    fn close(&mut self) {
        drop(self.child.stdin.take().expect("owned Root stdin"));
        let wait = unsafe {
            WaitForSingleObject(
                self.child.as_raw_handle().cast(),
                DEADLINE.as_millis() as u32,
            )
        };
        assert_eq!(wait, 0, "Root did not exit after stdin EOF: {wait:#x}");
        let status = self.child.wait().expect("actual Root process exit");
        self.exited = true;
        let tail = self
            .stdout
            .take()
            .unwrap()
            .join()
            .expect("stdout drain")
            .expect("stdout EOF");
        assert!(tail.is_empty(), "unexpected Root stdout: {tail:?}");
        eprintln!("Root stdin EOF, exit={status}");
        assert_eq!(status.code(), Some(0));
    }
}
impl Drop for Root {
    fn drop(&mut self) {
        // Failure cleanup is restricted to the owned public Root process.
        if !self.exited {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
        if let Some(reader) = self.stdout.take() {
            let _ = reader.join();
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "real existing Root artifact; set HH_ROOT_DIST, HH_NATIVE_EXECUTABLE, optionally HH_ROOT_NODE"]
async fn installed_root_public_http_and_sse() {
    let dist = Pin::selected("HH_ROOT_DIST");
    let native = Pin::selected("HH_NATIVE_EXECUTABLE");
    let fixture = Fixture::new();
    let mut root = Root::start(&dist.path, &fixture);
    let cancel = CancellationToken::new();
    let id = "fixture-root-http";
    tokio::time::timeout(DEADLINE, async {
        let client = RootEndpointClient::new(&root.endpoint, Some(&root.token)).unwrap();
        let unauthorized = RootEndpointClient::new(&root.endpoint, None).unwrap();
        assert!(unauthorized.list_conversations(&cancel).await.is_err());
        assert_eq!(client.list_conversations(&cancel).await.unwrap(), json!([]));
        let created = client
            .create_conversation(json!({"id":id}), &cancel)
            .await
            .unwrap();
        assert_eq!(created, json!({"id":id,"title":"Cuộc trò chuyện mới"}));
        assert_eq!(
            client.list_conversations(&cancel).await.unwrap(),
            json!([{"id":id,"title":"Cuộc trò chuyện mới"}])
        );
        assert_eq!(
            client
                .read_history(json!({"conversationId":id}), &cancel)
                .await
                .unwrap(),
            json!({"events":[],"fragments":[]})
        );
        let events_cancel = RequestCancellation::new();
        let stream = client
            .events(None, &events_cancel)
            .await
            .expect("actual authenticated SSE response");
        eprintln!("Actual Root SSE connection opened");
        events_cancel.cancel();
        drop(stream);
        // No send or fabricated event; the public contract only establishes
        // an actual authenticated SSE connection and client cancellation.
    })
    .await
    .expect("Root public HTTP/SSE failure deadline");
    root.close();
    assert!(
        fixture.0.join("catalog.sqlite").is_file(),
        "actual isolated Root database"
    );

    // Reopen the same isolated database in a new real Root process. No
    // production data or synthetic persistence acknowledgement.
    let mut root = Root::start(&dist.path, &fixture);
    tokio::time::timeout(DEADLINE, async {
        let client = RootEndpointClient::new(&root.endpoint, Some(&root.token)).unwrap();
        assert_eq!(
            client.list_conversations(&cancel).await.unwrap(),
            json!([{"id":id,"title":"Cuộc trò chuyện mới"}])
        );
        assert_eq!(
            client
                .read_history(json!({"conversationId":id}), &cancel)
                .await
                .unwrap(),
            json!({"events":[],"fragments":[]})
        );
        assert_eq!(
            client
                .delete_conversation(json!({"conversationId":id}), &cancel)
                .await
                .unwrap(),
            json!({"deletedId":id})
        );
        assert_eq!(client.list_conversations(&cancel).await.unwrap(), json!([]));
    })
    .await
    .expect("Root reopen/delete deadline");
    root.close();
    assert!(
        !fixture.0.join("unused-session.exe").exists(),
        "Native Session not used"
    );
    dist.verify();
    native.verify();
}
