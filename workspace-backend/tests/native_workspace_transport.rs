//! Physical registration and delivery through the installed Native Message Hub.
//! Terminal payloads here come from a TEST PRODUCER, not the Native terminal
//! producer. No presentation persistence, producer frontier, or drain certification.
#![cfg(windows)]

use hh_chat_backend::{
    backend::{
        local_config::ChatLocalConfig,
        presentation::{PresentationHooks, PresentationOwner},
        root_endpoint_client::RootEndpointClient,
        terminal_delta_worker::{DeltaKind, TerminalDeltaFrame},
        terminal_native_owner::RegisteredTerminalInbox,
        workspace_events::WorkspaceEvents,
        workspace_transport::WorkspaceTransport,
    },
    dependencies::{
        desktop_session_terminal_inbox::{InboxLimits, TerminalDeltaInbox},
        error_contract::{HhError, WireHhError},
        json_wire::WireValue,
        message_hub_channel::HubClient,
        message_hub_wire::{FrameKind, HubFrame, MAX_FRAME_BYTES, Operation, decode_body},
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
use tokio_util::sync::CancellationToken;

const DEADLINE: Duration = Duration::from_secs(20);
#[link(name = "kernel32")]
unsafe extern "system" {
    fn WaitForSingleObject(handle: *mut c_void, timeout: u32) -> u32;
}

fn sha(path: &Path) -> String {
    let mut reader = File::open(path).expect("installed Native executable");
    let mut digest = Sha256::new();
    let mut buf = [0; 65536];
    loop {
        let n = reader.read(&mut buf).expect("hash executable");
        if n == 0 {
            break;
        }
        digest.update(&buf[..n]);
    }
    format!("{:x}", digest.finalize())
}

struct Native {
    path: PathBuf,
    before: String,
}
impl Native {
    fn selected() -> Self {
        let path = PathBuf::from(
            std::env::var_os("HH_NATIVE_EXECUTABLE").expect("set HH_NATIVE_EXECUTABLE"),
        )
        .canonicalize()
        .expect("installed Native executable");
        let before = sha(&path);
        eprintln!("Native path={} SHA256 before={before}", path.display());
        Self { path, before }
    }
    fn verify(&self) {
        let after = sha(&self.path);
        eprintln!("Native SHA256 after={after}");
        assert_eq!(self.before, after);
    }
}
impl Drop for Native {
    fn drop(&mut self) {
        if thread::panicking() {
            eprintln!(
                "Native SHA256 after failure={}",
                std::panic::catch_unwind(|| sha(&self.path))
                    .unwrap_or_else(|_| "UNAVAILABLE".into())
            );
        }
    }
}

fn ready(mut input: impl Read) -> io::Result<HubFrame> {
    let mut header = [0; 4];
    input.read_exact(&mut header)?;
    let size = u32::from_le_bytes(header) as usize;
    if size == 0 || size > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid Native ready size",
        ));
    }
    let mut body = vec![0; size];
    input.read_exact(&mut body)?;
    decode_body(&body).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("{e:?}")))
}
struct Hub {
    child: Child,
    stdout: Option<thread::JoinHandle<io::Result<Vec<u8>>>>,
    exited: bool,
}
impl Hub {
    fn start(executable: &Path, endpoint: &str) -> Self {
        let child = Command::new(executable)
            .args(["--", "message_hub_server", endpoint, "4"])
            .creation_flags(0x08000000)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("private Native Hub");
        let mut hub = Self {
            child,
            stdout: None,
            exited: false,
        };
        let mut stdout = hub.child.stdout.take().expect("owned Hub stdout");
        let (send, recv) = mpsc::sync_channel(1);
        hub.stdout = Some(thread::spawn(move || {
            let _ = send.send(ready(&mut stdout));
            let mut tail = vec![];
            stdout.read_to_end(&mut tail).map(|_| tail)
        }));
        let frame = recv
            .recv_timeout(DEADLINE)
            .expect("Native ready deadline")
            .expect("physical ready frame");
        assert_eq!(frame.kind, FrameKind::Ready);
        assert_eq!(frame.operation, Operation::None);
        assert_eq!(frame.request_id, 0);
        assert!(frame.ok, "Native Hub failure: {:?}", frame.error);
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
        drop(self.child.stdin.take().expect("owned Hub stdin"));
        let wait = unsafe {
            WaitForSingleObject(
                self.child.as_raw_handle().cast(),
                DEADLINE.as_millis() as u32,
            )
        };
        assert_eq!(wait, 0, "Native Hub EOF exit deadline; wait={wait:#x}");
        let status = self.child.wait().expect("Native Hub exit");
        self.exited = true;
        let tail = self
            .stdout
            .take()
            .unwrap()
            .join()
            .expect("stdout thread")
            .expect("stdout EOF");
        assert!(tail.is_empty(), "unexpected Hub stdout: {tail:?}");
        eprintln!("Native Hub EOF exit={status}");
        assert!(status.success());
    }
}
impl Drop for Hub {
    fn drop(&mut self) {
        if !self.exited {
            // Failure cleanup of this fixture's own child only.
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
        if let Some(reader) = self.stdout.take() {
            let _ = reader.join();
        }
    }
}

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let dir =
            std::env::temp_dir().join(format!("hh-native-workspace-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).expect("isolated fixture directory");
        Self(dir)
    }
    fn config(&self, executable: &Path) -> ChatLocalConfig {
        // The register operation consumes the Native executable and MCP path;
        // the remaining fields are isolated placeholders, not installation data.
        ChatLocalConfig {
            app_root: self.0.clone(),
            renderer_assets: self.0.join("renderer"),
            workspace_config_path: self.0.join("workspace.toml"),
            workspace_root: self.0.clone(),
            runtime_path: self.0.join("runtime.toml"),
            native_executable: executable.to_owned(),
            protocol_path: self.0.join("protocol.json"),
            mcp_config_path: self.0.join("mcp.toml"),
            protocols: json!({}).into(),
            initial_repository_path: None,
            initial_conversation_id: "fixture-conversation".into(),
        }
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[derive(Default)]
struct Events(Mutex<Vec<(String, Value)>>);
impl WorkspaceEvents for Events {
    fn emit(&self, name: &str, payload: WireValue) -> Result<(), WireHhError> {
        let value = serde_json::from_str(&payload.to_json()).expect("fixture event payload");
        self.0.lock().unwrap().push((name.into(), value));
        Ok(())
    }
}
impl PresentationHooks for Events {
    fn emit(&self, name: &str, payload: WireValue) -> Result<(), WireHhError> {
        WorkspaceEvents::emit(self, name, payload)
    }
}

fn duplicate(error: HhError, address: &str) {
    eprintln!(
        "Native duplicate {}",
        serde_json::to_string(&error).unwrap()
    );
    assert_eq!(error.source, "message_hub");
    assert_eq!(error.operation, "register");
    assert_eq!(error.kind, "address_in_use");
    assert_eq!(error.message, "Address has an active owner");
    assert_eq!(error.data, vec![json!({"address":address})]);
}

async fn physical_inbox(endpoint: &str) {
    let inbox =
        TerminalDeltaInbox::new(endpoint.into(), None, Some(2), InboxLimits::default()).unwrap();
    let registered = RegisteredTerminalInbox::connect_direct(inbox.clone())
        .await
        .expect("actual inbox registration");
    assert_eq!(inbox.generation().unwrap(), 1);

    let producer = HubClient::connect(endpoint)
        .await
        .expect("TEST PRODUCER Hub connection");
    let reply_address = format!("fixture.test-producer.{}", uuid::Uuid::new_v4());
    let reply = producer
        .register(&reply_address)
        .await
        .expect("TEST PRODUCER reply address");
    let contender = TerminalDeltaInbox::new(
        endpoint.into(),
        Some(inbox.address.clone()),
        Some(2),
        InboxLimits::default(),
    )
    .unwrap();
    let error = match RegisteredTerminalInbox::connect_direct(contender.clone()).await {
        Ok(_) => panic!("duplicate physical inbox address unexpectedly succeeded"),
        Err(error) => error,
    };
    duplicate(error, &inbox.address);
    assert_eq!(contender.generation().unwrap(), 0);

    let stop = CancellationToken::new();
    let reader = tokio::spawn(registered.run(stop.clone()));
    let mut changed = inbox.subscribe();
    let conversation = "fixture-conversation";
    // Public v1 delta envelope, emitted through a real Hub connection by a
    // TEST PRODUCER. Completion is a terminal frame, not a lane frontier.
    let frames = [
        TerminalDeltaFrame {
            conversation_id: conversation.into(),
            terminal_id: "term-fixture".into(),
            kind: DeltaKind::Output,
            bytes_base64: "AP+AQUJD".into(),
            started_at_ms: None,
            finished_at_ms: None,
        },
        TerminalDeltaFrame {
            conversation_id: conversation.into(),
            terminal_id: "term-fixture".into(),
            kind: DeltaKind::Completed,
            bytes_base64: String::new(),
            started_at_ms: Some(1000),
            finished_at_ms: Some(2000),
        },
    ];
    for (index, frame) in frames.iter().enumerate() {
        let payload = serde_json::to_vec(frame).unwrap();
        let id = producer
            .send(&inbox.address, &payload, Some(&reply_address))
            .await
            .expect("physical send result");
        let accepted = producer
            .receive(&reply)
            .await
            .expect("actual accepted receipt");
        assert_eq!(accepted.kind, FrameKind::Receipt);
        assert_eq!(accepted.message_id, id);
        assert_eq!(accepted.address, reply_address);
        assert_eq!(accepted.status, "accepted");
        let delivered = producer
            .receive(&reply)
            .await
            .expect("actual delivered receipt");
        assert_eq!(delivered.kind, FrameKind::Receipt);
        assert_eq!(delivered.message_id, id);
        assert_eq!(delivered.address, reply_address);
        assert_eq!(delivered.status, "delivered");
        // Observe actual mailbox commit independently of the Hub transport ACK.
        // No polling: one watch notification for this single submitted frame.
        changed.changed().await.expect("inbox commit notification");
        assert!(inbox.failure().unwrap().is_none());
        assert_eq!(inbox.peek(conversation).unwrap(), frames[..=index]);
        eprintln!(
            "TEST PRODUCER id={id} frame={}",
            String::from_utf8_lossy(&payload)
        );
    }
    assert_eq!(inbox.take_ready().unwrap(), vec![conversation.to_owned()]);
    let batch = inbox.read_batch(conversation).unwrap();
    assert_eq!(batch.stream_id, inbox.stream_id);
    assert_eq!((batch.after, batch.through), (0, 2));
    assert_eq!(batch.frames, frames);
    assert_eq!(
        inbox.observed().unwrap(),
        vec![(conversation.to_owned(), None)]
    );
    // Local mailbox ACK only. There is no presentation or durable persistence.
    inbox.ack(conversation, batch.through).unwrap();
    let empty = inbox.read_batch(conversation).unwrap();
    assert_eq!((empty.after, empty.through), (2, 2));
    assert!(empty.frames.is_empty());
    assert_eq!(
        inbox.observed().unwrap(),
        vec![(conversation.to_owned(), None)]
    );
    stop.cancel();
    reader
        .await
        .expect("join inbox reader")
        .expect("physical reader close");
    let failure = inbox
        .failure()
        .unwrap()
        .expect("closure invalidates continuity");
    assert_eq!(
        failure.message,
        "Terminal delta transport closed before authoritative drain"
    );
    inbox.close().unwrap();
    assert!(inbox.read_batch(conversation).is_err());
    producer
        .unregister(&reply)
        .await
        .expect("unregister producer reply");
    producer
        .close_join()
        .await
        .expect("producer close and join");
    eprintln!("Physical terminal inbox closed; no Native producer frontier or persistence proof");
}

async fn physical_workspace(executable: &Path, endpoint: &str, fixture: &Fixture) {
    let local = fixture.config(executable);
    let events = Arc::new(Events::default());
    let workspace = WorkspaceTransport::register(&local, endpoint.into(), events.clone())
        .await
        .expect("actual WorkspaceTransport terminal and Native MCP registration");
    let terminal = workspace.terminal_route();
    let mcp = workspace.mcp.route();
    assert_eq!(terminal.endpoint, endpoint);
    assert_eq!(mcp.endpoint, endpoint);
    assert_ne!(terminal.address, mcp.address);
    workspace
        .mcp
        .check_ready()
        .expect("actual Native MCP ready");
    assert_eq!(workspace.mcp.list().await.unwrap()["servers"], json!([]));
    assert!(!local.mcp_config_path.exists());
    // Full workspace readiness additionally requires a real presentation pump.
    assert!(workspace.check_ready().is_err());
    let client = HubClient::connect(endpoint)
        .await
        .expect("physical competing Hub client");
    for address in [&terminal.address, &mcp.address] {
        duplicate(
            client
                .register(address)
                .await
                .expect_err("registered address is owned"),
            address,
        );
    }
    client
        .close_join()
        .await
        .expect("close competing Hub client");
    workspace
        .close()
        .await
        .expect("clean workspace disposal with no observed terminal lane");
    assert!(workspace.mcp.check_ready().is_err());
    assert!(workspace.check_ready().is_err());
    assert!(!local.mcp_config_path.exists());
    let records = events.0.lock().unwrap();
    assert!(
        records
            .iter()
            .any(|(name, value)| name == "mcp_catalog" && value["servers"] == json!([]))
    );
    for (name, value) in records.iter() {
        eprintln!("Workspace event {name}: {value}");
        assert_ne!(name, "workspace_error");
    }
    eprintln!("Physical WorkspaceTransport registered and disposed; presentation pump not started");
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "physical installed Native Hub and MCP peer; set HH_NATIVE_EXECUTABLE"]
async fn installed_native_workspace_registration_and_terminal_delivery() {
    let native = Native::selected();
    let fixture = Fixture::new();
    let endpoint = format!(r"\\.\pipe\hh-native-workspace-{}", uuid::Uuid::new_v4());
    let mut hub = Hub::start(&native.path, &endpoint);
    tokio::time::timeout(Duration::from_secs(90), async {
        physical_inbox(&endpoint).await;
        physical_workspace(&native.path, &endpoint, &fixture).await;
    })
    .await
    .expect("physical workspace fixture deadline");
    hub.close();
    native.verify();
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "physical Chat-owned Native Hub with real MCP and terminal pump; set HH_NATIVE_EXECUTABLE"]
async fn owned_workspace_transport_starts_pump_then_closes_server() {
    let native = Native::selected();
    let fixture = Fixture::new();
    let local = fixture.config(&native.path);
    let events = Arc::new(Events::default());
    // This test does not start Root or send any Root requests. The actual
    // presentation pump is idle with no terminal lanes, not a persistence test.
    let root = Arc::new(RootEndpointClient::new("http://127.0.0.1:1/", None).unwrap());
    let presentation = PresentationOwner::new(
        root,
        events.clone(),
        &WireValue::parse_js(include_str!("../assets/tool_status.json")).unwrap(),
        &WireValue::parse_js(include_str!("../assets/token.json")).unwrap(),
    )
    .unwrap();
    tokio::time::timeout(Duration::from_secs(90), async {
        let workspace = WorkspaceTransport::register_owned(&local, events.clone())
            .await
            .unwrap();
        let endpoint = workspace.terminal_route().endpoint;
        assert_eq!(workspace.mcp.route().endpoint, endpoint);
        assert!(workspace.check_ready().is_err());
        workspace
            .start_pump(presentation.clone(), events.clone())
            .await
            .unwrap();
        workspace.check_ready().unwrap();
        let client = HubClient::connect(&endpoint).await.unwrap();
        duplicate(
            client
                .register(&workspace.terminal_route().address)
                .await
                .unwrap_err(),
            &workspace.terminal_route().address,
        );
        client.close_join().await.unwrap();
        workspace.close().await.unwrap();
        workspace.close().await.unwrap();
        assert!(workspace.check_ready().is_err());
        assert!(HubClient::connect(&endpoint).await.is_err());
        presentation.close().await.unwrap();
        eprintln!("owned Hub actual registration, pump readiness, and closed endpoint: {endpoint}");
    })
    .await
    .expect("owned transport fixture deadline");
    native.verify();
}
