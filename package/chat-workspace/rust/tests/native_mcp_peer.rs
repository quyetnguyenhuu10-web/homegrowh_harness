//! Physical Native MCP peer test. No production configuration or external server.
#![cfg(windows)]
use hh_chat_backend::dependencies::{
    message_hub_wire::{FrameKind, MAX_FRAME_BYTES, decode_body},
    native_mcp_peer::{NativeMcpPeer, NativeMcpPeerOptions},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    io::{self, Read},
    os::windows::{io::AsRawHandle, process::CommandExt},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex, mpsc},
    thread,
    time::Duration,
};
const DEADLINE: Duration = Duration::from_secs(30);
#[link(name = "kernel32")]
unsafe extern "system" {
    fn WaitForSingleObject(handle: *mut std::ffi::c_void, timeout: u32) -> u32;
}
struct Hub {
    child: Child,
    drain: Option<thread::JoinHandle<io::Result<Vec<u8>>>>,
}
impl Drop for Hub {
    fn drop(&mut self) {
        if self.drain.is_some() {
            let _ = self.child.kill();
            let _ = self.child.wait();
            if let Some(reader) = self.drain.take() {
                let _ = reader.join();
            }
        }
    }
}
impl Hub {
    fn start(executable: &Path, endpoint: &str) -> Self {
        let child = Command::new(executable)
            .args(["--", "message_hub_server", endpoint, "4"])
            .creation_flags(0x0800_0000)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("installed Hub");
        let mut hub = Self { child, drain: None };
        let mut stdout = hub.child.stdout.take().expect("stdout");
        let (tx, rx) = mpsc::sync_channel(1);
        hub.drain = Some(thread::spawn(move || {
            let ready = (|| -> io::Result<Vec<u8>> {
                let mut header = [0; 4];
                stdout.read_exact(&mut header)?;
                let len = u32::from_le_bytes(header) as usize;
                if len == 0 || len > MAX_FRAME_BYTES {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "bad frame length",
                    ));
                }
                let mut body = vec![0; len];
                stdout.read_exact(&mut body)?;
                Ok(body)
            })();
            let _ = tx.send(ready);
            let mut rest = Vec::new();
            stdout.read_to_end(&mut rest).map(|_| rest)
        }));
        let frame = decode_body(
            &rx.recv_timeout(DEADLINE)
                .expect("real Hub ready deadline")
                .expect("read frame"),
        )
        .expect("decode real Hub ready");
        assert_eq!(frame.kind, FrameKind::Ready);
        assert!(frame.ok);
        assert_eq!(frame.address, endpoint.as_bytes());
        hub
    }
    fn close(&mut self) {
        drop(self.child.stdin.take());
        let result =
            unsafe { WaitForSingleObject(self.child.as_raw_handle(), DEADLINE.as_millis() as u32) };
        assert_eq!(result, 0, "Hub did not exit after EOF");
        assert!(self.child.wait().expect("actual Hub exit").success());
        assert!(
            self.drain
                .take()
                .unwrap()
                .join()
                .unwrap()
                .unwrap()
                .is_empty()
        );
    }
}
fn hash(path: &Path) -> String {
    let mut file = std::fs::File::open(path).unwrap();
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
#[tokio::test]
#[ignore = "physical Native executable; set HH_NATIVE_EXECUTABLE"]
async fn actual_native_mcp_ready_request_error_and_close() {
    let executable = PathBuf::from(
        std::env::var_os("HH_NATIVE_EXECUTABLE").expect("installed multicall executable"),
    )
    .canonicalize()
    .unwrap();
    let original = hash(&executable);
    eprintln!(
        "Native executable={} sha256={original}",
        executable.display()
    );
    let endpoint = format!(r"\\.\pipe\hh-chat-mcp-{}", uuid::Uuid::new_v4());
    let mut hub = Hub::start(&executable, &endpoint);
    tokio::time::timeout(DEADLINE,async {
        let events=Arc::new(Mutex::new(Vec::<Value>::new()));
        let faults=Arc::new(Mutex::new(Vec::new()));
        let options=|arguments| {
            let events=events.clone();
            let faults=faults.clone();
            NativeMcpPeerOptions {
                endpoint:endpoint.clone(),executable:executable.clone(),arguments,
                on_event:Arc::new(move |event|events.lock().unwrap().push(event)),
                on_error:Arc::new(move |error|faults.lock().unwrap().push(error)),
            }
        };
        // Add an extra Native CLI parameter: actual runtime argc validation.
        let invalid=NativeMcpPeer::start(options(Some(vec!["--".into(),"mcp_client_runtime".into(),"unexpected".into()]))).await;
        let Err(error)=invalid else{panic!("Native invalid startup succeeded")};
        let raw=serde_json::to_value(&error).unwrap();
        eprintln!("actual startup failure: {raw}");
        assert_eq!(raw["operation"],"service_exit");
        assert_eq!(raw["data"][0]["code"],2);
        assert_eq!(raw["causes"][0]["source"],"mcp_runtime");
        assert_eq!(raw["causes"][0]["operation"],"arguments");
        faults.lock().unwrap().clear();
        events.lock().unwrap().clear();
        let peer=NativeMcpPeer::start(options(None)).await.expect("actual ready");
        assert_eq!(peer.route().endpoint,endpoint);
        assert!(peer.route().address.ends_with(".commands"));
        peer.check_ready().unwrap();
        let (list,error)=tokio::join!(peer.request("list",json!({})),peer.request("tools",json!({"server_id":"absent"})));
        assert_eq!(list.unwrap(),json!({"servers":[]}));
        let raw=serde_json::to_value(error.unwrap_err()).unwrap();
        eprintln!("actual correlated Native error: {raw}");
        assert_eq!(raw,json!({"source":"mcp_runtime","operation":"tools","type":"not_connected","message":"MCP is not connected","data":[{"server_id":"absent"}],"causes":[]}));
        assert_eq!(peer.request("list",json!({})).await.unwrap(),json!({"servers":[]}));
        let (a,b)=tokio::join!(peer.close(),peer.close());
        a.unwrap();b.unwrap();
        assert!(peer.check_ready().is_err());
        assert!(peer.request("list",json!({})).await.is_err());
        assert!(faults.lock().unwrap().is_empty(),"unexpected transport error");
        eprintln!("actual events: {:?}",events.lock().unwrap());
    }).await.expect("physical test deadline");
    hub.close();
    let final_hash = hash(&executable);
    assert_eq!(original, final_hash);
    eprintln!("Native SHA256 after={final_hash}");
}
