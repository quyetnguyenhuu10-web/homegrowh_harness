//! Private P01A support: one HTTP/1.1 connection per request.
//!
//! Deliberately do not enable hyper-util/client-legacy: its pooled client
//! contains periodic idle-connection expiration scans and implicit replay.
//! This support owns only the socket and its driver; the Public owns policy,
//! routing, results and its one explicitly allowed catalog retry.
use bytes::{Buf, Bytes};
use compression_codecs::{
    BrotliDecoder, DecodeV2, ZstdDecoder,
    core::util::{PartialBuffer, WriteBuffer},
};
use flate2::{Decompress, FlushDecompress, Status};
use futures_util::{Stream, StreamExt, stream};
use http_body_util::{BodyExt, Full, StreamBody, combinators::UnsyncBoxBody};
use hyper::{
    Request, Response, StatusCode,
    body::{Frame, Incoming},
    client::conn::http1,
    header,
};
use hyper_util::rt::TokioIo;
use std::{
    error::Error,
    ffi::OsString,
    io::{self, Write},
    pin::Pin,
    sync::{Arc, Mutex, OnceLock},
    task::{Context, Poll},
};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    net::TcpStream,
    task::JoinHandle,
};
use tokio_rustls::{
    TlsConnector,
    rustls::{
        ClientConfig, RootCertStore,
        crypto::ring,
        pki_types::{CertificateDer, ServerName, pem::PemObject},
    },
};
use tokio_util::sync::CancellationToken;
use url::Url;

type BodyError = Box<dyn Error + Send + Sync>;
type RequestBody = UnsyncBoxBody<Bytes, BodyError>;
type RawByteStream = Pin<Box<dyn Stream<Item = Result<Bytes, CallError>> + Send>>;

pub(super) enum CallError {
    Transport(BodyError),
    Cancelled,
    Redirect(u16),
    UnexpectedInformational(u16),
}

impl CallError {
    pub(super) fn transport(error: impl Error + Send + Sync + 'static) -> Self {
        Self::Transport(Box::new(error))
    }
}

/// Upload body owns its source; the transport consumes it once, never replays it.
pub struct UploadBody(RequestBody);

impl UploadBody {
    pub fn from_stream<S, E>(source: S) -> Self
    where
        S: Stream<Item = Result<Bytes, E>> + Send + 'static,
        E: Error + Send + Sync + 'static,
    {
        Self(
            StreamBody::new(source.map(|item| {
                item.map(Frame::data)
                    .map_err(|error| Box::new(error) as BodyError)
            }))
            .boxed_unsync(),
        )
    }
}

impl From<Bytes> for UploadBody {
    fn from(bytes: Bytes) -> Self {
        Self(
            Full::new(bytes)
                .map_err(|never| match never {})
                .boxed_unsync(),
        )
    }
}
impl From<Vec<u8>> for UploadBody {
    fn from(bytes: Vec<u8>) -> Self {
        Bytes::from(bytes).into()
    }
}
impl From<&'static [u8]> for UploadBody {
    fn from(bytes: &'static [u8]) -> Self {
        Bytes::from_static(bytes).into()
    }
}

trait AsyncIo: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> AsyncIo for T {}

// Hyper 1.13's default read-buffer ceiling (proto/h1/io.rs). This observer
// retains only header-line bytes and Content-Type values, never body bytes.
// It cannot accept a response, modify the wire, or determine HTTP framing.
const HEAD_LIMIT: usize = 8192 + 4096 * 100;

#[derive(Default)]
struct HeadObserver {
    line: Vec<u8>,
    size: usize,
    status: Option<u16>,
    content_types: Vec<Vec<u8>>,
}

struct ObservedHead {
    status: u16,
    content_types: Vec<Vec<u8>>,
}

enum Observation {
    Reading,
    Complete(ObservedHead),
    Unavailable,
}

fn trim_leading_ows(mut bytes: &[u8]) -> &[u8] {
    while matches!(bytes.first(), Some(b' ' | b'\t')) {
        bytes = &bytes[1..];
    }
    bytes
}

fn trim_ows(bytes: &[u8]) -> &[u8] {
    let mut bytes = trim_leading_ows(bytes);
    while matches!(bytes.last(), Some(b' ' | b'\t')) {
        bytes = &bytes[..bytes.len() - 1];
    }
    bytes
}

impl HeadObserver {
    fn observe(&mut self, bytes: &[u8]) -> Observation {
        for &byte in bytes {
            self.size += 1;
            if self.size > HEAD_LIMIT {
                return Observation::Unavailable;
            }
            if byte != b'\n' {
                self.line.push(byte);
                continue;
            }
            let line = self.line.strip_suffix(b"\r").unwrap_or(&self.line);
            if let Some(status) = self.status {
                if line.is_empty() {
                    if (100..200).contains(&status) && status != 101 {
                        // Informational heads carry no entity. The next head
                        // may already be in this same socket read.
                        self.status = None;
                        self.size = 0;
                        self.content_types.clear();
                    } else {
                        return Observation::Complete(ObservedHead {
                            status,
                            content_types: std::mem::take(&mut self.content_types),
                        });
                    }
                } else if let Some(colon) = line.iter().position(|&b| b == b':')
                    && line[..colon].eq_ignore_ascii_case(b"content-type")
                {
                    self.content_types
                        .push(trim_leading_ows(&line[colon + 1..]).to_vec());
                }
            } else if !line.is_empty() {
                // Only distinguish interim from final heads; Hyper validates
                // the status line and every field before the result is used.
                let code = line.split(|&b| b == b' ').nth(1);
                self.status = code
                    .filter(|code| code.len() == 3 && code.iter().all(u8::is_ascii_digit))
                    .and_then(|code| std::str::from_utf8(code).ok()?.parse().ok());
                if self.status.is_none() {
                    return Observation::Unavailable;
                }
            }
            self.line.clear();
        }
        Observation::Reading
    }
}

impl ObservedHead {
    fn content_type(&self, response: &Response<Incoming>) -> Option<String> {
        if self.status != response.status().as_u16() {
            return None;
        }
        // httparse removes trailing SP/HTAB. Check the complete ordered set
        // against Hyper before restoring these octets for Fetch MIME checks.
        if !self
            .content_types
            .iter()
            .map(|value| trim_ows(value))
            .eq(response
                .headers()
                .get_all(header::CONTENT_TYPE)
                .iter()
                .map(|value| value.as_bytes()))
        {
            return None;
        }
        let mut values = self.content_types.iter();
        let mut value: String = values.next()?.iter().copied().map(char::from).collect();
        for next in values {
            value.push_str(", ");
            value.extend(next.iter().copied().map(char::from));
        }
        Some(value)
    }
}

// Passive read-side observation lives below Hyper and above TLS (if used).
// Once the final head is seen, stop inspecting reads, including read-ahead.
struct ObservedIo {
    socket: Box<dyn AsyncIo>,
    observer: Option<HeadObserver>,
    head: Arc<Mutex<Option<ObservedHead>>>,
}

impl AsyncRead for ObservedIo {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        let before = buf.filled().len();
        let result = Pin::new(&mut this.socket).poll_read(cx, buf);
        if matches!(result, Poll::Ready(Ok(())))
            && let Some(observer) = &mut this.observer
        {
            match observer.observe(&buf.filled()[before..]) {
                Observation::Reading => {}
                Observation::Complete(head) => {
                    if let Ok(mut slot) = this.head.lock() {
                        *slot = Some(head);
                    }
                    this.observer = None;
                }
                Observation::Unavailable => this.observer = None,
            }
        }
        result
    }
}

impl AsyncWrite for ObservedIo {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.get_mut().socket).poll_write(cx, buf)
    }
    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().socket).poll_flush(cx)
    }
    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().socket).poll_shutdown(cx)
    }
}

// Capture the inherited path at the first HTTPS constructor (the current
// standalone startup boundary), but load its contents on actual first TLS
// use. Node captures the launch input and lazily reads the file on TLS use.
static TLS_EXTRA_PATH: OnceLock<Option<OsString>> = OnceLock::new();
static TLS_ROOTS: OnceLock<RootCertStore> = OnceLock::new();

pub(super) type LazyTlsConfig =
    Arc<OnceLock<Result<Arc<ClientConfig>, tokio_rustls::rustls::Error>>>;

pub(super) fn new_tls_config() -> LazyTlsConfig {
    TLS_EXTRA_PATH
        .get_or_init(|| std::env::var_os("NODE_EXTRA_CA_CERTS").filter(|p| !p.is_empty()));
    Arc::new(OnceLock::new())
}

fn load_tls_roots() -> RootCertStore {
    let mut roots = RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    if let Some(path) = TLS_EXTRA_PATH.get().and_then(Option::as_ref) {
        let result = (|| -> Result<(), BodyError> {
            // Like Node/OpenSSL, keep successfully loaded certificates in
            // order and stop at the first malformed certificate.
            for cert in CertificateDer::pem_file_iter(&path)? {
                roots.add(cert?)?;
            }
            Ok(())
        })();
        if let Err(error) = result {
            // Source Node emits a startup warning and retains its standard
            // roots (and any valid prefix). This is not a TLS retry or an
            // insecure verifier fallback.
            let _ = writeln!(
                io::stderr().lock(),
                "Warning: Ignoring extra certs from {:?}, load failed: {error}",
                path
            );
        }
    }
    roots
}

fn tls_config() -> Result<Arc<ClientConfig>, tokio_rustls::rustls::Error> {
    let roots = TLS_ROOTS.get_or_init(load_tls_roots).clone();
    let mut config = ClientConfig::builder_with_provider(Arc::new(ring::default_provider()))
        .with_safe_default_protocol_versions()?
        .with_root_certificates(roots)
        .with_no_client_auth();
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Arc::new(config))
}

/// Driver is retained until the response is consumed, rejected or abandoned.
/// Cancellation wakes the actual socket future even if its consumer is idle.
struct Driver(JoinHandle<()>);
impl Drop for Driver {
    fn drop(&mut self) {
        self.0.abort();
    }
}

pub(super) struct OwnedResponse {
    response: Response<Incoming>,
    driver: Driver,
    codings: Vec<Coding>,
    content_type: Option<String>,
}

#[derive(Clone, Copy)]
enum Coding {
    Gzip,
    Deflate,
    Brotli,
    Zstd,
}

fn response_codings(response: &Response<Incoming>) -> Result<Vec<Coding>, CallError> {
    if matches!(response.status().as_u16(), 204 | 205 | 304) {
        return Ok(Vec::new());
    }
    // Fetch leaves the complete representation untouched if any coding is
    // unsupported. Do not partially decode a chain or reject its headers.
    let headers = response.headers().get_all(header::CONTENT_ENCODING);
    let mut names = Vec::new();
    for value in headers {
        let Ok(value) = value.to_str() else {
            return Ok(Vec::new());
        };
        names.extend(value.split(',').map(|v| v.trim().to_ascii_lowercase()));
    }
    // The installed source Fetch rejects more than five content codings
    // before handing out a Response. Match the same finite header bound.
    if names.len() > 5 {
        return Err(CallError::transport(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "too many content-encodings in response: {}, maximum allowed is 5",
                names.len()
            ),
        )));
    }
    let mut codings = Vec::new();
    for coding in names {
        codings.push(match coding.as_str() {
            "gzip" | "x-gzip" => Coding::Gzip,
            "deflate" => Coding::Deflate,
            "br" => Coding::Brotli,
            "zstd" => Coding::Zstd,
            _ => return Ok(Vec::new()),
        });
    }
    codings.reverse();
    Ok(codings)
}

// One stage per Content-Encoding; each owns one input chunk and a bounded
// output buffer. EOF is an explicit upstream stream event, never an inferred
// codec error. In particular, a valid gzip member cannot hide a later HTTP
// Content-Length violation or a failure in an outer encoding.
const DECODE_CHUNK: usize = 16 * 1024;

enum Decoder {
    Flate(Decompress),
    Brotli(BrotliDecoder),
    Zstd(ZstdDecoder),
}

impl Decoder {
    fn new(coding: Coding, first: u8) -> Self {
        match coding {
            Coding::Gzip => Self::Flate(Decompress::new_gzip(15)),
            Coding::Deflate => Self::Flate(Decompress::new(first & 15 == 8)),
            Coding::Brotli => Self::Brotli(BrotliDecoder::new()),
            Coding::Zstd => Self::Zstd(ZstdDecoder::new()),
        }
    }

    fn step(
        &mut self,
        input: &[u8],
        output: &mut [u8],
        eof: bool,
    ) -> Result<(usize, usize, bool), CallError> {
        match self {
            Self::Flate(decoder) => {
                let before_in = decoder.total_in();
                let before_out = decoder.total_out();
                // Undici uses Z_SYNC_FLUSH for input and finish. This drains
                // available plaintext without requiring absent trailer bytes.
                // The actual zlib state still checks all available checksums.
                let status = decoder
                    .decompress(input, output, FlushDecompress::Sync)
                    .map_err(CallError::transport)?;
                let consumed = (decoder.total_in() - before_in) as usize;
                let written = (decoder.total_out() - before_out) as usize;
                let done = status == Status::StreamEnd || (eof && written < output.len());
                Ok((consumed, written, done))
            }
            Self::Brotli(decoder) => {
                let mut input = PartialBuffer::new(input);
                let mut output = WriteBuffer::new_initialized(output);
                // Brotli's FLUSH finish accepts NeedsMoreInput at real EOF,
                // while ResultFailure (corrupt coding) remains an error.
                let done = if eof {
                    decoder.flush(&mut output)
                } else {
                    decoder.decode(&mut input, &mut output)
                }
                .map_err(CallError::transport)?;
                Ok((input.written_len(), output.written_len(), done))
            }
            Self::Zstd(decoder) => {
                let mut input = PartialBuffer::new(input);
                let mut output = WriteBuffer::new_initialized(output);
                // Node uses ZSTD_e_end, unlike the three permissive codecs.
                let done = if eof {
                    decoder.finish(&mut output)
                } else {
                    decoder.decode(&mut input, &mut output)
                }
                .map_err(CallError::transport)?;
                Ok((input.written_len(), output.written_len(), done))
            }
        }
    }
}

struct DecodeStage {
    upstream: RawByteStream,
    coding: Coding,
    decoder: Option<Decoder>,
    pending: Bytes,
    upstream_eof: bool,
    member_done: bool,
    discard_tail: bool,
    drain: bool,
}

fn decode_stage(upstream: RawByteStream, coding: Coding) -> RawByteStream {
    let stage = DecodeStage {
        upstream,
        coding,
        decoder: None,
        pending: Bytes::new(),
        upstream_eof: false,
        member_done: false,
        discard_tail: false,
        drain: false,
    };
    Box::pin(stream::try_unfold(stage, |mut state| async move {
        loop {
            // Every iteration consumes input, emits output, changes a finite
            // codec state, or awaits an actual upstream item. No timer/probe.
            if state.pending.is_empty() && !state.drain && !state.upstream_eof {
                match state.upstream.next().await {
                    Some(Ok(chunk)) => {
                        if chunk.is_empty() {
                            continue;
                        }
                        state.pending = chunk;
                    }
                    Some(Err(error)) => return Err(error),
                    None => state.upstream_eof = true,
                }
            }
            if state.discard_tail {
                if state.upstream_eof {
                    return Ok(None);
                }
                state.pending = Bytes::new();
                continue;
            }
            if state.member_done {
                if state.upstream_eof {
                    return Ok(None);
                }
                match state.coding {
                    Coding::Gzip if state.pending.first() == Some(&0) => {
                        // zlib gunzip accepts zero padding after the last member.
                        state.discard_tail = true;
                        continue;
                    }
                    Coding::Gzip | Coding::Zstd => {
                        state.decoder = None;
                        state.member_done = false;
                    }
                    Coding::Deflate | Coding::Brotli => {
                        state.discard_tail = true;
                        continue;
                    }
                }
            }
            if state.decoder.is_none() {
                let Some(first) = state.pending.first() else {
                    return Ok(None);
                };
                state.decoder = Some(Decoder::new(state.coding, *first));
            }
            let mut output = vec![0; DECODE_CHUNK];
            let (consumed, written, done) = state.decoder.as_mut().unwrap().step(
                &state.pending,
                &mut output,
                state.upstream_eof,
            )?;
            state.pending.advance(consumed);
            state.member_done = done;
            state.drain = !done && written == output.len() && state.pending.is_empty();
            if written > 0 {
                output.truncate(written);
                return Ok(Some((Bytes::from(output), state)));
            }
            if state.upstream_eof {
                if done {
                    return Ok(None);
                }
                return Err(CallError::transport(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "codec final flush made no progress",
                )));
            }
            if consumed == 0 && !done && !state.pending.is_empty() {
                return Err(CallError::transport(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "codec made no progress on supplied input",
                )));
            }
        }
    }))
}

impl OwnedResponse {
    pub(super) fn status(&self) -> StatusCode {
        self.response.status()
    }
    pub(super) fn content_type(&self) -> Option<&str> {
        self.content_type.as_deref()
    }

    pub(super) async fn bytes(self, cancel: CancellationToken) -> Result<Bytes, CallError> {
        let mut stream = self.into_stream(cancel);
        let mut bytes = bytes::BytesMut::new();
        while let Some(chunk) = stream.next().await {
            bytes.extend_from_slice(&chunk?);
        }
        Ok(bytes.freeze())
    }

    pub(super) fn into_stream(self, cancel: CancellationToken) -> RawByteStream {
        let Self {
            response,
            driver,
            codings,
            content_type: _,
        } = self;
        let raw = Self::into_raw_stream(response, driver, cancel.clone());
        if codings.is_empty() {
            return raw;
        }
        let decoded = codings.into_iter().fold(raw, decode_stage);
        Box::pin(stream::unfold(
            Some((decoded, cancel)),
            |state| async move {
                let (mut decoded, cancel) = state?;
                let item = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => return Some((Err(CallError::Cancelled), None)),
                    item = decoded.next() => item,
                };
                match item {
                    Some(Ok(bytes)) => Some((Ok(bytes), Some((decoded, cancel)))),
                    Some(Err(error)) => Some((Err(error), None)),
                    None => None,
                }
            },
        ))
    }

    fn into_raw_stream(
        response: Response<Incoming>,
        driver: Driver,
        cancel: CancellationToken,
    ) -> RawByteStream {
        let input = Box::pin(response.into_body().into_data_stream());
        Box::pin(stream::unfold(
            Some((input, driver, cancel)),
            |state| async move {
                let (mut input, driver, cancel) = state?;
                let item = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => return Some((Err(CallError::Cancelled), None)),
                    item = input.next() => item,
                };
                match item {
                    Some(Ok(bytes)) => Some((Ok(bytes), Some((input, driver, cancel)))),
                    Some(Err(error)) => Some((Err(CallError::transport(error)), None)),
                    None => None,
                }
            },
        ))
    }
}

pub(super) async fn exchange(
    target: &Url,
    method: hyper::Method,
    mut headers: header::HeaderMap,
    body: Option<UploadBody>,
    tls: Option<LazyTlsConfig>,
    cancel: &CancellationToken,
) -> Result<OwnedResponse, CallError> {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(CallError::Cancelled),
        result = exchange_once(target, method, &mut headers, body, tls, cancel) => result,
    }
}

async fn exchange_once(
    target: &Url,
    method: hyper::Method,
    headers: &mut header::HeaderMap,
    body: Option<UploadBody>,
    tls: Option<LazyTlsConfig>,
    cancel: &CancellationToken,
) -> Result<OwnedResponse, CallError> {
    let host = target.host_str().expect("validated origin has host");
    let dns_host = host.trim_start_matches('[').trim_end_matches(']');
    let port = target
        .port_or_known_default()
        .expect("validated HTTP(S) scheme");
    let authority = match target.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    };
    headers.insert(
        header::HOST,
        header::HeaderValue::from_str(&authority).map_err(CallError::transport)?,
    );
    headers.insert(
        header::CONNECTION,
        header::HeaderValue::from_static("close"),
    );
    headers
        .entry(header::ACCEPT)
        .or_insert(header::HeaderValue::from_static("*/*"));
    // Match Fetch's HTTP/HTTPS negotiation. Response coding is decoded lazily
    // while reading the actual body, never before status/MIME validation.
    headers.insert(
        header::ACCEPT_ENCODING,
        header::HeaderValue::from_static(if tls.is_some() {
            "br, gzip, deflate"
        } else {
            "gzip, deflate"
        }),
    );
    let mut builder = Request::builder().method(method).uri(target.path());
    *builder.headers_mut().expect("canonical request builder") = std::mem::take(headers);
    let mut request = builder
        .body(body.unwrap_or_else(|| Bytes::new().into()).0)
        .map_err(CallError::transport)?;
    // The source Fetch transport never sends Expect: 100-continue on these
    // routes and rejects an unsolicited 100 response. Use the validated
    // Hyper informational callback, not the passive raw MIME observer.
    let unexpected_continue = CancellationToken::new();
    let notification = unexpected_continue.clone();
    hyper::ext::on_informational(&mut request, move |response| {
        if response.status() == StatusCode::CONTINUE {
            notification.cancel();
        }
    });

    // The biased cancellation boundary above rejects pre-aborted requests
    // before this first-use trust read. Config is then immutable per client.
    let tls = tls
        .map(|config| config.get_or_init(tls_config).clone())
        .transpose()
        .map_err(CallError::transport)?;
    let tcp = TcpStream::connect((dns_host, port))
        .await
        .map_err(CallError::transport)?;
    tcp.set_nodelay(true).map_err(CallError::transport)?;
    let socket: Box<dyn AsyncIo> = if let Some(config) = tls {
        let server = ServerName::try_from(dns_host.to_owned()).map_err(CallError::transport)?;
        let socket = TlsConnector::from(config)
            .connect(server, tcp)
            .await
            .map_err(CallError::transport)?;
        Box::new(socket)
    } else {
        Box::new(tcp)
    };
    let head = Arc::new(Mutex::new(None));
    let socket = ObservedIo {
        socket,
        observer: Some(HeadObserver::default()),
        head: head.clone(),
    };
    let (mut sender, connection) = http1::handshake::<_, RequestBody>(TokioIo::new(socket))
        .await
        .map_err(CallError::transport)?;
    let cancellation = cancel.clone();
    let driver = Driver(tokio::spawn(async move {
        // No polling, reconnect, periodic cleanup or detached idle pool.
        // Hyper forwards connection failure to the pending request/body.
        tokio::select! {
            biased;
            _ = cancellation.cancelled() => {},
            _ = connection => {},
        }
    }));
    let response = tokio::select! {
        biased;
        _ = unexpected_continue.cancelled() => {
            return Err(CallError::UnexpectedInformational(100));
        }
        response = sender.send_request(request) => response,
    };
    // Callback precedes final response publication, including read-ahead
    // where both heads were parsed by the same driver wake-up.
    if unexpected_continue.is_cancelled() {
        return Err(CallError::UnexpectedInformational(100));
    }
    let response = response.map_err(CallError::transport)?;
    drop(sender);
    if response.status() == StatusCode::SWITCHING_PROTOCOLS {
        return Err(CallError::UnexpectedInformational(101));
    }
    if matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
        return Err(CallError::Redirect(response.status().as_u16()));
    }
    let codings = response_codings(&response)?;
    let content_type = head
        .lock()
        .ok()
        .and_then(|mut slot| slot.take())
        .and_then(|head| head.content_type(&response));
    Ok(OwnedResponse {
        response,
        driver,
        codings,
        content_type,
    })
}
