//! Event-driven tests against actual loopback HTTP connections.
//! No production Root, no JS SDK, no state-polling or synthetic ACK.
use futures_util::StreamExt;
use hh_chat_backend::backend::root_endpoint_client::{ByteStream, RootEndpointClient, UploadBody};
use serde_json::{Value, json};
use std::{collections::BTreeMap, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};
use tokio_util::sync::CancellationToken;

const DEADLINE: Duration = Duration::from_secs(10);

#[tokio::test]
async fn custom_pre_abort_reason_preserved_and_first_reason_wins() {
    use hh_chat_backend::{
        backend::root_endpoint_client::RequestCancellation,
        dependencies::{error_contract::WireHhError, json_wire::WireValue},
    };
    let (listener, origin) = loopback().await;
    let client = RootEndpointClient::new(&origin, None).unwrap();
    let reason=WireHhError::from_http_json(WireValue::parse_js(
        r#"{"source":"caller","operation":"cancel","type":"state_error","message":"\ud800","data":[{"code":42,"id":9007199254740993}],"causes":[]}"#
    ).unwrap()).unwrap();
    let cancel = RequestCancellation::new();
    let clone = cancel.clone();
    cancel.cancel_with_error(reason.clone());
    clone.cancel_with_json(json!("later reason"));
    let operation = async {
        let error = client.send(json!({}), clone.signal()).await.unwrap_err();
        assert_eq!(error, reason);
        let json_reason = RequestCancellation::new();
        json_reason.cancel_with_json(
            json!({"message":"caller cancelled","code":42,"cause":"actual cause"}),
        );
        let error = client.list_conversations(&json_reason).await.unwrap_err();
        assert_eq!(error.message, "caller cancelled");
        assert_eq!(error.operation, "/v1/conversations");
        assert_eq!(error.data[0].get("code").unwrap(), &json!(42));
        assert_eq!(error.causes[0].message, "actual cause");
        let default = RequestCancellation::new();
        default.cancel();
        default.cancel_with_json(json!("later"));
        assert_eq!(
            client.send(json!({}), &default).await.unwrap_err().message,
            "Request cancelled"
        );
    };
    timeout(DEADLINE, async {
        tokio::select! {
            biased;
            _=listener.accept()=>panic!("pre-cancel reached actual server"),
            _=operation=>{},
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn custom_abort_before_headers_closes_actual_socket_without_replay() {
    use hh_chat_backend::{
        backend::root_endpoint_client::RequestCancellation,
        dependencies::error_contract::{HhError, WireHhError},
    };
    timeout(DEADLINE, async {
        let (listener, origin) = loopback().await;
        let client = RootEndpointClient::new(&origin, None).unwrap();
        let cancel = RequestCancellation::new();
        let signal = cancel.signal();
        let (seen, admitted) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let req = request(&mut socket).await;
            assert!(req.line.starts_with("POST "));
            seen.send(()).unwrap();
            let mut byte = [0; 1];
            match socket.read(&mut byte).await {
                Ok(0) => {}
                Err(e)
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::ConnectionAborted
                    ) => {}
                other => panic!("expected actual connection close: {other:?}"),
            }
        });
        let call = tokio::spawn(async move { client.send(json!({}), signal).await });
        admitted.await.unwrap();
        let reason: WireHhError =
            HhError::new("caller", "cancel", "state_error", "stop mutation").into();
        cancel.cancel_with_error(reason.clone());
        assert_eq!(call.await.unwrap().unwrap_err(), reason);
        server.await.unwrap();
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn custom_abort_after_sse_admission_keeps_reason_and_real_eof() {
    use hh_chat_backend::{
        backend::root_endpoint_client::RequestCancellation,
        dependencies::error_contract::{HhError, WireHhError},
    };
    timeout(DEADLINE,async{
        let (listener,origin)=loopback().await;
        let client=RootEndpointClient::new(&origin,None).unwrap();
        let server=tokio::spawn(async move{
            let(mut socket,_)=listener.accept().await.unwrap();
            request(&mut socket).await;
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n9\r\ndata: 1\n\n\r\n").await.unwrap();
            let mut byte=[0;1];
            match socket.read(&mut byte).await {
                Ok(0)=>{},
                Err(e) if matches!(e.kind(),std::io::ErrorKind::ConnectionReset|std::io::ErrorKind::ConnectionAborted)=>{},
                other=>panic!("expected actual connection close: {other:?}")
            }
        });
        let cancel=RequestCancellation::new();
        let mut stream=client.events(None,&cancel).await.unwrap();
        assert_eq!(stream.next().await.unwrap().unwrap().as_ref(),b"data: 1\n\n");
        let reason:WireHhError=HhError::new("caller","stop_stream","state_error","explicit abort").into();
        cancel.cancel_with_error(reason.clone());
        server.await.unwrap();
        assert_eq!(stream.next().await.unwrap().unwrap_err(),reason);
        assert!(stream.next().await.is_none());
    }).await.unwrap();
}

#[tokio::test]
async fn js_json_observation_roundtrip_and_wire_error() {
    timeout(DEADLINE, async {
        let (listener, endpoint)=loopback().await;
        let server=tokio::spawn(async move {
            let (mut socket,_)=listener.accept().await.unwrap();
            let _=request(&mut socket).await;
            respond(&mut socket,"200 OK","application/json",br#"{"value":{"n":9007199254740993,"\ud800":"\udc00","z":-0,"inf":1e400},"error":null}"#).await;
            let (mut socket,_)=listener.accept().await.unwrap();
            let req=request(&mut socket).await;
            assert_eq!(req.body,br#"{"n":9007199254740992,"\ud800":"\udc00","z":0,"inf":null}"#);
            respond(&mut socket,"400 Bad Request","application/json",br#"{"value":null,"error":{"source":"root","operation":"send","type":"exception","message":"\ud800","data":[9007199254740993],"causes":[]}}"#).await;
        });
        let client=RootEndpointClient::new(&endpoint,None).unwrap();
        let cancel=CancellationToken::new();
        let value=client.list_conversations(&cancel).await.unwrap();
        assert_eq!(value.get("n").unwrap().as_number().unwrap().source_lexeme(),"9007199254740993");
        let error=client.send(value,&cancel).await.unwrap_err();
        assert_eq!(error.message.utf16().as_ref(),&[0xd800]);
        assert_eq!(error.data[0].as_number().unwrap().source_lexeme(),"9007199254740993");
        assert!(serde_json::to_string(&error).unwrap().contains(r#""message":"\ud800""#));
        server.await.unwrap();
    }).await.unwrap();
}

#[derive(Debug)]
struct Request {
    line: String,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
}

async fn request(socket: &mut TcpStream) -> Request {
    let mut buffer = Vec::new();
    let end = loop {
        if let Some(index) = buffer.windows(4).position(|bytes| bytes == b"\r\n\r\n") {
            break index + 4;
        }
        assert!(buffer.len() < 64 * 1024);
        let mut bytes = [0; 8192];
        let count = socket.read(&mut bytes).await.unwrap();
        assert_ne!(count, 0, "EOF before complete HTTP request header");
        buffer.extend_from_slice(&bytes[..count]);
    };
    let header = std::str::from_utf8(&buffer[..end - 4]).unwrap();
    let mut lines = header.split("\r\n");
    let line = lines.next().unwrap().to_owned();
    let headers: BTreeMap<_, _> = lines
        .map(|line| {
            let (name, value) = line.split_once(':').unwrap();
            (name.to_ascii_lowercase(), value.trim().to_owned())
        })
        .collect();
    let length = headers
        .get("content-length")
        .map(|v| v.parse::<usize>().unwrap())
        .unwrap_or(0);
    let mut body = buffer.split_off(end);
    if headers
        .get("transfer-encoding")
        .is_some_and(|value| value == "chunked")
    {
        let mut decoded = Vec::new();
        loop {
            let line_end = loop {
                if let Some(index) = body.windows(2).position(|bytes| bytes == b"\r\n") {
                    break index;
                }
                let mut chunk = [0; 8192];
                let count = socket.read(&mut chunk).await.unwrap();
                assert_ne!(count, 0);
                body.extend_from_slice(&chunk[..count]);
            };
            let size =
                usize::from_str_radix(std::str::from_utf8(&body[..line_end]).unwrap(), 16).unwrap();
            body.drain(..line_end + 2);
            while body.len() < size + 2 {
                let mut chunk = [0; 8192];
                let count = socket.read(&mut chunk).await.unwrap();
                assert_ne!(count, 0);
                body.extend_from_slice(&chunk[..count]);
            }
            assert_eq!(&body[size..size + 2], b"\r\n");
            if size == 0 {
                break;
            }
            decoded.extend_from_slice(&body[..size]);
            body.drain(..size + 2);
        }
        return Request {
            line,
            headers,
            body: decoded,
        };
    }
    while body.len() < length {
        let mut bytes = [0; 8192];
        let count = socket.read(&mut bytes).await.unwrap();
        assert_ne!(count, 0, "EOF before complete request body");
        body.extend_from_slice(&bytes[..count]);
    }
    assert_eq!(body.len(), length);
    Request {
        line,
        headers,
        body,
    }
}

async fn respond(socket: &mut TcpStream, status: &str, mime: &str, body: &[u8]) {
    let header = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    socket.write_all(header.as_bytes()).await.unwrap();
    socket.write_all(body).await.unwrap();
    socket.shutdown().await.unwrap();
}

async fn loopback() -> (TcpListener, String) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    (listener, origin)
}

async fn collect(mut body: ByteStream) -> Vec<u8> {
    let mut bytes = Vec::new();
    while let Some(item) = body.next().await {
        bytes.extend_from_slice(&item.unwrap());
    }
    bytes
}

#[tokio::test]
async fn origin_and_auth_validation() {
    for origin in [
        "http://127.0.0.1:12",
        "http://[::1]:12",
        "http://127.0.0.1/?#",
        "http://2130706433:12",
    ] {
        assert!(RootEndpointClient::new(origin, None).is_ok(), "{origin}");
    }
    for origin in [
        "not a url",
        "http://localhost:12",
        "http://192.0.2.1",
        "http://127.0.0.1/a",
        "http://127.0.0.1/?x",
        "http://127.0.0.1/#x",
        "http://u:p@127.0.0.1",
        "https://example.invalid",
        "ftp://127.0.0.1",
    ] {
        let err = RootEndpointClient::new(origin, None).err().expect(origin);
        assert_eq!(err.operation, "root_endpoint");
        assert_eq!(err.kind, "protocol_error");
    }
    let token = "ab".repeat(32);
    assert!(RootEndpointClient::new("https://example.invalid", Some(&token)).is_ok());
    for bad in ["", "ABC", &"A".repeat(64), &"g".repeat(64)] {
        assert!(RootEndpointClient::new("http://127.0.0.1", Some(bad)).is_err());
    }
}

#[tokio::test]
async fn all_json_routes_exact_method_headers_body() {
    timeout(DEADLINE, async {
        let (listener, origin) = loopback().await;
        let token = "ab".repeat(32);
        let auth = format!("Bearer {token}");
        let client = RootEndpointClient::new(&origin, Some(&token)).unwrap();
        let input = json!({"conversationId":"chat-1","text":"Việt 🦀","id":"18446744073709551615"});
        let expected = input.clone();
        let server = tokio::spawn(async move {
            let routes = [
                ("GET", "/v1/conversations"), ("POST", "/v1/conversations"),
                ("POST", "/v1/conversation/history"), ("POST", "/v1/session/states"),
                ("POST", "/v1/conversation/title"), ("POST", "/v1/conversation/delete"),
                ("POST", "/v1/session/send"), ("POST", "/v1/session/control"),
                ("POST", "/v1/session/input"), ("POST", "/v1/session/transcript"),
                ("POST", "/v1/session/feedback"), ("POST", "/v1/conversation/terminal/output"),
                ("POST", "/v1/conversation/terminal/history"), ("POST", "/v1/tool/progress"),
                ("POST", "/v1/tool/result"),
            ];
            for (method, path) in routes {
                let (mut socket, _) = listener.accept().await.unwrap();
                let req = request(&mut socket).await;
                assert_eq!(req.line, format!("{method} {path} HTTP/1.1"));
                assert_eq!(req.headers["authorization"], auth);
                assert_eq!(req.headers["accept"], "application/json");
                if method == "POST" {
                    assert_eq!(req.headers["content-type"], "application/json");
                    assert_eq!(serde_json::from_slice::<Value>(&req.body).unwrap(), expected);
                } else { assert!(req.body.is_empty()); assert!(!req.headers.contains_key("content-type")); }
                respond(&mut socket, "200 OK", "application/json", br#"{"value":{"ok":true},"error":null}"#).await;
            }
        });
        let cancel = CancellationToken::new();
        assert_eq!(client.list_conversations(&cancel).await.unwrap(), json!({"ok":true}));
        macro_rules! check { ($($method:ident),+) => { $(assert_eq!(client.$method(input.clone(), &cancel).await.unwrap(), json!({"ok":true}));)+ }; }
        check!(create_conversation, read_history, read_send_states, rename_conversation, delete_conversation, send, control, enqueue_input, transcript, feedback, terminal_output, terminal_history, tool_progress, tool_result);
        server.await.unwrap();
    }).await.unwrap();
}

#[tokio::test]
async fn exact_result_validation_and_remote_error_passthrough() {
    timeout(DEADLINE, async {
        let (listener, origin) = loopback().await;
        let client = RootEndpointClient::new(&origin, None).unwrap();
        let remote = json!({"source":"native","operation":"grant","type":"system_error","message":"denied","data":[{"code":5,"raw":"18446744073709551615"}],"causes":[{"source":"os","operation":"open","type":"system_error","message":"access denied","data":[{"code":5}],"causes":[]}]});
        let error_response = serde_json::to_vec(&json!({"value":null,"error":remote})).unwrap();
        let malformed = [
            br#"null"#.to_vec(),
            br#"{"value":null,"error":null,"extra":1}"#.to_vec(),
            br#"{"value":null}"#.to_vec(),
            br#"{"value":null,"error":["x","y","z","m",[],[]]}"#.to_vec(),
            br#"{"value":1,"error":{"source":"a","operation":"b","type":"c","message":"d","data":[],"causes":[]}}"#.to_vec(),
            br#"{"value":null,"error":{"source":"a","operation":"b","type":"c","message":"d","data":[],"causes":[null]}}"#.to_vec(),
        ];
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            assert!(!request(&mut socket).await.headers.contains_key("authorization"));
            respond(&mut socket, "403 Forbidden", "application/json", &error_response).await;
            for body in malformed {
                let (mut socket, _) = listener.accept().await.unwrap();
                request(&mut socket).await;
                respond(&mut socket, "200 OK", "application/json", &body).await;
            }
            let (mut socket, _) = listener.accept().await.unwrap();
            request(&mut socket).await;
            respond(&mut socket, "500 Internal Server Error", "application/json", br#"{"value":1,"error":null}"#).await;
            let (mut socket, _) = listener.accept().await.unwrap();
            request(&mut socket).await;
            respond(&mut socket, "200 OK", "application/json", b"not json").await;
        });
        let cancel = CancellationToken::new();
        let error = client.send(json!({}), &cancel).await.unwrap_err();
        assert_eq!(serde_json::to_value(error).unwrap(), remote);
        for _ in 0..7 {
            let error = client.send(json!({}), &cancel).await.unwrap_err();
            assert_eq!(error.message, "Root returned an invalid Result");
            assert_eq!(error.operation, "/v1/session/send");
        }
        assert_eq!(client.send(json!({}), &cancel).await.unwrap_err().message, "Root response did not contain UTF-8 JSON");
        server.await.unwrap();
    }).await.unwrap();
}

#[tokio::test]
async fn attachments_and_sse_preserve_bytes_and_cursor() {
    timeout(DEADLINE, async {
        let (listener, origin) = loopback().await;
        let client = RootEndpointClient::new(&origin, None).unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let req = request(&mut socket).await;
            assert_eq!(
                req.line,
                "POST /v1/conversation/a%2Fb%20%E8%B6%8A/image HTTP/1.1"
            );
            assert_eq!(req.headers["content-type"], "application/octet-stream");
            assert_eq!(req.body, [0, 255, 128, 1]);
            respond(
                &mut socket,
                "201 Created",
                "application/json",
                br#"{"value":"image-id","error":null}"#,
            )
            .await;
            let (mut socket, _) = listener.accept().await.unwrap();
            let req = request(&mut socket).await;
            assert_eq!(
                req.line,
                "GET /v1/conversation/a%2Fb%20%E8%B6%8A/database HTTP/1.1"
            );
            respond(
                &mut socket,
                "200 OK",
                "application/vnd.sqlite3",
                b"SQLite format 3\0\xff",
            )
            .await;
            let (mut socket, _) = listener.accept().await.unwrap();
            let req = request(&mut socket).await;
            assert_eq!(
                req.line,
                "GET /v1/conversation/a%2Fb%20%E8%B6%8A/image/x%3Fy%23z HTTP/1.1"
            );
            respond(
                &mut socket,
                "200 OK",
                "image/png",
                &[137, 80, 78, 71, 0, 255],
            )
            .await;
            let (mut socket, _) = listener.accept().await.unwrap();
            let req = request(&mut socket).await;
            assert_eq!(req.line, "GET /session-events HTTP/1.1");
            assert_eq!(req.headers["last-event-id"], "18446744073709551615");
            assert_eq!(req.headers["accept"], "text/event-stream");
            respond(
                &mut socket,
                "200 OK",
                "Text/Event-Stream; charset=utf-8",
                b"id: 1\ndata: {}\n\n",
            )
            .await;
            let (mut socket, _) = listener.accept().await.unwrap();
            request(&mut socket).await;
            respond(&mut socket, "200 OK", "image/png; charset=utf-8", b"x").await;
            let (mut socket, _) = listener.accept().await.unwrap();
            request(&mut socket).await;
            respond(
                &mut socket,
                "500 Internal Server Error",
                "application/json",
                b"invalid JSON",
            )
            .await;
        });
        let cancel = CancellationToken::new();
        assert_eq!(
            client
                .upload_image("a/b 越", vec![0, 255, 128, 1], &cancel)
                .await
                .unwrap(),
            json!("image-id")
        );
        assert_eq!(
            collect(client.export_database("a/b 越", &cancel).await.unwrap()).await,
            b"SQLite format 3\0\xff"
        );
        let image = client.read_image("a/b 越", "x?y#z", &cancel).await.unwrap();
        assert_eq!(image.mime, "image/png");
        assert_eq!(collect(image.body).await, [137, 80, 78, 71, 0, 255]);
        assert_eq!(
            collect(
                client
                    .events(Some(" \t18446744073709551615\t "), &cancel)
                    .await
                    .unwrap()
            )
            .await,
            b"id: 1\ndata: {}\n\n"
        );
        assert_eq!(
            client
                .read_image("id", "id", &cancel)
                .await
                .err()
                .unwrap()
                .message,
            "Root returned an invalid image response"
        );
        let error = client.events(None, &cancel).await.err().unwrap();
        assert_eq!(error.operation, "session_events");
        assert_eq!(error.data, vec![json!({"status":500})]);
        server.await.unwrap();
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn catalog_retries_real_connection_failure_only() {
    timeout(DEADLINE, async {
        let (listener, origin) = loopback().await;
        let client = RootEndpointClient::new(&origin, None).unwrap();
        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut socket, _) = listener.accept().await.unwrap();
                assert_eq!(
                    request(&mut socket).await.line,
                    "GET /v1/conversations HTTP/1.1"
                );
                // Actual connection closure after the full request, before any response.
                drop(socket);
            }
            let (mut socket, _) = listener.accept().await.unwrap();
            assert_eq!(
                request(&mut socket).await.line,
                "GET /v1/conversations HTTP/1.1"
            );
            respond(
                &mut socket,
                "200 OK",
                "application/json",
                br#"{"value":[1],"error":null}"#,
            )
            .await;
        });
        assert_eq!(
            client
                .list_conversations(&CancellationToken::new())
                .await
                .unwrap(),
            json!([1])
        );
        server.await.unwrap();
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn mutation_ambiguous_transport_failure_is_not_replayed() {
    timeout(DEADLINE, async {
        let (listener, origin) = loopback().await;
        let client = RootEndpointClient::new(&origin, None).unwrap();
        let cancel = CancellationToken::new();
        let send = client.tool_result(json!({"id":"result-1"}), &cancel);
        let serve = async {
            let (mut socket, _) = listener.accept().await.unwrap();
            let req = request(&mut socket).await;
            assert_eq!(req.line, "POST /v1/tool/result HTTP/1.1");
            assert_eq!(
                serde_json::from_slice::<Value>(&req.body).unwrap(),
                json!({"id":"result-1"})
            );
            drop(socket);
            // Any replay before the request settles is an architectural failure.
            let _ = listener.accept().await.unwrap();
            panic!("mutating tool-result POST replayed");
        };
        tokio::pin!(serve);
        let result = tokio::select! {
            biased;
            _ = &mut serve => unreachable!(),
            result = send => result,
        };
        let error = result.unwrap_err();
        assert_eq!(error.operation, "/v1/tool/result");
        assert_ne!(error.kind, "protocol_error");
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn cancelled_sse_drops_actual_open_socket() {
    timeout(DEADLINE, async {
        let (listener, origin) = loopback().await;
        let client = RootEndpointClient::new(&origin, None).unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            request(&mut socket).await;
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n9\r\ndata: 1\n\n\r\n").await.unwrap();
            let mut bytes = [0;1];
            // Actual EOF or reset, not a synthetic completion/timeout heuristic.
            match socket.read(&mut bytes).await {
                Ok(0) => {},
                Err(error) if error.kind() == std::io::ErrorKind::ConnectionReset => {},
                other => panic!("expected client socket closure, got {other:?}"),
            }
        });
        let cancel = CancellationToken::new();
        let mut events = client.events(None, &cancel).await.unwrap();
        assert_eq!(events.next().await.unwrap().unwrap().as_ref(), b"data: 1\n\n");
        cancel.cancel();
        // Driver must close the socket even while the consumer is not reading.
        server.await.unwrap();
        assert!(events.next().await.unwrap().is_err());
        assert!(events.next().await.is_none());
    }).await.unwrap();
}

#[tokio::test]
async fn no_idle_pool_and_no_redirect_follow() {
    timeout(DEADLINE, async {
        let (listener, origin) = loopback().await;
        let (redirect_target, target_url) = loopback().await;
        let token = "aa".repeat(32);
        let client = RootEndpointClient::new(&origin,Some(&token)).unwrap();
        let server = tokio::spawn(async move {
            let (mut socket,_) = listener.accept().await.unwrap();
            let req = request(&mut socket).await;
            assert_eq!(req.headers["connection"], "close");
            assert_eq!(req.headers["accept-encoding"], "gzip, deflate");
            let body = br#"{"value":true,"error":null}"#;
            socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n",body.len()).as_bytes()).await.unwrap();
            socket.write_all(body).await.unwrap();
            let mut probe = [0;1];
            match socket.read(&mut probe).await {
                Ok(0) => {},
                Err(error) if error.kind()==std::io::ErrorKind::ConnectionReset => {},
                other => panic!("idle connection retained: {other:?}"),
            }
            let (mut socket,_) = listener.accept().await.unwrap();
            let req = request(&mut socket).await;
            assert!(req.headers.contains_key("authorization"));
            socket.write_all(format!("HTTP/1.1 302 Found\r\nLocation: {target_url}/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
        });
        let cancel = CancellationToken::new();
        assert_eq!(client.list_conversations(&cancel).await.unwrap(), true);
        let err = tokio::select! {
            biased;
            _ = redirect_target.accept() => panic!("redirect followed or credentials forwarded"),
            result = client.send(json!({}),&cancel) => result.unwrap_err(),
        };
        assert_eq!(err.message,"Root redirect forbidden");
        server.await.unwrap();
    }).await.unwrap();
}

#[tokio::test]
async fn streaming_upload_and_parallel_identity() {
    timeout(DEADLINE, async {
        let (listener, origin) = loopback().await;
        let client = RootEndpointClient::new(&origin, None).unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let req = request(&mut socket).await;
            assert_eq!(req.line, "POST /v1/conversation/c/image HTTP/1.1");
            assert_eq!(req.headers["transfer-encoding"], "chunked");
            assert_eq!(req.body, [0, 255, 13, 10, 1, 2, 128]);
            respond(
                &mut socket,
                "200 OK",
                "application/json",
                br#"{"value":"uploaded","error":null}"#,
            )
            .await;
            let mut pending = Vec::new();
            for _ in 0..32 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let req = request(&mut socket).await;
                assert_eq!(req.line, "POST /v1/session/states HTTP/1.1");
                let input: Value = serde_json::from_slice(&req.body).unwrap();
                pending.push((socket, input));
            }
            // Deliberately complete in reverse admission order.
            for (mut socket, input) in pending.into_iter().rev() {
                let body = serde_json::to_vec(&json!({"value":input,"error":null})).unwrap();
                respond(&mut socket, "200 OK", "application/json", &body).await;
            }
        });
        let chunks = futures_util::stream::iter([
            Ok::<_, std::io::Error>(bytes::Bytes::from_static(&[0, 255, 13, 10])),
            Ok(bytes::Bytes::from_static(&[1, 2, 128])),
        ]);
        let cancel = CancellationToken::new();
        assert_eq!(
            client
                .upload_image("c", UploadBody::from_stream(chunks), &cancel)
                .await
                .unwrap(),
            "uploaded"
        );
        let operations = (0..32).map(|id| {
            let client = client.clone();
            let cancel = cancel.clone();
            async move {
                let input = json!({"sendId":format!("send-{id}")});
                assert_eq!(
                    client
                        .read_send_states(input.clone(), &cancel)
                        .await
                        .unwrap(),
                    input
                );
            }
        });
        futures_util::future::join_all(operations).await;
        server.await.unwrap();
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn pre_cancel_and_oversize_reject_before_any_request() {
    let (listener, origin) = loopback().await;
    let client = RootEndpointClient::new(&origin, None).unwrap();
    let cancel = CancellationToken::new();
    cancel.cancel();
    let live = CancellationToken::new();
    let operation = async {
        let error = client.send(json!({}), &cancel).await.unwrap_err();
        assert_eq!(error.message, "Request cancelled");
        let error = client
            .send(json!({"text":"x".repeat(16*1024*1024)}), &live)
            .await
            .unwrap_err();
        assert_eq!(error.message, "Root request exceeds 16 MiB");
    };
    timeout(DEADLINE, async {
        tokio::select! {
            biased;
            _ = listener.accept() => panic!("rejected request reached Root"),
            _ = operation => {},
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn fetch_response_codings_preserve_json_binary_and_error_semantics() {
    use async_compression::tokio::bufread::{
        BrotliEncoder, DeflateEncoder, GzipEncoder, ZlibEncoder, ZstdEncoder,
    };
    async fn encode(coding: &str, source: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        match coding {
            "gzip" => GzipEncoder::new(source).read_to_end(&mut out).await,
            "deflate" => DeflateEncoder::new(source).read_to_end(&mut out).await,
            "zlib" => ZlibEncoder::new(source).read_to_end(&mut out).await,
            "br" => BrotliEncoder::new(source).read_to_end(&mut out).await,
            "zstd" => ZstdEncoder::new(source).read_to_end(&mut out).await,
            _ => unreachable!(),
        }
        .unwrap();
        out
    }
    timeout(DEADLINE, async {
        let (listener, origin) = loopback().await;
        let client = RootEndpointClient::new(&origin, None).unwrap();
        let server = tokio::spawn(async move {
            let payload = br#"{"value":{"ok":true},"error":null}"#;
            let gz = encode("gzip", payload).await;
            let cases = [
                ("GZIP", gz.clone()),
                ("x-gzip", gz.clone()),
                ("deflate", encode("deflate", payload).await),
                ("deflate", encode("zlib", payload).await),
                ("br", encode("br", payload).await),
                ("zstd", encode("zstd", payload).await),
                ("gzip, br", encode("br", &gz).await),
                ("unknown, gzip", payload.to_vec()),
                ("identity", payload.to_vec()),
            ];
            for (coding, body) in cases {
                let (mut socket, _) = listener.accept().await.unwrap();
                let req = request(&mut socket).await;
                assert_eq!(req.headers["accept-encoding"], "gzip, deflate");
                socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Encoding: {coding}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",body.len()).as_bytes()).await.unwrap();
                // Fragmented writes exercise streaming decoder input.
                for part in body.chunks(3) {
                    socket.write_all(part).await.unwrap();
                }
                socket.shutdown().await.unwrap();
            }
            let (mut socket, _) = listener.accept().await.unwrap();
            request(&mut socket).await;
            let body = encode("gzip", &[0, 255, 137, 13, 10]).await;
            socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",body.len()).as_bytes()).await.unwrap();
            socket.write_all(&body).await.unwrap();
            socket.shutdown().await.unwrap();

            let (mut socket, _) = listener.accept().await.unwrap();
            request(&mut socket).await;
            let body = encode("br", br#"{"value":null,"error":{"source":"root","operation":"send","type":"denied","message":"real error","data":[],"causes":[]}}"#).await;
            socket.write_all(format!("HTTP/1.1 403 Forbidden\r\nContent-Encoding: br\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",body.len()).as_bytes()).await.unwrap();
            socket.write_all(&body).await.unwrap();
            socket.shutdown().await.unwrap();
            let (mut socket, _) = listener.accept().await.unwrap();
            request(&mut socket).await;
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: 3\r\nConnection: close\r\n\r\nbad").await.unwrap();
            socket.shutdown().await.unwrap();
        });
        let cancel = CancellationToken::new();
        for _ in 0..9 {
            assert_eq!(client.send(json!({}), &cancel).await.unwrap(), json!({"ok":true}));
        }
        let image = client.read_image("conversation","image", &cancel).await.unwrap();
        assert_eq!(collect(image.body).await, [0, 255, 137, 13, 10]);
        let error = client.send(json!({}), &cancel).await.unwrap_err();
        assert_eq!(error.source, "root");
        assert_eq!(error.message, "real error");
        assert_eq!(client.send(json!({}), &cancel).await.unwrap_err().message, "Root response did not contain UTF-8 JSON");
        server.await.unwrap();
    }).await.unwrap();
}

// Fixed Node v24.19.0 zlib fixtures; expected prefix lengths were measured
// with Z_SYNC_FLUSH / BROTLI_OPERATION_FLUSH for every cut of "hello world".
fn hex_bytes(hex: &str) -> Vec<u8> {
    hex.as_bytes()
        .chunks_exact(2)
        .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
        .collect()
}

async fn encoded_response(
    socket: &mut TcpStream,
    mime: &str,
    coding: &str,
    bytes: &[u8],
    declared_len: usize,
) {
    request(socket).await;
    socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Encoding: {coding}\r\nContent-Length: {declared_len}\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
    socket.write_all(bytes).await.unwrap();
    socket.shutdown().await.unwrap();
}

#[tokio::test]
async fn fetch_clean_http_eof_all_codec_prefixes() {
    timeout(DEADLINE, async {
        let (listener, origin) = loopback().await;
        let client = RootEndpointClient::new(&origin, None).unwrap();
        let fixtures = [
            (
                "gzip",
                hex_bytes("1f8b080000000000000acb48cdc9c95728cf2fca49010085114a0d0b000000"),
                11usize,
            ),
            (
                "deflate",
                hex_bytes("789ccb48cdc9c95728cf2fca4901001a0b045d"),
                3usize,
            ),
            ("deflate", hex_bytes("cb48cdc9c95728cf2fca490100"), 1usize),
            ("br", hex_bytes("0b058068656c6c6f20776f726c6403"), 3usize),
        ];
        let cases: Vec<_> = fixtures
            .into_iter()
            .flat_map(|(coding, bytes, offset)| {
                (0..=bytes.len()).map(move |n| {
                    (
                        coding,
                        bytes[..n].to_vec(),
                        n.saturating_sub(offset).min(11),
                    )
                })
            })
            .collect();
        let expected: Vec<_> = cases.iter().map(|(_, _, n)| *n).collect();
        let server = tokio::spawn(async move {
            for (coding, bytes, _) in cases {
                let (mut socket, _) = listener.accept().await.unwrap();
                encoded_response(&mut socket, "image/png", coding, &bytes, bytes.len()).await;
            }
        });
        for n in expected {
            let image = client
                .read_image("c", "i", &CancellationToken::new())
                .await
                .unwrap();
            assert_eq!(collect(image.body).await, b"hello world"[..n]);
        }
        server.await.unwrap();
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn fetch_complete_entity_vs_http_truncation_crc_and_encoding_chain() {
    timeout(DEADLINE, async {
        let (listener, origin) = loopback().await;
        let client = RootEndpointClient::new(&origin, None).unwrap();
        let gzip = hex_bytes("1f8b080000000000000aab562a4bcc294d55b2aa56cacf56b22a292a4dadd5514a2d2aca2f52b2ca2bcdc9a9050056a430a122000000");
        let cut = gzip[..gzip.len()-4].to_vec();
        let mut bad_crc = gzip.clone();
        let crc = bad_crc.len()-8;
        bad_crc[crc] ^= 1;
        let chain = hex_bytes("8b18801f8b080000000000000aab562a4bcc294d55b2aa56cacf56b22a292a4dadd5514a2d2aca2f52b2ca2bcdc9a9050056a430a103");
        let chain_len = chain.len();
        let mut concatenated = gzip.clone();
        concatenated.extend_from_slice(&gzip);
        let mut padded = gzip.clone();
        padded.extend_from_slice(&[0, 1, 2]);
        let mut junk = gzip.clone();
        junk.extend_from_slice(&[1, 2]);
        let cases = [
            ("gzip", cut.clone(), cut.len()),
            ("gzip", cut.clone(), gzip.len()),
            ("gzip", gzip.clone(), gzip.len()+4),
            ("gzip", bad_crc.clone(), bad_crc.len()),
            ("gzip", bad_crc[..bad_crc.len()-4].to_vec(), bad_crc.len()-4),
            ("gzip, br", chain.clone(), chain_len),
            ("gzip, br", chain, chain_len+4),
            ("br", vec![255,255,255], 3),
            ("gzip", concatenated.clone(), concatenated.len()),
            ("gzip", padded.clone(), padded.len()),
            ("gzip", junk.clone(), junk.len()),
        ];
        let server = tokio::spawn(async move {
            for (coding, bytes, declared) in cases {
                let (mut socket, _) = listener.accept().await.unwrap();
                encoded_response(&mut socket, "image/png", coding, &bytes, declared).await;
            }
        });
        let payload = br#"{"value":{"ok":true},"error":null}"#;
        let cancel = CancellationToken::new();
        for (index, ok) in [true,false,false,false,false,true,false,false,true,true,false].into_iter().enumerate() {
            let mut image = client.read_image("c","i",&cancel).await.unwrap().body;
            let mut data = Vec::new();
            let mut failed = false;
            while let Some(item) = image.next().await {
                match item {
                    Ok(chunk) => data.extend_from_slice(&chunk),
                    Err(error) => {
                        assert_eq!(error.operation, "/v1/conversation/c/image/i");
                        failed = true;
                        break;
                    }
                }
            }
            assert_eq!(!failed, ok, "case {index}");
            if ok {
                let expected = if index == 8 { payload.repeat(2) } else { payload.to_vec() };
                assert_eq!(data, expected, "case {index}");
            }
        }
        server.await.unwrap();
    }).await.unwrap();
}

#[tokio::test]
async fn cancelled_encoded_stream_closes_transport_without_fake_eof() {
    timeout(DEADLINE, async {
        let (listener, origin) = loopback().await;
        let client = RootEndpointClient::new(&origin, None).unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            request(&mut socket).await;
            // Complete member, but the HTTP entity is still open.
            let gzip = hex_bytes("1f8b080000000000000acb48cdc9c95728cf2fca49010085114a0d0b000000");
            socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\n\r\n", gzip.len()+20).as_bytes()).await.unwrap();
            socket.write_all(&gzip).await.unwrap();
            let mut probe = [0; 1];
            match socket.read(&mut probe).await {
                Ok(0) => {},
                Err(error) if error.kind() == std::io::ErrorKind::ConnectionReset => {},
                other => panic!("expected actual client closure: {other:?}"),
            }
        });
        let cancel = CancellationToken::new();
        let mut events = client.events(None,&cancel).await.unwrap();
        let mut received = Vec::new();
        while received.len() < 11 {
            received.extend_from_slice(&events.next().await.unwrap().unwrap());
        }
        assert_eq!(received, b"hello world");
        cancel.cancel();
        server.await.unwrap();
        assert!(events.next().await.unwrap().is_err());
        assert!(events.next().await.is_none());
    }).await.unwrap();
}

#[tokio::test]
async fn compressed_chain_drains_bounded_output_before_transport_eof() {
    use async_compression::tokio::bufread::{BrotliEncoder, GzipEncoder};
    timeout(DEADLINE, async {
        let (listener, origin) = loopback().await;
        let client = RootEndpointClient::new(&origin, None).unwrap();
        let data = vec![b'x'; 128 * 1024 + 1];
        let mut inner = Vec::new();
        GzipEncoder::new(&data[..]).read_to_end(&mut inner).await.unwrap();
        let mut outer = Vec::new();
        BrotliEncoder::new(&inner[..]).read_to_end(&mut outer).await.unwrap();
        let (received, release) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            request(&mut socket).await;
            // Keep the HTTP entity open until the full decoded payload has
            // actually reached the caller, even though it exceeds one buffer.
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Encoding: gzip, br\r\nTransfer-Encoding: chunked\r\n\r\n").await.unwrap();
            socket.write_all(format!("{:x}\r\n",outer.len()).as_bytes()).await.unwrap();
            socket.write_all(&outer).await.unwrap();
            socket.write_all(b"\r\n").await.unwrap();
            release.await.unwrap();
            socket.write_all(b"0\r\n\r\n").await.unwrap();
            socket.shutdown().await.unwrap();
        });
        let cancel = CancellationToken::new();
        let mut events = client.events(None,&cancel).await.unwrap();
        let mut actual = Vec::new();
        while actual.len() < data.len() {
            let chunk = events.next().await.unwrap().unwrap();
            assert!(chunk.len() <= 16*1024);
            actual.extend_from_slice(&chunk);
        }
        assert_eq!(actual,data);
        received.send(()).unwrap();
        assert!(events.next().await.is_none());
        server.await.unwrap();
    }).await.unwrap();
}

#[tokio::test]
async fn fetch_exact_k011_trailer_cut_and_marker_result() {
    timeout(DEADLINE, async {
        let (listener, origin) = loopback().await;
        let client = RootEndpointClient::new(&origin, None).unwrap();
        let server = tokio::spawn(async move {
            let cut = hex_bytes("1f8b080000000000000aab562a4bcc294d55b2aa56cacf56b22a292a4dadd5514a2d2aca2f52b2ca2bcdc9a9050056a430a1");
            for declared in [cut.len(), cut.len()+4] {
                let (mut socket, _) = listener.accept().await.unwrap();
                encoded_response(&mut socket, "application/json", "gzip", &cut, declared).await;
            }
            let (mut socket, _) = listener.accept().await.unwrap();
            request(&mut socket).await;
            respond(&mut socket,"200 OK","application/json",br#"{"value":{"$serde_json::private::Number":"ordinary object key"},"error":null}"#).await;
        });
        let cancel = CancellationToken::new();
        assert_eq!(client.send(json!({}),&cancel).await.unwrap(),json!({"ok":true}));
        assert_eq!(client.send(json!({}),&cancel).await.unwrap_err().message,"Root response did not contain UTF-8 JSON");
        assert_eq!(client.send(json!({}),&cancel).await.unwrap().get("$serde_json::private::Number").unwrap(), "ordinary object key");
        server.await.unwrap();
    }).await.unwrap();
}
