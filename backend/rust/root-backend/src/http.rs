//! Root HTTP wire-contract layer; not a listener and not a stand-in for Root operations.
//!
//! A future transport adapter owns TCP/TLS, HTTP parsing, streaming, and
//! response delivery. It MUST call preflight before reading a request body.
//! Root owns the route-to-operation mapping and must supply real Catalog,
//! Store, Native, and SSE capabilities; no operation is simulated here.

use crate::error::HHError;
use crate::sha256::sha256;
use serde_json::Value;

pub const JSON_BODY_LIMIT: usize = 16 * 1024 * 1024;

pub struct ListenerConfig {
    pub host: String,
    pub port: u16,
    pub token: Option<String>,
    /// This means a TLS server is configured, NOT that a request is secure.
    /// The future listener must enforce TLS >= 1.2 at the transport boundary.
    pub tls_enabled: bool,
}

/// These address fields MUST come from the accepted socket (not X-Forwarded-*).
/// Headers are the parsed incoming headers; duplicates of security-relevant
/// fields are rejected rather than silently choosing one value.
#[derive(Clone, Debug)]
pub struct RequestHead {
    pub method: String,
    pub target: String,
    pub remote_address: String,
    pub local_address: String,
    pub local_port: u16,
    pub headers: Vec<(String, String)>,
}

impl RequestHead {
    fn header(&self, key: &str) -> Result<Option<&str>, ()> {
        let mut found = None;
        for (name, value) in &self.headers {
            if name.eq_ignore_ascii_case(key) {
                if found.is_some() {
                    return Err(());
                }
                found = Some(value.as_str());
            }
        }
        Ok(found)
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Route {
    ListConversations,
    CreateConversation,
    ReadHistory,
    StreamHistory,
    LookupHistory,
    DisplayHistory,
    ReadSendStates,
    RenameConversation,
    DeleteConversation,
    Send,
    Control,
    Input,
    Transcript,
    Feedback,
    TerminalOutput,
    TerminalHistory,
    ToolProgress,
    ToolResult,
    ExternalToolResult,
    SessionEvents,
    ExportDatabase {
        conversation_id: String,
    },
    UploadImage {
        conversation_id: String,
    },
    ReadImage {
        conversation_id: String,
        sha256: String,
    },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BodyMode {
    None,
    Json,
    RawImage,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Preflight {
    pub route: Route,
    pub body: BodyMode,
}

impl Route {
    pub fn success_status(&self) -> u16 {
        if matches!(self, Self::Send) {
            202
        } else {
            200
        }
    }

    fn body_mode(&self) -> BodyMode {
        match self {
            Self::SessionEvents
            | Self::ListConversations
            | Self::ExportDatabase { .. }
            | Self::ReadImage { .. } => BodyMode::None,
            Self::UploadImage { .. } => BodyMode::RawImage,
            _ => BodyMode::Json,
        }
    }
}

/// A JSON Result envelope. Byte and SSE routes use distinct transport paths.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JsonReply {
    pub status: u16,
    pub body: String,
    pub bearer_challenge: bool,
}

impl JsonReply {
    pub fn success(route: &Route, value: &Value) -> Self {
        Self {
            status: route.success_status(),
            body: format!(r#"{{"value":{},"error":null}}"#, value),
            bearer_challenge: false,
        }
    }

    pub fn failure(status: u16, error: HHError) -> Self {
        Self {
            status,
            body: format!(r#"{{"value":null,"error":{}}}"#, error.to_json()),
            bearer_challenge: status == 401,
        }
    }

    pub fn from_operation(route: &Route, result: Result<Value, HHError>) -> Self {
        match result {
            Ok(value) => Self::success(route, &value),
            Err(error) => Self::failure(status_for_error(&error), error),
        }
    }

    pub fn response_headers(&self) -> Vec<(&'static str, String)> {
        let mut headers = vec![
            ("Content-Type", "application/json; charset=utf-8".into()),
            ("Cache-Control", "no-store".into()),
            ("X-Content-Type-Options", "nosniff".into()),
            ("Content-Length", self.body.len().to_string()),
        ];
        if self.bearer_challenge {
            headers.push(("WWW-Authenticate", "Bearer realm=\"Root API\"".into()));
        }
        headers
    }
}

pub fn status_for_error(error: &HHError) -> u16 {
    match error.r#type.as_str() {
        "not_found" => 404,
        "invalid_cursor" | "conflict" => 409,
        "validation_error" => 400,
        "capacity" | "unavailable" => 503,
        _ => 500,
    }
}

pub struct HttpContract {
    listener: ListenerConfig,
    token_digest: Option<[u8; 32]>,
}

impl HttpContract {
    pub fn new(listener: ListenerConfig) -> Result<Self, HHError> {
        if listener.token.as_deref().is_some_and(|v| !lower_hex(v, 64)) {
            return Err(HHError::root(
                "listen",
                "configuration_error",
                "Invalid Root API token",
            ));
        }
        let loopback = is_loopback(&listener.host);
        if !listener.tls_enabled && !loopback {
            return Err(HHError::root(
                "listen",
                "configuration_error",
                "Remote Root listeners require TLS",
            ));
        }
        if !loopback && listener.token.is_none() {
            return Err(HHError::root(
                "listen",
                "configuration_error",
                "Remote Root HTTPS requires authentication",
            ));
        }
        let token_digest = listener
            .token
            .as_deref()
            .map(|token| sha256(token.as_bytes()));
        Ok(Self {
            listener,
            token_digest,
        })
    }

    /// Authentication deliberately runs BEFORE lookup of the route or media type.
    /// The transport adapter must not read the request body before this succeeds.
    pub fn preflight(&self, request: &RequestHead) -> Result<Preflight, JsonReply> {
        if !self.authenticated(request) {
            return Err(reject(
                401,
                "authenticate",
                "unauthorized",
                "Root API requires a trusted loopback process or authenticated HTTPS",
            ));
        }
        let route = find_route(&request.method, &request.target)
            .ok_or_else(|| reject(404, "route", "not_found", "Root API endpoint not found"))?;
        let body = route.body_mode();
        match body {
            BodyMode::Json => {
                let media = request.header("content-type").map_err(|_| {
                    reject(
                        415,
                        "request",
                        "protocol_error",
                        "Request requires UTF-8 JSON",
                    )
                })?;
                if !media.is_some_and(json_content_type) {
                    return Err(reject(
                        415,
                        "request",
                        "protocol_error",
                        "Request requires UTF-8 JSON",
                    ));
                }
                if let Some(length) = request.header("content-length").map_err(|_| {
                    reject(400, "request", "validation_error", "Invalid Content-Length")
                })? {
                    if !length.as_bytes().iter().all(u8::is_ascii_digit) || length.is_empty() {
                        return Err(reject(
                            400,
                            "request",
                            "validation_error",
                            "Invalid Content-Length",
                        ));
                    }
                    let length: u64 = length.parse().map_err(|_| {
                        reject(
                            413,
                            "request",
                            "request_too_large",
                            "Request exceeds the JSON size limit",
                        )
                    })?;
                    if length > JSON_BODY_LIMIT as u64 {
                        return Err(body_too_large());
                    }
                }
            }
            BodyMode::RawImage => {
                if request.header("content-type").ok().flatten() != Some("application/octet-stream")
                {
                    return Err(reject(
                        415,
                        "image_upload",
                        "protocol_error",
                        "Image upload requires raw bytes",
                    ));
                }
            }
            BodyMode::None => {}
        }
        Ok(Preflight { route, body })
    }

    fn authenticated(&self, request: &RequestHead) -> bool {
        let Ok(authorization) = request.header("authorization") else {
            return false;
        };
        if let Some(token_digest) = &self.token_digest {
            let Some(credential) = authorization else {
                return false;
            };
            let Some(token) = credential.strip_prefix("Bearer ") else {
                return false;
            };
            return lower_hex(token, 64)
                && constant_time_equal(&sha256(token.as_bytes()), token_digest);
        }

        // Preserve the pinned TypeScript source's exact Host spelling, including
        // its documented tokenless IPv6 [::1] limitation. Do not silently claim
        // that this is a repaired IPv6 contract.
        if !is_loopback(&self.listener.host)
            || !is_loopback(&request.remote_address)
            || !is_loopback(&request.local_address)
            || authorization.is_some()
            || request.header("origin").ok() != Some(None)
            || request.header("referer").ok() != Some(None)
            || request.header("sec-fetch-site").ok() != Some(None)
        {
            return false;
        }
        let Ok(Some(host)) = request.header("host") else {
            return false;
        };
        let port = if self.listener.port == 0 {
            request.local_port
        } else {
            self.listener.port
        };
        host == format!("{}:{port}", self.listener.host)
    }
}

/// Bounded parser owned by one accepted JSON request; the HTTP adapter owns
/// chunk boundaries and must enforce transfer framing and Content-Length.
#[derive(Default)]
pub struct JsonBody {
    bytes: Vec<u8>,
}

/// Parsed JSON plus the unmodified received bytes. Neither this raw input nor
/// a serde_json reserialization is the JavaScript rootJson(input) used for the
/// Send fingerprint. A future ordered canonicalization adapter is required.
#[derive(Debug)]
pub struct ValidatedJson {
    pub received_utf8: String,
    pub value: Value,
}

impl JsonBody {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, chunk: &[u8]) -> Result<(), JsonReply> {
        if chunk.len() > JSON_BODY_LIMIT.saturating_sub(self.bytes.len()) {
            return Err(body_too_large());
        }
        self.bytes.extend_from_slice(chunk);
        Ok(())
    }

    pub fn finish(self) -> Result<ValidatedJson, JsonReply> {
        let text = std::str::from_utf8(&self.bytes).map_err(|_| invalid_json())?;
        let value = serde_json::from_str(text).map_err(|_| invalid_json())?;
        Ok(ValidatedJson {
            received_utf8: text.to_owned(),
            value,
        })
    }
}

fn reject(status: u16, operation: &str, kind: &str, message: &str) -> JsonReply {
    JsonReply::failure(status, HHError::root(operation, kind, message))
}

fn invalid_json() -> JsonReply {
    reject(
        400,
        "request",
        "validation_error",
        "Request body is not valid UTF-8 JSON",
    )
}

fn body_too_large() -> JsonReply {
    reject(
        413,
        "request",
        "request_too_large",
        "Request exceeds the JSON size limit",
    )
}

fn lower_hex(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn is_loopback(value: &str) -> bool {
    matches!(value, "127.0.0.1" | "::1")
}

fn constant_time_equal(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut diff = 0u8;
    for (&left, &right) in a.iter().zip(b) {
        diff |= left ^ right;
    }
    diff == 0
}

fn json_content_type(value: &str) -> bool {
    if value.eq_ignore_ascii_case("application/json") {
        return true;
    }
    let Some((media, param)) = value.split_once(';') else {
        return false;
    };
    media.eq_ignore_ascii_case("application/json")
        && param
            .trim_start_matches([' ', '\t'])
            .eq_ignore_ascii_case("charset=utf-8")
}

/// Route matching is exact against the original request target: no query
/// stripping or URL-decoding is done by this layer.
fn find_route(method: &str, path: &str) -> Option<Route> {
    let fixed = match (method, path) {
        ("GET", "/v1/conversations") => Route::ListConversations,
        ("POST", "/v1/conversations") => Route::CreateConversation,
        ("POST", "/v1/conversation/history") => Route::ReadHistory,
        ("POST", "/v1/conversation/history/stream") => Route::StreamHistory,
        ("POST", "/v1/conversation/history/lookup") => Route::LookupHistory,
        ("POST", "/v1/conversation/history/rows") => Route::DisplayHistory,
        ("POST", "/v1/session/states") => Route::ReadSendStates,
        ("POST", "/v1/conversation/title") => Route::RenameConversation,
        ("POST", "/v1/conversation/delete") => Route::DeleteConversation,
        ("POST", "/v1/session/send") => Route::Send,
        ("POST", "/v1/session/control") => Route::Control,
        ("POST", "/v1/session/input") => Route::Input,
        ("POST", "/v1/session/transcript") => Route::Transcript,
        ("POST", "/v1/session/feedback") => Route::Feedback,
        ("POST", "/v1/conversation/terminal/output") => Route::TerminalOutput,
        ("POST", "/v1/conversation/terminal/history") => Route::TerminalHistory,
        ("POST", "/v1/tool/progress") => Route::ToolProgress,
        ("POST", "/v1/tool/result") => Route::ToolResult,
        ("POST", "/v1/tool/external-result") => Route::ExternalToolResult,
        ("GET", "/session-events") => Route::SessionEvents,
        _ => {
            let rest = path.strip_prefix("/v1/conversation/")?;
            if method == "GET" {
                if let Some(id) = rest.strip_suffix("/database").filter(|v| route_id(v)) {
                    return Some(Route::ExportDatabase {
                        conversation_id: id.into(),
                    });
                }
            }
            let (id, suffix) = rest.split_once("/image")?;
            if !route_id(id) {
                return None;
            }
            if suffix.is_empty() && method == "POST" {
                return Some(Route::UploadImage {
                    conversation_id: id.into(),
                });
            }
            if method == "GET" {
                let sha = suffix.strip_prefix('/')?;
                if lower_hex(sha, 64) {
                    return Some(Route::ReadImage {
                        conversation_id: id.into(),
                        sha256: sha.into(),
                    });
                }
            }
            return None;
        }
    };
    Some(fixed)
}

// Path matching mirrors the TS route regex, which is wider than the separate
// Catalog ID grammar. Actual owner resolution must validate the ID again.
fn route_id(value: &str) -> bool {
    (1..=160).contains(&value.len())
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn listener() -> ListenerConfig {
        ListenerConfig {
            host: "127.0.0.1".into(),
            port: 37001,
            token: None,
            tls_enabled: false,
        }
    }

    fn head(method: &str, path: &str) -> RequestHead {
        RequestHead {
            method: method.into(),
            target: path.into(),
            remote_address: "127.0.0.1".into(),
            local_address: "127.0.0.1".into(),
            local_port: 37001,
            headers: vec![("Host".into(), "127.0.0.1:37001".into())],
        }
    }

    #[test]
    fn listener_configuration_requires_proven_locality_or_tls_and_token() {
        let mut remote = listener();
        remote.host = "0.0.0.0".into();
        assert_eq!(
            HttpContract::new(remote).err().unwrap().r#type,
            "configuration_error"
        );
        let mut remote = listener();
        remote.host = "0.0.0.0".into();
        remote.tls_enabled = true;
        assert!(HttpContract::new(remote).is_err());
        let mut remote = listener();
        remote.host = "0.0.0.0".into();
        remote.tls_enabled = true;
        remote.token = Some("f".repeat(64));
        assert!(HttpContract::new(remote).is_ok());
        let mut bad = listener();
        bad.token = Some("A".repeat(64));
        assert!(HttpContract::new(bad).is_err());
        let mut bad = listener();
        bad.token = Some("a".repeat(63));
        assert!(HttpContract::new(bad).is_err());
    }

    #[test]
    fn authentication_precedes_route_or_media_and_blocks_spoofs() {
        let contract = HttpContract::new(listener()).unwrap();
        let mut unknown = head("POST", "/does-not-exist");
        unknown.remote_address = "10.0.0.8".into();
        assert_eq!(contract.preflight(&unknown).unwrap_err().status, 401);
        assert!(contract.preflight(&unknown).unwrap_err().bearer_challenge);
        unknown.remote_address = "127.0.0.1".into();
        assert_eq!(contract.preflight(&unknown).unwrap_err().status, 404);
        let mut spoof = head("GET", "/v1/conversations");
        spoof.headers.push(("Origin".into(), "http://x".into()));
        assert_eq!(contract.preflight(&spoof).unwrap_err().status, 401);
        let mut spoof = head("GET", "/v1/conversations");
        spoof
            .headers
            .push(("Sec-Fetch-Site".into(), "same-origin".into()));
        assert_eq!(contract.preflight(&spoof).unwrap_err().status, 401);
        let mut spoof = head("GET", "/v1/conversations");
        spoof
            .headers
            .push(("Host".into(), "127.0.0.1:37001".into()));
        assert_eq!(contract.preflight(&spoof).unwrap_err().status, 401);
        let mut spoof = head("GET", "/v1/conversations");
        spoof.local_address = "::1".into();
        assert!(contract.preflight(&spoof).is_ok()); // Both are literal loopback addresses.
        spoof.headers[0].1 = "127.0.0.1:9999".into();
        assert_eq!(contract.preflight(&spoof).unwrap_err().status, 401);
    }

    #[test]
    fn token_bearer_requires_exact_case_shape_and_digest() {
        let mut config = listener();
        config.token = Some("a".repeat(64));
        let contract = HttpContract::new(config).unwrap();
        let mut request = head("GET", "/v1/conversations");
        request
            .headers
            .push(("Authorization".into(), format!("Bearer {}", "a".repeat(64))));
        request.remote_address = "203.0.113.2".into();
        assert!(contract.preflight(&request).is_ok());
        request.headers.last_mut().unwrap().1 = format!("bearer {}", "a".repeat(64));
        assert_eq!(contract.preflight(&request).unwrap_err().status, 401);
        request.headers.last_mut().unwrap().1 = format!("Bearer {}", "b".repeat(64));
        assert_eq!(contract.preflight(&request).unwrap_err().status, 401);
        request.headers.last_mut().unwrap().1 = format!("Bearer {}", "A".repeat(64));
        assert_eq!(contract.preflight(&request).unwrap_err().status, 401);
        request.headers.last_mut().unwrap().1 = format!("Bearer {}", "a".repeat(64));
        request
            .headers
            .push(("authorization".into(), format!("Bearer {}", "a".repeat(64))));
        assert_eq!(contract.preflight(&request).unwrap_err().status, 401);
    }

    #[test]
    fn ipv6_tokenless_known_source_limitation_is_not_silently_repaired() {
        let mut config = listener();
        config.host = "::1".into();
        let contract = HttpContract::new(config).unwrap();
        let mut request = head("GET", "/v1/conversations");
        request.remote_address = "::1".into();
        request.local_address = "::1".into();
        request.headers[0].1 = "[::1]:37001".into();
        assert_eq!(contract.preflight(&request).unwrap_err().status, 401);
        request.headers[0].1 = "::1:37001".into();
        assert!(contract.preflight(&request).is_ok());
    }

    #[test]
    fn exact_static_routes_and_no_query_or_method_alias() {
        let contract = HttpContract::new(listener()).unwrap();
        let routes = [
            ("GET", "/v1/conversations", Route::ListConversations),
            ("POST", "/v1/conversations", Route::CreateConversation),
            ("POST", "/v1/conversation/history", Route::ReadHistory),
            ("POST", "/v1/conversation/history/stream", Route::StreamHistory),
            ("POST", "/v1/conversation/history/lookup", Route::LookupHistory),
            ("POST", "/v1/conversation/history/rows", Route::DisplayHistory),
            ("POST", "/v1/session/states", Route::ReadSendStates),
            ("POST", "/v1/conversation/title", Route::RenameConversation),
            ("POST", "/v1/conversation/delete", Route::DeleteConversation),
            ("POST", "/v1/session/send", Route::Send),
            ("POST", "/v1/session/control", Route::Control),
            ("POST", "/v1/session/input", Route::Input),
            ("POST", "/v1/session/transcript", Route::Transcript),
            ("POST", "/v1/session/feedback", Route::Feedback),
            (
                "POST",
                "/v1/conversation/terminal/output",
                Route::TerminalOutput,
            ),
            (
                "POST",
                "/v1/conversation/terminal/history",
                Route::TerminalHistory,
            ),
            ("POST", "/v1/tool/progress", Route::ToolProgress),
            ("POST", "/v1/tool/result", Route::ToolResult),
            ("POST", "/v1/tool/external-result", Route::ExternalToolResult),
            ("GET", "/session-events", Route::SessionEvents),
        ];
        for (method, path, route) in routes {
            let mut request = head(method, path);
            if method == "POST" {
                request.headers.push((
                    "Content-Type".into(),
                    "application/json; charset=utf-8".into(),
                ));
            }
            let plan = contract.preflight(&request).unwrap();
            assert_eq!(plan.route, route);
        }
        for (method, path) in [
            ("GET", "/session-events?a=1"),
            ("GET", "/v1/conversations?limit=1"),
            ("POST", "/v1/workspace"),
            ("POST", "/v1/tool/decision"),
            ("POST", "/v1/session/wait"),
            ("GET", "/v1/session/send"),
        ] {
            assert_eq!(
                contract.preflight(&head(method, path)).unwrap_err().status,
                404
            );
        }
    }

    #[test]
    fn dynamic_routes_match_source_regex_without_granting_catalog_authority() {
        let hash = "a".repeat(64);
        assert_eq!(
            find_route("GET", "/v1/conversation/a-0/database"),
            Some(Route::ExportDatabase {
                conversation_id: "a-0".into()
            })
        );
        assert_eq!(
            find_route("POST", "/v1/conversation/a-0/image"),
            Some(Route::UploadImage {
                conversation_id: "a-0".into()
            })
        );
        assert_eq!(
            find_route("GET", &format!("/v1/conversation/a-0/image/{hash}")),
            Some(Route::ReadImage {
                conversation_id: "a-0".into(),
                sha256: hash
            })
        );
        assert!(find_route("GET", "/v1/conversation/-a/database").is_some());
        assert!(find_route("GET", "/v1/conversation/a/image/ABC").is_none());
        assert!(find_route("GET", "/v1/conversation/a/image/").is_none());
        assert!(find_route("GET", "/v1/conversation/a/database?x=1").is_none());
        assert!(find_route("POST", "/v1/conversation/a/image/extra").is_none());
    }

    #[test]
    fn json_media_and_size_preflight_and_raw_image_media() {
        let contract = HttpContract::new(listener()).unwrap();
        let mut request = head("POST", "/v1/session/send");
        assert_eq!(contract.preflight(&request).unwrap_err().status, 415);
        request.headers.push((
            "Content-Type".into(),
            "APPLICATION/JSON;\tCHARSET=UTF-8".into(),
        ));
        request
            .headers
            .push(("Content-Length".into(), JSON_BODY_LIMIT.to_string()));
        assert_eq!(contract.preflight(&request).unwrap().body, BodyMode::Json);
        request.headers.last_mut().unwrap().1 = (JSON_BODY_LIMIT + 1).to_string();
        assert_eq!(contract.preflight(&request).unwrap_err().status, 413);
        request.headers.last_mut().unwrap().1 = "not-number".into();
        assert_eq!(contract.preflight(&request).unwrap_err().status, 400);
        request.headers.last_mut().unwrap().1 = "0".into();
        request.headers[1].1 = "application/json; charset=latin1".into();
        assert_eq!(contract.preflight(&request).unwrap_err().status, 415);
        let mut upload = head("POST", "/v1/conversation/a/image");
        assert_eq!(contract.preflight(&upload).unwrap_err().status, 415);
        upload
            .headers
            .push(("content-type".into(), "application/octet-stream".into()));
        assert_eq!(
            contract.preflight(&upload).unwrap().body,
            BodyMode::RawImage
        );
    }

    #[test]
    fn streamed_body_checks_actual_chunks_strict_utf8_json_and_precision() {
        let mut body = JsonBody::new();
        body.push(br#"{"z":1e100,"a":900719925474099312345}"#)
            .unwrap();
        let parsed = body.finish().unwrap();
        assert_eq!(
            parsed.received_utf8,
            r#"{"z":1e100,"a":900719925474099312345}"#
        );
        assert_eq!(parsed.value["a"].to_string(), "900719925474099312345");
        let mut bad = JsonBody::new();
        bad.push(&[b'{', b'"', b'x', b'"', b':', b'"', 0xff, b'"', b'}'])
            .unwrap();
        assert_eq!(bad.finish().unwrap_err().status, 400);
        let mut bad = JsonBody::new();
        bad.push(br#"{"x":}"#).unwrap();
        assert_eq!(bad.finish().unwrap_err().status, 400);
        let mut edge = JsonBody::new();
        edge.push(&vec![b' '; JSON_BODY_LIMIT]).unwrap();
        assert_eq!(edge.push(b"1").unwrap_err().status, 413);
    }

    #[test]
    fn json_result_envelopes_keep_six_field_error_and_http_mapping() {
        let success = JsonReply::success(&Route::Send, &json!({ "ok": true }));
        assert_eq!(success.status, 202);
        assert_eq!(success.body, r#"{"value":{"ok":true},"error":null}"#);
        assert_eq!(
            JsonReply::success(&Route::CreateConversation, &Value::Null).status,
            200
        );
        let original = HHError::new("sqlite", "COMMIT", "system_error", "disk write failed");
        let mut failure = HHError::root("send", "conflict", "Already active");
        failure.causes.push(original.clone());
        let reply = JsonReply::from_operation(&Route::Send, Err(failure.clone()));
        assert_eq!(reply.status, 409);
        let value: Value = serde_json::from_str(&reply.body).unwrap();
        assert!(value["value"].is_null());
        assert_eq!(value["error"]["causes"][0]["source"], original.source);
        assert_eq!(value["error"]["causes"][0]["operation"], "COMMIT");
        assert_eq!(value["error"].as_object().unwrap().len(), 6);
        assert!(!reply.bearer_challenge);
        for (kind, status) in [
            ("not_found", 404),
            ("invalid_cursor", 409),
            ("validation_error", 400),
            ("capacity", 503),
            ("unavailable", 503),
            ("system_error", 500),
        ] {
            assert_eq!(status_for_error(&HHError::root("x", kind, "y")), status);
        }
        let unauthorized =
            JsonReply::failure(401, HHError::root("authenticate", "unauthorized", "no"));
        assert!(unauthorized
            .response_headers()
            .iter()
            .any(|(k, v)| *k == "WWW-Authenticate" && v == "Bearer realm=\"Root API\""));
        assert!(reply
            .response_headers()
            .iter()
            .any(|(k, v)| *k == "Content-Length" && v == &reply.body.len().to_string()));
    }
}
