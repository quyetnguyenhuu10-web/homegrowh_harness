//! CHAT-P01A. Root is an external HTTP/SSE peer, not a source dependency.
//! Source: plugins/chat-workspace/scripts/root-endpoint-client.mjs at 6b47e41.
use crate::dependencies::{
    error_contract::{HhError as NativeError, WireHhError as HhError},
    json_wire::{WireText, WireValue as Value},
};
use bytes::Bytes;
use futures_util::{Stream, StreamExt};
use hyper::{Method, header};
use percent_encoding::{AsciiSet, CONTROLS, utf8_percent_encode};
use serde_json::json;
use std::{error::Error, io, pin::Pin, time::Duration};
use tokio_util::sync::CancellationToken;
use url::Url;

#[path = "root_endpoint_client/cancellation.rs"]
mod cancellation;
#[path = "root_endpoint_client/http1.rs"]
mod http1;
pub use cancellation::{RequestCancellation, RequestSignal};
pub use http1::UploadBody;
use http1::{CallError, OwnedResponse};

const JSON_LIMIT: usize = 16 * 1024 * 1024;
const URI_COMPONENT: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'$')
    .add(b'%')
    .add(b'&')
    .add(b'+')
    .add(b',')
    .add(b'/')
    .add(b':')
    .add(b';')
    .add(b'<')
    .add(b'=')
    .add(b'>')
    .add(b'?')
    .add(b'@')
    .add(b'[')
    .add(b'\\')
    .add(b']')
    .add(b'^')
    .add(b'`')
    .add(b'{')
    .add(b'|')
    .add(b'}');

pub type ByteStream = Pin<Box<dyn Stream<Item = Result<Bytes, HhError>> + Send>>;
pub struct ImageResponse {
    pub body: ByteStream,
    pub mime: String,
}

#[derive(Clone)]
pub struct RootEndpointClient {
    origin: Url,
    tls: Option<http1::LazyTlsConfig>,
    auth: Option<header::HeaderValue>,
}

impl CallError {
    fn into_hh(self, operation: &str, cancel: &RequestSignal) -> HhError {
        match self {
            Self::Transport(error) => {
                NativeError::from_std_error("chat", operation, error.as_ref()).into()
            }
            Self::Cancelled => cancel.error(operation),
            Self::Redirect(status) => {
                let mut error =
                    NativeError::new("chat", operation, "exception", "Root redirect forbidden");
                error.data.push(json!({"status":status}));
                error.into()
            }
            Self::UnexpectedInformational(status) => {
                let mut error = NativeError::new(
                    "chat",
                    operation,
                    "exception",
                    "Unexpected HTTP informational response",
                );
                error.data.push(json!({"status":status}));
                error.into()
            }
        }
    }
}

fn protocol_error(operation: &str, message: &str, status: Option<u16>) -> HhError {
    let mut error = NativeError::new("chat", operation, "protocol_error", message);
    if let Some(status) = status {
        error.data.push(json!({"status":status}));
    }
    error.into()
}

fn transient_catalog_failure(error: &CallError) -> bool {
    // Actual Fetch observes unsolicited 100 as UND_ERR_SOCKET; only the
    // source read-only catalog retry policy applies, never a mutation replay.
    if matches!(error, CallError::UnexpectedInformational(100)) {
        return true;
    }
    let CallError::Transport(error) = error else {
        return false;
    };
    let mut current: Option<&(dyn Error + 'static)> = Some(error.as_ref());
    // Fixed bound follows the source classification; no state/readiness polling.
    for _ in 0..5 {
        let Some(cause) = current else { break };
        if let Some(io) = cause.downcast_ref::<io::Error>()
            && matches!(
                io.kind(),
                io::ErrorKind::ConnectionReset
                    | io::ErrorKind::ConnectionRefused
                    | io::ErrorKind::BrokenPipe
                    | io::ErrorKind::UnexpectedEof
            )
        {
            return true;
        }
        if let Some(hyper) = cause.downcast_ref::<hyper::Error>()
            && hyper.is_incomplete_message()
        {
            return true;
        }
        current = cause.source();
    }
    false
}

fn component(value: &str) -> String {
    utf8_percent_encode(value, URI_COMPONENT).to_string()
}

fn parse_result(packet: Value, ok: bool, status: u16, path: &str) -> Result<Value, HhError> {
    let invalid = || protocol_error(path, "Root returned an invalid Result", Some(status));
    let Value::Object(mut object) = packet else {
        return Err(invalid());
    };
    if object.len() != 2 {
        return Err(invalid());
    }
    let value = object
        .shift_remove(&WireText::from("value"))
        .ok_or_else(invalid)?;
    let error = object
        .shift_remove(&WireText::from("error"))
        .ok_or_else(invalid)?;
    if error.is_null() {
        if ok { Ok(value) } else { Err(invalid()) }
    } else if !value.is_null() {
        Err(invalid())
    } else {
        Err(HhError::from_http_json(error).unwrap_or_else(|_| invalid()))
    }
}

async fn response_json(response: OwnedResponse, cancel: &CancellationToken) -> Option<Value> {
    let bytes = tokio::select! {
        biased;
        _ = cancel.cancelled() => return None,
        bytes = response.bytes(cancel.clone()) => bytes.ok()?,
    };
    // Fetch decodes JSON as UTF-8 with replacement and removes an initial BOM.
    let text = String::from_utf8_lossy(&bytes);
    Value::parse_js(text.strip_prefix('\u{feff}').unwrap_or(&text)).ok()
}

async fn read_result(
    response: OwnedResponse,
    path: &str,
    cancel: &CancellationToken,
) -> Result<Value, HhError> {
    let status = response.status();
    let packet = response_json(response, cancel).await.ok_or_else(|| {
        protocol_error(
            path,
            "Root response did not contain UTF-8 JSON",
            Some(status.as_u16()),
        )
    })?;
    parse_result(packet, status.is_success(), status.as_u16(), path)
}

fn has_fetch_body(response: &OwnedResponse) -> bool {
    !matches!(response.status().as_u16(), 204 | 205 | 304)
}

fn take_stream(response: OwnedResponse, path: String, cancel: RequestSignal) -> ByteStream {
    Box::pin(
        response
            .into_stream(cancel.token.clone())
            .map(move |item| item.map_err(|error| error.into_hh(&path, &cancel))),
    )
}

impl RootEndpointClient {
    pub fn new(raw_endpoint: &str, token: Option<&str>) -> Result<Self, HhError> {
        let origin = Url::parse(raw_endpoint)
            .map_err(|_| protocol_error("root_endpoint", "Root endpoint URL is invalid", None))?;
        let local =
            origin.scheme() == "http" && matches!(origin.host_str(), Some("127.0.0.1" | "[::1]"));
        let token_valid = token.is_none_or(|token| {
            token.len() == 64
                && token
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        });
        if (!local && origin.scheme() != "https")
            || !origin.username().is_empty()
            || origin.password().is_some()
            || origin.path() != "/"
            || origin.query().is_some_and(|query| !query.is_empty())
            || origin
                .fragment()
                .is_some_and(|fragment| !fragment.is_empty())
            || !token_valid
            || (!local && token.is_none())
        {
            return Err(protocol_error(
                "root_endpoint",
                "Root requires a local loopback URL or authenticated HTTPS origin",
                None,
            ));
        }
        let auth = token.map(|token| {
            let mut value = header::HeaderValue::from_str(&format!("Bearer {token}"))
                .expect("validated ASCII hexadecimal token");
            value.set_sensitive(true);
            value
        });
        let tls = (origin.scheme() == "https").then(http1::new_tls_config);
        Ok(Self { origin, tls, auth })
    }

    async fn request(
        &self,
        path: &str,
        method: Method,
        mut headers: header::HeaderMap,
        body: Option<UploadBody>,
        cancel: &CancellationToken,
    ) -> Result<OwnedResponse, CallError> {
        // Paths come from the fixed route contract and encoded individual IDs.
        let target = self.origin.join(path).expect("canonical absolute route");
        if let Some(auth) = &self.auth {
            headers.insert(header::AUTHORIZATION, auth.clone());
        }
        http1::exchange(&target, method, headers, body, self.tls.clone(), cancel).await
    }

    async fn result(
        &self,
        path: &str,
        input: Value,
        cancel: RequestSignal,
    ) -> Result<Value, HhError> {
        let body = input.to_json().into_bytes();
        if body.len() > JSON_LIMIT {
            return Err(protocol_error(path, "Root request exceeds 16 MiB", None));
        }
        let mut headers = header::HeaderMap::new();
        headers.insert(
            header::ACCEPT,
            header::HeaderValue::from_static("application/json"),
        );
        headers.insert(
            header::CONTENT_TYPE,
            header::HeaderValue::from_static("application/json"),
        );
        let response = self
            .request(
                path,
                Method::POST,
                headers,
                Some(body.into()),
                &cancel.token,
            )
            .await
            .map_err(|error| error.into_hh(path, &cancel))?;
        read_result(response, path, &cancel.token).await
    }

    pub async fn list_conversations(
        &self,
        cancel: impl Into<RequestSignal>,
    ) -> Result<Value, HhError> {
        let cancel = cancel.into();
        let path = "/v1/conversations";
        // Only the read-only catalog may retry after an actual transient I/O
        // failure. Never retry HTTP status, body parse, cancellation or writes.
        for attempt in 0..=2 {
            let mut headers = header::HeaderMap::new();
            headers.insert(
                header::ACCEPT,
                header::HeaderValue::from_static("application/json"),
            );
            match self
                .request(path, Method::GET, headers, None, &cancel.token)
                .await
            {
                Ok(response) => return read_result(response, path, &cancel.token).await,
                Err(error)
                    if attempt < 2
                        && !cancel.token.is_cancelled()
                        && transient_catalog_failure(&error) =>
                {
                    tokio::select! {
                        biased;
                        _ = cancel.token.cancelled() => {
                            // The source catalog retry uses signal.reason ?? cause.
                            return Err(if cancel.null_reason() {
                                error.into_hh(path, &cancel)
                            } else {
                                cancel.error(path)
                            });
                        },
                        _ = tokio::time::sleep(Duration::from_millis(100 * (attempt + 1))) => {},
                    }
                }
                Err(error) => return Err(error.into_hh(path, &cancel)),
            }
        }
        unreachable!("three bounded attempts")
    }

    pub async fn upload_image(
        &self,
        conversation_id: &str,
        body: impl Into<UploadBody>,
        cancel: impl Into<RequestSignal>,
    ) -> Result<Value, HhError> {
        let cancel = cancel.into();
        let path = format!("/v1/conversation/{}/image", component(conversation_id));
        let mut headers = header::HeaderMap::new();
        headers.insert(
            header::CONTENT_TYPE,
            header::HeaderValue::from_static("application/octet-stream"),
        );
        let response = self
            .request(
                &path,
                Method::POST,
                headers,
                Some(body.into()),
                &cancel.token,
            )
            .await
            .map_err(|error| error.into_hh(&path, &cancel))?;
        read_result(response, &path, &cancel.token).await
    }

    pub async fn export_database(
        &self,
        conversation_id: &str,
        cancel: impl Into<RequestSignal>,
    ) -> Result<ByteStream, HhError> {
        let cancel = cancel.into();
        let path = format!("/v1/conversation/{}/database", component(conversation_id));
        let response = self
            .request(
                &path,
                Method::GET,
                header::HeaderMap::new(),
                None,
                &cancel.token,
            )
            .await
            .map_err(|error| error.into_hh(&path, &cancel))?;
        if !response.status().is_success() {
            return Err(read_result(response, &path, &cancel.token)
                .await
                .expect_err("non-OK Result cannot succeed"));
        }
        if !has_fetch_body(&response) || response.content_type() != Some("application/vnd.sqlite3")
        {
            return Err(protocol_error(
                &path,
                "Root returned an invalid SQLite snapshot",
                None,
            ));
        }
        Ok(take_stream(response, path, cancel))
    }

    pub async fn read_image(
        &self,
        conversation_id: &str,
        image_id: &str,
        cancel: impl Into<RequestSignal>,
    ) -> Result<ImageResponse, HhError> {
        let cancel = cancel.into();
        let path = format!(
            "/v1/conversation/{}/image/{}",
            component(conversation_id),
            component(image_id)
        );
        let response = self
            .request(
                &path,
                Method::GET,
                header::HeaderMap::new(),
                None,
                &cancel.token,
            )
            .await
            .map_err(|error| error.into_hh(&path, &cancel))?;
        if !response.status().is_success() {
            return Err(read_result(response, &path, &cancel.token)
                .await
                .expect_err("non-OK Result cannot succeed"));
        }
        let mime = response.content_type().unwrap_or_default().to_owned();
        if !has_fetch_body(&response)
            || !matches!(
                mime.as_str(),
                "image/png" | "image/jpeg" | "image/gif" | "image/webp"
            )
        {
            return Err(protocol_error(
                &path,
                "Root returned an invalid image response",
                None,
            ));
        }
        Ok(ImageResponse {
            body: take_stream(response, path, cancel),
            mime,
        })
    }

    /// Read a bounded Root-owned history page. No aggregate JSON fallback.
    pub async fn history_stream(
        &self, input: Value, cancel: impl Into<RequestSignal>,
    ) -> Result<ByteStream, HhError> {
        self.history_sse("/v1/conversation/history/stream",input,cancel.into()).await
    }
    pub async fn history_rows(
        &self, input: Value, cancel: impl Into<RequestSignal>,
    ) -> Result<ByteStream, HhError> {
        self.history_sse("/v1/conversation/history/rows",input,cancel.into()).await
    }
    pub async fn history_lookup(
        &self, input: Value, cancel: impl Into<RequestSignal>,
    ) -> Result<ByteStream, HhError> {
        self.history_sse("/v1/conversation/history/lookup",input,cancel.into()).await
    }
    async fn history_sse(&self, path: &str, input: Value, cancel: RequestSignal) -> Result<ByteStream,HhError> {
        let mut headers = header::HeaderMap::new();
        headers.insert(header::ACCEPT, header::HeaderValue::from_static("text/event-stream"));
        headers.insert(header::CONTENT_TYPE, header::HeaderValue::from_static("application/json"));
        let response = self.request(path, Method::POST, headers, Some(input.to_json().into_bytes().into()), &cancel.token)
            .await.map_err(|e| e.into_hh(path, &cancel))?;
        if !response.status().is_success() {
            return Err(read_result(response, path, &cancel.token).await.expect_err("non-OK history result"));
        }
        let mime = response.content_type().unwrap_or_default().to_ascii_lowercase();
        if !has_fetch_body(&response) || !(mime == "text/event-stream" || mime.starts_with("text/event-stream;")) {
            return Err(protocol_error(path, "Root did not open the history stream", Some(response.status().as_u16())));
        }
        Ok(take_stream(response, path.into(), cancel))
    }
    pub async fn events(
        &self,
        after: Option<&str>,
        cancel: impl Into<RequestSignal>,
    ) -> Result<ByteStream, HhError> {
        let cancel = cancel.into();
        let path = "/session-events";
        let mut headers = header::HeaderMap::new();
        headers.insert(
            header::ACCEPT,
            header::HeaderValue::from_static("text/event-stream"),
        );
        if let Some(after) = after {
            // Fetch Headers takes a ByteString, not a UTF-8 octet sequence.
            // Trim HTTP whitespace and retain exact Latin-1 cursor bytes.
            let bytes: Vec<u8> = after
                .trim_matches([' ', '\t'])
                .chars()
                .map(|c| u8::try_from(u32::from(c)))
                .collect::<Result<_, _>>()
                .map_err(|error| NativeError::from_std_error("chat", path, &error))?;
            let value = header::HeaderValue::from_bytes(&bytes)
                .map_err(|error| NativeError::from_std_error("chat", path, &error))?;
            headers.insert(header::HeaderName::from_static("last-event-id"), value);
        }
        let response = self
            .request(path, Method::GET, headers, None, &cancel.token)
            .await
            .map_err(|error| error.into_hh(path, &cancel))?;
        let status = response.status();
        let invalid = || {
            protocol_error(
                "session_events",
                "Root did not open the requested event stream",
                Some(status.as_u16()),
            )
        };
        if !status.is_success() {
            let packet = response_json(response, &cancel.token).await;
            if let Some(error) = packet
                .and_then(|packet| packet.get("error").cloned())
                .and_then(|value| HhError::from_http_json(value).ok())
            {
                return Err(error);
            }
            return Err(invalid());
        }
        let mime = response
            .content_type()
            .unwrap_or_default()
            .to_ascii_lowercase();
        if !has_fetch_body(&response)
            || !(mime == "text/event-stream" || mime.starts_with("text/event-stream;"))
        {
            return Err(invalid());
        }
        Ok(take_stream(response, path.into(), cancel))
    }
}

// Each method fixes its own public route; no generic arbitrary Root RPC is exposed.
macro_rules! json_routes {
    ($($name:ident => $path:literal),+ $(,)?) => {
        impl RootEndpointClient {
            $(pub async fn $name(&self, input: impl Into<Value>, cancel: impl Into<RequestSignal>) -> Result<Value, HhError> {
                self.result($path, input.into(), cancel.into()).await
            })+
        }
    };
}
json_routes! {
    create_conversation => "/v1/conversations",
    read_history => "/v1/conversation/history",
    read_send_states => "/v1/session/states",
    rename_conversation => "/v1/conversation/title",
    delete_conversation => "/v1/conversation/delete",
    send => "/v1/session/send",
    control => "/v1/session/control",
    enqueue_input => "/v1/session/input",
    transcript => "/v1/session/transcript",
    feedback => "/v1/session/feedback",
    terminal_output => "/v1/conversation/terminal/output",
    terminal_history => "/v1/conversation/terminal/history",
    tool_progress => "/v1/tool/progress",
    tool_result => "/v1/tool/result",
    external_tool_result => "/v1/tool/external-result",
    extension_host_control => "/extension-control",
}

#[cfg(test)]
mod tls_tests {
    use super::*;
    use std::sync::Arc;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
        time::timeout,
    };
    use tokio_rustls::{
        TlsAcceptor,
        rustls::{
            ClientConfig, RootCertStore, ServerConfig, crypto::ring, pki_types::PrivatePkcs8KeyDer,
        },
    };

    #[tokio::test]
    async fn authenticated_tls_verifies_certificate_and_hostname() {
        timeout(Duration::from_secs(10), async {
            let certificate = rcgen::generate_simple_self_signed(vec!["127.0.0.1".into()]).unwrap();
            let cert = certificate.cert.der().clone();
            let key = PrivatePkcs8KeyDer::from(certificate.signing_key.serialize_der());
            let server_config =
                ServerConfig::builder_with_provider(Arc::new(ring::default_provider()))
                    .with_safe_default_protocol_versions()
                    .unwrap()
                    .with_no_client_auth()
                    .with_single_cert(vec![cert.clone()], key.into())
                    .unwrap();
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let endpoint = format!("https://127.0.0.1:{port}");
            let token = "ac".repeat(32);
            let expected_auth = format!("authorization: bearer {token}");
            let server = tokio::spawn(async move {
                let acceptor = TlsAcceptor::from(Arc::new(server_config));
                let (socket, _) = listener.accept().await.unwrap();
                let mut stream = acceptor.accept(socket).await.unwrap();
                let mut request = Vec::new();
                while !request.windows(4).any(|part| part == b"\r\n\r\n") {
                    let mut buf = [0; 2048];
                    let count = stream.read(&mut buf).await.unwrap();
                    assert!(count > 0 && request.len() < 16 * 1024);
                    request.extend_from_slice(&buf[..count]);
                }
                let headers = String::from_utf8(request).unwrap().to_ascii_lowercase();
                assert!(headers.starts_with("get /v1/conversations http/1.1\r\n"));
                assert!(headers.contains(&expected_auth));
                assert!(headers.contains("accept-encoding: br, gzip, deflate"));
                let body = br#"{"value":true,"error":null}"#;
                stream
                    .write_all(
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        )
                        .as_bytes(),
                    )
                    .await
                    .unwrap();
                stream.write_all(body).await.unwrap();
                // Drop after flushing the complete response; client owns its shutdown.
                stream.flush().await.unwrap();
                drop(stream);
                for _ in 0..2 {
                    let (socket, _) = listener.accept().await.unwrap();
                    assert!(
                        acceptor.accept(socket).await.is_err(),
                        "invalid TLS peer admitted"
                    );
                }
            });
            // Test-only trust anchor, using the same production verifier and TLS
            // exchange. No public insecure/custom trust option is introduced.
            let mut roots = RootCertStore::empty();
            roots.add(cert).unwrap();
            let mut config =
                ClientConfig::builder_with_provider(Arc::new(ring::default_provider()))
                    .with_safe_default_protocol_versions()
                    .unwrap()
                    .with_root_certificates(roots)
                    .with_no_client_auth();
            config.alpn_protocols = vec![b"http/1.1".to_vec()];
            let trust = Arc::new(config);
            let mut trusted = RootEndpointClient::new(&endpoint, Some(&token)).unwrap();
            trusted.tls = Some(Arc::new(std::sync::OnceLock::from(Ok(trust.clone()))));
            assert_eq!(
                trusted
                    .list_conversations(&CancellationToken::new())
                    .await
                    .unwrap(),
                true
            );
            let untrusted = RootEndpointClient::new(&endpoint, Some(&token)).unwrap();
            let error = untrusted
                .list_conversations(&CancellationToken::new())
                .await
                .unwrap_err();
            assert_eq!(error.operation, "/v1/conversations");
            assert_ne!(error.kind, "protocol_error");
            let mut wrong_name =
                RootEndpointClient::new(&format!("https://localhost:{port}"), Some(&token))
                    .unwrap();
            wrong_name.tls = Some(Arc::new(std::sync::OnceLock::from(Ok(trust))));
            let error = wrong_name
                .list_conversations(&CancellationToken::new())
                .await
                .unwrap_err();
            assert_eq!(error.operation, "/v1/conversations");
            assert_ne!(error.kind, "protocol_error");
            server.await.unwrap();
        })
        .await
        .unwrap();
    }
}
