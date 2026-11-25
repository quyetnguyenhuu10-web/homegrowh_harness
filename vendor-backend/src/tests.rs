use super::*;

const NATIVE: &str = "synthetic-native-fixture-key-only-0123456789";
const CONTROL: &str = "synthetic-control-fixture-key-only-0123456789";

async fn serve<F, Fut>(f: F) -> (String, tokio::task::JoinHandle<()>)
where
    F: Fn(Request<Incoming>) -> Fut + Clone + Send + 'static,
    Fut: std::future::Future<Output = Result<Response<Body>, Infallible>> + Send + 'static,
{
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        let mut children = tokio::task::JoinSet::new();
        loop {
            tokio::select! {
                a = listener.accept() => {
                    let (socket, _) = a.unwrap();
                    let service=service_fn(f.clone());
                    children.spawn(async move {
                        let _=hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(socket),service).await;
                    });
                }
                _=children.join_next(), if !children.is_empty()=>{}
            }
        }
    });
    (origin, task)
}

#[tokio::test]
async fn authenticated_request_routing_on_real_loopback_http() {
    let fixture_dir = std::env::temp_dir().join(format!("hh-vendor-http-{}", uuid::Uuid::new_v4()));
    let db = fixture_dir.join("vendor.sqlite");
    let key = fixture_dir.join("cache.key");
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let (upstream, upstream_task)=serve(move |req|{
        let tx=tx.clone();
        async move {
            let hdr=|name:&str|req.headers().get(name).and_then(|v|v.to_str().ok()).map(str::to_owned);
            let identity=hdr("chatgpt-account-id").unwrap();
            let observed=json!({"identity":identity,"authorization":hdr("authorization"),"session":hdr("session-id"),"routing":hdr("x-codex-turn-state"),"loop":hdr("x-hh-loop-id"),"lite":hdr("x-openai-internal-codex-responses-lite")});
            let payload=json_body(req,MAX_BODY).await.unwrap();
            tx.send((observed,payload)).unwrap();
            Ok(Response::builder().header("content-type","text/event-stream")
                .header("x-codex-turn-state",format!("fixture-route-{identity}"))
                .body(Full::new(Bytes::from_static(b"data: {\"type\":\"response.completed\"}\n\n")).boxed_unsync()).unwrap())
        }
    }).await;
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let state = Arc::new(State {
        control_grant: Zeroizing::new(CONTROL.into()),
        authorization: RwLock::new(AuthorizationState::default()),
        antigravity_authorization: RwLock::new(AuthorizationState::default()),
        cache: Mutex::new(cache::Cache::open(&db, &key).unwrap()),
        busy: Mutex::new(HashSet::new()),
        client: client.clone(),
        ttl: None,
        upstream: format!("{upstream}/fixture"),
        antigravity_upstream: format!("{upstream}/anti-fixture"),
        antigravity_enabled: true,
    });
    let (origin, task) = serve(move |req| handle(req, state.clone())).await;
    let responses = format!("{origin}/v1/responses?hh_conversation_id=conversation-fixture");
    let auth_url = format!("{origin}/v1/authorization");
    let verifier_url = format!("{origin}/v1/native-auth");
    let send = || {
        client
            .post(&responses)
            .bearer_auth(NATIVE)
            .header("x-hh-loop-id", "loop-fixture")
            .body(json!({"model":"codex/gpt-6-sol","input":"hello"}).to_string())
            .send()
    };
    assert_eq!(send().await.unwrap().status(), StatusCode::UNAUTHORIZED);
    let verifier = json!({"key_sha256":format!("{:x}",Sha256::digest(NATIVE.as_bytes()))});
    assert_eq!(
        client
            .put(&verifier_url)
            .bearer_auth(NATIVE)
            .body(verifier.to_string())
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        client
            .put(&verifier_url)
            .bearer_auth(CONTROL)
            .body(verifier.to_string())
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        send().await.unwrap().status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    for (identity, routing) in [("a", None), ("a", Some("fixture-route-a")), ("b", None)] {
        let grant = json!({"access_token":format!("fixture-access-{identity}"),"account_id":identity,"expires_at_ms":now_ms()+60000});
        assert_eq!(
            client
                .put(&auth_url)
                .bearer_auth(CONTROL)
                .body(grant.to_string())
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        let response = send().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.text().await.unwrap(),
            "data: {\"type\":\"response.completed\"}\n\n"
        );
        let (headers, body) = rx.recv().await.unwrap();
        assert_eq!(headers["identity"], identity);
        assert_eq!(
            headers["authorization"],
            format!("Bearer fixture-access-{identity}")
        );
        assert_eq!(headers["session"], "conversation-fixture");
        assert_eq!(headers["routing"], json!(routing));
        assert_eq!(headers["loop"], Value::Null);
        assert_eq!(headers["lite"], "true");
        assert_eq!(body["prompt_cache_key"], "conversation-fixture");
        assert_eq!(body["model"], "gpt-6-sol");
    }
    assert_eq!(
        client
            .delete(&auth_url)
            .bearer_auth(CONTROL)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        send().await.unwrap().status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert!(rx.try_recv().is_err());
    task.abort();
    upstream_task.abort();
    let _ = task.await;
    let _ = upstream_task.await;
    let bytes = std::fs::read(&db).unwrap();
    assert!(
        !bytes
            .windows(b"fixture-access-a".len())
            .any(|w| w == b"fixture-access-a")
    );
    assert!(
        !bytes
            .windows(b"fixture-route-b".len())
            .any(|w| w == b"fixture-route-b")
    );
    // Temporary directory contains fixture data only.
    let _ = std::fs::remove_dir_all(fixture_dir);
}
