use hh_chat_backend::backend::root_endpoint_client::RootEndpointClient;
use serde_json::json;
use std::time::Duration;
use tokio::{io::{AsyncReadExt,AsyncWriteExt},net::TcpListener,time::timeout};
use tokio_util::sync::CancellationToken;
#[tokio::test]
async fn observe_complete_http_entity_with_truncated_gzip() {
    timeout(Duration::from_secs(10), async {
        let l=TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client=RootEndpointClient::new(&format!("http://{}",l.local_addr().unwrap()),None).unwrap();
        let peer=tokio::spawn(async move {
            let (mut s,_)=l.accept().await.unwrap();
            let mut request=Vec::new();
            while !request.windows(4).any(|w|w==b"\r\n\r\n"){let mut buf=[0;1024];let n=s.read(&mut buf).await.unwrap();assert!(n>0);request.extend_from_slice(&buf[..n]);}
            let data=include_bytes!("truncated-gzip.bin");
            s.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",data.len()).as_bytes()).await.unwrap();
            s.write_all(data).await.unwrap();s.shutdown().await.unwrap();
        });
        let actual=client.send(json!({}),&CancellationToken::new()).await;
        match actual {Ok(v)=>println!("RUST_OK {v}"),Err(e)=>println!("RUST_ERROR {}",serde_json::to_string(&e).unwrap())}
        peer.await.unwrap();
    }).await.unwrap();
}
