//! Real HTTP fixtures for Fetch header semantics; no state polling.
use futures_util::StreamExt;
use hh_chat_backend::backend::root_endpoint_client::RootEndpointClient;
use std::time::Duration;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    time::timeout,
};
use tokio_util::sync::CancellationToken;

#[tokio::test]
async fn content_type_uses_complete_fetch_header_value() {
    timeout(Duration::from_secs(10), async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let client = RootEndpointClient::new(&origin, None).unwrap();
        let fixtures: &[(&str, &[u8])] = &[
            ("/v1/conversation/c/image/i", b"Content-Type: image/png\r\nContent-Type: image/jpeg\r\n"),
            ("/v1/conversation/c/database", b"Content-Type: application/vnd.sqlite3\r\nContent-Type: application/vnd.sqlite3\r\n"),
            ("/session-events", b"Content-Type: text/event-stream\r\nContent-Type: application/json\r\n"),
            ("/session-events", b"Content-Type: text/event-stream; charset=utf-8\r\nContent-Type: application/json\r\n"),
            ("/session-events", b"Content-Type: text/event-stream; label=\xe9\r\n"),
        ];
        let server = tokio::spawn(async move {
            for (path, fields) in fixtures {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                while !request.windows(4).any(|part| part == b"\r\n\r\n") {
                    let mut chunk = [0; 2048];
                    let n = socket.read(&mut chunk).await.unwrap();
                    assert!(n != 0 && request.len() < 65536);
                    request.extend_from_slice(&chunk[..n]);
                }
                assert!(request.starts_with(format!("GET {path} HTTP/1.1\r\n").as_bytes()));
                let mut wire = b"HTTP/1.1 200 OK\r\n".to_vec();
                wire.extend_from_slice(fields);
                wire.extend_from_slice(b"Content-Length: 2\r\nConnection: close\r\n\r\n{}");
                socket.write_all(&wire).await.unwrap();
                socket.shutdown().await.unwrap();
            }
        });
        let cancel = CancellationToken::new();
        let Err(error) = client.read_image("c", "i", &cancel).await else {
            panic!("duplicate image content type was accepted");
        };
        assert_eq!(error.message, "Root returned an invalid image response");
        let Err(error) = client.export_database("c", &cancel).await else {
            panic!("duplicate SQLite content type was accepted");
        };
        assert_eq!(error.message, "Root returned an invalid SQLite snapshot");
        let Err(error) = client.events(None, &cancel).await else {
            panic!("duplicate SSE content type without semicolon was accepted");
        };
        assert_eq!(error.message, "Root did not open the requested event stream");
        // The original regex intentionally checks only the prefix through the
        // first semicolon. Preserve this, rather than imposing a new MIME policy.
        for _ in 0..2 {
            let mut stream = client.events(None, &cancel).await.unwrap();
            let mut bytes = Vec::new();
            while let Some(chunk) = stream.next().await {
                bytes.extend_from_slice(&chunk.unwrap());
            }
            assert_eq!(bytes, b"{}");
        }
        server.await.unwrap();
    }).await.unwrap();
}

#[tokio::test]
async fn trailing_ows_preserved_for_image_sqlite_and_sse() {
    timeout(Duration::from_secs(10), async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client =
            RootEndpointClient::new(&format!("http://{}", listener.local_addr().unwrap()), None)
                .unwrap();
        let fixtures: &[&[u8]] = &[
            b"Content-Type: image/png \r\n",
            b"Content-Type: application/vnd.sqlite3\t\r\n",
            b"Content-Type: text/event-stream \r\n",
            b"Content-Type:\t  image/png\r\n",
            b"Content-Type:   application/vnd.sqlite3\r\n",
            b"Content-Type: \tText/Event-Stream; charset=utf-8 \t\r\n",
        ];
        let server = tokio::spawn(async move {
            for fields in fixtures {
                let (mut socket, _) = listener.accept().await.unwrap();
                read_request(&mut socket).await;
                let mut wire = b"HTTP/1.1 200 OK\r\n".to_vec();
                wire.extend_from_slice(fields);
                wire.extend_from_slice(b"Content-Length: 2\r\nConnection: close\r\n\r\n{}");
                socket.write_all(&wire).await.unwrap();
                socket.shutdown().await.unwrap();
            }
        });
        let cancel = CancellationToken::new();
        let Err(error) = client.read_image("c", "i", &cancel).await else {
            panic!("trailing OWS on image MIME was accepted");
        };
        assert_eq!(error.message, "Root returned an invalid image response");
        let Err(error) = client.export_database("c", &cancel).await else {
            panic!("trailing OWS on SQLite MIME was accepted");
        };
        assert_eq!(error.message, "Root returned an invalid SQLite snapshot");
        let Err(error) = client.events(None, &cancel).await else {
            panic!("trailing OWS on SSE MIME was accepted");
        };
        assert_eq!(
            error.message,
            "Root did not open the requested event stream"
        );
        let image = client.read_image("c", "i", &cancel).await.unwrap();
        assert_eq!(image.mime, "image/png");
        assert_eq!(collect(image.body).await, b"{}");
        assert_eq!(
            collect(client.export_database("c", &cancel).await.unwrap()).await,
            b"{}"
        );
        // SSE regex intentionally accepts anything following the semicolon.
        assert_eq!(
            collect(client.events(None, &cancel).await.unwrap()).await,
            b"{}"
        );
        server.await.unwrap();
    })
    .await
    .unwrap();
}

async fn read_request(socket: &mut tokio::net::TcpStream) {
    let mut request = Vec::new();
    while !request.windows(4).any(|part| part == b"\r\n\r\n") {
        let mut chunk = [0; 2048];
        let n = socket.read(&mut chunk).await.unwrap();
        assert!(n != 0 && request.len() < 65536);
        request.extend_from_slice(&chunk[..n]);
    }
}

async fn collect(
    mut stream: hh_chat_backend::backend::root_endpoint_client::ByteStream,
) -> Vec<u8> {
    let mut bytes = Vec::new();
    while let Some(item) = stream.next().await {
        bytes.extend_from_slice(&item.unwrap());
    }
    bytes
}

#[tokio::test]
async fn interim_fragmented_final_head_and_read_ahead_do_not_change_mime() {
    timeout(Duration::from_secs(10), async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = RootEndpointClient::new(&format!("http://{}", listener.local_addr().unwrap()), None).unwrap();
        let server = tokio::spawn(async move {
            for final_mime in [b"image/png".as_slice(), b"image/png \t".as_slice()] {
                let (mut socket, _) = listener.accept().await.unwrap();
                socket.set_nodelay(true).unwrap();
                read_request(&mut socket).await;
                // Multiple interim heads and a final head split at status,
                // field name, OWS, CRLF and header/body boundaries.
                for part in [
                    b"HTTP/1.1 10".as_slice(),
                    b"2 Processing\r\nContent-Type: image/jpeg \t\r\n\r".as_slice(),
                    b"\nHTTP/1.1 103 Early Hints\r\nContent-Type: application/json\r\n\r\nHTTP/1.1 200".as_slice(),
                    b" OK\r\nCoNtEnT-Ty".as_slice(),
                    b"Pe: \t".as_slice(),
                    final_mime,
                    b"\r\nContent-Length: 27\r\nConnection: close\r\n\r".as_slice(),
                    b"\nContent-Type: image/gif\r\n\r\n".as_slice(),
                ] {
                    socket.write_all(part).await.unwrap();
                    tokio::task::yield_now().await;
                }
                socket.shutdown().await.unwrap();
            }
        });
        let cancel = CancellationToken::new();
        let image = client.read_image("c", "i", &cancel).await.unwrap();
        assert_eq!(image.mime,"image/png");
        assert_eq!(collect(image.body).await, b"Content-Type: image/gif\r\n\r\n");
        let Err(error) = client.read_image("c","i",&cancel).await else {
            panic!("interim MIME or trimmed final MIME overrode raw final field");
        };
        assert_eq!(error.message, "Root returned an invalid image response");
        server.await.unwrap();
    }).await.unwrap();
}

#[tokio::test]
async fn unsolicited_continue_rejected_before_final_and_catalog_only_retries() {
    timeout(Duration::from_secs(10), async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client=RootEndpointClient::new(&format!("http://{}",listener.local_addr().unwrap()),None).unwrap();
        let server=tokio::spawn(async move {
            let (mut socket,_)=listener.accept().await.unwrap();
            read_request(&mut socket).await;
            socket.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").await.unwrap();
            let mut byte=[0u8;1];
            match socket.read(&mut byte).await {
                Ok(n)=>assert_eq!(n,0),
                Err(e)=>assert!(matches!(e.kind(),std::io::ErrorKind::ConnectionReset|std::io::ErrorKind::ConnectionAborted)),
            }
            drop(socket);
            let (mut socket,_)=listener.accept().await.unwrap();
            read_request(&mut socket).await;
            socket.write_all(b"HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}").await.unwrap();
            drop(socket);
            let (mut socket,_)=listener.accept().await.unwrap();
            read_request(&mut socket).await;
            socket.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").await.unwrap();
            drop(socket);
            let (mut socket,_)=listener.accept().await.unwrap();
            read_request(&mut socket).await;
            let body=br#"{"value":true,"error":null}"#;
            socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",body.len()).as_bytes()).await.unwrap();
            socket.write_all(body).await.unwrap();
            drop(socket);
        });
        let cancel=CancellationToken::new();
        for _ in 0..2 {
            let Err(err)=client.read_image("c","i",&cancel).await else {panic!("unsolicited 100 admitted")};
            assert_eq!(err.message,"Unexpected HTTP informational response");
            assert_eq!(err.data,vec![serde_json::json!({"status":100})]);
        }
        assert_eq!(client.list_conversations(&cancel).await.unwrap(),true);
        server.await.unwrap();
    }).await.unwrap();
}

#[tokio::test]
async fn malformed_head_cannot_be_admitted_by_raw_observer() {
    timeout(Duration::from_secs(10), async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = RootEndpointClient::new(&format!("http://{}", listener.local_addr().unwrap()), None).unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            read_request(&mut socket).await;
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nBad Header: malformed\r\nContent-Length: 2\r\n\r\n{}").await.unwrap();
            socket.shutdown().await.unwrap();
        });
        let Err(error) = client.read_image("c", "i", &CancellationToken::new()).await else {
            panic!("Hyper-invalid head was admitted by the raw observer");
        };
        assert_eq!(error.operation,"/v1/conversation/c/image/i");
        assert_ne!(error.kind,"protocol_error","must preserve actual parser failure");
        server.await.unwrap();
    }).await.unwrap();
}
