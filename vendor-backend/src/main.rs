mod antigravity;
mod antigravity_schema;
mod antigravity_stream;
mod cache;
mod codex;
#[cfg(test)]
mod tests;
use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited, StreamBody, combinators::UnsyncBoxBody};
use hyper::{
    Request, Response, StatusCode,
    body::{Frame, Incoming},
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    convert::Infallible,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, RwLock},
    time::{SystemTime, UNIX_EPOCH},
};
use subtle::ConstantTimeEq;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use zeroize::Zeroizing;

type Body = UnsyncBoxBody<Bytes, Infallible>;
const UPSTREAM: &str = "https://chatgpt.com/backend-api/codex/responses";
const ANTIGRAVITY_UPSTREAM: &str =
    "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse";
const MAX_BODY: usize = 64 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    server: ServerConfig,
    storage: StorageConfig,
    codex: CodexConfig,
    #[serde(default)]
    antigravity: AntigravityConfig,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AntigravityConfig {
    enabled: bool,
}
impl Default for AntigravityConfig {
    fn default() -> Self {
        Self { enabled: true }
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ServerConfig {
    listen: SocketAddr,
    tls_cert: Option<PathBuf>,
    tls_key: Option<PathBuf>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StorageConfig {
    database_path: PathBuf,
    cache_key_path: PathBuf,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CodexConfig {
    transport: String,
    prompt_cache_ttl: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Startup {
    control_grant: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NativeAuthInput {
    key_sha256: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GrantInput {
    access_token: String,
    account_id: String,
    expires_at_ms: u64,
    project_id: Option<String>,
}
struct Grant {
    token: Zeroizing<String>,
    identity: String,
    expires: u64,
    project_id: Option<String>,
}
#[derive(Default)]
struct AuthorizationState {
    native_verifier: Option<[u8; 32]>,
    grant: Option<Arc<Grant>>,
}
struct State {
    control_grant: Zeroizing<String>,
    authorization: RwLock<AuthorizationState>,
    antigravity_authorization: RwLock<AuthorizationState>,
    cache: Mutex<cache::Cache>,
    busy: Mutex<HashSet<String>>,
    client: reqwest::Client,
    ttl: Option<String>,
    upstream: String,
    antigravity_upstream: String,
    antigravity_enabled: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Provider {
    Codex,
    Antigravity,
}
impl Provider {
    fn source(self) -> &'static str {
        match self {
            Self::Codex => "codex_gateway",
            Self::Antigravity => "antigravity",
        }
    }
    fn auth(self, state: &State) -> &RwLock<AuthorizationState> {
        match self {
            Self::Codex => &state.authorization,
            Self::Antigravity => &state.antigravity_authorization,
        }
    }
    fn from_path(path: &str) -> Option<(Self, &str)> {
        if let Some(rest) = path.strip_prefix("/v1/antigravity/") {
            Some((Self::Antigravity, rest))
        } else if let Some(rest) = path
            .strip_prefix("/v1/codex/")
            .or_else(|| path.strip_prefix("/v1/"))
        {
            Some((Self::Codex, rest))
        } else {
            None
        }
    }
}

fn full(value: Value, status: StatusCode) -> Response<Body> {
    Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .header("cache-control", "no-store")
        .body(Full::new(Bytes::from(value.to_string())).boxed_unsync())
        .unwrap()
}
fn error_value(source: &str, operation: &str, kind: &str, message: &str, data: Value) -> Value {
    json!({"source":source,"operation":operation,"type":kind,"message":message,"data":data,"causes":[]})
}
fn error(status: StatusCode, operation: &str, kind: &str, message: &str) -> Response<Body> {
    full(
        json!({"error":error_value("codex_gateway",operation,kind,message,json!([]))}),
        status,
    )
}
fn auth_digest(req: &Request<Incoming>) -> Option<[u8; 32]> {
    let mut values = req.headers().get_all("authorization").iter();
    let value = values.next()?.to_str().ok()?;
    if values.next().is_some() {
        return None;
    }
    let token = match value.split_once(' ') {
        Some((scheme, rest)) if scheme.eq_ignore_ascii_case("bearer") => rest.trim_start(),
        _ => value,
    };
    Some(Sha256::digest(token.as_bytes()).into())
}
fn auth(req: &Request<Incoming>, secret: &str) -> bool {
    let rhs: [u8; 32] = Sha256::digest(secret.as_bytes()).into();
    auth_digest(req).is_some_and(|lhs| bool::from(lhs.ct_eq(&rhs)))
}
fn parse_digest(s: &str) -> Option<[u8; 32]> {
    if s.len() != 64
        || !s
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, b) in out.iter_mut().enumerate() {
        *b = u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(out)
}
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}
fn valid_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 160
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
fn header_text(s: &str, max: usize) -> bool {
    !s.is_empty() && s.len() <= max && s.bytes().all(|b| (33..=126).contains(&b))
}
fn valid_secret(s: &str) -> bool {
    s.len() >= 32 && header_text(s, 4096)
}
async fn json_body(req: Request<Incoming>, max: usize) -> Result<Value, Response<Body>> {
    let bytes = Limited::new(req.into_body(), max)
        .collect()
        .await
        .map_err(|_| {
            error(
                StatusCode::BAD_REQUEST,
                "read_request",
                "validation_error",
                "Invalid or oversized request body",
            )
        })?
        .to_bytes();
    serde_json::from_slice(&bytes).map_err(|_| {
        error(
            StatusCode::BAD_REQUEST,
            "read_request",
            "validation_error",
            "Invalid JSON request",
        )
    })
}

struct Busy {
    state: Arc<State>,
    id: String,
}
impl Drop for Busy {
    fn drop(&mut self) {
        if let Ok(mut set) = self.state.busy.lock() {
            set.remove(&self.id);
        }
    }
}

async fn handle(req: Request<Incoming>, state: Arc<State>) -> Result<Response<Body>, Infallible> {
    Ok(dispatch(req, state).await)
}
async fn dispatch(req: Request<Incoming>, state: Arc<State>) -> Response<Body> {
    let path = req.uri().path();
    if path == "/health" && req.method() == hyper::Method::GET && req.uri().query().is_none() {
        return full(json!({"ready":true}), StatusCode::OK);
    }
    let Some((provider, route)) = Provider::from_path(path) else {
        return error(
            StatusCode::NOT_FOUND,
            "route",
            "not_found",
            "Unknown endpoint",
        );
    };
    if provider == Provider::Antigravity && !state.antigravity_enabled {
        return error(
            StatusCode::NOT_FOUND,
            "route",
            "not_found",
            "Antigravity disabled",
        );
    }
    if req.headers().contains_key("origin") {
        return error(
            StatusCode::FORBIDDEN,
            "route",
            "authentication_error",
            "Browser-origin requests are not supported",
        );
    }
    if route == "native-auth" && req.uri().query().is_none() && req.method() == hyper::Method::PUT {
        if !auth(&req, &state.control_grant) {
            return error(
                StatusCode::UNAUTHORIZED,
                "native_auth",
                "authentication_error",
                "Unauthorized control request",
            );
        }
        let body = match json_body(req, 1024).await {
            Ok(v) => v,
            Err(e) => return e,
        };
        let Some(digest) = serde_json::from_value::<NativeAuthInput>(body)
            .ok()
            .and_then(|v| parse_digest(&v.key_sha256))
        else {
            return error(
                StatusCode::BAD_REQUEST,
                "native_auth",
                "validation_error",
                "Invalid Native key verifier",
            );
        };
        let control_digest: [u8; 32] = Sha256::digest(state.control_grant.as_bytes()).into();
        if bool::from(digest.ct_eq(&control_digest)) {
            return error(
                StatusCode::BAD_REQUEST,
                "native_auth",
                "validation_error",
                "Distinct Native and control grants required",
            );
        }
        let mut auth = provider.auth(&state).write().unwrap();
        if auth.native_verifier != Some(digest) {
            auth.grant = None;
            auth.native_verifier = Some(digest);
        }
        return full(
            json!({"value":{"accepted":true},"error":null}),
            StatusCode::OK,
        );
    }
    if route == "authorization" && req.uri().query().is_none() {
        if !auth(&req, &state.control_grant) {
            return error(
                StatusCode::UNAUTHORIZED,
                "authorization",
                "authentication_error",
                "Unauthorized control request",
            );
        }
        match *req.method() {
            hyper::Method::PUT => {
                let body = match json_body(req, 32 * 1024).await {
                    Ok(v) => v,
                    Err(e) => return e,
                };
                let Ok(input) = serde_json::from_value::<GrantInput>(body) else {
                    return error(
                        StatusCode::BAD_REQUEST,
                        "authorization",
                        "validation_error",
                        "Invalid authorization grant",
                    );
                };
                if !header_text(&input.access_token, 16384)
                    || !header_text(&input.account_id, 512)
                    || input.expires_at_ms <= now_ms()
                    || input.expires_at_ms > 9_007_199_254_740_991
                    || (provider == Provider::Codex && input.project_id.is_some())
                    || input
                        .project_id
                        .as_ref()
                        .is_some_and(|v| !header_text(v, 512))
                {
                    return error(
                        StatusCode::BAD_REQUEST,
                        "authorization",
                        "validation_error",
                        "Invalid or expired authorization grant",
                    );
                }
                let mut auth = provider.auth(&state).write().unwrap();
                if auth.native_verifier.is_none() {
                    return error(
                        StatusCode::CONFLICT,
                        "authorization",
                        "state_error",
                        "Native authorization verifier not provisioned",
                    );
                }
                auth.grant = Some(Arc::new(Grant {
                    token: Zeroizing::new(input.access_token),
                    identity: input.account_id,
                    expires: input.expires_at_ms,
                    project_id: input.project_id,
                }));
                return full(
                    json!({"value":{"accepted":true},"error":null}),
                    StatusCode::OK,
                );
            }
            hyper::Method::DELETE => {
                provider.auth(&state).write().unwrap().grant = None;
                return full(
                    json!({"value":{"accepted":true},"error":null}),
                    StatusCode::OK,
                );
            }
            _ => {
                return error(
                    StatusCode::METHOD_NOT_ALLOWED,
                    "authorization",
                    "validation_error",
                    "Unsupported control method",
                );
            }
        }
    }
    if route != "responses" || req.method() != hyper::Method::POST {
        return error(
            StatusCode::NOT_FOUND,
            "forward",
            "not_found",
            "Unknown endpoint",
        );
    }
    let native_digest = auth_digest(&req);
    if !provider
        .auth(&state)
        .read()
        .unwrap()
        .native_verifier
        .is_some_and(|expected| {
            native_digest.is_some_and(|actual| bool::from(actual.ct_eq(&expected)))
        })
    {
        return error(
            StatusCode::UNAUTHORIZED,
            "forward",
            "authentication_error",
            "Unauthorized inference request",
        );
    }
    forward(req, state, native_digest.unwrap(), provider).await
}

async fn forward(
    req: Request<Incoming>,
    state: Arc<State>,
    native_digest: [u8; 32],
    provider: Provider,
) -> Response<Body> {
    let mut query_id = None;
    for (name, value) in url::form_urlencoded::parse(req.uri().query().unwrap_or("").as_bytes()) {
        if name != "hh_conversation_id" || query_id.is_some() {
            return error(
                StatusCode::BAD_REQUEST,
                "forward",
                "validation_error",
                "Invalid conversation query",
            );
        }
        query_id = Some(value.into_owned());
    }
    let read_header = |name: &str| -> Result<Option<String>, ()> {
        let mut all = req.headers().get_all(name).iter();
        let Some(v) = all.next() else {
            return Ok(None);
        };
        if all.next().is_some() {
            return Err(());
        }
        let s = v.to_str().map_err(|_| ())?;
        if !valid_id(s) {
            return Err(());
        }
        Ok(Some(s.to_owned()))
    };
    let (Ok(header_id), Ok(loop_id)) = (
        read_header("x-hh-conversation-id"),
        read_header("x-hh-loop-id"),
    ) else {
        return error(
            StatusCode::BAD_REQUEST,
            "forward",
            "validation_error",
            "Invalid conversation or loop header",
        );
    };
    if query_id.as_ref().is_some_and(|x| !valid_id(x))
        || matches!((&query_id,&header_id),(Some(a),Some(b)) if a!=b)
    {
        return error(
            StatusCode::BAD_REQUEST,
            "forward",
            "validation_error",
            "Conflicting conversation identity",
        );
    }
    let trusted = header_id.or(query_id);
    let payload = match json_body(req, MAX_BODY).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let id = trusted
        .clone()
        .or_else(|| {
            payload
                .get("prompt_cache_key")
                .and_then(Value::as_str)
                .filter(|v| valid_id(v))
                .map(str::to_owned)
        })
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    if trusted.is_some()
        && payload
            .get("prompt_cache_key")
            .is_some_and(|v| v.as_str() != Some(&id))
    {
        return error(
            StatusCode::BAD_REQUEST,
            "forward",
            "validation_error",
            "Conflicting prompt cache identity",
        );
    }
    let busy_id = format!("{}:{id}", provider.source());
    {
        let mut busy = state.busy.lock().unwrap();
        if !busy.insert(busy_id.clone()) {
            return error(
                StatusCode::CONFLICT,
                "forward",
                "state_error",
                "This conversation already has an active request for this provider",
            );
        }
    }
    let guard = Busy {
        state: state.clone(),
        id: busy_id,
    };
    let grant = {
        let authorization = provider.auth(&state).read().unwrap();
        if !authorization
            .native_verifier
            .is_some_and(|expected| bool::from(native_digest.ct_eq(&expected)))
        {
            return error(
                StatusCode::UNAUTHORIZED,
                "forward",
                "authentication_error",
                "Native authorization changed before request admission",
            );
        }
        authorization.grant.clone()
    };
    let Some(grant) = grant.filter(|g| g.expires > now_ms()) else {
        return full(
            json!({"error":error_value(provider.source(),"forward","authentication_error","No valid authorization supplied by Extension",json!([]))}),
            StatusCode::SERVICE_UNAVAILABLE,
        );
    };
    if provider == Provider::Antigravity {
        return antigravity_stream::forward(state, guard, grant, payload, &id).await;
    }
    if payload
        .get("model")
        .and_then(Value::as_str)
        .is_some_and(|m| m.starts_with("antigravity/"))
    {
        return error(
            StatusCode::BAD_REQUEST,
            "forward",
            "validation_error",
            "Model belongs to a different provider",
        );
    }
    let payload = match codex::shape(payload, &id, state.ttl.as_deref()) {
        Ok(v) => v,
        Err(_) => {
            return error(
                StatusCode::BAD_REQUEST,
                "forward",
                "validation_error",
                "Invalid Codex request",
            );
        }
    };
    let turn = loop_id.map(|l| format!("loop:{l}")).or_else(|| {
        payload
            .get("input")?
            .as_array()?
            .iter()
            .enumerate()
            .rev()
            .find(|(_, v)| v.get("role").and_then(Value::as_str) == Some("user"))
            .map(|(i, v)| format!("{:x}", Sha256::digest(format!("{i}:{v}").as_bytes())))
    });
    let scope = cache::scope(&grant.identity);
    let routing = if let (Some(turn), Some(_)) = (&turn, &trusted) {
        match state.cache.lock().unwrap().begin(&scope, &id, turn) {
            Ok(v) => v,
            Err(_) => {
                return error(
                    StatusCode::BAD_GATEWAY,
                    "cache_state",
                    "system_error",
                    "Vendor routing cache unavailable",
                );
            }
        }
    } else {
        None
    };
    let body = match codex::wire(&payload) {
        Ok(v) => v,
        Err(_) => {
            return error(
                StatusCode::BAD_REQUEST,
                "forward",
                "validation_error",
                "Cannot serialize Codex request",
            );
        }
    };
    let mut upstream = state
        .client
        .post(&state.upstream)
        .bearer_auth(grant.token.as_str())
        .header("ChatGPT-Account-ID", &grant.identity)
        .header("Content-Type", "application/json")
        .header("Accept", "text/event-stream")
        .header("originator", "codex_cli_rs")
        .header("User-Agent", "codex_cli_rs/0.167.1")
        .header("version", "0.167.1")
        .header("session-id", &id)
        .header("thread-id", &id)
        .header("x-client-request-id", &id)
        .body(body);
    if payload
        .get("model")
        .and_then(Value::as_str)
        .is_some_and(codex::lite)
    {
        upstream = upstream.header("x-openai-internal-codex-responses-lite", "true");
    }
    if let Some(token) = routing {
        upstream = upstream.header("x-codex-turn-state", token);
    }
    let response = match upstream.send().await {
        Ok(v) => v,
        Err(_) => {
            return error(
                StatusCode::BAD_GATEWAY,
                "forward",
                "network_error",
                "Codex upstream request failed",
            );
        }
    };
    // Authorization is captured once per HTTP request; selection changes never mutate it.
    drop(grant);
    let status = response.status();
    if !status.is_success() {
        let mut stream = response.bytes_stream();
        let mut data = Vec::new();
        use futures_util::StreamExt;
        while let Some(Ok(chunk)) = stream.next().await {
            if data.len() + chunk.len() > 1024 * 1024 {
                break;
            }
            data.extend_from_slice(&chunk);
        }
        let text = String::from_utf8_lossy(&data);
        let parsed = serde_json::from_slice::<Value>(&data).ok();
        let message = parsed
            .as_ref()
            .and_then(|v| v.pointer("/error/message"))
            .and_then(Value::as_str)
            .unwrap_or("Codex upstream HTTP error");
        return full(
            json!({"error":error_value("codex_provider","request","http_error",message,json!([{"status_code":status.as_u16(),"body":text}]))}),
            status,
        );
    }
    if let (Some(turn), Some(_), Some(token)) = (
        &turn,
        &trusted,
        response
            .headers()
            .get("x-codex-turn-state")
            .and_then(|v| v.to_str().ok()),
    ) {
        if state
            .cache
            .lock()
            .unwrap()
            .capture(&scope, &id, turn, token)
            .is_err()
        {
            return error(
                StatusCode::BAD_GATEWAY,
                "cache_state",
                "system_error",
                "Cannot persist Codex routing state",
            );
        }
    }
    let content_type = response
        .headers()
        .get("content-type")
        .cloned()
        .unwrap_or_else(|| hyper::header::HeaderValue::from_static("application/json"));
    let sse = content_type
        .to_str()
        .unwrap_or("")
        .to_ascii_lowercase()
        .contains("text/event-stream");
    let stream = async_stream::stream! {
        use futures_util::StreamExt;
        let _guard=guard;
        let mut source=response.bytes_stream();
        while let Some(next)=source.next().await {
            match next {
                Ok(chunk)=>yield Ok::<_,Infallible>(Frame::data(chunk)),
                Err(_)=> { if sse { let e=json!({"type":"error","error":error_value("codex_gateway","forward","network_error","Codex upstream stream failed",json!([]))}); yield Ok(Frame::data(Bytes::from(format!("event: error\ndata: {e}\n\n")))); } break; }
            }
        }
    };
    Response::builder()
        .status(status)
        .header("content-type", content_type)
        .header("cache-control", "no-store")
        .header("x-content-type-options", "nosniff")
        .body(StreamBody::new(stream).boxed_unsync())
        .unwrap()
}

fn resolve(base: &Path, p: &Path) -> PathBuf {
    if p.is_absolute() {
        p.to_owned()
    } else {
        base.join(p)
    }
}
fn tls(
    config: &ServerConfig,
    base: &Path,
) -> Result<Option<tokio_rustls::TlsAcceptor>, Box<dyn std::error::Error>> {
    match (&config.tls_cert, &config.tls_key) {
        (Some(cert), Some(key)) => {
            let certs = rustls_pemfile::certs(&mut std::io::BufReader::new(std::fs::File::open(
                resolve(base, cert),
            )?))
            .collect::<Result<Vec<_>, _>>()?;
            let key = rustls_pemfile::private_key(&mut std::io::BufReader::new(
                std::fs::File::open(resolve(base, key))?,
            ))?
            .ok_or("Missing TLS private key")?;
            let cfg = tokio_rustls::rustls::ServerConfig::builder()
                .with_no_client_auth()
                .with_single_cert(certs, key)?;
            Ok(Some(tokio_rustls::TlsAcceptor::from(Arc::new(cfg))))
        }
        (None, None) if config.listen.ip().is_loopback() => Ok(None),
        _ => Err("Non-loopback Vendor listener requires TLS certificate and key".into()),
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let mut config_path = PathBuf::from("vendor.toml");
    let mut supervised = false;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--config" => config_path = PathBuf::from(args.next().ok_or("Missing config path")?),
            "--supervised" => supervised = true,
            _ => return Err("Unknown Vendor argument".into()),
        }
    }
    let config_path = std::fs::canonicalize(config_path)?;
    let base = config_path.parent().ok_or("Invalid config path")?;
    let config: Config = toml::from_str(&std::fs::read_to_string(&config_path)?)?;
    if config.codex.transport != "http_sse" {
        return Err("Only http_sse transport is implemented; no fallback".into());
    }
    if config
        .codex
        .prompt_cache_ttl
        .as_deref()
        .is_some_and(|v| v != "30m" && v != "12h")
    {
        return Err("Invalid Codex prompt cache TTL".into());
    }
    let mut stdin = BufReader::new(tokio::io::stdin());
    let startup = if supervised {
        let mut line = Zeroizing::new(String::new());
        stdin.read_line(&mut line).await?;
        serde_json::from_str::<Startup>(&line)
            .map_err(|_| "Invalid supervised startup credentials")?
    } else {
        Startup {
            control_grant: std::env::var("HH_VENDOR_CONTROL_GRANT")?,
        }
    };
    if !valid_secret(&startup.control_grant) {
        return Err("Valid control grant required".into());
    }
    let tls = tls(&config.server, base)?;
    let cache = cache::Cache::open(
        &resolve(base, &config.storage.database_path),
        &resolve(base, &config.storage.cache_key_path),
    )?;
    let state = Arc::new(State {
        control_grant: Zeroizing::new(startup.control_grant),
        authorization: RwLock::new(AuthorizationState::default()),
        antigravity_authorization: RwLock::new(AuthorizationState::default()),
        cache: Mutex::new(cache),
        busy: Mutex::new(HashSet::new()),
        client: reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(std::time::Duration::from_secs(30))
            .build()?,
        ttl: config.codex.prompt_cache_ttl,
        upstream: UPSTREAM.into(),
        antigravity_upstream: ANTIGRAVITY_UPSTREAM.into(),
        antigravity_enabled: config.antigravity.enabled,
    });
    let listener = tokio::net::TcpListener::bind(config.server.listen).await?;
    println!(
        "{}",
        json!({"type":"vendor_control_ready","url":format!("{}://{}",if tls.is_some(){"https"}else{"http"},listener.local_addr()?)})
    );
    let mut tasks = tokio::task::JoinSet::new();
    let shutdown = async {
        if supervised {
            let mut discarded = Vec::new();
            let _ = stdin.read_to_end(&mut discarded).await;
        } else {
            let _ = tokio::signal::ctrl_c().await;
        }
    };
    tokio::pin!(shutdown);
    loop {
        tokio::select! {
            _=&mut shutdown=>break,
            _=tasks.join_next(),if !tasks.is_empty()=>{},
            accepted=listener.accept()=>{
                let (socket,_)=accepted?; let state=state.clone(); let tls=tls.clone();
                tasks.spawn(async move {
                    let service=service_fn(move|req|handle(req,state.clone()));
                    if let Some(tls)=tls { if let Ok(Ok(stream))=tokio::time::timeout(std::time::Duration::from_secs(10),tls.accept(socket)).await { let _=hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(stream),service).await; } }
                    else { let _=hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(socket),service).await; }
                });
            }
        }
    }
    tasks.shutdown().await;
    Ok(())
}
