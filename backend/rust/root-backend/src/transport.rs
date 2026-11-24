//! Root-owned HTTP/1.1 TCP/TLS listener and private SSE transport.
//!
//! This owns actual sockets, TLS >= 1.2, authenticated request framing,
//! bounded JSON reads, SSE subscriptions, and their cancellation. Catalog,
//! Store, Native Session, image storage and tool operations are independent
//! owners. Without an installed JSON operation port these routes return 503:
//! there is no fake success, SQLite seal, Native completion, or TS sidecar.

use std::collections::{BTreeMap, VecDeque};
use std::convert::Infallible;
use std::future::Future;
use std::io;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use bytes::Bytes;
use http_body::Frame;
use http_body_util::combinators::UnsyncBoxBody;
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::Incoming;
use hyper::header::{HeaderValue, CONNECTION};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{watch, Semaphore};
use tokio::task::{JoinHandle, JoinSet};
use tokio::time::timeout;
use tokio_rustls::rustls;
use tokio_rustls::rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use tokio_rustls::TlsAcceptor;

use crate::error::{HHError, JsonValue};
use crate::http::{
    BodyMode, HttpContract, JsonBody, JsonReply, ListenerConfig, RequestHead, Route, ValidatedJson,
};
use crate::sse::{EventStream, SubscriptionId, HEARTBEAT_INTERVAL, HEARTBEAT_WIRE};

const BODY_TIMEOUT: Duration = Duration::from_secs(30);
const TLS_TIMEOUT: Duration = Duration::from_secs(10);
const HEADER_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_CONNECTIONS: usize = 128;
const MAX_TRANSPORT_ERRORS: usize = 128;

/// DER bytes are provided by the Root-owned configuration loader, never by
/// a client request. The private key is PKCS#8 DER.
pub struct TlsIdentity {
    pub certificates_der: Vec<Vec<u8>>,
    pub private_key_pkcs8_der: Vec<u8>,
}

pub type OperationFuture<'a> =
    Pin<Box<dyn Future<Output = Result<serde_json::Value, HHError>> + Send + 'a>>;

pub enum ResourceReply {
    Json(serde_json::Value),
    Image { bytes: Vec<u8>, mime: &'static str },
    Database(crate::store_routes::DatabaseSnapshot),
}
pub type HistoryStreamFuture<'a> = Pin<Box<dyn Future<Output = Result<tokio::sync::mpsc::Receiver<String>, HHError>> + Send + 'a>>;
pub type ResourceFuture<'a> =
    Pin<Box<dyn Future<Output = Result<ResourceReply, HHError>> + Send + 'a>>;

/// Only the authoritative Root operation owner may implement this interface.
pub trait RootOperations: Send + Sync + 'static {
    /// Called before accepting HTTP requests. Weak publisher avoids a
    /// reference cycle between listener and the composing application.
    fn bind_events(&self, _publisher: RootEventPublisher) -> Result<(), HHError> {
        Ok(())
    }
    fn execute(&self, route: Route, input: Option<ValidatedJson>) -> OperationFuture<'_>;
    fn history_stream(&self, _route: Route, _input: ValidatedJson) -> HistoryStreamFuture<'_> {
        Box::pin(async { Err(HHError::root("history_stream", "unavailable", "History stream owner is not installed")) })
    }
    fn resource(&self, _route: Route, _body: Vec<u8>) -> ResourceFuture<'_> {
        Box::pin(async {
            Err(HHError::root(
                "request",
                "unavailable",
                "Root resource owner is not installed",
            ))
        })
    }
    /// Prevent any new owner transition before listener/socket shutdown.
    fn fence(&self);
    /// Await already-admitted owner transitions, including blocking SQLite
    /// work that may outlive a canceled HTTP request.
    fn drain(&self) -> Pin<Box<dyn Future<Output = Result<(), HHError>> + Send + '_>>;
}

pub struct RootHttpOptions {
    pub listener: ListenerConfig,
    pub tls: Option<TlsIdentity>,
    pub operations: Option<Arc<dyn RootOperations>>,
}

struct Shared {
    contract: HttpContract,
    events: Mutex<EventStream>,
    published: watch::Sender<u64>,
    closing: watch::Sender<bool>,
    operations: Option<Arc<dyn RootOperations>>,
    errors: Mutex<VecDeque<HHError>>,
}

impl Shared {
    fn record(&self, error: HHError) {
        let mut list = self
            .errors
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if list.len() == MAX_TRANSPORT_ERRORS {
            list.pop_front();
        }
        list.push_back(error);
    }
}

/// Drop is a fail-closed resource fence; close() additionally joins the owned
/// listener/connection task tree. No unrelated OS processes are terminated.
pub struct RootHttpServer {
    local: SocketAddr,
    shared: Arc<Shared>,
    task: Option<JoinHandle<()>>,
}

#[derive(Clone)]
pub struct RootEventPublisher(Weak<Shared>);
impl RootEventPublisher {
    pub fn publish_json(&self, data: &str) -> Result<String, HHError> {
        let shared = self.0.upgrade().ok_or_else(state_error)?;
        let mut stream = shared.events.lock().map_err(|_| state_error())?;
        let id = stream.publish_json(data)?;
        shared.published.send_replace(stream.next_sequence());
        Ok(id)
    }
}

impl RootHttpServer {
    pub async fn open(options: RootHttpOptions) -> Result<Self, HHError> {
        if options.listener.tls_enabled != options.tls.is_some() {
            return Err(HHError::root(
                "listen",
                "configuration_error",
                "TLS mode requires matching certificate identity",
            ));
        }
        let tls = options.tls.map(tls_acceptor).transpose()?;
        let host = options.listener.host.clone();
        let port = options.listener.port;
        let contract = HttpContract::new(options.listener)?;
        let listener = TcpListener::bind((host.as_str(), port))
            .await
            .map_err(|e| io_error("listen", "TcpListener::bind", e))?;
        let local = listener
            .local_addr()
            .map_err(|e| io_error("listen", "local_addr", e))?;
        let events = EventStream::new()?;
        let (published, _) = watch::channel(events.next_sequence());
        let (closing, _) = watch::channel(false);
        let shared = Arc::new(Shared {
            contract,
            events: Mutex::new(events),
            published,
            closing,
            operations: options.operations,
            errors: Mutex::new(VecDeque::new()),
        });
        if let Some(owner) = &shared.operations {
            owner.bind_events(RootEventPublisher(Arc::downgrade(&shared)))?;
        }
        let task = tokio::spawn(accept_connections(listener, shared.clone(), tls));
        Ok(Self {
            local,
            shared,
            task: Some(task),
        })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local
    }

    /// Root sends original serialized events AFTER upstream owner validation;
    /// this method never executes a tool or creates terminal authority.
    pub fn publish_event_json(&self, data: &str) -> Result<String, HHError> {
        RootEventPublisher(Arc::downgrade(&self.shared)).publish_json(data)
    }

    pub fn subscription_count(&self) -> Result<usize, HHError> {
        Ok(self
            .shared
            .events
            .lock()
            .map_err(|_| state_error())?
            .subscriber_count())
    }

    pub fn take_transport_errors(&self) -> Vec<HHError> {
        self.shared
            .errors
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain(..)
            .collect()
    }

    pub async fn close(&mut self) -> Result<(), HHError> {
        if let Some(owner) = &self.shared.operations {
            owner.fence();
        }
        self.shared.closing.send_replace(true);
        let mut failures = Vec::new();
        if let Some(task) = self.task.take() {
            if let Err(error) = task.await {
                failures.push(HHError::root("close", "system_error", &error.to_string()));
            }
        }
        if let Some(owner) = &self.shared.operations {
            if let Err(error) = owner.drain().await {
                failures.push(error);
            }
        }
        match self.shared.events.lock() {
            Ok(mut stream) => {
                stream.shutdown();
            }
            Err(_) => failures.push(state_error()),
        }
        match failures.len() {
            0 => Ok(()),
            1 => Err(failures.remove(0)),
            _ => {
                let mut result = HHError::root(
                    "close",
                    "system_error",
                    "Root listener shutdown had independent failures",
                );
                result.causes = failures;
                Err(result)
            }
        }
    }
}

impl Drop for RootHttpServer {
    fn drop(&mut self) {
        if let Some(owner) = &self.shared.operations {
            owner.fence();
        }
        self.shared.closing.send_replace(true);
        if let Some(task) = self.task.take() {
            task.abort();
        }
        if let Ok(mut events) = self.shared.events.lock() {
            events.shutdown();
        }
    }
}

fn tls_acceptor(identity: TlsIdentity) -> Result<TlsAcceptor, HHError> {
    if identity.certificates_der.is_empty() || identity.private_key_pkcs8_der.is_empty() {
        return Err(HHError::root(
            "listen",
            "configuration_error",
            "TLS certificates and private key required",
        ));
    }
    let certs: Vec<CertificateDer<'static>> = identity
        .certificates_der
        .into_iter()
        .map(CertificateDer::from)
        .collect();
    let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(identity.private_key_pkcs8_der));
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13, &rustls::version::TLS12])
        .map_err(|e| HHError::root("listen", "configuration_error", &e.to_string()))?
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .map_err(|e| HHError::root("listen", "configuration_error", &e.to_string()))?;
    Ok(TlsAcceptor::from(Arc::new(config)))
}

async fn accept_connections(listener: TcpListener, shared: Arc<Shared>, tls: Option<TlsAcceptor>) {
    let mut tasks = JoinSet::new();
    let limits = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    let mut closing = shared.closing.subscribe();
    loop {
        tokio::select! {
            biased;
            _ = closing.changed() => break,
            result = listener.accept() => {
                match result {
                    Ok((tcp, remote)) => {
                        let Ok(permit) = limits.clone().try_acquire_owned() else {
                            drop(tcp); // fail-closed at connection capacity
                            continue;
                        };
                        let local = match tcp.local_addr() {
                            Ok(local) => local,
                            Err(error) => {
                                shared.record(io_error("listen", "local_addr", error));
                                continue;
                            }
                        };
                        let state = shared.clone();
                        let tls = tls.clone();
                        tasks.spawn(async move {
                            let _permit = permit;
                            if let Err(error) = serve_tcp(tcp, remote, local, state.clone(), tls).await {
                                state.record(error);
                            }
                        });
                    }
                    Err(error) => shared.record(io_error("listen", "accept", error)),
                }
            }
            completed = tasks.join_next(), if !tasks.is_empty() => {
                if let Some(Err(error)) = completed {
                    shared.record(HHError::root("connection", "system_error", &error.to_string()));
                }
            }
        }
    }
    tasks.abort_all();
    while tasks.join_next().await.is_some() {}
}

async fn serve_tcp(
    tcp: TcpStream,
    remote: SocketAddr,
    local: SocketAddr,
    shared: Arc<Shared>,
    tls: Option<TlsAcceptor>,
) -> Result<(), HHError> {
    if let Some(tls) = tls {
        let stream = timeout(TLS_TIMEOUT, tls.accept(tcp))
            .await
            .map_err(|_| HHError::root("tls_accept", "unavailable", "TLS handshake timed out"))?
            .map_err(|e| HHError::root("tls_accept", "protocol_error", &e.to_string()))?;
        serve_io(stream, remote, local, shared).await
    } else {
        serve_io(tcp, remote, local, shared).await
    }
}

async fn serve_io<I>(
    io: I,
    remote: SocketAddr,
    local: SocketAddr,
    shared: Arc<Shared>,
) -> Result<(), HHError>
where
    I: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let root = shared.clone();
    let service = service_fn(move |request| {
        let shared = root.clone();
        async move { Ok::<_, Infallible>(process_request(request, remote, local, shared).await) }
    });
    let connection = http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(HEADER_TIMEOUT)
        .serve_connection(TokioIo::new(io), service);
    let mut closing = shared.closing.subscribe();
    tokio::select! {
        result = connection => result.map_err(|e| HHError::root("connection", "protocol_error", &e.to_string())),
        _ = closing.changed() => Ok(()),
    }
}

type WireBody = UnsyncBoxBody<Bytes, Infallible>;

fn json_response(reply: JsonReply) -> Response<WireBody> {
    let headers = reply.response_headers();
    let is_error = reply.status >= 400;
    let mut response = Response::new(Full::new(Bytes::from(reply.body)).boxed_unsync());
    *response.status_mut() =
        StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    for (key, value) in headers {
        response.headers_mut().insert(
            hyper::header::HeaderName::from_bytes(key.as_bytes()).expect("static HTTP header"),
            HeaderValue::from_str(&value).expect("valid generated HTTP header"),
        );
    }
    // On early auth/media/framing failure the request body may deliberately
    // remain unread. Never reuse that connection for a subsequent request.
    if is_error {
        response
            .headers_mut()
            .insert(CONNECTION, HeaderValue::from_static("close"));
    }
    response
}

fn failure(status: u16, operation: &str, kind: &str, message: &str) -> Response<WireBody> {
    json_response(JsonReply::failure(
        status,
        HHError::root(operation, kind, message),
    ))
}

async fn process_request(
    request: Request<Incoming>,
    remote: SocketAddr,
    local: SocketAddr,
    shared: Arc<Shared>,
) -> Response<WireBody> {
    // Headers remain unmodified for authentication; no X-Forwarded-* trusted.
    let head = RequestHead {
        method: request.method().to_string(),
        target: request.uri().to_string(),
        remote_address: remote.ip().to_string(),
        local_address: local.ip().to_string(),
        local_port: local.port(),
        headers: request
            .headers()
            .iter()
            .map(|(name, value)| {
                (
                    name.as_str().to_owned(),
                    value.to_str().unwrap_or("\0").to_owned(),
                )
            })
            .collect(),
    };
    let plan = match shared.contract.preflight(&head) {
        Ok(plan) => plan,
        Err(reply) => return json_response(reply),
    };
    // Hyper verifies its own framing. Do not accept ambiguous CL+TE or
    // non-chunked transfer coding that could admit request smuggling.
    let has_cl = request
        .headers()
        .contains_key(hyper::header::CONTENT_LENGTH);
    let te = request.headers().get_all(hyper::header::TRANSFER_ENCODING);
    let encodings: Vec<_> = te.iter().collect();
    if encodings.len() > 1
        || (has_cl && !encodings.is_empty())
        || encodings
            .first()
            .is_some_and(|v| v.as_bytes() != b"chunked")
    {
        return failure(
            400,
            "request",
            "protocol_error",
            "Ambiguous HTTP message framing",
        );
    }

    if plan.route == Route::SessionEvents {
        let cursors: Vec<_> = request.headers().get_all("last-event-id").iter().collect();
        if cursors.len() > 1 {
            return failure(
                409,
                "subscribe",
                "invalid_cursor",
                "Event cursor is outside the retained stream",
            );
        }
        let after = match cursors.first() {
            Some(value) => match value.to_str() {
                Ok(value) => Some(value),
                Err(_) => {
                    return failure(409, "subscribe", "invalid_cursor", "Invalid Event cursor")
                }
            },
            None => None,
        };
        let id = {
            let Ok(mut state) = shared.events.lock() else {
                return failure(500, "subscribe", "system_error", "SSE stream lock failed");
            };
            match state.subscribe(after) {
                Ok(id) => id,
                Err(error) => {
                    return json_response(JsonReply::failure(
                        crate::http::status_for_error(&error),
                        error,
                    ));
                }
            }
        };
        return sse_response(shared, id);
    }

    if matches!(plan.body, BodyMode::RawImage)
        || matches!(
            plan.route,
            Route::ReadImage { .. } | Route::ExportDatabase { .. }
        )
    {
        let Some(owner) = &shared.operations else {
            return failure(
                503,
                "request",
                "unavailable",
                "Root resource owner is not installed",
            );
        };
        let mut bytes = Vec::new();
        if plan.body == BodyMode::RawImage {
            const LIMIT: usize = 20 * 1024 * 1024;
            let mut body = request.into_body();
            let deadline = tokio::time::Instant::now() + BODY_TIMEOUT;
            loop {
                match tokio::time::timeout_at(deadline, body.frame()).await {
                    Ok(Some(Ok(frame))) => {
                        if let Ok(data) = frame.into_data() {
                            if bytes.len().saturating_add(data.len()) > LIMIT {
                                return failure(
                                    413,
                                    "image_upload",
                                    "request_too_large",
                                    "Image exceeds 20 MiB",
                                );
                            }
                            bytes.extend_from_slice(&data);
                        }
                    }
                    Ok(None) => break,
                    Ok(Some(Err(_))) => {
                        return failure(
                            400,
                            "image_upload",
                            "validation_error",
                            "Invalid image request body",
                        )
                    }
                    Err(_) => {
                        return failure(
                            503,
                            "image_upload",
                            "unavailable",
                            "Image request timed out",
                        )
                    }
                }
            }
        }
        return match owner.resource(plan.route.clone(), bytes).await {
            Ok(ResourceReply::Json(v)) => json_response(JsonReply::success(&plan.route, &v)),
            Ok(ResourceReply::Image { bytes, mime }) => {
                let length = bytes.len();
                let mut response = Response::new(Full::new(Bytes::from(bytes)).boxed_unsync());
                response
                    .headers_mut()
                    .insert("content-type", HeaderValue::from_static(mime));
                response.headers_mut().insert(
                    "content-length",
                    HeaderValue::from_str(&length.to_string()).unwrap(),
                );
                response.headers_mut().insert(
                    "cache-control",
                    HeaderValue::from_static("private, no-store"),
                );
                response.headers_mut().insert(
                    "x-content-type-options",
                    HeaderValue::from_static("nosniff"),
                );
                response
            }
            Ok(ResourceReply::Database(snapshot)) => database_response(snapshot).await,
            Err(e) => json_response(JsonReply::failure(crate::http::status_for_error(&e), e)),
        };
    }

    let input = if plan.body == BodyMode::Json {
        let mut body = request.into_body();
        let mut buffer = JsonBody::new();
        let deadline = tokio::time::Instant::now() + BODY_TIMEOUT;
        loop {
            let frame = match tokio::time::timeout_at(deadline, body.frame()).await {
                Ok(Some(Ok(frame))) => frame,
                Ok(Some(Err(error))) => {
                    return failure(400, "request", "validation_error", &error.to_string())
                }
                Ok(None) => break,
                Err(_) => return failure(503, "request", "unavailable", "Request body timed out"),
            };
            if let Ok(bytes) = frame.into_data() {
                if let Err(reply) = buffer.push(&bytes) {
                    return json_response(reply);
                }
            }
        }
        match buffer.finish() {
            Ok(value) => Some(value),
            Err(reply) => return json_response(reply),
        }
    } else {
        None
    };
    if matches!(plan.route, Route::StreamHistory | Route::LookupHistory | Route::DisplayHistory) {
        let Some(owner) = &shared.operations else {
            return failure(503, "history_stream", "unavailable", "History stream owner is not installed");
        };
        let Some(input) = input else {
            return failure(400, "history_stream", "validation_error", "Missing history request");
        };
        return match owner.history_stream(plan.route, input).await {
            Ok(receiver) => history_sse_response(shared.clone(), receiver),
            Err(error) => json_response(JsonReply::failure(crate::http::status_for_error(&error), error)),
        };
    }
    match &shared.operations {
        Some(owner) => json_response(JsonReply::from_operation(
            &plan.route,
            owner.execute(plan.route.clone(), input).await,
        )),
        None => failure(
            503,
            "request",
            "unavailable",
            "Root operation owner is not installed",
        ),
    }
}

async fn database_response(snapshot: crate::store_routes::DatabaseSnapshot) -> Response<WireBody> {
    use tokio::io::AsyncReadExt;
    let mut file = match tokio::fs::File::open(snapshot.path()).await {
        Ok(f) => f,
        Err(e) => {
            return json_response(JsonReply::failure(
                500,
                io_error("export_database", "open", e),
            ))
        }
    };
    let length = match file.metadata().await {
        Ok(m) => m.len(),
        Err(e) => {
            return json_response(JsonReply::failure(
                500,
                io_error("export_database", "metadata", e),
            ))
        }
    };
    let stream = async_stream::stream! {
        // Retain the snapshot guard through the entire HTTP body; on
        // disconnect it drops and removes only the owned temporary directory.
        let _snapshot=snapshot;
        let mut buffer=vec![0u8;64*1024];
        let mut remaining=length;
        while remaining>0{
            let take=(buffer.len() as u64).min(remaining) as usize;
            match file.read(&mut buffer[..take]).await{
                Ok(n) if n>0=>{remaining-=n as u64;yield Ok::<Frame<Bytes>,Infallible>(Frame::data(Bytes::copy_from_slice(&buffer[..n])));}
                _=>break, // Content-Length makes premature EOF observable.
            }
        }
        drop(file);
    };
    let mut response = Response::new(StreamBody::new(stream).boxed_unsync());
    let headers = response.headers_mut();
    headers.insert(
        "content-type",
        HeaderValue::from_static("application/vnd.sqlite3"),
    );
    headers.insert(
        "content-disposition",
        HeaderValue::from_static("attachment; filename=\"conversation.sqlite\""),
    );
    headers.insert(
        "content-length",
        HeaderValue::from_str(&length.to_string()).unwrap(),
    );
    headers.insert("cache-control", HeaderValue::from_static("no-store"));
    headers.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    response
}

struct SubscriptionGuard {
    shared: Arc<Shared>,
    id: SubscriptionId,
}

impl Drop for SubscriptionGuard {
    fn drop(&mut self) {
        if let Ok(mut events) = self.shared.events.lock() {
            events.unsubscribe(self.id);
        }
    }
}

fn history_sse_response(shared: Arc<Shared>, mut receiver: tokio::sync::mpsc::Receiver<String>) -> Response<WireBody> {
    let stream = async_stream::stream! {
        let mut closing = shared.closing.subscribe();
        while !*closing.borrow() {
            let next = tokio::select! {
                biased;
                _ = closing.changed() => break,
                value = receiver.recv() => value,
            };
            let Some(data) = next else { break; };
            yield Ok::<Frame<Bytes>,Infallible>(Frame::data(Bytes::from(format!("data: {data}\n\n"))));
        }
    };
    let mut response = Response::new(StreamBody::new(stream).boxed_unsync());
    for (key, value) in EventStream::sse_headers() {
        response.headers_mut().insert(
            hyper::header::HeaderName::from_bytes(key.as_bytes()).expect("static SSE header"),
            HeaderValue::from_static(value),
        );
    }
    response
}

fn sse_response(shared: Arc<Shared>, id: SubscriptionId) -> Response<WireBody> {
    let stream = async_stream::stream! {
        let _guard = SubscriptionGuard { shared: shared.clone(), id };
        let mut published = shared.published.subscribe();
        let mut closing = shared.closing.subscribe();
        loop {
            if *closing.borrow() { break; }
            let pending = {
                match shared.events.lock() {
                    Ok(mut events) => events.pending_wire(id),
                    Err(_) => Err(state_error()),
                }
            };
            match pending {
                Ok(Some((sequence, wire))) => {
                    yield Ok::<Frame<Bytes>, Infallible>(Frame::data(Bytes::from(wire)));
                    // The frame has been accepted by Hyper's body transport.
                    // If the body is dropped after yield, the guard simply
                    // releases its subscription without inventing an ACK.
                    let acknowledged = shared.events.lock()
                        .map_err(|_| state_error())
                        .and_then(|mut events| events.acknowledge_wire(id, sequence));
                    if acknowledged.is_err() { break; }
                }
                Ok(None) => {
                    tokio::select! {
                        biased;
                        _ = closing.changed() => break,
                        value = published.changed() => if value.is_err() { break; },
                        _ = tokio::time::sleep(HEARTBEAT_INTERVAL) => {
                            let idle = shared.events.lock().ok()
                                .and_then(|mut events| events.pending_wire(id).ok())
                                .is_some_and(|frame| frame.is_none());
                            if idle {
                                yield Ok::<Frame<Bytes>, Infallible>(Frame::data(Bytes::from_static(HEARTBEAT_WIRE.as_bytes())));
                            }
                        }
                    }
                }
                Err(_) => break, // stale gap / shutdown: close already-started stream
            }
        }
    };
    let mut response = Response::new(StreamBody::new(stream).boxed_unsync());
    for (key, value) in EventStream::sse_headers() {
        response.headers_mut().insert(
            hyper::header::HeaderName::from_bytes(key.as_bytes()).expect("static SSE header"),
            HeaderValue::from_static(value),
        );
    }
    response
}

fn state_error() -> HHError {
    HHError::root(
        "event_stream",
        "system_error",
        "Root SSE stream state lock failed",
    )
}

fn io_error(operation: &str, api: &str, cause: io::Error) -> HHError {
    let mut error = HHError::root(operation, "system_error", &cause.to_string());
    let mut data = BTreeMap::new();
    data.insert("api".to_owned(), JsonValue::String(api.to_owned()));
    if let Some(code) = cause.raw_os_error() {
        data.insert("code".to_owned(), JsonValue::integer(code.into()));
    }
    error.data.push(JsonValue::Object(data));
    error
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::{Catalog, CatalogOperations, DEFAULT_TITLE};
    use serde_json::{json, Value};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn start() -> RootHttpServer {
        RootHttpServer::open(RootHttpOptions {
            listener: ListenerConfig {
                host: "127.0.0.1".into(),
                port: 0,
                token: None,
                tls_enabled: false,
            },
            tls: None,
            operations: None,
        })
        .await
        .expect("real loopback listener")
    }

    async fn raw(server: &RootHttpServer, request: &str) -> String {
        let mut client = TcpStream::connect(server.local_addr()).await.unwrap();
        client.write_all(request.as_bytes()).await.unwrap();
        let mut bytes = vec![];
        timeout(Duration::from_secs(5), client.read_to_end(&mut bytes))
            .await
            .unwrap()
            .unwrap();
        String::from_utf8(bytes).unwrap()
    }

    fn request(method: &str, path: &str, extras: &str, body: &str) -> String {
        format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:PORT\r\nConnection: close\r\n{extras}\r\n{body}"
        )
    }

    fn at_port(server: &RootHttpServer, input: &str) -> String {
        input.replace("PORT", &server.local_addr().port().to_string())
    }

    async fn json_route(
        server: &RootHttpServer,
        route: &str,
        body: &str,
    ) -> (u16, serde_json::Value) {
        let request = at_port(
            server,
            &request(
                "POST",
                route,
                &format!(
                    "Content-Type: application/json\r\nContent-Length: {}\r\n",
                    body.len()
                ),
                body,
            ),
        );
        let response = raw(server, &request).await;
        let code = response
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse::<u16>()
            .unwrap();
        let json = response.split_once("\r\n\r\n").unwrap().1;
        (code, serde_json::from_str(json).unwrap())
    }

    #[tokio::test]
    async fn real_http_catalog_sqlite_create_rename_cas_restart_and_native_delete_fence() {
        let root =
            std::env::temp_dir().join(format!("hh-root-http-sqlite-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let index = root.join("catalog.sqlite");
        let catalog = Catalog::open(&root, &index).unwrap();
        let mut server = RootHttpServer::open(RootHttpOptions {
            listener: ListenerConfig {
                host: "127.0.0.1".into(),
                port: 0,
                token: None,
                tls_enabled: false,
            },
            tls: None,
            operations: Some(Arc::new(CatalogOperations::new(catalog))),
        })
        .await
        .unwrap();

        let list = raw(
            &server,
            &at_port(&server, &request("GET", "/v1/conversations", "", "")),
        )
        .await;
        assert!(list.starts_with("HTTP/1.1 200"), "{list}");
        assert!(list.contains(r#""value":[],"error":null"#));
        let (status, created) =
            json_route(&server, "/v1/conversations", r#"{"id":"rust-native-1"}"#).await;
        assert_eq!(status, 200);
        assert_eq!(created["error"], Value::Null);
        assert_eq!(
            created["value"],
            json!({"id":"rust-native-1","title":DEFAULT_TITLE})
        );
        assert!(root.join("rust-native-1").is_dir());
        let (status, states) = json_route(
            &server,
            "/v1/session/states",
            r#"{"conversationId":"rust-native-1","sendIds":["absent","absent"]}"#,
        )
        .await;
        assert_eq!(status, 200, "{states}");
        assert_eq!(
            states["value"]["absent"],
            json!({"sealed":false,"through_position":null,"feedback":null})
        );
        assert!(
            root.join("rust-native-1/conversation.db").is_file(),
            "read state initializes the real original SQLite schema"
        );
        let (status, invalid) = json_route(
            &server,
            "/v1/session/states",
            r#"{"conversationId":"rust-native-1","sendIds":[null]}"#,
        )
        .await;
        assert_eq!(status, 400);
        assert_eq!(invalid["error"]["type"], "validation_error");
        let (status, missing) = json_route(
            &server,
            "/v1/session/states",
            r#"{"conversationId":"not-indexed","sendIds":["abc"]}"#,
        )
        .await;
        assert_eq!(status, 404);
        assert_eq!(missing["error"]["type"], "not_found");

        let (status, duplicate) =
            json_route(&server, "/v1/conversations", r#"{"id":"rust-native-1"}"#).await;
        assert_eq!(status, 409);
        assert_eq!(duplicate["error"]["type"], "conflict");
        let title = json!({"conversationId":"rust-native-1","title":"  First Send  ","ifTitle":DEFAULT_TITLE}).to_string();
        let (status, updated) = json_route(&server, "/v1/conversation/title", &title).await;
        assert_eq!(status, 200);
        assert_eq!(updated["value"]["title"], "First Send");
        let (status, manual) = json_route(
            &server,
            "/v1/conversation/title",
            r#"{"conversationId":"rust-native-1","title":"Manual"}"#,
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(manual["value"]["title"], "Manual");
        let stale =
            json!({"conversationId":"rust-native-1","title":"Stale","ifTitle":DEFAULT_TITLE})
                .to_string();
        let (_, stale_result) = json_route(&server, "/v1/conversation/title", &stale).await;
        assert_eq!(stale_result["value"]["title"], "Manual");
        let (status, denied_delete) = json_route(
            &server,
            "/v1/conversation/delete",
            r#"{"conversationId":"rust-native-1"}"#,
        )
        .await;
        assert_eq!(status, 503, "{denied_delete}");
        assert_eq!(denied_delete["error"]["type"], "unavailable");
        assert!(root.join("rust-native-1").is_dir());
        assert_eq!(
            rusqlite::Connection::open(&index)
                .unwrap()
                .query_row(
                    "SELECT title FROM conversations WHERE id='rust-native-1'",
                    [],
                    |row| row.get::<_, String>(0)
                )
                .unwrap(),
            "Manual"
        );
        server.close().await.unwrap();
        drop(server);

        let reopened_catalog = Catalog::open(&root, &index).unwrap();
        assert_eq!(reopened_catalog.list().unwrap()[0].title, "Manual");
        let mut reopened = RootHttpServer::open(RootHttpOptions {
            listener: ListenerConfig {
                host: "127.0.0.1".into(),
                port: 0,
                token: None,
                tls_enabled: false,
            },
            tls: None,
            operations: Some(Arc::new(CatalogOperations::new(reopened_catalog))),
        })
        .await
        .unwrap();
        let list = raw(
            &reopened,
            &at_port(&reopened, &request("GET", "/v1/conversations", "", "")),
        )
        .await;
        assert!(list.starts_with("HTTP/1.1 200"), "{list}");
        assert!(list.contains(r#""title":"Manual""#));
        let (_, states) = json_route(
            &reopened,
            "/v1/session/states",
            r#"{"conversationId":"rust-native-1","sendIds":["absent"]}"#,
        )
        .await;
        assert_eq!(states["value"]["absent"]["sealed"], false);
        reopened.close().await.unwrap();
        drop(reopened);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn real_socket_authentication_route_media_and_unimplemented_owner_fail_closed() {
        let mut server = start().await;
        let unauthorized = at_port(
            &server,
            &request(
                "GET",
                "/missing",
                "Origin: https://untrusted.example\r\n",
                "",
            ),
        );
        let result = raw(&server, &unauthorized).await;
        assert!(result.starts_with("HTTP/1.1 401"), "{result}");
        assert!(result.contains("WWW-Authenticate:") || result.contains("www-authenticate:"));
        assert!(result.contains(r#""type":"unauthorized""#));
        let unknown = at_port(&server, &request("GET", "/v1/session/wait", "", ""));
        let result = raw(&server, &unknown).await;
        assert!(result.starts_with("HTTP/1.1 404"), "{result}");

        let missing_owner = at_port(&server, &request("GET", "/v1/conversations", "", ""));
        let result = raw(&server, &missing_owner).await;
        assert!(result.starts_with("HTTP/1.1 503"), "{result}");
        assert!(result.contains(r#""type":"unavailable""#));
        let wrong_media = at_port(
            &server,
            &request("POST", "/v1/session/send", "Content-Length: 2\r\n", "{}"),
        );
        assert!(raw(&server, &wrong_media).await.starts_with("HTTP/1.1 415"));
        let correct_media = at_port(
            &server,
            &request(
                "POST",
                "/v1/session/send",
                "Content-Type: application/json\r\nContent-Length: 2\r\n",
                "{}",
            ),
        );
        let result = raw(&server, &correct_media).await;
        assert!(result.starts_with("HTTP/1.1 503"), "{result}");
        assert!(result.contains(r#""error":{"source":"root""#));

        server.close().await.unwrap();
    }

    #[tokio::test]
    async fn real_socket_enforces_json_utf8_oversize_and_chunked_framing() {
        let mut server = start().await;
        let over = at_port(
            &server,
            &request(
                "POST",
                "/v1/session/send",
                "Content-Type: application/json\r\nContent-Length: 16777217\r\n",
                "",
            ),
        );
        assert!(raw(&server, &over).await.starts_with("HTTP/1.1 413"));
        let broken = at_port(
            &server,
            &request(
                "POST",
                "/v1/session/send",
                "Content-Type: application/json\r\nTransfer-Encoding: chunked\r\n",
                "4\r\n{bad\r\n0\r\n\r\n",
            ),
        );
        assert!(raw(&server, &broken).await.starts_with("HTTP/1.1 400"));
        let valid_chunked = at_port(
            &server,
            &request(
                "POST",
                "/v1/session/send",
                "Content-Type: application/json\r\nTransfer-Encoding: chunked\r\n",
                "1\r\n{\r\n1\r\n}\r\n0\r\n\r\n",
            ),
        );
        let result = raw(&server, &valid_chunked).await;
        assert!(result.starts_with("HTTP/1.1 503"), "{result}");
        let spoof = at_port(
            &server,
            &request("GET", "/v1/conversations", "Host: 127.0.0.1:9999\r\n", ""),
        );
        assert!(raw(&server, &spoof).await.starts_with("HTTP/1.1 401"));
        server.close().await.unwrap();
    }

    async fn read_sse_until(socket: &mut TcpStream, fragment: &str) -> String {
        let mut received = String::new();
        timeout(Duration::from_secs(5), async {
            while !received.contains(fragment) {
                let mut buffer = [0_u8; 2048];
                let count = socket.read(&mut buffer).await.unwrap();
                assert_ne!(count, 0, "closed before SSE fragment");
                received.push_str(std::str::from_utf8(&buffer[..count]).unwrap());
            }
        })
        .await
        .expect("SSE delivery deadline");
        received
    }

    #[tokio::test]
    async fn real_sse_socket_replay_cursor_and_shutdown_cleanup() {
        let mut server = start().await;
        let first = server
            .publish_event_json(r#"{"conversationId":"a","sendId":"s","event":{"n":1}}"#)
            .unwrap();
        let second = server
            .publish_event_json(r#"{"conversationId":"b","sendId":"s","event":{"n":2}}"#)
            .unwrap();
        let mut client = TcpStream::connect(server.local_addr()).await.unwrap();
        let start = at_port(
            &server,
            &request(
                "GET",
                "/session-events",
                &format!("Last-Event-ID: {first}\r\n"),
                "",
            ),
        );
        client.write_all(start.as_bytes()).await.unwrap();
        let received = read_sse_until(&mut client, &second).await;
        assert!(received.starts_with("HTTP/1.1 200"), "{received}");
        assert!(received.contains("text/event-stream"));
        assert!(received.contains(r#""n":2"#));
        assert!(!received.contains(r#""n":1"#));
        let invalid = at_port(
            &server,
            &request("GET", "/session-events", "Last-Event-ID: fake.1\r\n", ""),
        );
        let denied = raw(&server, &invalid).await;
        assert!(denied.starts_with("HTTP/1.1 409"), "{denied}");
        assert!(denied.contains(r#""type":"invalid_cursor""#));
        assert_eq!(server.subscription_count().unwrap(), 1);
        server.close().await.unwrap();
        assert_eq!(server.subscription_count().unwrap(), 0);
    }

    #[tokio::test]
    async fn remote_listener_never_falls_back_to_plaintext_or_missing_tls_identity() {
        let options = RootHttpOptions {
            listener: ListenerConfig {
                host: "0.0.0.0".into(),
                port: 0,
                token: Some("a".repeat(64)),
                tls_enabled: true,
            },
            tls: None,
            operations: None,
        };
        let error = RootHttpServer::open(options).await.err().unwrap();
        assert_eq!(error.r#type, "configuration_error");
        let options = RootHttpOptions {
            listener: ListenerConfig {
                host: "0.0.0.0".into(),
                port: 0,
                token: Some("a".repeat(64)),
                tls_enabled: false,
            },
            tls: None,
            operations: None,
        };
        assert_eq!(
            RootHttpServer::open(options).await.err().unwrap().r#type,
            "configuration_error"
        );
    }

    #[tokio::test]
    async fn real_tls12_and_tls13_accept_authenticated_http_and_reject_plaintext() {
        use tokio_rustls::rustls::pki_types::ServerName;
        use tokio_rustls::TlsConnector;

        let rcgen::CertifiedKey { cert, signing_key } =
            rcgen::generate_simple_self_signed(vec!["localhost".to_owned()]).unwrap();
        let certificate = CertificateDer::from(cert.der().to_vec());
        let mut trust = rustls::RootCertStore::empty();
        trust.add(certificate.clone()).unwrap();
        let mut server = RootHttpServer::open(RootHttpOptions {
            listener: ListenerConfig {
                host: "127.0.0.1".into(),
                port: 0,
                token: Some("a".repeat(64)),
                tls_enabled: true,
            },
            tls: Some(TlsIdentity {
                certificates_der: vec![certificate.to_vec()],
                private_key_pkcs8_der: signing_key.serialize_der(),
            }),
            operations: None,
        })
        .await
        .unwrap();

        for version in [&rustls::version::TLS12, &rustls::version::TLS13] {
            let config = rustls::ClientConfig::builder_with_provider(Arc::new(
                rustls::crypto::ring::default_provider(),
            ))
            .with_protocol_versions(&[version])
            .unwrap()
            .with_root_certificates(trust.clone())
            .with_no_client_auth();
            let connector = TlsConnector::from(Arc::new(config));
            let tcp = TcpStream::connect(server.local_addr()).await.unwrap();
            let mut client = connector
                .connect(ServerName::try_from("localhost").unwrap(), tcp)
                .await
                .unwrap();
            let request = at_port(
                &server,
                &request(
                    "GET",
                    "/v1/conversations",
                    &format!("Authorization: Bearer {}\r\n", "a".repeat(64)),
                    "",
                ),
            );
            client.write_all(request.as_bytes()).await.unwrap();
            let mut body = vec![];
            timeout(Duration::from_secs(5), client.read_to_end(&mut body))
                .await
                .unwrap()
                .unwrap();
            let response = String::from_utf8(body).unwrap();
            assert!(response.starts_with("HTTP/1.1 503"), "{response}");
            assert!(response.contains(r#""type":"unavailable""#));
        }

        let mut plaintext = TcpStream::connect(server.local_addr()).await.unwrap();
        let request = at_port(&server, &request("GET", "/v1/conversations", "", ""));
        plaintext.write_all(request.as_bytes()).await.unwrap();
        let mut response = vec![];
        let _ = timeout(Duration::from_secs(3), plaintext.read_to_end(&mut response)).await;
        assert!(
            !String::from_utf8_lossy(&response).contains("HTTP/1.1 200"),
            "TLS listener must not answer a plaintext request"
        );
        server.close().await.unwrap();
    }

    #[tokio::test]
    async fn real_sse_delivers_new_event_after_subscription_and_releases_on_disconnect() {
        let mut server = start().await;
        let mut client = TcpStream::connect(server.local_addr()).await.unwrap();
        client
            .write_all(at_port(&server, &request("GET", "/session-events", "", "")).as_bytes())
            .await
            .unwrap();
        let headers = read_sse_until(&mut client, "\r\n\r\n").await;
        assert!(headers.starts_with("HTTP/1.1 200"), "{headers}");
        assert_eq!(server.subscription_count().unwrap(), 1);
        let id = server
            .publish_event_json(r#"{"conversationId":"a","sendId":"s","event":{"new":true}}"#)
            .unwrap();
        let received = read_sse_until(&mut client, &id).await;
        assert!(received.contains(&id));
        drop(client);
        timeout(Duration::from_secs(5), async {
            loop {
                if server.subscription_count().unwrap() == 0 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("disconnect must release Root subscription");
        server.close().await.unwrap();
    }
}
