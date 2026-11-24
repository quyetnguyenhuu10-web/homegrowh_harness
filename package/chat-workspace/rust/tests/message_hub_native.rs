//! Opt-in physical integration: uses an installed multicall executable and a
//! unique, private named pipe. The server still contains fixed polling loops;
//! this fixture establishes wire interoperability only.
#![cfg(windows)]

use hh_chat_backend::dependencies::{
    error_contract::HhError,
    message_hub_channel::HubClient,
    message_hub_wire::{FrameKind, HubFrame, MAX_FRAME_BYTES, Operation, decode_body},
};
use sha2::{Digest, Sha256};
use std::{
    ffi::c_void,
    fs::File,
    io::{self, Read},
    os::windows::{io::AsRawHandle, process::CommandExt},
    path::Path,
    process::{Child, Command, ExitStatus, Stdio},
    sync::mpsc,
    thread,
    time::Duration,
};

const DEADLINE: Duration = Duration::from_secs(20);
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn WaitForSingleObject(handle: *mut c_void, timeout: u32) -> u32;
}

struct Server(Child, Option<thread::JoinHandle<io::Result<Vec<u8>>>>);
impl Drop for Server {
    fn drop(&mut self) {
        // Failure cleanup is limited to this fixture's own child.
        if !matches!(self.0.try_wait(), Ok(Some(_))) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
        if let Some(reader) = self.1.take() {
            let _ = reader.join();
        }
    }
}

fn read_ready(mut input: impl Read) -> io::Result<HubFrame> {
    let mut header = [0; 4];
    input.read_exact(&mut header)?;
    let size = u32::from_le_bytes(header) as usize;
    if size == 0 || size > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid ready size",
        ));
    }
    let mut body = vec![0; size];
    input.read_exact(&mut body)?;
    decode_body(&body)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, format!("{error:?}")))
}

fn executable_hash(path: &Path) -> String {
    let mut reader = File::open(path).expect("open installed executable");
    let mut hash = Sha256::new();
    let mut buf = [0; 65536];
    loop {
        let n = reader.read(&mut buf).expect("read installed executable");
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    format!("{:x}", hash.finalize())
}

impl Server {
    fn start(executable: &Path, endpoint: &str) -> Self {
        let mut fixture = Self(
            Command::new(executable)
                .args(["--", "message_hub_server", endpoint, "4"])
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::inherit())
                .spawn()
                .expect("start actual Native server"),
            None,
        );
        let stdout = fixture.0.stdout.take().expect("owned stdout");
        let (tx, rx) = mpsc::sync_channel(1);
        let reader = thread::spawn(move || {
            let mut stdout = stdout;
            let ready = read_ready(&mut stdout);
            let _ = tx.send(ready);
            // Drain to EOF without a polling loop; retain unexpected output.
            let mut tail = Vec::new();
            stdout.read_to_end(&mut tail).map(|_| tail)
        });
        fixture.1 = Some(reader);
        let ready = rx
            .recv_timeout(DEADLINE)
            .expect("Native ready deadline")
            .expect("Native binary ready frame");
        assert_eq!(ready.kind, FrameKind::Ready);
        assert_eq!(ready.operation, Operation::None);
        assert_eq!(ready.request_id, 0);
        assert!(ready.ok, "Native ready error: {:?}", ready.error);
        assert_eq!(ready.address, endpoint.as_bytes());
        assert_eq!(ready.workers, 4);
        assert!(ready.error.is_none());
        // The thread remains blocked until the server exits. The fixture's
        // child guard terminates the child on panic. No simulated ready event.
        eprintln!("native ready pid={} endpoint={endpoint}", fixture.0.id());
        fixture
    }

    fn close_by_eof(&mut self) -> ExitStatus {
        drop(self.0.stdin.take().expect("owned stdin"));
        let wait = unsafe {
            WaitForSingleObject(self.0.as_raw_handle().cast(), DEADLINE.as_millis() as u32)
        };
        assert_eq!(
            wait,
            0,
            "Native process did not signal exit after stdin EOF: wait={wait:#x}, OS={}",
            io::Error::last_os_error()
        );
        let status = self.0.wait().expect("collect Native exit");
        let tail = self
            .1
            .take()
            .expect("stdout drain")
            .join()
            .expect("reader thread")
            .expect("read stdout EOF");
        assert!(tail.is_empty(), "unexpected stdout after ready: {tail:?}");
        status
    }
}

fn assert_native_error(
    error: HhError,
    operation: &str,
    kind: &str,
    message: &str,
    data: serde_json::Value,
) {
    let actual = serde_json::to_value(error).expect("six-field error");
    eprintln!("native error: {actual}");
    assert_eq!(
        actual,
        serde_json::json!({
            "source": "message_hub", "operation": operation, "type": kind,
            "message": message, "data": [data], "causes": []
        })
    );
}

#[tokio::test]
#[ignore = "physical Native executable; set HH_NATIVE_EXECUTABLE"]
async fn installed_native_hub_direct_wire_and_receipts() {
    let executable = std::env::var_os("HH_NATIVE_EXECUTABLE")
        .expect("HH_NATIVE_EXECUTABLE required for physical test");
    let executable = Path::new(&executable)
        .canonicalize()
        .expect("installed executable");
    let hash = executable_hash(&executable);
    eprintln!("native executable={} sha256={hash}", executable.display());
    let endpoint = format!(r"\\.\pipe\hh-chat-k022-{}", uuid::Uuid::new_v4());
    let mut server = Server::start(&executable, &endpoint);

    tokio::time::timeout(DEADLINE, async {
        let sender = HubClient::connect(&endpoint)
            .await
            .expect("direct sender connect");
        let receiver = HubClient::connect(&endpoint)
            .await
            .expect("direct receiver connect");
        let reply = "chat.k022.reply";
        let destination = "chat.k022.destination";
        let reply_handle = sender.register(reply).await.expect("register reply");
        let destination_handle = receiver
            .register(destination)
            .await
            .expect("register destination");
        assert_ne!(reply_handle, destination_handle);
        eprintln!("native handles: {reply_handle}, {destination_handle}");
        let idle_handle = receiver
            .register("chat.k022.idle")
            .await
            .expect("register idle mailbox");
        let idle = receiver.receive(&idle_handle);
        tokio::pin!(idle);
        tokio::select! {
            biased;
            value = &mut idle => panic!("idle receive completed early: {value:?}"),
            _ = std::future::ready(()) => {}
        }
        let oversize = sender
            .send(destination, &vec![0; 16 * 1024 * 1024 + 1], Some(reply))
            .await
            .expect_err("reject oversize locally");
        assert_eq!(oversize.kind, "protocol_error");
        assert_eq!(oversize.message, "Payload too large");

        assert_native_error(
            sender
                .register(destination)
                .await
                .expect_err("duplicate address"),
            "register",
            "address_in_use",
            "Address has an active owner",
            serde_json::json!({"address": destination}),
        );
        assert_native_error(
            sender
                .send("chat.k022.absent", b"", None)
                .await
                .expect_err("missing destination"),
            "send",
            "address_not_found",
            "Destination address not registered",
            serde_json::json!({"address": "chat.k022.absent"}),
        );
        assert_native_error(
            sender
                .send(destination, b"", Some(destination))
                .await
                .expect_err("foreign reply"),
            "send",
            "permission_denied",
            "Reply address is not owned by sender",
            serde_json::json!({"reply_address": destination}),
        );

        let payload: Vec<u8> = (0..=255).cycle().take(65_539).collect();
        let id = sender
            .send(destination, &payload, Some(reply))
            .await
            .expect("actual enqueue result");
        let accepted = sender
            .receive(&reply_handle)
            .await
            .expect("actual accepted receipt");
        assert_eq!(accepted.kind, FrameKind::Receipt);
        assert_eq!(accepted.message_id, id);
        assert_eq!(accepted.address, reply);
        assert_eq!(accepted.status, "accepted");
        assert!(accepted.payload.is_empty());
        eprintln!("native accepted: {id}");

        let delivered_data = receiver
            .receive(&destination_handle)
            .await
            .expect("actual data and ACK");
        assert_eq!(delivered_data.kind, FrameKind::Data);
        assert_eq!(delivered_data.message_id, id);
        assert_eq!(delivered_data.address, destination);
        assert!(delivered_data.status.is_empty());
        assert_eq!(delivered_data.payload, payload);

        let delivered = sender
            .receive(&reply_handle)
            .await
            .expect("actual delivered receipt");
        assert_eq!(delivered.kind, FrameKind::Receipt);
        assert_eq!(delivered.message_id, id);
        assert_eq!(delivered.address, reply);
        assert_eq!(delivered.status, "delivered");
        assert!(delivered.payload.is_empty());
        eprintln!("native delivered: {id}, payload_bytes={}", payload.len());
        receiver
            .unregister(&idle_handle)
            .await
            .expect("unregister idle mailbox");
        let idle_error = idle.await.expect_err("idle receive wakes after unregister");
        assert_eq!(idle_error.kind, "closed");
        assert_eq!(idle_error.message, "Address unregistered");
        eprintln!(
            "native independent mailbox receive, unregister wakeup and local encode rejection: PASS"
        );

        receiver
            .unregister(&destination_handle)
            .await
            .expect("unregister destination");
        assert_native_error(
            sender
                .send(destination, b"", None)
                .await
                .expect_err("destination removed"),
            "send",
            "address_not_found",
            "Destination address not registered",
            serde_json::json!({"address": destination}),
        );
        let replacement = receiver
            .register(destination)
            .await
            .expect("register address again");
        assert_ne!(replacement, destination_handle);
        receiver
            .unregister(&replacement)
            .await
            .expect("unregister replacement");
        sender
            .unregister(&reply_handle)
            .await
            .expect("unregister reply");
        receiver
            .close_join()
            .await
            .expect("receiver close and join");
        sender.close_join().await.expect("sender close and join");
    })
    .await
    .expect("physical Hub protocol deadline");

    let status = server.close_by_eof();
    eprintln!("native EOF exit={status}; sha256={hash}");
    assert_eq!(status.code(), Some(0));
    assert_eq!(executable_hash(&executable), hash);
    eprintln!(
        "BLOCKER: Native server main 100ms and delivery 50ms polling remain; no zero-polling certification"
    );
}
