//! Chat-owned loopback Host control and renderer HTTP/SSE server.
//! Source: chat-host-model-http.mjs, chat-renderer-http.mjs, workspace-endpoint-cli.mjs.
//! The source's periodic SSE heartbeat is deliberately omitted; events and the
//! connected comment are pushed, without polling or timer-based liveness claims.
use super::{
    desktop_request::is_request, endpoint_workspace::EndpointWorkspace,
    root_endpoint_client::UploadBody,
};
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::WireValue as W,
};
use bytes::Bytes;
use base64::{Engine,engine::general_purpose::STANDARD};
use futures_util::{StreamExt, stream};
use http_body_util::{BodyExt, Full, StreamBody, combinators::UnsyncBoxBody};
use hyper::{
    Method, Request, Response,
    body::{Frame, Incoming},
    header::{self, HeaderMap, HeaderName, HeaderValue},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use std::{
    collections::HashMap,
    convert::Infallible,
    io,
    path::Path,
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicUsize, Ordering},
    },
};
use tokio::{
    net::TcpListener,
    sync::{OnceCell, mpsc},
    task::{JoinHandle, JoinSet},
};
use tokio_util::sync::CancellationToken;
use url::Url;

type R<T> = Result<T, WireHhError>;
type BodyError = Box<dyn std::error::Error + Send + Sync>;
type Body = UnsyncBoxBody<Bytes, BodyError>;
type Reply = Response<Body>;
const JSON_LIMIT: usize = 16 * 1024 * 1024;
const FONT_LIMIT: usize = 8 * 1024 * 1024;
const SSE_CLIENTS: usize = 64;
// Queue raw logical events; fragmentation happens on demand at the socket.
// The original decoder admits at most 64 MiB per event, 256 KiB per part.
const SSE_LIMIT: usize = 64 * 1024 * 1024;
const EVENT_PART: usize = 256 * 1024;
const PREFIX: &str = "/chat/";
const CSP: &str = concat!(
    "default-src 'none'; script-src 'self' http://127.0.0.1:*; ",
    "style-src 'self' 'unsafe-inline' http://127.0.0.1:*; ",
    "img-src 'self' data: blob: http://127.0.0.1:* https:; ",
    "font-src 'self' data: http://127.0.0.1:*; ",
    "connect-src 'self' http://127.0.0.1:*; object-src 'none'; ",
    "frame-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'"
);
fn fault(op: &str, msg: &str) -> WireHhError {
    HhError::new("chat_workspace", op, "protocol_error", msg).into()
}
fn actual(op: &str, e: &(dyn std::error::Error + 'static)) -> WireHhError {
    HhError::from_std_error("chat_workspace", op, e).into()
}
fn obj(fields: impl IntoIterator<Item = (&'static str, W)>) -> W {
    W::Object(fields.into_iter().map(|(k, v)| (k.into(), v)).collect())
}
fn s(v: &str) -> W {
    W::String(v.into())
}
fn error_value(e: &WireHhError) -> W {
    W::parse_js(&serde_json::to_string(e).expect("HHError serialization")).expect("HHError JSON")
}
// Native integral wire values represent exact counters/BigInts, not parsed
// JS Numbers. Preserve unsafe integers as strings at the renderer boundary.
fn renderer_json(v: &W) -> W {
    match v {
        W::Number(n) if n.native_number().is_some() => {
            let lex = n.source_lexeme();
            if lex
                .trim_start_matches('-')
                .bytes()
                .all(|b| b.is_ascii_digit())
                && lex.parse::<i64>().map_or(true, |x| {
                    !(-9_007_199_254_740_991..=9_007_199_254_740_991).contains(&x)
                })
            {
                s(lex)
            } else {
                v.clone()
            }
        }
        W::Array(a) => W::Array(a.iter().map(renderer_json).collect()),
        W::Object(o) => W::Object(
            o.iter()
                .map(|(k, v)| (k.clone(), renderer_json(v)))
                .collect(),
        ),
        _ => v.clone(),
    }
}
fn full(data: impl Into<Bytes>) -> Body {
    Full::new(data.into())
        .map_err(|never| match never {})
        .boxed_unsync()
}
fn response(status: u16, body: Body) -> Reply {
    Response::builder()
        .status(status)
        .body(body)
        .expect("fixed HTTP status")
}
fn h(res: &mut Reply, key: HeaderName, value: &'static str) {
    res.headers_mut()
        .insert(key, HeaderValue::from_static(value));
}
fn renderer_headers(res: &mut Reply) {
    h(res, header::CACHE_CONTROL, "no-store");
    h(res, header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    h(
        res,
        HeaderName::from_static("referrer-policy"),
        "no-referrer",
    );
    h(
        res,
        HeaderName::from_static("cross-origin-resource-policy"),
        "same-origin",
    );
}
fn host_headers(res: &mut Reply) {
    h(res, header::CACHE_CONTROL, "no-store");
    h(res, header::X_CONTENT_TYPE_OPTIONS, "nosniff");
}
fn result_value(result: R<W>, renderer: bool) -> W {
    let value = match result {
        Ok(v) => obj([("value", v), ("error", W::Null)]),
        Err(e) => obj([("value", W::Null), ("error", error_value(&e))]),
    };
    if renderer {
        renderer_json(&value)
    } else {
        value
    }
}
fn packet(status: u16, result: R<W>, renderer: bool) -> Reply {
    let value=result_value(result,renderer);
    let mut res = response(status, full(value.to_json()));
    h(
        &mut res,
        header::CONTENT_TYPE,
        "application/json; charset=utf-8",
    );
    if renderer {
        renderer_headers(&mut res);
    } else {
        host_headers(&mut res);
    }
    res
}
/// Original renderer page decoder consumes sequential base64 parts followed
/// by an exact count/byte proof. A disconnected response has no completion.
fn page_packet(result:R<W>) -> Reply {
    let bytes=Bytes::from(result_value(result,true).to_json());
    let body=StreamBody::new(stream::unfold((bytes,0usize,0usize,false), |(bytes,offset,index,ended)|async move {
        if ended {return None;}
        if offset==bytes.len() {
            let frame=Bytes::from(format!("event: page-end\nid: {index}\ndata: {index}:{}\n\n",bytes.len()));
            return Some((Ok::<_,BodyError>(Frame::data(frame)),(bytes,offset,index,true)));
        }
        let end=offset.saturating_add(EVENT_PART).min(bytes.len());
        let frame=Bytes::from(format!("event: page-part\nid: {index}\ndata: {}\n\n",STANDARD.encode(&bytes[offset..end])));
        Some((Ok::<_,BodyError>(Frame::data(frame)),(bytes,end,index+1,false)))
    })).boxed_unsync();
    let mut res=response(200,body);
    renderer_headers(&mut res);
    h(&mut res,header::CONTENT_TYPE,"text/event-stream; charset=utf-8");
    h(&mut res,HeaderName::from_static("x-accel-buffering"),"no");
    h(&mut res,header::CACHE_CONTROL,"no-store, no-transform");
    res
}
fn deny(status: u16, op: &str, msg: &str, renderer: bool) -> Reply {
    packet(status, Err(fault(op, msg)), renderer)
}
fn exact_header(headers: &HeaderMap, key: &str, value: &str) -> bool {
    let mut values = headers.get_all(key).iter();
    values
        .next()
        .is_some_and(|v| v.as_bytes() == value.as_bytes())
        && values.next().is_none()
}

// A per-client byte-bounded queue, not a broadcast ring that discards normal
// backpressure. Drop releases queued-byte accounting, including cancellation.
struct Queued {
    bytes: Bytes,
    pending: Arc<AtomicUsize>,
    fragment_id: Option<String>,
}
impl AsRef<[u8]> for Queued {
    fn as_ref(&self) -> &[u8] {
        &self.bytes
    }
}
impl Drop for Queued {
    fn drop(&mut self) {
        self.pending.fetch_sub(self.bytes.len(), Ordering::AcqRel);
    }
}
struct Subscriber {
    send: mpsc::UnboundedSender<Queued>,
    pending: Arc<AtomicUsize>,
    cancel: CancellationToken,
    failed: Arc<Mutex<Option<String>>>,
}
struct EventState {
    closed: bool,
    next: u64,
    clients: HashMap<u64, Subscriber>,
}
pub struct RendererEvents {
    state: Mutex<EventState>,
}
impl Default for RendererEvents {
    fn default() -> Self {
        Self::new()
    }
}
impl RendererEvents {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(EventState {
                closed: false,
                next: 0,
                clients: HashMap::new(),
            }),
        }
    }
    pub fn emit(&self, value: W) {
        let json=renderer_json(&value).to_json();
        let too_large=json.len()>SSE_LIMIT;
        let fragment_id=(json.len()>EVENT_PART).then(||uuid::Uuid::new_v4().simple().to_string());
        let frame=if fragment_id.is_some() {Bytes::from(json)} else {Bytes::from(format!("data: {json}\n\n"))};
        let mut state = self.state.lock().unwrap();
        state.clients.retain(|_, client| {
            if client.cancel.is_cancelled() || client.send.is_closed() {
                return false;
            }
            let pending = client.pending.load(Ordering::Acquire);
            if too_large || frame.len() > SSE_LIMIT.saturating_sub(pending) {
                *client.failed.lock().unwrap()=Some(if too_large {
                    "Chat renderer event exceeds decoder budget".into()
                } else {"Chat renderer SSE subscriber exceeded queue budget".into()});
                client.cancel.cancel();
                return false;
            }
            client.pending.fetch_add(frame.len(), Ordering::AcqRel);
            client
                .send
                .send(Queued {
                    bytes: frame.clone(),
                    pending: client.pending.clone(),
                    fragment_id:fragment_id.clone(),
                })
                .is_ok()
        });
    }
    fn subscribe(self: &Arc<Self>, cancel: CancellationToken) -> Option<Subscription> {
        let mut state = self.state.lock().unwrap();
        if state.closed || state.clients.len() >= SSE_CLIENTS {
            return None;
        }
        let id = state.next;
        state.next = state.next.checked_add(1)?;
        let (send, recv) = mpsc::unbounded_channel();
        let pending = Arc::new(AtomicUsize::new(0));
        let failed=Arc::new(Mutex::new(None));
        let bytes = Bytes::from_static(b": connected\n\n");
        pending.fetch_add(bytes.len(), Ordering::AcqRel);
        send.send(Queued {
            bytes,
            pending: pending.clone(),
            fragment_id:None,
        })
        .ok()?;
        state.clients.insert(
            id,
            Subscriber {
                send,
                pending,
                cancel: cancel.clone(),
                failed:failed.clone(),
            },
        );
        Some(Subscription {
            owner: Arc::downgrade(self),
            id,
            recv,
            cancel,
            failed,
            active:None,
        })
    }
    fn close(&self) {
        let mut state = self.state.lock().unwrap();
        state.closed = true;
        for (_, client) in state.clients.drain() {
            client.cancel.cancel();
        }
    }
}
struct Subscription {
    owner: Weak<RendererEvents>,
    id: u64,
    recv: mpsc::UnboundedReceiver<Queued>,
    cancel: CancellationToken,
    failed: Arc<Mutex<Option<String>>>,
    active: Option<(Queued,usize)>,
}
impl Subscription {
    async fn next(&mut self) -> Option<Result<Frame<Bytes>, BodyError>> {
        if self.cancel.is_cancelled() {
            self.active=None;
            return self.failed.lock().unwrap().take().map(|message|Err(io::Error::other(message).into()));
        }
        if self.active.is_none() {
            let queued=tokio::select! {biased;
                _=self.cancel.cancelled()=>return self.failed.lock().unwrap().take().map(|message|Err(io::Error::other(message).into())),
                next=self.recv.recv()=>next?,
            };
            if queued.fragment_id.is_none() {return Some(Ok(Frame::data(Bytes::from_owner(queued))));}
            self.active=Some((queued,0));
        }
        let (queued,index)=self.active.as_mut().expect("active event");
        let bytes=queued.bytes.len();
        let total=bytes.div_ceil(EVENT_PART);
        let start=*index*EVENT_PART;
        let end=(start+EVENT_PART).min(bytes);
        let frame=Bytes::from(format!("data: {}\n\n",serde_json::json!({
            "type":"hh_event_fragment","id":queued.fragment_id.as_ref().expect("fragment identity"),
            "index":*index,"total":total,"bytes":bytes,"data":STANDARD.encode(&queued.bytes[start..end])
        })));
        *index+=1;
        if *index==total {self.active=None;}
        Some(Ok(Frame::data(frame)))
    }
}
impl Drop for Subscription {
    fn drop(&mut self) {
        if let Some(owner) = self.owner.upgrade() {
            owner.state.lock().unwrap().clients.remove(&self.id);
        }
    }
}
fn sse(events: &Arc<RendererEvents>, cancel: CancellationToken) -> Reply {
    let Some(sub) = events.subscribe(cancel) else {
        return deny(
            503,
            "events",
            "Chat renderer subscription limit reached",
            true,
        );
    };
    let body = StreamBody::new(stream::unfold(sub, |mut sub| async move {
        sub.next().await.map(|item| (item, sub))
    }))
    .boxed_unsync();
    let mut res = response(200, body);
    renderer_headers(&mut res);
    h(
        &mut res,
        header::CONTENT_TYPE,
        "text/event-stream; charset=utf-8",
    );
    h(&mut res, HeaderName::from_static("x-accel-buffering"), "no");
    h(&mut res, header::CACHE_CONTROL, "no-store, no-transform");
    res
}

enum ReadError {
    Limit,
    Io(WireHhError),
}
async fn read_body(mut incoming: Incoming, limit: usize, op: &str) -> Result<Vec<u8>, ReadError> {
    let mut bytes = Vec::new();
    while let Some(frame) = incoming.frame().await {
        let frame = frame.map_err(|e| ReadError::Io(actual(op, &e)))?;
        if let Ok(data) = frame.into_data() {
            if data.len() > limit.saturating_sub(bytes.len()) {
                return Err(ReadError::Limit);
            }
            bytes.extend_from_slice(&data);
        }
    }
    Ok(bytes)
}
fn utf8_json_type(headers: &HeaderMap) -> bool {
    let mut values = headers.get_all(header::CONTENT_TYPE).iter();
    let Some(value) = values.next().and_then(|v| v.to_str().ok()) else {
        return false;
    };
    if values.next().is_some() {
        return false;
    }
    let (mime, params) = value
        .split_once(';')
        .map_or((value, None), |(mime, p)| (mime, Some(p)));
    mime.eq_ignore_ascii_case("application/json")
        && params.is_none_or(|p| {
            p.trim_start_matches(char::is_whitespace)
                .eq_ignore_ascii_case("charset=utf-8")
        })
}
fn allowed_renderer(request: &W) -> bool {
    is_request(request)
        && request.get("method").and_then(W::as_str).is_some_and(|m| {
            !matches!(m, "vendor_conversation" | "panel_context" | "shutdown")
                && !m.starts_with("models_")
        })
}
fn allowed_host(packet: &W, workspace: bool) -> Option<W> {
    let req = packet.get("request")?;
    if packet.as_object()?.len() != 1 || !is_request(req) {
        return None;
    }
    let method = req.get("method")?.as_str()?;
    if if workspace {
        method == "shutdown"
    } else {
        !matches!(
            method,
            "models_reserve" | "models_register" | "models_unregister" | "models_refresh"
        )
    } {
        return None;
    }
    Some(req.clone())
}
async fn host(req: Request<Incoming>, workspace: &Arc<EndpointWorkspace>) -> Reply {
    let route = req.uri().to_string();
    if route == "/v1/extension/host" {
        if req.method()!=Method::POST || ["origin","referer","sec-fetch-site"].iter().any(|k|req.headers().contains_key(*k))
            || !workspace.extension_host.authorize(req.headers().get(header::AUTHORIZATION).and_then(|v|v.to_str().ok())) {
            return deny(403,"extension_host","Unauthorized Host registration",false);
        }
        if !req.headers().get(header::CONTENT_TYPE).and_then(|v|v.to_str().ok()).is_some_and(|v|v.starts_with("application/json")) {
            return deny(415,"extension_host","Expected JSON registration",false);
        }
        let bytes = match read_body(req.into_body(),4096,"extension_host").await {
            Ok(b)=>b,
            Err(ReadError::Limit)=>return deny(413,"extension_host","Registration exceeds limit",false),
            Err(ReadError::Io(e))=>return packet(400,Err(e),false),
        };
        let value = match W::parse_js(&String::from_utf8_lossy(&bytes)) {
            Ok(v)=>v,
            Err(e)=>return packet(400,Err(actual("extension_host",&e)),false),
        };
        let Some(url) = value.get("url").filter(|_|value.as_object().is_some_and(|v|v.len()==1)) else {
            return deny(400,"extension_host","Invalid registration",false);
        };
        if !url.is_null() && url.as_str().is_none() { return deny(400,"extension_host","Invalid URL",false); }
        return packet(200,workspace.extension_host.set_url(url.as_str()).map(|_|W::Bool(true)),false);
    }
    let is_workspace = route == "/v1/chat/requests";
    if req.method() != Method::POST || !(is_workspace || route == "/v1/models") {
        return deny(404, "host_models", "Unknown Chat Host endpoint", false);
    }
    if ["origin", "referer", "sec-fetch-site"]
        .iter()
        .any(|k| req.headers().contains_key(*k))
    {
        return deny(
            403,
            "host_authorize",
            "Chat control is restricted to local host processes",
            false,
        );
    }
    let op = if is_workspace {
        "chat_request"
    } else {
        "host_models"
    };
    if !req
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("application/json"))
    {
        return deny(415, op, "Expected JSON command", false);
    }
    let bytes = match read_body(req.into_body(), JSON_LIMIT, "host_models_http").await {
        Ok(b) => b,
        Err(ReadError::Limit) => return deny(413, op, "Chat command exceeds 16 MiB", false),
        Err(ReadError::Io(e)) => return packet(400, Err(e), false),
    };
    let value = match W::parse_js(&String::from_utf8_lossy(&bytes)) {
        Ok(v) => v,
        Err(e) => return packet(400, Err(actual("host_models_http", &e)), false),
    };
    let Some(command) = allowed_host(&value, is_workspace) else {
        return deny(400, op, "Invalid Desktop Host command", false);
    };
    packet(
        200,
        if is_workspace {
            workspace.request(command).await
        } else {
            workspace.host_models(command).await
        },
        false,
    )
}
fn valid_asset(path: &str) -> bool {
    !path.is_empty()
        && path.split('/').all(|p| {
            !p.is_empty()
                && p.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
        })
}
fn asset_mime(path: &str) -> Option<&'static str> {
    match Path::new(path).extension()?.to_str()? {
        "html" => Some("text/html; charset=utf-8"),
        "css" => Some("text/css; charset=utf-8"),
        "js" | "mjs" => Some("application/javascript; charset=utf-8"),
        "png" => Some("image/png"),
        "svg" => Some("image/svg+xml"),
        "jpg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "ico" => Some("image/x-icon"),
        "woff2" => Some("font/woff2"),
        _ => None,
    }
}
fn read_asset(assets: &Path, path: &str) -> io::Result<Option<Vec<u8>>> {
    use std::io::Read;
    let directory = std::fs::canonicalize(assets)?;
    let file = std::fs::canonicalize(directory.join(path))?;
    if file == directory || !file.starts_with(&directory) {
        return Ok(None);
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Open the resolved final component without following a replacement
        // reparse point, then verify the actual opened handle's final path.
        options.custom_flags(0x0020_0000);
    }
    let mut handle = options.open(&file)?;
    let info = handle.metadata()?;
    if !info.is_file() {
        return Ok(None);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if info.file_attributes() & 0x400 != 0 {
            return Ok(None);
        }
        let actual = final_handle_path(&handle)?;
        if actual == directory || !actual.starts_with(&directory) {
            return Ok(None);
        }
    }
    #[cfg(not(windows))]
    {
        // The production target is Windows; retain canonical containment
        // on other hosts without claiming equivalent race protection.
        let actual = std::fs::canonicalize(&file)?;
        if actual == directory || !actual.starts_with(&directory) {
            return Ok(None);
        }
    }
    let mut bytes = Vec::new();
    handle.read_to_end(&mut bytes)?;
    Ok(Some(bytes))
}
#[cfg(windows)]
fn final_handle_path(file: &std::fs::File) -> io::Result<std::path::PathBuf> {
    use std::{
        ffi::{OsString, c_void},
        os::windows::{ffi::OsStringExt, io::AsRawHandle},
    };
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetFinalPathNameByHandleW(
            file: *mut c_void,
            path: *mut u16,
            len: u32,
            flags: u32,
        ) -> u32;
    }
    let mut buffer = vec![0u16; 32768];
    let len = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            buffer.as_mut_ptr(),
            buffer.len() as u32,
            0,
        )
    };
    if len == 0 {
        return Err(io::Error::last_os_error());
    }
    if len as usize >= buffer.len() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Asset handle path exceeds Windows path limit",
        ));
    }
    Ok(std::path::PathBuf::from(OsString::from_wide(
        &buffer[..len as usize],
    )))
}
async fn static_file(assets: &Path, path: &str, head: bool, mime: &str) -> Reply {
    let assets = assets.to_owned();
    let requested = path.to_owned();
    let result = match tokio::task::spawn_blocking(move || read_asset(&assets, &requested)).await {
        Ok(result) => result,
        Err(e) => return packet(200, Err(actual("renderer_http", &e)), true),
    };
    let buffer = match result {
        Ok(Some(b)) => b,
        Ok(None) => {
            return deny(
                200,
                "renderer",
                "Requested file is outside Chat renderer assets",
                true,
            );
        }
        Err(e) => {
            return packet(
                if e.kind() == io::ErrorKind::NotFound {
                    404
                } else {
                    200
                },
                Err(actual("renderer_http", &e)),
                true,
            );
        }
    };
    let len = buffer.len();
    let mut res = response(
        200,
        if head {
            full(Bytes::new())
        } else {
            full(buffer)
        },
    );
    renderer_headers(&mut res);
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(mime).expect("static MIME"),
    );
    res.headers_mut().insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&len.to_string()).unwrap(),
    );
    if path == "index.html" {
        h(&mut res, header::CONTENT_SECURITY_POLICY, CSP);
    }
    res
}
fn font_route(path: &str) -> bool {
    matches!(path, "fonts" | "font-upload" | "font-assign") || path.starts_with("font/")
}
fn valid_hex(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn valid_conversation(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 160
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}
async fn font(
    req: Request<Incoming>,
    url: &Url,
    path: &str,
    workspace: &Arc<EndpointWorkspace>,
) -> Reply {
    let method = req.method().as_str().to_owned();
    let body = if method == "POST" && path == "font-upload" {
        match read_body(req.into_body(), FONT_LIMIT, "store_attachment").await {
            Ok(b) => b,
            Err(ReadError::Limit) => {
                return packet(
                    422,
                    Err(HhError::new(
                        "chat_workspace",
                        "store_attachment",
                        "exception",
                        "Font exceeds 8 MiB",
                    )
                    .into()),
                    true,
                );
            }
            Err(ReadError::Io(e)) => return packet(422, Err(e), true),
        }
    } else {
        Vec::new()
    };
    let result = match workspace.font_request(&method, path, url, &body).await {
        Ok(v) => v,
        Err(e) => return packet(200, Err(e), true),
    };
    let parse = || -> Option<Reply> {
        if !result.handled {
            return Some(deny(
                404,
                "renderer",
                "Chat renderer endpoint not found",
                true,
            ));
        }
        let mut res = response(result.status, full(result.body));
        renderer_headers(&mut res);
        for (k, v) in &result.headers {
            let name = HeaderName::from_bytes(k.as_str()?.as_bytes()).ok()?;
            let value = HeaderValue::from_str(v.as_str()?).ok()?;
            res.headers_mut().insert(name, value);
        }
        Some(res)
    };
    parse().unwrap_or_else(|| deny(200, "renderer_http", "Invalid font HTTP response", true))
}
enum ImageRoute<'a> {
    Upload(&'a str),
    Read(&'a str, &'a str),
}
fn image_route<'a>(path: &'a str, method: &Method) -> Option<ImageRoute<'a>> {
    let parts = path.split('/').collect::<Vec<_>>();
    match parts.as_slice() {
        ["image-upload", id] if *method == Method::POST && valid_conversation(id) => {
            Some(ImageRoute::Upload(id))
        }
        ["image", id, image]
            if *method == Method::GET && valid_conversation(id) && valid_hex(image) =>
        {
            Some(ImageRoute::Read(id, image))
        }
        _ => None,
    }
}
async fn image(
    req: Request<Incoming>,
    route: ImageRoute<'_>,
    workspace: &Arc<EndpointWorkspace>,
) -> Reply {
    match route {
        ImageRoute::Upload(id) => {
            if !exact_header(req.headers(), "content-type", "application/octet-stream") {
                return deny(200, "image_upload", "Image upload requires raw bytes", true);
            }
            packet(
                200,
                workspace
                    .upload_image(
                        id,
                        UploadBody::from_stream(req.into_body().into_data_stream()),
                    )
                    .await,
                true,
            )
        }
        ImageRoute::Read(id, image) => match workspace.read_image(id, image).await {
            Ok(image) => {
                let Ok(mime) = HeaderValue::from_str(&image.mime) else {
                    return deny(200, "image", "Invalid Root image content type", true);
                };
                let body = StreamBody::new(image.body.map(|item| {
                    item.map(Frame::data).map_err(|e| {
                        Box::new(io::Error::other(
                            serde_json::to_string(&e).unwrap_or_default(),
                        )) as BodyError
                    })
                }))
                .boxed_unsync();
                let mut res = response(200, body);
                renderer_headers(&mut res);
                res.headers_mut().insert(header::CONTENT_TYPE, mime);
                res
            }
            Err(e) => packet(200, Err(e), true),
        },
    }
}
async fn renderer(
    req: Request<Incoming>,
    url: Url,
    origin: &str,
    workspace: &Arc<EndpointWorkspace>,
    events: &Arc<RendererEvents>,
    cancel: CancellationToken,
) -> Reply {
    let path = url.path().strip_prefix(PREFIX).unwrap();
    let head = req.method() == Method::HEAD;
    let get = req.method() == Method::GET || head;
    if (req.headers().contains_key(header::ORIGIN)
        && !exact_header(req.headers(), "origin", origin))
        || req
            .headers()
            .get("sec-fetch-site")
            .is_some_and(|v| v.as_bytes() == b"cross-site")
    {
        return deny(
            403,
            "renderer",
            "Chat renderer request belongs to another origin",
            true,
        );
    }
    if path == "events" && req.method() == Method::GET {
        return sse(events, cancel);
    }
    if path == "api" && req.method() == Method::POST {
        let accepts_page_sse=req.headers().get_all(header::ACCEPT).iter().any(|v|
            v.to_str().is_ok_and(|s|s.split(',').any(|m|m.trim().split(';').next()==Some("text/event-stream"))));
        if !utf8_json_type(req.headers()) {
            return deny(
                415,
                "chat_request",
                "Chat request requires UTF-8 JSON",
                true,
            );
        }
        let body = match read_body(req.into_body(), JSON_LIMIT, "renderer_http").await {
            Ok(b) => b,
            Err(ReadError::Limit) => {
                return deny(413, "chat_request", "Chat request exceeds 16 MiB", true);
            }
            Err(ReadError::Io(e)) => return packet(200, Err(e), true),
        };
        let text = match std::str::from_utf8(&body) {
            Ok(t) => t.trim_start_matches('\u{feff}'),
            Err(e) => return packet(200, Err(actual("renderer_http", &e)), true),
        };
        let value = match W::parse_js(text) {
            Ok(v) => v,
            Err(e) => return packet(200, Err(actual("renderer_http", &e)), true),
        };
        let Some(command) = value.get("request").filter(|r| allowed_renderer(r)) else {
            return deny(400, "chat_request", "Invalid renderer command", true);
        };
        let page=command.get("method").and_then(W::as_str)==Some("page") && accepts_page_sse;
        let result=workspace.request(command.clone()).await;
        return if page {page_packet(result)} else {packet(200,result,true)};
    }
    if path == "directory" && get {
        let query = |name: &str| {
            url.query_pairs()
                .find(|(k, _)| k == name)
                .map(|(_, v)| s(&v))
                .unwrap_or(W::Null)
        };
        return packet(
            200,
            workspace
                .request(obj([
                    ("method", s("list_directory")),
                    ("conversationId", query("conversationId")),
                    ("path", query("path")),
                ]))
                .await,
            true,
        );
    }
    if font_route(path) {
        return font(req, &url, path, workspace).await;
    }
    if let Some(route) = image_route(path, req.method()) {
        return image(req, route, workspace).await;
    }
    if get && valid_asset(path) {
        if let Some(mime) = asset_mime(path) {
            return static_file(&workspace.assets(), path, head, mime).await;
        }
    }
    deny(404, "renderer", "Chat renderer endpoint not found", true)
}
async fn route(
    req: Request<Incoming>,
    origin: &str,
    authority: &str,
    workspace: &Arc<EndpointWorkspace>,
    events: &Arc<RendererEvents>,
    cancel: CancellationToken,
) -> Reply {
    if !exact_header(req.headers(), "host", authority) {
        return deny(404, "host_models", "Unknown Chat Host endpoint", false);
    }
    let base = Url::parse(origin).expect("actual loopback origin");
    let url = match base.join(&req.uri().to_string()) {
        Ok(u) => u,
        Err(e) => return packet(400, Err(actual("host_models_http", &e)), false),
    };
    if url.origin() == base.origin() && url.path().starts_with(PREFIX) {
        renderer(req, url, origin, workspace, events, cancel).await
    } else {
        host(req, workspace).await
    }
}

pub struct RendererHttp {
    url: String,
    stop: CancellationToken,
    events: Arc<RendererEvents>,
    join: tokio::sync::Mutex<JoinHandle<R<()>>>,
    outcome: OnceCell<R<()>>,
}
impl RendererHttp {
    pub async fn start(
        workspace: Arc<EndpointWorkspace>,
        events: Arc<RendererEvents>,
        port: u16,
    ) -> R<Self> {
        let listener = TcpListener::bind(("127.0.0.1", port))
            .await
            .map_err(|e| actual("host_models", &e))?;
        let address = listener
            .local_addr()
            .map_err(|e| actual("host_models", &e))?;
        let authority = address.to_string();
        let origin = format!("http://{authority}");
        let url = format!("{origin}/v1/models");
        let stop = CancellationToken::new();
        let task_stop = stop.clone();
        let task_events = events.clone();
        let join = tokio::spawn(async move {
            let mut connections = JoinSet::new();
            let result = loop {
                tokio::select! {biased;
                    _=task_stop.cancelled()=>break Ok(()),
                    joined=connections.join_next(),if !connections.is_empty()=>{
                        if let Some(Err(e))=joined{break Err(actual("host_models_http",&e));}
                    }
                    accepted=listener.accept()=>{
                        let (socket,peer)=match accepted{Ok(v)=>v,Err(e)=>break Err(actual("host_models",&e))};
                        if !peer.ip().is_loopback()||socket.local_addr().ok()!=Some(address){continue;}
                        let (workspace,events,origin,authority,stop)=(workspace.clone(),task_events.clone(),origin.clone(),authority.clone(),task_stop.child_token());
                        connections.spawn(async move{
                            let request_stop=stop.clone();
                            let service=service_fn(move|req|{
                                let (workspace,events,origin,authority)=(workspace.clone(),events.clone(),origin.clone(),authority.clone());
                                let cancel=request_stop.clone();
                                async move{Ok::<_,Infallible>(route(req,&origin,&authority,&workspace,&events,cancel).await)}
                            });
                            let connection=http1::Builder::new().serve_connection(TokioIo::new(socket),service);
                            // Shutdown closes owned connections, including unfinished SSE.
                            // Ordinary disconnect / bad HTTP is local to this socket.
                            tokio::select!{biased;_=stop.cancelled()=>{},_=connection=>{}}
                        });
                    }
                }
            };
            task_stop.cancel();
            task_events.close();
            drop(listener);
            while let Some(joined) = connections.join_next().await {
                if let Err(e) = joined {
                    if result.is_ok() {
                        return Err(actual("host_models_http", &e));
                    }
                }
            }
            result
        });
        Ok(Self {
            url,
            stop,
            events,
            join: tokio::sync::Mutex::new(join),
            outcome: OnceCell::new(),
        })
    }
    pub fn url(&self) -> &str {
        &self.url
    }
    pub async fn wait_stopped(&self) -> R<()> {
        self.outcome
            .get_or_init(|| async {
                let mut handle = self.join.lock().await;
                (&mut *handle)
                    .await
                    .map_err(|e| actual("host_models_http", &e))
                    .and_then(|r| r)
            })
            .await
            .clone()
    }
    pub async fn close(&self) -> R<()> {
        self.stop.cancel();
        self.events.close();
        self.wait_stopped().await
    }
}
impl Drop for RendererHttp {
    fn drop(&mut self) {
        self.stop.cancel();
        self.events.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn event_order_and_normal_backpressure_and_limit() {
        let events = Arc::new(RendererEvents::new());
        let mut sub = events.subscribe(CancellationToken::new()).unwrap();
        for i in 0..3 {
            events.emit(serde_json::json!({"type":"render","id":i}).into());
        }
        let connected = sub.next().await.unwrap().unwrap().into_data().unwrap();
        assert_eq!(connected, Bytes::from_static(b": connected\n\n"));
        for i in 0..3 {
            let frame = sub.next().await.unwrap().unwrap().into_data().unwrap();
            assert_eq!(
                frame,
                Bytes::from(format!("data: {{\"type\":\"render\",\"id\":{i}}}\n\n"))
            );
        }
        let mut rest = Vec::new();
        for _ in 1..SSE_CLIENTS {
            rest.push(events.subscribe(CancellationToken::new()).unwrap());
        }
        assert!(events.subscribe(CancellationToken::new()).is_none());
        drop(rest);
        assert!(events.subscribe(CancellationToken::new()).is_some());
        events.emit(s(&"x".repeat(SSE_LIMIT)));
        assert!(sub.cancel.is_cancelled());
        assert!(sub.next().await.unwrap().is_err());
        assert!(sub.next().await.is_none());
        events.close();
        assert!(events.subscribe(CancellationToken::new()).is_none());
    }
    #[tokio::test]
    async fn fragmented_event_is_ordered_and_exact() {
        let events=Arc::new(RendererEvents::new());
        let mut sub=events.subscribe(CancellationToken::new()).unwrap();
        sub.next().await.unwrap().unwrap();
        let value=W::from(serde_json::json!({"type":"render","text":"a😀".repeat(EVENT_PART)}));
        let original=renderer_json(&value).to_json().into_bytes();
        events.emit(value);
        events.emit(W::from(serde_json::json!({"type":"next"})));
        let total=original.len().div_ceil(EVENT_PART);
        assert!(total>2);
        let mut reconstructed=Vec::new();
        let mut identity=None;
        for i in 0..total {
            let data=sub.next().await.unwrap().unwrap().into_data().unwrap();
            let line=std::str::from_utf8(&data).unwrap().strip_prefix("data: ").unwrap().strip_suffix("\n\n").unwrap();
            let v:serde_json::Value=serde_json::from_str(line).unwrap();
            assert_eq!(v["type"],"hh_event_fragment");
            assert_eq!(v["index"],i);
            assert_eq!(v["total"],total);
            assert_eq!(v["bytes"],original.len());
            let id=v["id"].as_str().unwrap();
            assert!(id.len()==32 && id.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b)));
            if let Some(expected)=&identity {assert_eq!(id,expected);} else {identity=Some(id.to_owned());}
            let bytes=STANDARD.decode(v["data"].as_str().unwrap()).unwrap();
            assert_eq!(bytes.len(),EVENT_PART.min(original.len()-i*EVENT_PART));
            reconstructed.extend(bytes);
        }
        assert_eq!(reconstructed,original);
        assert_eq!(sub.next().await.unwrap().unwrap().into_data().unwrap(),Bytes::from_static(b"data: {\"type\":\"next\"}\n\n"));
    }
    #[tokio::test]
    async fn page_sse_parts_and_end_reconstruct_result_including_error() {
        let huge=W::from(serde_json::json!({"rows":[{"id":"row","type":"assistant","text":"a😀".repeat(EVENT_PART)}]}));
        for result in [Ok(huge),Err(fault("page","fixture failure"))] {
            let original=result_value(result.clone(),true).to_json().into_bytes();
            let mut reply=page_packet(result);
            assert_eq!(reply.headers()[header::CONTENT_TYPE],"text/event-stream; charset=utf-8");
            let mut bytes=Vec::new();
            let mut parts=0usize;
            let mut done=false;
            while let Some(frame)=reply.body_mut().frame().await {
                let frame=frame.unwrap().into_data().unwrap();
                let frame=std::str::from_utf8(&frame).unwrap().strip_suffix("\n\n").unwrap();
                let lines:Vec<_>=frame.split('\n').collect();
                assert_eq!(lines.len(),3);
                assert_eq!(lines[1],format!("id: {parts}"));
                assert!(!done);
                if lines[0]=="event: page-part" {
                    let part=STANDARD.decode(lines[2].strip_prefix("data: ").unwrap()).unwrap();
                    assert!(!part.is_empty() && part.len()<=EVENT_PART);
                    bytes.extend(part);
                    parts+=1;
                } else {
                    assert_eq!(lines[0],"event: page-end");
                    assert_eq!(lines[2],format!("data: {parts}:{}",bytes.len()));
                    done=true;
                }
            }
            assert!(done && parts>0);
            assert_eq!(bytes,original);
        }
    }
    #[test]
    fn request_filters_and_numeric_projection() {
        assert!(allowed_renderer(
            &serde_json::json!({"method":"get_ui_preferences"}).into()
        ));
        assert!(
            allowed_host(
                &serde_json::json!({"request":{"method":"models_refresh"}}).into(),
                false
            )
            .is_some()
        );
        assert!(
            allowed_host(
                &serde_json::json!({"request":{"method":"models_refresh"},"extra":true}).into(),
                false
            )
            .is_none()
        );
        assert!(!allowed_renderer(
            &serde_json::json!({"method":"models_refresh"}).into()
        ));
        assert!(!allowed_renderer(
            &serde_json::json!({"method":"shutdown"}).into()
        ));
        assert_eq!(
            renderer_json(&serde_json::json!({"seq":u64::MAX}).into()).to_json(),
            r#"{"seq":"18446744073709551615"}"#
        );
        assert!(valid_asset("nested/file.js"));
        assert!(!valid_asset("file%20.js"));
        assert!(image_route("image-upload/abc", &Method::POST).is_some());
        assert!(image_route("image-upload/abc", &Method::GET).is_none());
    }
    #[tokio::test]
    async fn actual_loopback_static_security_and_sse_close() {
        use super::super::{
            local_config::ChatLocalConfig, root_endpoint_client::RootEndpointClient,
        };
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let fixture =
            std::env::temp_dir().join(format!("hh-renderer-http-{}", uuid::Uuid::new_v4()));
        let assets = fixture.join("plugins/chat-workspace/dist/desktop");
        std::fs::create_dir_all(&assets).unwrap();
        std::fs::write(assets.join("index.html"), b"<html>fixture</html>").unwrap();
        let local = ChatLocalConfig {
            app_root: fixture.clone(),
            renderer_assets: assets.clone(),
            workspace_config_path: fixture.join("workspace.toml"),
            workspace_root: fixture.clone(),
            runtime_path: fixture.join("runtime.toml"),
            native_executable: fixture.join("unused.exe"),
            protocol_path: fixture.join("protocol.json"),
            mcp_config_path: fixture.join("mcp.toml"),
            protocols: serde_json::json!({}).into(),
            initial_repository_path: None,
            initial_conversation_id: "fixture".into(),
        };
        let events = Arc::new(RendererEvents::new());
        let notify = events.clone();
        let workspace = EndpointWorkspace::new(
            local,
            Arc::new(RootEndpointClient::new("http://127.0.0.1:1", None).unwrap()),
            Arc::new(move |v| notify.emit(v)),
        );
        let server = RendererHttp::start(workspace, events.clone(), 0)
            .await
            .unwrap();
        let authority = Url::parse(server.url())
            .unwrap()
            .socket_addrs(|| None)
            .unwrap()[0];
        async fn request(addr: std::net::SocketAddr, text: String) -> String {
            let mut socket = tokio::net::TcpStream::connect(addr).await.unwrap();
            socket.write_all(text.as_bytes()).await.unwrap();
            let mut bytes = Vec::new();
            tokio::time::timeout(
                std::time::Duration::from_secs(5),
                socket.read_to_end(&mut bytes),
            )
            .await
            .unwrap()
            .unwrap();
            String::from_utf8(bytes).unwrap()
        }
        let host = format!("Host: {authority}\r\nConnection: close\r\n");
        let index = request(
            authority,
            format!("GET /chat/index.html HTTP/1.1\r\n{host}\r\n"),
        )
        .await;
        assert!(index.starts_with("HTTP/1.1 200"));
        assert!(index.contains(CSP));
        assert!(index.ends_with("<html>fixture</html>"));
        let head = request(
            authority,
            format!("HEAD /chat/index.html HTTP/1.1\r\n{host}\r\n"),
        )
        .await;
        assert!(head.starts_with("HTTP/1.1 200"));
        assert!(head.ends_with("\r\n\r\n"));
        assert!(head.contains("content-length: 20"));
        let denied=request(authority,format!("POST /v1/models HTTP/1.1\r\n{host}Origin: http://evil.test\r\nContent-Length: 0\r\n\r\n")).await;
        assert!(denied.starts_with("HTTP/1.1 403"));
        assert!(denied.contains("host_authorize"));
        let wrong = request(
            authority,
            "GET /chat/index.html HTTP/1.1\r\nHost: evil.test\r\nConnection: close\r\n\r\n".into(),
        )
        .await;
        assert!(wrong.starts_with("HTTP/1.1 404"));
        let mut socket = tokio::net::TcpStream::connect(authority).await.unwrap();
        socket
            .write_all(format!("GET /chat/events HTTP/1.1\r\nHost: {authority}\r\n\r\n").as_bytes())
            .await
            .unwrap();
        let mut body = vec![];
        let mut buf = [0; 4096];
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while !String::from_utf8_lossy(&body).contains(": connected") {
                let n = socket.read(&mut buf).await.unwrap();
                assert!(n > 0);
                body.extend_from_slice(&buf[..n]);
            }
            events.emit(serde_json::json!({"type":"fixture_event"}).into());
            while !String::from_utf8_lossy(&body).contains("fixture_event") {
                let n = socket.read(&mut buf).await.unwrap();
                assert!(n > 0);
                body.extend_from_slice(&buf[..n]);
            }
        })
        .await
        .unwrap();
        server.close().await.unwrap();
        server.close().await.unwrap();
        assert_eq!(
            tokio::time::timeout(std::time::Duration::from_secs(5), socket.read(&mut buf))
                .await
                .unwrap()
                .unwrap(),
            0
        );
        std::fs::remove_dir_all(fixture).unwrap();
    }
}
