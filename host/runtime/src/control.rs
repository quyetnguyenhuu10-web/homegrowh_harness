use crate::error::{HhError, HostResult, fault};
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode, body::Incoming, header, http};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde_json::{Value, json};
use std::{
    convert::Infallible,
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex},
    time::Duration,
};
use subtle::ConstantTimeEq;
use tokio::{
    net::TcpListener,
    sync::{oneshot, watch},
    task::{JoinHandle, JoinSet},
};

const HOST_BODY: usize = 16 * 1024 * 1024;
const AGENT_BODY: usize = 16_384;
const HOST: &str = "host_control";
const AGENT: &str = "extension_agent_control";

pub type ControlFuture<'a> = Pin<Box<dyn Future<Output = HostResult<Value>> + Send + 'a>>;

pub trait HostControlPort: Send + Sync + 'static {
    fn request(&self, input: Value) -> ControlFuture<'_>;
    fn extensions(&self) -> ControlFuture<'_>;
    fn open_extension(&self, input: Value) -> ControlFuture<'_>;
    fn close_extension(&self, input: Value) -> ControlFuture<'_>;
    fn extension_operation(&self, input: Value) -> ControlFuture<'_>;
    fn extension_catalog(&self) -> ControlFuture<'_>;
    fn extension_installation(&self, input: Value, install: bool) -> ControlFuture<'_>;
}

pub trait AgentControlPort: Send + Sync + 'static {
    fn invoke(&self, command: Value) -> ControlFuture<'_>;
}

fn err(operation: &str, message: &str) -> HhError {
    fault(operation, message, vec![])
}
type ControlBody = Full<Bytes>;
fn reply(status: StatusCode, result: HostResult<Value>) -> Response<ControlBody> {
    let packet = match result {
        Ok(value) => json!({"value":value,"error":null}),
        Err(error) => json!({"value":null,"error":error}),
    };
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .body(Full::new(Bytes::from(packet.to_string())))
        .expect("static response headers")
}
fn bad(operation: &str, message: &str) -> Response<ControlBody> {
    reply(StatusCode::BAD_REQUEST, Err(err(operation, message)))
}
fn manager_reply(result: HostResult<Value>) -> Response<ControlBody> {
    match result {
        Ok(value) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
            .header(header::CACHE_CONTROL, "no-store")
            .header("X-Content-Type-Options", "nosniff")
            .body(Full::new(Bytes::from(value.to_string())))
            .expect("static response headers"),
        Err(error) => reply(StatusCode::BAD_GATEWAY, Err(error)),
    }
}

// An accepted command has its own lifecycle. A lost HTTP receipt must not
// cancel its effects, and the caller is never told to replay the command.
struct DispatchState {
    accepting: bool,
    active: usize,
}
struct DispatchInner {
    state: Mutex<DispatchState>,
    count: watch::Sender<usize>,
}
#[derive(Clone)]
struct DispatchTracker(Arc<DispatchInner>);
impl DispatchTracker {
    fn new() -> Self {
        let (count, _) = watch::channel(0);
        Self(Arc::new(DispatchInner {
            state: Mutex::new(DispatchState {
                accepting: true,
                active: 0,
            }),
            count,
        }))
    }
    fn stop(&self) {
        self.0.state.lock().unwrap().accepting = false;
    }
    fn acquire(&self) -> Option<DispatchLease> {
        let mut state = self.0.state.lock().unwrap();
        if !state.accepting {
            return None;
        }
        state.active += 1;
        self.0.count.send_replace(state.active);
        Some(DispatchLease(self.clone()))
    }
    async fn drain(&self) {
        let mut count = self.0.count.subscribe();
        loop {
            if *count.borrow_and_update() == 0 {
                return;
            }
            if count.changed().await.is_err() {
                return;
            }
        }
    }
    async fn dispatch<F>(&self, operation: &'static str, work: F) -> Response<ControlBody>
    where
        F: Future<Output = Response<ControlBody>> + Send + 'static,
    {
        let Some(lease) = self.acquire() else {
            return bad(operation, "Control listener is closing");
        };
        let task = tokio::spawn(async move {
            let _lease = lease;
            work.await
        });
        match task.await {
            Ok(response) => response,
            Err(e) => reply(
                StatusCode::INTERNAL_SERVER_ERROR,
                Err(fault(
                    operation,
                    "Accepted control operation failed",
                    vec![json!({"message":e.to_string()})],
                )),
            ),
        }
    }
}
struct DispatchLease(DispatchTracker);
impl Drop for DispatchLease {
    fn drop(&mut self) {
        let mut state = self.0.0.state.lock().unwrap();
        state.active -= 1;
        self.0.0.count.send_replace(state.active);
    }
}

fn valid_grant(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn bearer(headers: &http::HeaderMap, secret: &str) -> bool {
    // Compare all bytes of equal-sized tokens, without a secret-dependent
    // early exit. Reject duplicate credentials instead of selecting one.
    let mut values = headers.get_all(header::AUTHORIZATION).iter();
    let Some(value) = values.next() else {
        return false;
    };
    if values.next().is_some() {
        return false;
    }
    let Some(candidate) = value.as_bytes().strip_prefix(b"Bearer ") else {
        return false;
    };
    if candidate.len() != secret.len() {
        return false;
    }
    bool::from(candidate.ct_eq(secret.as_bytes()))
}

async fn read_json(
    mut request: Request<Incoming>,
    operation: &str,
    max: usize,
    agent: bool,
) -> HostResult<Value> {
    let mime = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(';').next());
    let correct = if agent {
        mime.is_some_and(|s| s.trim().eq_ignore_ascii_case("application/json"))
    } else {
        mime == Some("application/json")
    };
    if !correct {
        return Err(err(
            operation,
            if agent {
                "Content-Type must be application/json"
            } else {
                "Expected JSON"
            },
        ));
    }
    let read = async {
        let mut bytes = Vec::new();
        while let Some(frame) = request.body_mut().frame().await {
            let frame = frame.map_err(|e| {
                fault(
                    operation,
                    "Request body transport failed",
                    vec![json!({"message":e.to_string()})],
                )
            })?;
            if let Ok(data) = frame.into_data() {
                if data.len() > max.saturating_sub(bytes.len()) {
                    return Err(err(
                        operation,
                        if agent {
                            "Extension request exceeds size limit"
                        } else {
                            "Request exceeds size limit"
                        },
                    ));
                }
                bytes.extend_from_slice(&data);
            }
        }
        let result = serde_json::from_slice::<Value>(&bytes).map_err(|e| {
            let cause = fault(if agent { "parse_extension_agent_json" } else { operation }, "Malformed request JSON", vec![json!({"message":e.to_string(),"line":e.line(),"column":e.column()})]);
            if agent {
                serde_json::from_value::<HhError>(json!({"source":"desktop","operation":operation,"type":"validation_error","message":"Malformed request JSON","data":[],"causes":[cause]})).expect("HHError schema")
            } else { cause }
        })?;
        if !agent && !result.is_object() {
            return Err(err(operation, "Invalid request envelope"));
        }
        Ok(result)
    };
    tokio::time::timeout(Duration::from_secs(30), read)
        .await
        .map_err(|_| err(operation, "Request body timed out"))?
}

async fn host_handler(
    request: Request<Incoming>,
    runtime: Arc<dyn HostControlPort>,
    token: Arc<str>,
    web_token: Option<Arc<str>>,
    tracker: DispatchTracker,
) -> Response<ControlBody> {
    let headers = request.headers();
    let browser = ["origin", "referer", "sec-fetch-site"]
        .iter()
        .any(|name| headers.contains_key(*name));
    let desktop = !browser && bearer(headers, &token);
    let web = !browser
        && !desktop
        && web_token
            .as_ref()
            .is_some_and(|secret| bearer(headers, secret));
    let path = request
        .uri()
        .path_and_query()
        .map(|p| p.as_str())
        .unwrap_or("")
        .to_owned();
    if (!desktop && !web)
        || (web && (request.method() != Method::POST || path != "/v1/host/request"))
    {
        return reply(
            StatusCode::FORBIDDEN,
            Err(err(HOST, "Unauthorized Host client")),
        );
    }
    if desktop && request.method() == Method::GET && matches!(path.as_str(),"/extensions"|"/extensions/catalog") {
        return tracker
            .dispatch(
                HOST,
                async move { manager_reply(if path=="/extensions" {runtime.extensions().await} else {runtime.extension_catalog().await}) },
            )
            .await;
    }
    if desktop && request.method() == Method::POST && matches!(path.as_str(), "/extensions/open" | "/extensions/close" | "/extensions/request" | "/extensions/install" | "/extensions/uninstall") {
        let input = match read_json(request, HOST, HOST_BODY, false).await {
            Ok(input) => input,
            Err(error) => return reply(StatusCode::BAD_REQUEST, Err(error)),
        };
        return tracker
            .dispatch(HOST, async move {
                manager_reply(match path.as_str() {
                    "/extensions/open" => runtime.open_extension(input).await,
                    "/extensions/close" => runtime.close_extension(input).await,
                    "/extensions/install" => runtime.extension_installation(input,true).await,
                    "/extensions/uninstall" => runtime.extension_installation(input,false).await,
                    _ => runtime.extension_operation(input).await,
                })
            })
            .await;
    }
    if request.method() != Method::POST || path != "/v1/host/request" {
        return reply(StatusCode::NOT_FOUND, Err(err(HOST, "Unknown endpoint")));
    }
    let input = match read_json(request, HOST, HOST_BODY, false).await {
        Ok(input) => input,
        Err(error) => return reply(StatusCode::BAD_REQUEST, Err(error)),
    };
    let method = input.get("method").and_then(Value::as_str).unwrap_or("");
    if web && method != "web_vendor_create" {
        return reply(
            StatusCode::FORBIDDEN,
            Err(err(HOST, "Operation is outside Web Host grant")),
        );
    }
    tracker
        .dispatch(HOST, async move { host_dispatch(runtime, input).await })
        .await
}
async fn host_dispatch(runtime: Arc<dyn HostControlPort>, input: Value) -> Response<ControlBody> {
    let method = input.get("method").and_then(Value::as_str).unwrap_or("");
    match method {
        "entry" | "chat_request" | "vendor_conversation" | "refresh_models" => {
            reply(StatusCode::OK, runtime.request(input).await)
        }
        "web_vendor_create" => {
            let Some(extension) = input
                .get("extensionId")
                .and_then(Value::as_str)
                .filter(|s| matches!(*s, "codex-gateway" | "antigravity"))
            else {
                return bad("vendor_conversation", "Invalid vendor creation request");
            };
            let Some(repository) = input.get("repositoryPath").and_then(Value::as_str) else {
                return bad("vendor_conversation", "Invalid vendor creation request");
            };
            let created = match runtime.request(json!({"method":"vendor_conversation","action":"create","extensionId":extension,"repositoryPath":repository})).await {
                Ok(value) => value, Err(error) => return reply(StatusCode::OK, Err(error)),
            };
            let Some(conversation) = created.get("conversationId").and_then(Value::as_str) else {
                return bad("vendor_conversation", "Invalid creation receipt");
            };
            reply(StatusCode::OK, runtime.request(json!({"method":"vendor_conversation","action":"authorize","extensionId":extension,"conversationId":conversation})).await)
        }
        _ => bad(HOST, "Unknown Host operation"),
    }
}

fn parse_agent(input: Value) -> HostResult<Value> {
    let Some(object) = input.as_object() else {
        return Err(err(AGENT, "Invalid extension agent request"));
    };
    let Some(method) = object.get("method").and_then(Value::as_str) else {
        return Err(err(AGENT, "Invalid extension agent request"));
    };
    if method == "list" {
        if object.len() != 1 {
            return Err(err(AGENT, "Unexpected list arguments"));
        }
        return Ok(input);
    }
    if !matches!(method, "deploy" | "open") {
        return Err(err(AGENT, "Unsupported extension agent method"));
    }
    let valid_identity = object
        .get("extensionId")
        .and_then(Value::as_str)
        .is_some_and(|s| {
            let mut bytes = s.bytes();
            s.len() <= 64
                && bytes.next().is_some_and(|b| b.is_ascii_lowercase())
                && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        });
    if !valid_identity {
        return Err(err(AGENT, "Invalid extension identity"));
    }
    if method == "deploy" {
        if object.get("install").and_then(Value::as_bool).is_none()
            || object
                .keys()
                .any(|k| !matches!(k.as_str(), "method" | "extensionId" | "install"))
        {
            return Err(err(AGENT, "Invalid deploy arguments"));
        }
    } else {
        if object.get("conversationId").is_some_and(|v| {
            !v.as_str()
                .is_some_and(|s| !s.is_empty() && s.encode_utf16().count() <= 256)
        }) {
            return Err(err(AGENT, "Invalid conversation identity"));
        }
        if object
            .keys()
            .any(|k| !matches!(k.as_str(), "method" | "extensionId" | "conversationId"))
        {
            return Err(err(AGENT, "Unexpected open arguments"));
        }
    }
    Ok(input)
}

async fn agent_handler(
    request: Request<Incoming>,
    runtime: Arc<dyn AgentControlPort>,
    token: Arc<str>,
    tracker: DispatchTracker,
) -> Response<ControlBody> {
    if request.method() != Method::POST
        || request.uri().path_and_query().map(|p| p.as_str()) != Some("/extension-control")
    {
        return reply(StatusCode::NOT_FOUND, Err(err(AGENT, "Unknown endpoint")));
    }
    if !bearer(request.headers(), &token) {
        return reply(
            StatusCode::UNAUTHORIZED,
            Err(err(AGENT, "Unauthorized caller")),
        );
    }
    match read_json(request, AGENT, AGENT_BODY, true)
        .await
        .and_then(parse_agent)
    {
        Ok(command) => {
            tracker
                .dispatch(AGENT, async move {
                    reply(StatusCode::OK, runtime.invoke(command).await)
                })
                .await
        }
        Err(error) => reply(StatusCode::BAD_REQUEST, Err(error)),
    }
}

#[derive(Clone)]
enum Handler {
    Host {
        runtime: Arc<dyn HostControlPort>,
        token: Arc<str>,
        web_token: Option<Arc<str>>,
    },
    Agent {
        runtime: Arc<dyn AgentControlPort>,
        token: Arc<str>,
    },
}
impl Handler {
    async fn handle(
        self,
        request: Request<Incoming>,
        tracker: DispatchTracker,
    ) -> Response<ControlBody> {
        match self {
            Self::Host {
                runtime,
                token,
                web_token,
            } => host_handler(request, runtime, token, web_token, tracker).await,
            Self::Agent { runtime, token } => agent_handler(request, runtime, token, tracker).await,
        }
    }
}

pub struct ControlServer {
    pub url: String,
    stop: Option<oneshot::Sender<()>>,
    task: Option<JoinHandle<HostResult<()>>>,
    tracker: DispatchTracker,
}

impl ControlServer {
    pub async fn close(mut self) -> HostResult<()> {
        self.tracker.stop();
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        let task = if let Some(task) = self.task.take() {
            task.await
                .map_err(|e| {
                    fault(
                        HOST,
                        "Control listener task failed",
                        vec![json!({"message":e.to_string()})],
                    )
                })
                .and_then(|r| r)
        } else {
            Ok(())
        };
        // Transport cancellation is independent of the accepted operations.
        // No UI lifecycle action is triggered by listener shutdown.
        self.tracker.drain().await;
        task
    }
}

impl Drop for ControlServer {
    fn drop(&mut self) {
        self.tracker.stop();
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
    }
}

async fn bind(handler: Handler, endpoint: &str, operation: &str) -> HostResult<ControlServer> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.map_err(|e| {
        fault(
            operation,
            "Failed to bind local control port",
            vec![json!({"message":e.to_string(),"code":e.raw_os_error(),"api":"bind"})],
        )
    })?;
    let address = listener.local_addr().map_err(|e| {
        fault(
            operation,
            "No local control port was allocated",
            vec![json!({"message":e.to_string(),"code":e.raw_os_error()})],
        )
    })?;
    let (stop, mut stopping) = oneshot::channel();
    let graceful = matches!(&handler, Handler::Agent { .. });
    let operation = operation.to_owned();
    let tracker = DispatchTracker::new();
    let listener_tracker = tracker.clone();
    let task = tokio::spawn(async move {
        let (closing, _) = watch::channel(false);
        let mut connections = JoinSet::new();
        let result = loop {
            tokio::select! {
                biased;
                _ = &mut stopping => break Ok(()),
                _ = connections.join_next(), if !connections.is_empty() => {},
                accepted = listener.accept() => match accepted {
                    Ok((socket,_)) => {
                        let handler = handler.clone();
                        let tracker = listener_tracker.clone();
                        let mut closing = closing.subscribe();
                        connections.spawn(async move {
                            let service = service_fn(move |request| {
                                let handler = handler.clone();
                                let tracker = tracker.clone();
                                async move { Ok::<_,Infallible>(handler.handle(request,tracker).await) }
                            });
                            let connection = http1::Builder::new().timer(TokioTimer::new()).header_read_timeout(Duration::from_secs(15))
                                .serve_connection(TokioIo::new(socket),service);
                            tokio::pin!(connection);
                            if graceful {
                                tokio::select! {
                                    _ = &mut connection => {},
                                    _ = closing.changed() => { connection.as_mut().graceful_shutdown(); let _ = connection.await; }
                                }
                            } else { let _ = connection.await; }
                        });
                    }
                    Err(e) => break Err(fault(&operation,"Control listener accept failed",vec![json!({"message":e.to_string(),"code":e.raw_os_error(),"api":"accept"})])),
                }
            }
        };
        drop(listener);
        if graceful {
            closing.send_replace(true);
        } else {
            connections.abort_all();
        }
        while connections.join_next().await.is_some() {}
        result
    });
    Ok(ControlServer {
        url: format!("http://127.0.0.1:{}{}", address.port(), endpoint),
        stop: Some(stop),
        task: Some(task),
        tracker,
    })
}

pub async fn open_host_control(
    runtime: Arc<dyn HostControlPort>,
    token: &str,
    web_token: Option<&str>,
) -> HostResult<ControlServer> {
    if !valid_grant(token) {
        return Err(err(HOST, "Invalid Host Runtime grant"));
    }
    if web_token.is_some_and(|s| !valid_grant(s) || s == token) {
        return Err(err(HOST, "Invalid Web Host grant"));
    }
    bind(
        Handler::Host {
            runtime,
            token: Arc::from(token),
            web_token: web_token.map(Arc::from),
        },
        "/v1/host/request",
        HOST,
    )
    .await
}

pub async fn open_agent_control(
    runtime: Arc<dyn AgentControlPort>,
    token: &str,
) -> HostResult<ControlServer> {
    if !valid_grant(token) {
        return Err(err(AGENT, "Invalid Host capability"));
    }
    bind(
        Handler::Agent {
            runtime,
            token: Arc::from(token),
        },
        "/extension-control",
        AGENT,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const DESKTOP: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const WEB: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    #[derive(Default)]
    struct Mock {
        calls: Mutex<Vec<Value>>,
        opens: AtomicUsize,
        open_error: Mutex<Option<HhError>>,
    }
    impl HostControlPort for Mock {
        fn request(&self, input: Value) -> ControlFuture<'_> {
            Box::pin(async move {
                self.calls.lock().unwrap().push(input.clone());
                if input["action"] == "create" {
                    return Ok(json!({"conversationId":"new"}));
                }
                Ok(json!(true))
            })
        }
        fn extensions(&self) -> ControlFuture<'_> {
            Box::pin(async { Ok(json!([{"id":"fixture","title":"Fixture","icon":"package"}])) })
        }
        fn open_extension(&self, input: Value) -> ControlFuture<'_> {
            Box::pin(async move {
                assert_eq!(input["id"], "fixture");
                self.opens.fetch_add(1, Ordering::SeqCst);
                match self.open_error.lock().unwrap().clone() {
                    Some(e) => Err(e),
                    None => Ok(json!({"url":"http://127.0.0.1:1234/"})),
                }
            })
        }
        fn close_extension(&self, input: Value) -> ControlFuture<'_> {
            Box::pin(async move { self.calls.lock().unwrap().push(input); Ok(json!(true)) })
        }
        fn extension_operation(&self, input: Value) -> ControlFuture<'_> {
            Box::pin(async move { self.calls.lock().unwrap().push(input.clone()); Ok(input["input"].clone()) })
        }
        fn extension_catalog(&self) -> ControlFuture<'_> { self.extensions() }
        fn extension_installation(&self, input: Value, install: bool) -> ControlFuture<'_> {
            Box::pin(async move { self.calls.lock().unwrap().push(json!({"input":input,"install":install})); Ok(json!([])) })
        }
    }
    impl AgentControlPort for Mock {
        fn invoke(&self, command: Value) -> ControlFuture<'_> {
            Box::pin(async move {
                self.calls.lock().unwrap().push(command.clone());
                if command["method"] == "open" {
                    return Err(fault(
                        "extension_open",
                        "Explicit runtime rejection",
                        vec![],
                    ));
                }
                Ok(command)
            })
        }
    }

    #[tokio::test]
    async fn accepted_dispatch_survives_lost_waiter_and_drains_once() {
        let tracker = DispatchTracker::new();
        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        let effects = Arc::new(AtomicUsize::new(0));
        let t = tracker.clone();
        let (e, r, c) = (entered.clone(), release.clone(), effects.clone());
        let caller = tokio::spawn(async move {
            t.dispatch(HOST, async move {
                e.notify_one();
                r.notified().await;
                c.fetch_add(1, Ordering::SeqCst);
                reply(StatusCode::OK, Ok(json!(true)))
            })
            .await
        });
        entered.notified().await;
        caller.abort();
        let _ = caller.await;
        tracker.stop();
        assert_eq!(
            tracker
                .dispatch(HOST, async {
                    panic!("closing listener accepted a new operation")
                })
                .await
                .status(),
            StatusCode::BAD_REQUEST
        );
        release.notify_one();
        tracker.drain().await;
        assert_eq!(effects.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn passive_http_auth_scope_and_explicit_panel_operations() {
        let mock = Arc::new(Mock::default());
        assert!(
            open_host_control(mock.clone(), DESKTOP, Some(DESKTOP))
                .await
                .is_err()
        );
        let server = open_host_control(mock.clone(), DESKTOP, Some(WEB))
            .await
            .unwrap();
        let client = reqwest::Client::new();
        let post =
            |token: &str, body: Value| client.post(&server.url).bearer_auth(token).json(&body);

        for method in [
            "entry",
            "chat_request",
            "extension_command",
            "set_lifecycle",
            "reset_panels",
        ] {
            assert_eq!(
                post(WEB, json!({"method":method}))
                    .send()
                    .await
                    .unwrap()
                    .status(),
                StatusCode::FORBIDDEN
            );
        }
        assert_eq!(
            post(DESKTOP, json!({"method":"entry"}))
                .header("Origin", "http://localhost")
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN
        );
        let get_url = server.url.replace("/request", "/renderer");
        let ack_url = server.url.replace("/request", "/renderer-ack");
        for response in [
            client
                .get(&get_url)
                .bearer_auth(DESKTOP)
                .send()
                .await
                .unwrap(),
            client
                .get(&server.url)
                .bearer_auth(DESKTOP)
                .send()
                .await
                .unwrap(),
            client
                .post(&ack_url)
                .bearer_auth(DESKTOP)
                .json(&json!({"requestId":"obsolete","value":true,"error":null}))
                .send()
                .await
                .unwrap(),
        ] {
            assert_eq!(response.status(), StatusCode::NOT_FOUND);
            assert_eq!(
                response.headers()["content-type"],
                "application/json; charset=utf-8"
            );
            assert_eq!(
                response.json::<Value>().await.unwrap()["error"]["message"],
                "Unknown endpoint"
            );
        }
        assert_eq!(
            client
                .get(&get_url)
                .bearer_auth(WEB)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN
        );
        assert!(mock.calls.lock().unwrap().is_empty());
        assert_eq!(mock.opens.load(Ordering::SeqCst), 0);

        // No prior GET, connection identity or attachment is needed.
        let commands = [
            json!({"method":"entry"}),
            json!({"method":"chat_request","request":{"method":"bootstrap"}}),
            json!({"method":"refresh_models","extensionId":"codex-gateway"}),
            json!({"method":"vendor_conversation","extensionId":"codex-gateway","action":"repositories"}),
        ];
        for command in &commands {
            let response = post(DESKTOP, command.clone()).send().await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(
                response.json::<Value>().await.unwrap(),
                json!({"value":true,"error":null})
            );
        }
        assert_eq!(mock.calls.lock().unwrap().as_slice(), &commands);
        assert_eq!(mock.opens.load(Ordering::SeqCst), 0);
        let response=post(WEB,json!({"method":"web_vendor_create","extensionId":"codex-gateway","repositoryPath":"D:/fixture"})).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.json::<Value>().await.unwrap(),
            json!({"value":true,"error":null})
        );
        assert_eq!(
            &mock.calls.lock().unwrap()[commands.len()..],
            &[
                json!({"method":"vendor_conversation","action":"create","extensionId":"codex-gateway","repositoryPath":"D:/fixture"}),
                json!({"method":"vendor_conversation","action":"authorize","extensionId":"codex-gateway","conversationId":"new"})
            ]
        );

        let list_url = server.url.replace("/v1/host/request", "/extensions");
        let open_url = server.url.replace("/v1/host/request", "/extensions/open");
        let response = client
            .get(&list_url)
            .bearer_auth(DESKTOP)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.json::<Value>().await.unwrap(),
            json!([{"id":"fixture","title":"Fixture","icon":"package"}])
        );
        assert_eq!(
            client
                .get(&list_url)
                .bearer_auth(WEB)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN
        );
        for method in ["extension_command", "reset_panels", "set_lifecycle"] {
            assert_eq!(
                post(DESKTOP, json!({"method":method}))
                    .send()
                    .await
                    .unwrap()
                    .status(),
                StatusCode::BAD_REQUEST
            );
        }
        let original = fault("open", "explicit failure", vec![json!({"detail":42})]);
        *mock.open_error.lock().unwrap() = Some(original.clone());
        let response = client
            .post(&open_url)
            .bearer_auth(DESKTOP)
            .json(&json!({"id":"fixture"}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(
            response.json::<Value>().await.unwrap(),
            json!({"value":null,"error":original})
        );
        assert_eq!(mock.opens.load(Ordering::SeqCst), 1);
        *mock.open_error.lock().unwrap() = None;
        let response = client
            .post(&open_url)
            .bearer_auth(DESKTOP)
            .json(&json!({"id":"fixture"}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.json::<Value>().await.unwrap(),
            json!({"url":"http://127.0.0.1:1234/"})
        );
        assert_eq!(mock.opens.load(Ordering::SeqCst), 2);
        server.close().await.unwrap();
        assert_eq!(mock.opens.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn idle_transport_disconnect_has_no_runtime_effect() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mock = Arc::new(Mock::default());
        let server = open_host_control(mock.clone(), DESKTOP, None)
            .await
            .unwrap();
        let address = server
            .url
            .strip_prefix("http://")
            .unwrap()
            .split('/')
            .next()
            .unwrap();
        let mut socket = tokio::net::TcpStream::connect(address).await.unwrap();
        // EOF before any request: server must close the HTTP transport
        // without touching any Runtime capability.
        socket.shutdown().await.unwrap();
        let mut bytes = Vec::new();
        tokio::time::timeout(Duration::from_secs(3), socket.read_to_end(&mut bytes))
            .await
            .unwrap()
            .unwrap();
        assert!(bytes.is_empty());
        // A fresh caller can execute a capability without any session setup.
        let response = reqwest::Client::new()
            .post(&server.url)
            .bearer_auth(DESKTOP)
            .json(&json!({"method":"entry"}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.json::<Value>().await.unwrap(),
            json!({"value":true,"error":null})
        );
        server.close().await.unwrap();
        assert_eq!(mock.opens.load(Ordering::SeqCst), 0);
        assert_eq!(mock.calls.lock().unwrap().len(), 1);
    }
    #[tokio::test]
    async fn agent_http_auth_and_validation() {
        let mock = Arc::new(Mock::default());
        let server = open_agent_control(mock.clone(), DESKTOP).await.unwrap();
        let client = reqwest::Client::new();
        let send =
            |token: &str, body: Value| client.post(&server.url).bearer_auth(token).json(&body);
        assert_eq!(
            send(WEB, json!({"method":"list"}))
                .send()
                .await
                .unwrap()
                .status()
                .as_u16(),
            401
        );
        assert_eq!(
            send(DESKTOP, json!({"method":"list","extra":true}))
                .send()
                .await
                .unwrap()
                .status()
                .as_u16(),
            400
        );
        assert_eq!(
            send(
                DESKTOP,
                json!({"method":"deploy","extensionId":"Git","install":true})
            )
            .send()
            .await
            .unwrap()
            .status()
            .as_u16(),
            400
        );
        assert_eq!(
            send(
                DESKTOP,
                json!({"method":"open","extensionId":"git","conversationId":null})
            )
            .send()
            .await
            .unwrap()
            .status()
            .as_u16(),
            400
        );
        assert!(mock.calls.lock().unwrap().is_empty());
        let command = json!({"method":"deploy","extensionId":"git","install":true});
        let response = send(DESKTOP, command.clone()).send().await.unwrap();
        assert_eq!(response.status().as_u16(), 200);
        assert_eq!(
            response.json::<Value>().await.unwrap(),
            json!({"value":command,"error":null})
        );
        assert_eq!(mock.calls.lock().unwrap().len(), 1);
        // Backward-compatible parsing only: an explicit runtime rejection
        // must pass through unchanged, without any automatic UI action.
        let open = json!({"method":"open","extensionId":"git","conversationId":"c1"});
        let response = send(DESKTOP, open.clone()).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.json::<Value>().await.unwrap(),
            json!({"value":null,"error":fault("extension_open","Explicit runtime rejection",vec![])})
        );
        assert_eq!(mock.calls.lock().unwrap().as_slice(), &[command, open]);
        let malformed = client
            .post(&server.url)
            .bearer_auth(DESKTOP)
            .header("Content-Type", "application/json")
            .body("{")
            .send()
            .await
            .unwrap();
        assert_eq!(malformed.status().as_u16(), 400);
        let error = malformed.json::<Value>().await.unwrap();
        assert_eq!(error["error"]["type"], "validation_error");
        assert_eq!(
            error["error"]["causes"][0]["operation"],
            "parse_extension_agent_json"
        );
        server.close().await.unwrap();
    }
}
