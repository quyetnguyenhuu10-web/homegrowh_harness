//! Real Native provider retry. Opt-in via the same executable contract as the
//! other Windows Native integration tests. No production endpoint or data.
#![cfg(windows)]
// Keep the wire-compatible structured HHError, as in the library.
#![allow(clippy::result_large_err)]

use hh_root_backend::{
    catalog::Catalog,
    http::Route,
    native_event_pipeline::NativeEventPipeline,
    native_registration::{PreparedModel, ProtocolRegistry},
    request_lifecycle::{RequestLifecycle, RequestPhase},
    resident_pool::ResidentPool,
    static_config::RootConfig,
    tool_broker::{SendOwner, ToolBrokerRoutes},
    ConversationId, HHError, SendId,
};
use http_body_util::{BodyExt, Full};
use hyper::{body::Bytes, service::service_fn, Response};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use std::{
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Arc,
    time::Duration,
};
use tokio::io::AsyncReadExt;
use uuid::Uuid;

struct Credential {
    executable: PathBuf,
    signature: String,
}

impl Credential {
    fn operation(&self, operation: &str) -> bool {
        let mut packet = json!({"operation":operation,"signature":self.signature});
        if operation == "set" {
            packet["value"] = json!("synthetic-loopback-retry-fixture");
        }
        let Ok(mut child) = Command::new(&self.executable)
            .args(["--", "credential"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
        else {
            return false;
        };
        let wrote = child
            .stdin
            .take()
            .is_some_and(|mut stdin| stdin.write_all(packet.to_string().as_bytes()).is_ok());
        wrote
            && child.wait_with_output().is_ok_and(|o| {
                o.status.success()
                    && serde_json::from_slice::<Value>(&o.stdout)
                        .is_ok_and(|v| v["value"] == true && v["error"]["type"] == "success")
            })
    }
}
impl Drop for Credential {
    fn drop(&mut self) {
        let _ = self.operation("erase");
    }
}

struct TempRoot(PathBuf);
impl Drop for TempRoot {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn fault(message: &str) -> HHError {
    HHError::root("retry_native", "protocol_error", message)
}

// Receive the complete POST before resetting it; no HTTP response bytes are
// sent. Restrict this fixture parser to the Native client's Content-Length
// framing and a small request.
async fn receive_post(socket: &mut tokio::net::TcpStream) -> Value {
    let mut bytes = Vec::new();
    let (header_end, body_len) = loop {
        let mut buf = [0u8; 4096];
        let n = socket.read(&mut buf).await.unwrap();
        assert!(n > 0);
        bytes.extend_from_slice(&buf[..n]);
        assert!(bytes.len() < 2 * 1024 * 1024);
        if let Some(i) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
            let headers = std::str::from_utf8(&bytes[..i]).unwrap();
            assert!(headers.starts_with("POST "));
            let length = headers
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length")
                        .then(|| value.trim().parse::<usize>().unwrap())
                })
                .expect("Native POST Content-Length");
            assert!(length < 1024 * 1024);
            break (i + 4, length);
        }
    };
    while bytes.len() < header_end + body_len {
        let mut buf = [0u8; 4096];
        let n = socket.read(&mut buf).await.unwrap();
        assert!(n > 0);
        bytes.extend_from_slice(&buf[..n]);
    }
    serde_json::from_slice(&bytes[header_end..header_end + body_len]).unwrap()
}

#[tokio::test]
async fn real_native_pre_response_reset_retries_with_new_turn_and_finishes_broker() {
    let Some(executable) = std::env::var_os("HH_G4_NATIVE_EXE") else {
        return;
    };
    let executable = PathBuf::from(executable);
    let credential = Credential {
        executable: executable.clone(),
        signature: format!("hh/test/retry-{}", Uuid::new_v4()),
    };
    assert!(credential.operation("set"));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut first, _) = listener.accept().await.unwrap();
        let original = receive_post(&mut first).await;
        assert!(original["messages"].as_array().unwrap().iter().any(|m|
            m["role"] == "system" && m["content"] == "  Retry guide: Tiếng Việt\n  "));
        #[allow(deprecated)]
        first.set_linger(Some(Duration::ZERO)).unwrap();
        drop(first);
        let (second, _) = listener.accept().await.unwrap();
        let expected = original["messages"].clone();
        hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(second),
            service_fn(move |request:hyper::Request<hyper::body::Incoming>| {
                let expected=expected.clone();
                async move {
                    let body=request.into_body().collect().await.unwrap().to_bytes();
                    let received:Value=serde_json::from_slice(&body).unwrap();
                    assert_eq!(received["messages"],expected,"retry must restore exact original model input");
                    assert!(received["messages"].as_array().unwrap().iter().any(|m|m["content"]=="retry fixture"));
                    let payload=concat!(
                        "data: {\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"RETRY_NATIVE_OK\"}}]}\n\n",
                        "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":4,\"total_tokens\":14}}\n\n",
                        "data: [DONE]\n\n");
                    Ok::<_,std::convert::Infallible>(Response::builder().header("content-type","text/event-stream")
                        .header("connection","close").body(Full::new(Bytes::from_static(payload.as_bytes()))).unwrap())
                }
            })).await.unwrap();
    });

    let temp = TempRoot(std::env::temp_dir().join(format!("hh-native-retry-{}", Uuid::new_v4())));
    std::fs::create_dir(&temp.0).unwrap();
    let catalog = Catalog::open(&temp.0, temp.0.join("catalog.sqlite")).unwrap();
    let owner = catalog.create(Some("retry-fixture")).unwrap();
    let repo = Path::new(env!("CARGO_MANIFEST_DIR"));
    let runtime_path = PathBuf::from(std::env::var_os("HH_G4_RUNTIME_CONFIG")
        .expect("Native fixture requires explicit HH_G4_RUNTIME_CONFIG"));
    let root = RootConfig {
        root: repo.into(),
        runtime_path,
        backend_config_path: repo.join("configs/backend.toml"),
        database_root: temp.0.clone(),
        catalog_db_path: temp.0.join("catalog.sqlite"),
        protocol_path: repo.join("configs/model_protocol.json"),
        native_executable: executable.clone(),
    };
    let registry = ProtocolRegistry::load(&root.protocol_path).unwrap();
    let prepared = json!({"provider":"openai","profile":{"vendor":"openai","endpoint":"chat_completions"},
    "staticConfig":{
        "model":{"id":"g4-native-retry","url":format!("http://{address}/v1/chat/completions"),
            "credential_signature":credential.signature,"provider_id":"hh-stress","protocol_id":"mock_chat","transport_id":"http_sse","transcript":false},
        "protocol":{"include_thinking_in_history":false},
        "conversation":{"compaction_prompt":"Summarize.","context_prompt":"  Retry guide: Tiếng Việt\n  "},
        "tools":{"definitions":[],"result_timeout_ms":5000},
        "context":{"limit_tokens":8192,"compact_threshold_tokens":4096},
        "runtime":{"session_timeout_ms":30000}
    }});
    let model = PreparedModel::from_chat(&prepared, &registry, &root).unwrap();
    let current = json!({"model_id":"g4-native-retry","messages":[{"role":"user","content":"retry fixture"}]});
    let conversation = ConversationId::parse(&owner.id).unwrap();
    let send = SendId::parse("retry-run").unwrap();
    let pool = ResidentPool::new(&executable, &root.runtime_path, 1).unwrap();
    let mut lease = pool
        .acquire(conversation.clone(), send.clone())
        .await
        .unwrap();
    let mut pipe =
        NativeEventPipeline::open(&owner, send.as_str(), 100, &root.protocol_path).unwrap();
    pipe.ingest_runtime(json!({"kind":"event","sequence":1000000,"timestamp_ms":1,"source":"host_desktop",
        "level":2,"type":"user_message","references":[],"data":{"input_id":"retry-run","role":"user","model_id":"g4-native-retry","provider":"openai","content":"retry fixture"}})).unwrap();

    let routes = Arc::new(ToolBrokerRoutes::new());
    let (broker, handle) = routes
        .open(SendOwner { conversation, send }, &executable)
        .await
        .unwrap();
    let config = model
        .build_registration_from_store(&owner, &current, broker.endpoint(), None)
        .unwrap();
    let runtime = lease.runtime();
    let pid = runtime.child_pid();
    let (emit, mut frames) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let broker_task = tokio::spawn(broker.run(pid, move |frame| {
        emit.send(frame.clone())
            .map_err(|_| fault("broker fixture closed"))
    }));
    let executor_routes = routes.clone();
    let executor = tokio::spawn(async move {
        let mut finishes = 0;
        while let Some(frame) = frames.recv().await {
            assert_eq!(
                frame["operation"], "executor.tool_finish",
                "no tools requested by fixture"
            );
            let native_id = &frame["args"]["packet"]["id"];
            let result = json!({"requestId":frame["requestId"],"operation":frame["operation"],
                "conversationId":frame["conversationId"],"sendId":frame["sendId"],
                "packet":{"version":1,"id":native_id,"operation":"finished","events":[],"value":true,"error":null}});
            executor_routes.execute(Route::ToolResult, result).await?;
            finishes += 1;
        }
        Ok::<usize, HHError>(finishes)
    });
    pipe.ingest(runtime.ready_event()).unwrap();
    let result: Result<(u64, u64), HHError> = async {
        let mut life = RequestLifecycle::new(runtime, &mut pipe, Duration::from_secs(8));
        life.register(config).await?;
        life.declare().await?;
        let original = life.start().await?;
        assert!(
            life.retry(3).await.is_err(),
            "retry before Native proof must be rejected"
        );
        let end = tokio::time::Instant::now() + Duration::from_secs(15);
        loop {
            match life.status().await {
                Err(e) if life.phase() == RequestPhase::RetryAvailable(original) => {
                    assert!(e.to_json().contains("request_retry_available"));
                    break;
                }
                Err(e) => return Err(e),
                Ok(s) => {
                    assert!(!s.model_finished);
                    assert_eq!(s.turn_id, original);
                }
            }
            if tokio::time::Instant::now() >= end {
                return Err(fault("no retry proof"));
            }
            match life.receive(Duration::from_millis(100)).await {
                Ok(_) => {}
                Err(e) if e.r#type == "timeout" => {}
                Err(e) => return Err(e),
            }
        }
        assert!(life.retry(0).await.is_err());
        let next = life.retry(3).await?;
        assert_ne!(original, next);
        let end = tokio::time::Instant::now() + Duration::from_secs(15);
        loop {
            let s = life.status().await?;
            assert_eq!(s.turn_id, next);
            assert_eq!(s.tools_seen, 0);
            if s.can_complete() {
                break;
            }
            if tokio::time::Instant::now() >= end {
                return Err(fault("retry did not complete"));
            }
            match life.receive(Duration::from_millis(100)).await {
                Ok(_) => {}
                Err(e) if e.r#type == "timeout" => {}
                Err(e) => return Err(e),
            }
        }
        life.complete().await?;
        assert_eq!(life.phase(), RequestPhase::Finished);
        life.close().await?;
        assert_eq!(life.phase(), RequestPhase::Closed);
        Ok((original, next))
    }
    .await;
    if result.is_err() {
        // Close this owned Native process only; don't leave the fixture stuck.
        let _ = lease.runtime().force_terminate_owned().await;
        server.abort();
    }
    handle.stop().await.unwrap();
    broker_task.await.unwrap().unwrap();
    let finishes = executor.await.unwrap().unwrap();
    routes.retire(&handle).unwrap();
    let (original, next) = result.unwrap();
    assert_eq!(finishes, 1);
    tokio::time::timeout(Duration::from_secs(3), server)
        .await
        .unwrap()
        .unwrap();
    lease.release().unwrap();
    pool.drain().await.unwrap();
    pipe.checkpoint().unwrap();
    pipe.flush().unwrap();
    let rows = pipe.store().raw_event_rows().unwrap();
    assert_eq!(
        rows.iter()
            .filter(|(_, kind, _)| kind == "request_retry_started")
            .count(),
        1
    );
    let history = pipe.store().read_normalized_history_all().unwrap();
    assert_eq!(
        history
            .iter()
            .filter(|m| m["role"] == "user" && m["content"] == "retry fixture")
            .count(),
        1
    );
    assert!(history
        .iter()
        .any(|m| m["role"] == "assistant" && m["content"] == "RETRY_NATIVE_OK"));
    println!(
        "Native retry {original} -> {next}; broker finish={finishes}; durable history verified"
    );
    assert!(credential.operation("erase"));
}
