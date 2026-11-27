//! Chat-owned live presentation. Root remains the external durable/event peer.
//! Transport cursor, native event count, EOF and durable Send receipt are separate.
use super::{
    display_projection::{
        self as display, DisplayAccess, DisplayProjection, DisplayTerminalChange, ToolIdentity,
    },
    root_endpoint_client::{ByteStream, RootEndpointClient},
};
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireText, WireValue as W},
    parse_token::{TokenChannel, TokenDeltaParser},
    text_transcript::{
        TextChannel, TextFragment, TextIdentity, TextRow, TextRowKind, TextStatus, TextTranscript,
    },
    tool_lifecycle::NativeCommand,
    tool_presentation_dispatcher::{
        DispatcherUi, TerminalBatch, TerminalFrameKind, ToolHistory, ToolPresentationDispatcher,
    },
    tool_status_parser::ToolStatusParser,
};
use futures_util::{StreamExt, future::BoxFuture};
use indexmap::IndexSet;
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex as SyncMutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    sync::{Mutex, Notify},
    task::JoinHandle,
    time::{Instant, timeout_at},
};
use tokio_util::sync::CancellationToken;

pub type PresentationResult<T> = Result<T, WireHhError>;
type R<T> = PresentationResult<T>;
const MAX_FRAME: usize = 16 * 1024 * 1024;
const MAX_SAFE: u64 = 9_007_199_254_740_991;
const BARRIER: Duration = Duration::from_secs(30);

fn fault(op: &str, message: &str) -> WireHhError {
    HhError::new("chat_workspace", op, "protocol_error", message).into()
}
fn stream_fault(message: &str) -> WireHhError {
    fault("presentation_stream", message)
}
fn st(s: &str) -> W {
    W::String(s.into())
}
fn tx(t: &WireText) -> W {
    W::String(t.clone())
}
fn num(n: u64) -> W {
    serde_json::json!(n).into()
}
fn obj<const N: usize>(a: [(&str, W); N]) -> W {
    W::Object(a.into_iter().map(|(k, v)| (k.into(), v)).collect())
}
fn put(v: &mut W, k: &str, value: W) {
    if let W::Object(o) = v {
        o.insert(k.into(), value);
    }
}
fn text<'a>(v: &'a W, k: &str) -> Option<&'a WireText> {
    v.get(k)?.as_text()
}
fn string<'a>(v: &'a W, k: &str) -> Option<&'a str> {
    text(v, k)?.as_str()
}
fn nonempty(v: &W, k: &str) -> Option<WireText> {
    text(v, k).filter(|t| !t.utf16().is_empty()).cloned()
}
fn safe(v: &W) -> Option<u64> {
    let n = v.as_number()?;
    n.safe_u64().or_else(|| {
        let f = n.native_number()?.as_f64()?;
        (f.is_finite() && f.fract() == 0.0 && f >= 0.0 && f <= MAX_SAFE as f64).then_some(f as u64)
    })
}
// Native usage is authoritative. The Root wire preserves BigInt as a tagged
// object; legacy events may also contain decimal strings. Normalize only
// these counters to the safe JS numbers required by the renderer contract.
fn context_counter(v: &W) -> Option<u64> {
    if let Some(n) = safe(v) { return Some(n); }
    let value = if let Some(s) = v.as_str() {
        s
    } else {
        let fields = v.as_object()?;
        if fields.len() != 2 || string(v, "$hh_type") != Some("bigint") { return None; }
        string(v, "value")?
    };
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) { return None; }
    value.trim_start_matches('0').parse::<u64>().ok()
        .or_else(|| value.bytes().all(|b| b == b'0').then_some(0))
        .filter(|n| *n <= MAX_SAFE)
}
fn context_usage_from_event(event: &W) -> R<Option<W>> {
    let (data, used, limit) = match (string(event, "source"), string(event, "type")) {
        (Some("sessions_v2"), Some("context_usage")) => (
            event.get("data").filter(|v| v.as_object().is_some())
                .ok_or_else(|| fault("context_usage", "Session context_usage event has no payload"))?,
            "used", "limit"),
        (Some("session_runtime"), Some("command_finished")) => {
            let Some(data) = event.get("data").filter(|d| string(d, "command") == Some("declare_request")) else {
                return Ok(None);
            };
            let Some(result) = data.get("result").filter(|r| r.as_object().is_some()) else { return Ok(None); };
            (result, "context_usage", "context_limit")
        }
        _ => return Ok(None),
    };
    let invalid = || fault("context_usage", "Session context usage must contain nonnegative safe integers");
    let used = data.get(used).and_then(context_counter).ok_or_else(invalid)?;
    let limit = data.get(limit).and_then(context_counter).ok_or_else(invalid)?;
    Ok(Some(obj([("used", num(used)), ("limit", num(limit))])))
}
fn decimal(s: &str) -> bool {
    !s.is_empty() && !s.starts_with('0') && s.bytes().all(|b| b.is_ascii_digit())
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis().min(MAX_SAFE as u128) as u64)
}
fn valid_identity(t: &WireText, field: &str) -> R<()> {
    let u = t.utf16();
    if u.is_empty() || u.len() > 160 || u.iter().any(|c| *c <= 31 || *c == 127) {
        return Err(fault("presentation_identity", &format!("Invalid {field}")));
    }
    if field == "conversationId"
        && !t.as_str().is_some_and(|s| {
            let mut b = s.bytes();
            b.next().is_some_and(|b| b.is_ascii_alphanumeric())
                && b.all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        })
    {
        return Err(fault("presentation_identity", "Invalid conversationId"));
    }
    Ok(())
}
fn identity(v: &W, k: &str) -> R<WireText> {
    let t = text(v, k).ok_or_else(|| fault("presentation_identity", &format!("Invalid {k}")))?;
    valid_identity(t, k)?;
    Ok(t.clone())
}
fn exact_keys(v: &W, allowed: &[&str]) -> bool {
    v.as_object().is_some_and(|o| {
        o.keys()
            .all(|k| k.as_str().is_some_and(|s| allowed.contains(&s)))
    })
}
fn timestamp(v: &W) -> Option<u64> {
    if let Some(s) = v.as_str() {
        let s = s.trim();
        if s.is_empty() {
            return Some(0);
        }
        let f = s.parse::<f64>().ok()?;
        return (f.is_finite() && f.fract() == 0.0 && f >= 0.0 && f <= MAX_SAFE as f64)
            .then_some(f as u64);
    }
    safe(v)
}
fn decode(s: &str, op: &str) -> R<W> {
    W::parse_js(s).map_err(|e| HhError::from_std_error("chat_workspace", op, &e).into())
}
fn decode_wire(t: &WireText, op: &str) -> R<W> {
    let source: String = char::decode_utf16(t.utf16().iter().copied())
        .map(|c| match c {
            Ok(c) => c.to_string(),
            Err(e) => format!("\\u{:04x}", e.unpaired_surrogate()),
        })
        .collect();
    decode(&source, op)
}
fn error_value(e: &WireHhError) -> W {
    obj([
        ("source", tx(&e.source)),
        ("operation", tx(&e.operation)),
        ("type", tx(&e.kind)),
        ("message", tx(&e.message)),
        ("data", W::Array(e.data.clone())),
        (
            "causes",
            W::Array(e.causes.iter().map(error_value).collect()),
        ),
    ])
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct SendIdentity {
    pub conversation_id: WireText,
    pub send_id: WireText,
}
impl SendIdentity {
    pub fn new(conversation_id: impl Into<WireText>, send_id: impl Into<WireText>) -> R<Self> {
        let s = Self {
            conversation_id: conversation_id.into(),
            send_id: send_id.into(),
        };
        s.validate()?;
        Ok(s)
    }
    pub(crate) fn from_frame(v: &W) -> R<Self> {
        Self::new(identity(v, "conversationId")?, identity(v, "sendId")?)
    }
    fn validate(&self) -> R<()> {
        valid_identity(&self.conversation_id, "conversationId")?;
        valid_identity(&self.send_id, "sendId")
    }
}
#[derive(Clone, Debug)]
pub struct ProviderProfile {
    pub vendor: WireText,
    pub endpoint: WireText,
}

/// External Root transport. The production implementation invokes the actual
/// Chat-local HTTP/SSE client; tests may inject a transport fixture.
pub trait PresentationRoot: Send + Sync {
    fn events(
        &self,
        after: Option<String>,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, R<ByteStream>>;
    fn terminal_history(&self, input: W, cancel: CancellationToken) -> BoxFuture<'_, R<W>>;
    fn terminal_output(&self, input: W, cancel: CancellationToken) -> BoxFuture<'_, R<W>>;
}
impl PresentationRoot for RootEndpointClient {
    fn events(
        &self,
        after: Option<String>,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, R<ByteStream>> {
        Box::pin(async move { RootEndpointClient::events(self, after.as_deref(), &cancel).await })
    }
    fn terminal_history(&self, input: W, cancel: CancellationToken) -> BoxFuture<'_, R<W>> {
        Box::pin(async move { RootEndpointClient::terminal_history(self, input, &cancel).await })
    }
    fn terminal_output(&self, input: W, cancel: CancellationToken) -> BoxFuture<'_, R<W>> {
        Box::pin(async move { RootEndpointClient::terminal_output(self, input, &cancel).await })
    }
}
/// Callbacks are synchronous notifications, delivered in source order. They
/// must not block waiting for an owner operation. Send and file-change owners
/// retain their own authority; these callbacks never release a lease or seal.
pub trait PresentationHooks: Send + Sync {
    fn emit(&self, event: &str, payload: W) -> R<()>;
    fn owns_send(&self, _id: &SendIdentity) -> bool {
        true
    }
    fn on_send_finished(&self, _frame: W) -> R<()> {
        Ok(())
    }
    fn on_send_accepted(&self, _frame: W) -> R<()> { Ok(()) }
    fn on_send_error(&self, _frame: W) -> R<()> { Ok(()) }
    fn on_tool_request(&self, _frame: W) -> R<()> {
        Ok(())
    }
    fn on_external_tool_request(&self, _frame: W) -> R<()> { Ok(()) }
    fn on_input_included(&self, _frame: W) -> R<()> {
        Ok(())
    }
    fn on_stream_failure(&self, _error: &WireHhError) -> R<()> {
        Ok(())
    }
    fn observe_file_changes(&self, _id: &SendIdentity, _event: &W) -> R<()> {
        Ok(())
    }
    fn finish_file_changes(&self, _id: SendIdentity) -> BoxFuture<'_, R<Option<W>>> {
        Box::pin(async { Ok(None) })
    }
}
struct RenderState {
    ids: HashMap<WireText, HashSet<WireText>>,
    ready: HashSet<(WireText, WireText)>,
}
struct RenderPort {
    hooks: Arc<dyn PresentationHooks>,
    state: SyncMutex<RenderState>,
}
impl RenderPort {
    fn new(hooks: Arc<dyn PresentationHooks>) -> Self {
        Self {
            hooks,
            state: SyncMutex::new(RenderState {
                ids: HashMap::new(),
                ready: HashSet::new(),
            }),
        }
    }
    fn contains(&self, owner: &WireText, id: &WireText) -> bool {
        self.state
            .lock()
            .expect("render lock")
            .ids
            .get(owner)
            .is_some_and(|s| s.contains(id))
    }
    fn render(
        &self,
        owner: &WireText,
        send: &WireText,
        row: W,
        initial: bool,
        at: Option<u64>,
    ) -> R<()> {
        let id = nonempty(&row, "id")
            .ok_or_else(|| fault("presentation_render", "Live row requires stable identity"))?;
        let first = initial && !self.contains(owner, &id);
        let mut payload = obj([
            ("conversationId", tx(owner)),
            ("sendId", tx(send)),
            ("row", row),
            ("initial", W::Bool(first)),
        ]);
        if let Some(at) = at {
            put(&mut payload, "timestampMs", num(at));
        }
        self.hooks.emit("presentation.render", payload)?;
        self.state
            .lock()
            .expect("render lock")
            .ids
            .entry(owner.clone())
            .or_default()
            .insert(id);
        Ok(())
    }
    fn clear(&self) {
        let mut s = self.state.lock().expect("render lock");
        s.ids.clear();
        s.ready.clear();
    }
}
struct LiveUi(Arc<RenderPort>);
impl DispatcherUi for LiveUi {
    fn buffer_exists(&mut self, _: &WireText) -> R<bool> {
        Ok(true)
    }
    fn on_tool_ready(&mut self, owner: &WireText, row: W) -> R<()> {
        let id = nonempty(&row, "id")
            .ok_or_else(|| fault("presentation_render", "Live row requires stable identity"))?;
        let send = text(&row, "sendId").cloned().unwrap_or_else(|| "".into());
        self.0.render(owner, &send, row, true, None)?;
        self.0
            .state
            .lock()
            .expect("render lock")
            .ready
            .insert((owner.clone(), id));
        Ok(())
    }
    fn contains(&mut self, owner: &WireText, id: &WireText) -> R<bool> {
        Ok(self.0.contains(owner, id))
    }
    fn update(&mut self, owner: &WireText, id: &WireText, row: W) -> R<()> {
        if self
            .0
            .state
            .lock()
            .expect("render lock")
            .ready
            .remove(&(owner.clone(), id.clone()))
        {
            return Ok(());
        }
        let send = text(&row, "sendId").cloned().unwrap_or_else(|| "".into());
        self.0.render(owner, &send, row, false, None)
    }
}
fn row_id(id: &TextIdentity, channel: TextChannel) -> R<WireText> {
    Ok(display::text_row_id(
        &id.conversation_id,
        &id.send_id,
        &id.stream_id,
        channel,
    ))
}
type Transcript = TextTranscript<fn(&TextIdentity, TextChannel) -> R<WireText>>;
struct ActiveTranscript {
    profile: ProviderProfile,
    accumulator: Transcript,
    finished: bool,
}
fn text_row(row: TextRow) -> W {
    let mut value = obj([
        ("id", tx(&row.id)),
        (
            "type",
            st(if row.kind == TextRowKind::Reply {
                "reply"
            } else {
                "thinking"
            }),
        ),
        ("content", tx(&row.content)),
        ("streamId", tx(&row.stream_id)),
    ]);
    if let Some(t) = row.token_stream {
        put(
            &mut value,
            "tokenStream",
            obj([("ownerId", tx(&t.owner_id)), ("frame", num(t.frame))]),
        );
    }
    if let Some(l) = row.lifecycle {
        let mut life = obj([
            (
                "status",
                st(if l.status == TextStatus::Running {
                    "running"
                } else {
                    "completed"
                }),
            ),
            ("startedAtMs", num(l.started_at_ms)),
        ]);
        if let Some(t) = l.finished_at_ms {
            put(&mut life, "finishedAtMs", num(t));
        }
        put(&mut value, "lifecycle", life);
    }
    value
}
#[derive(Default)]
struct Cursor {
    epoch: Option<String>,
    sequence: u64,
    last: Option<String>,
}
impl Cursor {
    fn inspect(&self, id: &str) -> R<(String, u64)> {
        let (epoch, sequence) = id
            .split_once('.')
            .filter(|(e, s)| {
                e.len() == 32
                    && e.bytes()
                        .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
                    && decimal(s)
            })
            .ok_or_else(|| stream_fault("Missing or invalid transport event cursor"))?;
        let n = sequence
            .parse::<u64>()
            .ok()
            .filter(|n| *n <= MAX_SAFE)
            .ok_or_else(|| stream_fault("Transport event cursor exceeds safe integer range"))?;
        if self.epoch.as_deref().is_some_and(|e| e != epoch) {
            return Err(stream_fault("Root Session event stream changed epoch"));
        }
        if self.epoch.is_some() && n > self.sequence + 1 {
            return Err(stream_fault(
                "Root Session event stream has a missing frame",
            ));
        }
        Ok((epoch.to_owned(), n))
    }
    fn commit(&mut self, id: String, epoch: String, n: u64) {
        self.epoch = Some(epoch);
        self.sequence = n;
        self.last = Some(id);
    }
    fn establish_baseline(&mut self, epoch: &str, n: u64) {
        // The initial subscription begins at Root's tail, not sequence zero.
        // If its first frame fails, reconnect from the predecessor of that
        // observed frame; None would silently subscribe at the new tail.
        if self.epoch.is_none() && n > 0 {
            self.epoch = Some(epoch.to_owned());
            self.sequence = n - 1;
        }
    }
    fn resume_after(&self) -> Option<String> {
        self.last.clone().or_else(|| self.epoch.as_ref().map(|epoch| format!("{epoch}.{}", self.sequence)))
    }
}
/// Byte-framed SSE decoder. No parsing or cursor advance until a complete
/// blank-line-terminated payload; UTF-8 is validated after line assembly.
#[derive(Default)]
struct SseDecoder {
    tail: Vec<u8>,
    data: Vec<String>,
    bytes: usize,
    id: Option<String>,
}
impl SseDecoder {
    fn line(&mut self, line: &[u8]) -> R<Option<(String, String)>> {
        let line = std::str::from_utf8(line)
            .map_err(|e| HhError::from_std_error("chat_workspace", "presentation_stream", &e))?;
        let line = line.strip_suffix('\r').unwrap_or(line);
        if line.is_empty() {
            if self.data.is_empty() {
                return Ok(None);
            }
            let id = self
                .id
                .take()
                .ok_or_else(|| stream_fault("Native SSE frame has no transport cursor"))?;
            let data = std::mem::take(&mut self.data).join("\n");
            self.bytes = 0;
            return Ok(Some((id, data)));
        }
        if let Some(v) = line.strip_prefix("data:") {
            let v = v.trim_start();
            self.bytes = self.bytes.saturating_add(v.len() + 1);
            if self.bytes > MAX_FRAME {
                return Err(stream_fault("SSE frame exceeds 16 MiB"));
            }
            self.data.push(v.to_owned());
        } else if let Some(v) = line.strip_prefix("id:") {
            if self.id.is_some() {
                return Err(stream_fault("Repeated native SSE cursor"));
            }
            self.id = Some(v.trim_start().to_owned());
        } else if !(line.starts_with(':')
            || line.starts_with("event:")
            || line.starts_with("retry:"))
        {
            return Err(stream_fault("Unexpected SSE stream field"));
        }
        Ok(None)
    }
    // One line at a time, so accepted earlier frames are committed even if a
    // later line in the same network chunk is malformed.
    fn take_line(&mut self, chunk: &mut &[u8]) -> R<Option<Option<(String, String)>>> {
        if chunk.is_empty() {
            return Ok(None);
        }
        let pos = chunk.iter().position(|b| *b == b'\n');
        let n = pos.unwrap_or(chunk.len());
        if self.tail.len().saturating_add(n) > MAX_FRAME {
            return Err(stream_fault("SSE frame exceeds 16 MiB"));
        }
        self.tail.extend_from_slice(&chunk[..n]);
        *chunk = &chunk[n + usize::from(pos.is_some())..];
        if pos.is_none() {
            return Ok(None);
        }
        let line = std::mem::take(&mut self.tail);
        Ok(Some(self.line(&line)?))
    }
}
struct State {
    dispatcher: ToolPresentationDispatcher,
    transcripts: HashMap<SendIdentity, ActiveTranscript>,
    // Only active Sends: retain the previous lifecycle row so successive
    // native receipts update the same stable identity, exactly as history.
    controls: HashMap<SendIdentity, HashMap<WireText, W>>,
    received: HashMap<SendIdentity, u64>,
    finished: IndexSet<SendIdentity>,
    cursor: Cursor,
    started: bool,
    closed: bool,
    failure: Option<WireHhError>,
}
#[derive(Clone, Copy)]
enum Control {
    ToolRequest,
    ExternalToolRequest,
    InputIncluded,
    SendFinished,
    SendAccepted,
    SendError,
}
/// Single owner of the active projection. Native events and terminal
/// projection are serialized in state; Root I/O never holds that state lock.
pub struct PresentationOwner {
    root: Arc<dyn PresentationRoot>,
    hooks: Arc<dyn PresentationHooks>,
    render: Arc<RenderPort>,
    tools: Arc<ToolStatusParser>,
    token: TokenDeltaParser,
    tool_document: W,
    state: Mutex<State>,
    changed: Notify,
    lifecycle: Mutex<Option<JoinHandle<()>>>,
    terminal_lane: Mutex<()>,
    shutdown: CancellationToken,
}
impl PresentationOwner {
    pub fn new(
        root: Arc<dyn PresentationRoot>,
        hooks: Arc<dyn PresentationHooks>,
        tool_document: &W,
        token_document: &W,
    ) -> R<Arc<Self>> {
        let tools = Arc::new(ToolStatusParser::compile(tool_document)?);
        let token = TokenDeltaParser::compile(token_document)?;
        let render = Arc::new(RenderPort::new(hooks.clone()));
        let mut dispatcher = ToolPresentationDispatcher::new(tools.clone(), now);
        dispatcher.set_ui(Box::new(LiveUi(render.clone())));
        let observer = hooks.clone();
        dispatcher.set_error_observer(Box::new(move |e, _| {
            observer.emit("workspace_error", error_value(e))
        }));
        Ok(Arc::new(Self {
            root,
            hooks,
            render,
            tools,
            token,
            tool_document: tool_document.clone(),
            state: Mutex::new(State {
                dispatcher,
                transcripts: HashMap::new(),
                controls: HashMap::new(),
                received: HashMap::new(),
                finished: IndexSet::new(),
                cursor: Cursor::default(),
                started: false,
                closed: false,
                failure: None,
            }),
            changed: Notify::new(),
            lifecycle: Mutex::new(None),
            terminal_lane: Mutex::new(()),
            shutdown: CancellationToken::new(),
        }))
    }
    pub fn payload_types(&self) -> R<Vec<WireText>> {
        display::display_payload_types(&self.tool_document)
    }
    pub async fn last_transport_id(&self) -> Option<String> {
        self.state.lock().await.cursor.last.clone()
    }
    /// Explicit start/restart; never reconnect automatically.
    pub async fn start(self: &Arc<Self>) -> R<bool> {
        self.start_inner(false).await
    }
    /// Reuse a live stream; after an observed failure, make a single new
    /// connection using the last committed cursor. No periodic reconnect.
    pub async fn ensure_started(self: &Arc<Self>) -> R<bool> {
        self.start_inner(true).await
    }
    async fn start_inner(self: &Arc<Self>, reuse_live: bool) -> R<bool> {
        let mut task = self.lifecycle.lock().await;
        let after = {
            let state = self.state.lock().await;
            if reuse_live && state.started && !state.closed && !self.shutdown.is_cancelled() {
                return Ok(false);
            }
            if state.started || state.closed || self.shutdown.is_cancelled() {
                return Err(fault(
                    "presentation_start",
                    "Presentation stream already opened or closed",
                ));
            }
            state.cursor.resume_after()
        };
        if let Some(old) = task.as_mut() {
            let joined = old.await;
            task.take();
            joined
                .map_err(|e| HhError::from_std_error("chat_workspace", "presentation_start", &e))?;
        }
        let stream = tokio::select! {
            _=self.shutdown.cancelled()=>return Err(fault("presentation_start","Presentation stream already opened or closed")),
            r=self.root.events(after,self.shutdown.child_token())=>r?,
        };
        {
            let mut state = self.state.lock().await;
            if state.closed || self.shutdown.is_cancelled() {
                return Err(fault(
                    "presentation_start",
                    "Presentation stream already opened or closed",
                ));
            }
            state.failure = None;
            state.started = true;
        }
        let owner = self.clone();
        *task = Some(tokio::spawn(async move {
            let result = owner.read_stream(stream).await;
            if let Err(e) = result {
                owner.fail_stream(e).await;
            }
        }));
        Ok(true)
    }
    async fn read_stream(&self, mut stream: ByteStream) -> R<()> {
        let mut decoder = SseDecoder::default();
        loop {
            let item = tokio::select! {biased;_=self.shutdown.cancelled()=>return Ok(()),item=stream.next()=>item};
            let chunk = item.ok_or_else(|| stream_fault("Root event stream ended"))??;
            let mut bytes = chunk.as_ref();
            while let Some(frame) = decoder.take_line(&mut bytes)? {
                if self.shutdown.is_cancelled() {
                    return Ok(());
                }
                if let Some((id, data)) = frame {
                    self.accept_transport(id, &data).await?;
                }
            }
        }
    }
    async fn fail_stream(&self, error: WireHhError) {
        {
            let mut state = self.state.lock().await;
            if state.closed || self.shutdown.is_cancelled() || state.failure.is_some() {
                return;
            }
            state.failure = Some(error.clone());
            state.started = false;
        }
        self.changed.notify_waiters();
        // Notification failures are independent diagnostics. Never replace the
        // transport failure stored for barrier callers.
        let notification = self.hooks.on_stream_failure(&error);
        let emission = self.hooks.emit("workspace_error", error_value(&error));
        if let Err(e) = notification {
            let _ = self.hooks.emit("workspace_error", error_value(&e));
        }
        if let Err(e) = emission {
            let mut state = self.state.lock().await;
            if let Some(primary) = state.failure.as_mut() {
                primary.causes.push(e);
            }
        }
    }
    async fn accept_transport(&self, id: String, payload: &str) -> R<()> {
        {
            let mut state = self.state.lock().await;
            if state.closed || self.shutdown.is_cancelled() {
                return Ok(());
            }
            let (epoch, n) = state.cursor.inspect(&id)?;
            if n <= state.cursor.sequence {
                return Ok(());
            }
            state.cursor.establish_baseline(&epoch, n);
            let frame = decode(payload, "presentation_stream")?;
            let control = self.accept(&mut state, &frame)?;
            // Controls have synchronous, nonblocking owner callbacks. Keep
            // their acknowledgement and cursor commit in the same state
            // critical section, before any spawned terminal task can observe
            // partially committed presentation state. A failed delivery must
            // leave both the cursor and SendFinished dedup untouched.
            match control {
                Some(Control::SendFinished) => {
                    let identity = SendIdentity::from_frame(&frame)?;
                    if !state.finished.contains(&identity) {
                        self.hooks.on_send_finished(frame)?;
                        state.controls.remove(&identity);
                        state.finished.insert(identity);
                        if state.finished.len() > 2048 {
                            state.finished.shift_remove_index(0);
                        }
                    }
                }
                Some(Control::ToolRequest) => self.hooks.on_tool_request(frame)?,
                Some(Control::ExternalToolRequest) => self.hooks.on_external_tool_request(frame)?,
                Some(Control::InputIncluded) => self.hooks.on_input_included(frame)?,
                Some(Control::SendAccepted) => self.hooks.on_send_accepted(frame)?,
                Some(Control::SendError) => self.hooks.on_send_error(frame)?,
                None => {},
            }
            state.cursor.commit(id, epoch, n);
        }
        self.changed.notify_waiters();
        Ok(())
    }
    fn emit_text(&self, id: &SendIdentity, rows: Vec<TextRow>, at: Option<u64>) -> R<()> {
        for row in rows {
            self.render
                .render(&id.conversation_id, &id.send_id, text_row(row), true, at)?;
        }
        Ok(())
    }
    fn project_session_control(&self, state: &mut State, id: &SendIdentity, event: &W) -> R<()> {
        let source = string(event, "source");
        let kind = string(event, "type");
        let cancel = source == Some("sessions_v2")
            && matches!(kind, Some("cancel_started" | "cancel_finished" | "cancel_failed"));
        let retry = source == Some("sessions_v2")
            && matches!(kind, Some("request_retry_started" | "request_retry_attempt_failed"
                | "request_retry_finished" | "request_retry_failed" | "request_retry_exhausted"));
        let waiting = source == Some("chat_workspace") && kind == Some("retry_waiting");
        let settled = source == Some("chat_workspace") && kind == Some("retry_display_settled");
        let summary = event.get("data").and_then(|d| string(d,"phase")) == Some("summary")
            && ((source == Some("sessions_v2") && matches!(kind, Some("summary_started" | "summary_finished" | "summary_failed")))
                || (source == Some("provider") && matches!(kind, Some("started" | "summary_snapshot"))));
        let image = source == Some("chat_workspace") && kind == Some("generated_image");
        if !(cancel || retry || waiting || settled || summary || image) { return Ok(()); }
        if (summary || image) && state.finished.contains(id) { return Ok(()); }
        let at = event.get("timestamp_ms").and_then(timestamp)
            .ok_or_else(|| stream_fault("Invalid Session control timestamp"))?;
        let owner = &id.conversation_id;
        let send = &id.send_id;
        let rows = state.controls.entry(id.clone()).or_default();
        let row = if image {
            let row = display::generated_image_row(owner, send, event)?;
            if let Some(row) = &row {
                // The Root descriptor is the only live image authority. Never
                // forward raw provider bytes or arbitrary asset fields to UI.
                if !row.get("images").and_then(W::as_array).is_some_and(|a| a.iter().all(|asset|
                    exact_keys(asset,&["id","mime","size","kind"]) && asset.get("kind").is_none_or(|v| v.as_str()==Some("image")))) {
                    return Err(stream_fault("Generated image asset must be a descriptor"));
                }
                let previous = text(row,"id").and_then(|key| rows.get(key)).and_then(|r| string(r,"status"));
                if matches!(previous,Some("completed" | "failed")) || (previous==Some("generating") && string(row,"status")==Some("running")) {
                    return Ok(());
                }
            }
            row
        } else if summary {
            // Exactly the durable projector: native stream identity, native
            // timestamps, and provider replay suppressed after terminal proof.
            let candidate = display::summary_row(owner, send, event, at, None)?;
            let previous = candidate.as_ref().and_then(|r| text(r,"id")).and_then(|key| rows.get(key));
            if kind == Some("summary_started") && previous.is_some_and(|p|
                p.get("lifecycle").and_then(|l| string(l,"status")).is_some_and(|s| s != "running")) {
                None
            } else { display::summary_row(owner, send, event, at, previous)? }
        } else if cancel {
            let candidate = display::cancel_row(owner, send, event, at, None)?;
            let previous = candidate.as_ref().and_then(|r| text(r,"id")).and_then(|key| rows.get(key));
            // A delayed start cannot reopen a terminal Cancel receipt.
            if kind == Some("cancel_started") && previous.is_some_and(|p|
                p.get("payload").and_then(|p| string(p,"status")).is_some_and(|s| s != "running")) {
                None
            } else { display::cancel_row(owner, send, event, at, previous)? }
        } else if waiting {
            let key = event.get("data").and_then(|d| text(d,"origin_turn_id"))
                .map(|origin| display::retry_row_id(owner, send, origin));
            display::retry_waiting_row(owner, send, event, at, key.as_ref().and_then(|k| rows.get(k)))?
        } else if settled {
            display::retry_settled_row(owner, send, event)?.filter(|r|
                display::retry_accept_settlement(r, text(r,"id").and_then(|key| rows.get(key))))
        } else if let Some(key) = display::retry_event_row_id(owner, send, event)? {
            let previous = rows.get(&key);
            display::retry_attempt_failure_row(owner, send, event, at, previous)?
                .or(display::retry_row(owner, send, event, at, previous)?)
        } else { None };
        if let Some(mut row) = row {
            let key = nonempty(&row, "id").ok_or_else(|| stream_fault("Session control lacks row identity"))?;
            put(&mut row,"sendId",tx(send));
            if rows.get(&key).is_some_and(|p| p.to_json() == row.to_json()) { return Ok(()); }
            self.render.render(owner, send, row.clone(), true, Some(at))?;
            rows.insert(key, row);
        }
        Ok(())
    }
    fn accept(&self, state: &mut State, frame: &W) -> R<Option<Control>> {
        let kind = string(frame, "kind");
        match kind {
            Some("external_tool_request") => {
                SendIdentity::from_frame(frame)?;
                if !exact_keys(frame,&["kind","conversationId","sendId","requestId","turnId","toolIndex","toolCallId","parentToolCallId","childId","toolName","arguments"])
                    || ["requestId","toolCallId","toolName"].iter().any(|k|nonempty(frame,k).is_none())
                    || ["turnId","toolIndex"].iter().any(|k|!string(frame,k).is_some_and(decimal))
                    || frame.get("arguments").and_then(W::as_object).is_none()
                    || frame.get("childId").is_some()!=frame.get("parentToolCallId").is_some()
                    || ["childId","parentToolCallId"].iter().any(|k|frame.get(k).is_some() && nonempty(frame,k).is_none())
                { return Err(stream_fault("Malformed external tool request")); }
                return Ok(Some(Control::ExternalToolRequest));
            }
            Some("input_included") => {
                if nonempty(frame, "inputId").is_none()
                    || !string(frame, "turnId").is_some_and(decimal)
                {
                    return Err(stream_fault("Malformed native input inclusion"));
                }
                SendIdentity::from_frame(frame)?;
                return Ok(Some(Control::InputIncluded));
            }
            Some("tool_request") => {
                if !exact_keys(
                    frame,
                    &[
                        "args",
                        "conversationId",
                        "kind",
                        "operation",
                        "requestId",
                        "sendId",
                    ],
                ) || frame.as_object().map(|o| o.len()) != Some(6)
                    || !string(frame, "requestId").is_some_and(|s| {
                        s.len() == 36
                            && s.bytes()
                                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f' | b'-'))
                    })
                    || !matches!(
                        string(frame, "operation"),
                        Some("executor.tool_dispatch" | "executor.tool_finish")
                    )
                    || !frame
                        .get("args")
                        .and_then(|v| v.get("packet"))
                        .is_some_and(|v| v.as_object().is_some())
                {
                    return Err(stream_fault("Malformed native tool request envelope"));
                }
                let id = SendIdentity::from_frame(frame)?;
                let args = frame.get("args").expect("validated");
                if text(args, "conversationId") != Some(&id.conversation_id)
                    || text(args, "sendId") != Some(&id.send_id)
                {
                    return Err(stream_fault("Native tool request identity mismatch"));
                }
                return Ok(Some(Control::ToolRequest));
            }
            Some("send_accepted") => {
                SendIdentity::from_frame(frame)?;
                let receipt = frame.get("receipt").ok_or_else(|| stream_fault("Missing Native acceptance receipt"))?;
                if !exact_keys(frame, &["kind", "conversationId", "sendId", "commandId", "receipt"])
                    || !string(frame, "commandId").is_some_and(decimal)
                    || string(receipt, "state") != Some("request")
                    || receipt.get("result").and_then(|r| string(r, "state")) != Some("request")
                {
                    return Err(stream_fault("Malformed Native acceptance receipt"));
                }
                return Ok(Some(Control::SendAccepted));
            }
            Some("send_error") => {
                SendIdentity::from_frame(frame)?;
                if nonempty(frame, "occurrenceId").is_none()
                    || frame.get("error").is_none_or(|v| WireHhError::from_http_json(v.clone()).is_err())
                {
                    return Err(stream_fault("Malformed correlated Send error"));
                }
                return Ok(Some(Control::SendError));
            }
            // These are UI lifecycle evidence, not durable Send receipts.
            // In particular, process exit cannot release the executor lease.
            Some("native_process_exited" | "send_aborted" | "send_cancel_requested" | "send_cancel_confirmed" | "send_cancel_failed") => {
                let id = SendIdentity::from_frame(frame)?;
                let kind = string(frame,"kind").expect("matched lifecycle kind");
                let cancel = matches!(kind,"send_cancel_requested"|"send_cancel_confirmed"|"send_cancel_failed");
                if !exact_keys(frame,&["kind","conversationId","sendId","occurrenceId","timestampMs","phase","trigger","operation","activity","activeRequestId","stage","cancelId","requestId","commandId","proof","error","processId","exitCode"])
                    || ["occurrenceId","trigger","operation","activity"].iter().any(|k|nonempty(frame,k).is_none())
                    || !matches!(string(frame,"phase"),Some("pre_native"|"native"|"post_native"))
                    || frame.get("timestampMs").and_then(safe).is_none()
                    || ["cancelId","requestId","activeRequestId"].iter().any(|k|frame.get(k).is_some() && nonempty(frame,k).is_none())
                    || matches!(kind,"send_cancel_confirmed"|"send_cancel_failed") && !matches!(string(frame,"stage"),Some("submission"|"settlement"))
                    || !matches!(kind,"send_cancel_confirmed"|"send_cancel_failed") && frame.get("stage").is_some()
                    || frame.get("commandId").is_some_and(|v|!v.as_str().is_some_and(decimal))
                    || cancel && nonempty(frame,"cancelId").is_none()
                    || kind=="send_cancel_confirmed" && !matches!(string(frame,"proof"),Some("native_cancel_receipt"|"no_native_session"))
                    || kind!="send_cancel_confirmed" && frame.get("proof").is_some()
                    || matches!(kind,"send_aborted"|"send_cancel_failed"|"native_process_exited") && frame.get("error").is_none()
                    || frame.get("error").is_some_and(|v| WireHhError::from_http_json(v.clone()).is_err())
                    || kind=="native_process_exited" && (frame.get("processId").and_then(safe).is_none_or(|n|n==0) || !frame.get("exitCode").is_some_and(|v| matches!(v,W::Null) || v.as_number().is_some()))
                {
                    return Err(stream_fault("Malformed correlated Session lifecycle envelope"));
                }
                if self.hooks.owns_send(&id) {
                    self.hooks.emit("send_lifecycle", frame.clone())?;
                }
                return Ok(None);
            }
            Some("send_finished") => {
                if !exact_keys(
                    frame,
                    &[
                        "kind",
                        "conversationId",
                        "sendId",
                        "status",
                        "error",
                        "throughPosition",
                        "retractUserMessage",
                        "errorOccurrenceId",
                    ],
                ) || !matches!(string(frame, "status"), Some("completed" | "failed"))
                    || frame
                        .get("error")
                        .is_some_and(|v| WireHhError::from_http_json(v.clone()).is_err())
                    || frame
                        .get("throughPosition")
                        .is_some_and(|v| !v.as_str().is_some_and(decimal))
                    || frame.get("retractUserMessage").is_some_and(|v| v.as_bool() != Some(true) || string(frame, "status") != Some("failed"))
                    || frame.get("errorOccurrenceId").is_some_and(|v| v.as_str().is_none_or(str::is_empty))
                {
                    return Err(stream_fault("Malformed Send completion envelope"));
                }
                let id = SendIdentity::from_frame(frame)?;
                if self.hooks.owns_send(&id) {
                    self.hooks.emit("send_lifecycle", frame.clone())?;
                }
                return Ok(Some(Control::SendFinished));
            }
            Some("native_eof") => {
                let bounds = frame
                    .get("sendStartedAtMs")
                    .and_then(safe)
                    .zip(frame.get("sessionEndedAtMs").and_then(safe));
                let Some((start, end)) = bounds.filter(|(a, b)| a <= b) else {
                    return Err(stream_fault(
                        "Malformed native Session EOF duration envelope",
                    ));
                };
                let first = match frame.get("firstAiRowAtMs") {
                    None => start,
                    Some(v) => safe(v)
                        .filter(|v| *v >= start && *v <= end)
                        .ok_or_else(|| {
                            stream_fault("Malformed native Session EOF duration envelope")
                        })?,
                };
                if !exact_keys(
                    frame,
                    &[
                        "kind",
                        "conversationId",
                        "sendId",
                        "sendStartedAtMs",
                        "sessionEndedAtMs",
                        "firstAiRowAtMs",
                    ],
                ) {
                    return Err(stream_fault(
                        "Malformed native Session EOF duration envelope",
                    ));
                }
                let id = SendIdentity::from_frame(frame)?;
                if !self.hooks.owns_send(&id) {
                    return Ok(None);
                }
                self.hooks.emit("send_lifecycle", frame.clone())?;
                let transcript = state
                    .transcripts
                    .get_mut(&id)
                    .ok_or_else(|| stream_fault("Native EOF lacks its active Chat transcript"))?;
                if !transcript.finished {
                    self.emit_text(&id, transcript.accumulator.finish(end as f64)?, Some(end))?;
                    transcript.finished = true;
                }
                let row = obj([
                    (
                        "id",
                        tx(&display::duration_id(&id.conversation_id, &id.send_id)),
                    ),
                    ("type", st("session_duration")),
                    ("sendId", tx(&id.send_id)),
                    ("sendStartedAtMs", num(start)),
                    ("sessionEndedAtMs", num(end)),
                    ("firstAiRowAtMs", num(first)),
                ]);
                self.render
                    .render(&id.conversation_id, &id.send_id, row, true, None)?;
                return Ok(None);
            }
            _ => {}
        }
        let event = frame
            .get("event")
            .filter(|v| v.as_object().is_some())
            .ok_or_else(|| stream_fault("Malformed Session event envelope"))?;
        let id = SendIdentity::from_frame(frame)?;
        if !self.hooks.owns_send(&id) {
            return Ok(None);
        }
        if ["kind", "source", "type"]
            .iter()
            .any(|k| text(event, k).is_none())
            || event.get("references").and_then(W::as_array).is_none()
            || !event
                .get("timestamp_ms")
                .is_some_and(|v| v.as_text().is_some() || v.as_number().is_some())
        {
            return Err(stream_fault("Malformed original EventPort event"));
        }
        // Forward lifecycle evidence before presentation projection. Keep
        // provider/token/terminal byte streams on their existing data paths.
        let event_source = string(event, "source");
        let event_type = string(event, "type");
        if event_source == Some("session_runtime")
            || (event_source == Some("sessions_v2") && !matches!(event_type, Some("request_payload" | "terminal_output_delta")))
            || (event_source == Some("provider") && matches!(event_type, Some("started" | "finished" | "failed" | "http_error"))) {
            self.hooks.emit("send_lifecycle", frame.clone())?;
        }
        // File-change evidence is independent of transcript/usage decoding.
        self.hooks.observe_file_changes(&id, event)?;
        state.dispatcher.push(
            &id.conversation_id,
            &id.send_id,
            std::slice::from_ref(event),
        )?;
        self.project_session_control(state, &id, event)?;
        if let Some(usage) = context_usage_from_event(event)? {
            self.hooks.emit("context_usage", obj([
                ("conversationId", tx(&id.conversation_id)),
                ("usage", usage),
            ]))?;
        }
        let data = event.get("data");
        if string(event, "source") == Some("host_desktop")
            && string(event, "type") == Some("user_message")
        {
            if let Some(d) = data.filter(|d| {
                text(d, "content").is_some()
                    && d.get("user_message_failed").and_then(W::as_bool) != Some(true)
                    && nonempty(d, "input_id").is_some()
            }) {
                let time = event.get("timestamp_ms").and_then(timestamp);
                let at = d
                    .get("send_started_at_ms")
                    .and_then(safe)
                    .filter(|s| time.is_some_and(|t| *s <= t))
                    .or(time)
                    .ok_or_else(|| stream_fault("Invalid native user message timestamp"))?;
                let input = identity(d, "input_id")?;
                let mut row = obj([
                    ("id", tx(&input)),
                    ("type", st("user")),
                    ("inputId", tx(&input)),
                    ("content", tx(text(d, "content").expect("validated"))),
                    ("timestampMs", num(at)),
                ]);
                if input != id.send_id {
                    put(&mut row, "sendId", tx(&id.send_id));
                }
                if let Some(images) = d.get("images").filter(|v| v.as_array().is_some()) {
                    put(&mut row, "images", images.clone());
                }
                self.render
                    .render(&id.conversation_id, &id.send_id, row, true, None)?;
            }
        }
        if let Some(t) = state.transcripts.get_mut(&id) {
            if string(event, "source") == Some("provider") {
                if let Some(d) = data.filter(|d| string(d, "phase") == Some("request")) {
                    let stream = display::reference(event, "stream_id")
                        .filter(|s| !s.utf16().is_empty())
                        .ok_or_else(|| stream_fault("Provider text event lacks stream_id"))?;
                    let text_id = TextIdentity::new(
                        id.conversation_id.clone(),
                        id.send_id.clone(),
                        stream.clone(),
                    );
                    let event_time = event.get("timestamp_ms").and_then(timestamp);
                    let at = || {
                        event_time.ok_or_else(|| stream_fault("Invalid provider event timestamp"))
                    };
                    let mut rows = Vec::new();
                    match string(event, "type") {
                        Some("data") => {
                            if let Some(raw) =
                                text(d, "raw").filter(|t| t.as_str() != Some("[DONE]"))
                            {
                                let seq =
                                    d.get("delta_sequence").and_then(safe).ok_or_else(|| {
                                        stream_fault(
                                            "Provider fragment has no valid delta_sequence",
                                        )
                                    })?;
                                if t.accumulator
                                    .last_sequence(&text_id)?
                                    .is_none_or(|last| seq > last)
                                {
                                    let payload = decode_wire(raw, "presentation_stream")?;
                                    let fragments = self
                                        .token
                                        .parse(
                                            t.profile.vendor.clone(),
                                            t.profile.endpoint.clone(),
                                            &payload,
                                        )?
                                        .into_iter()
                                        .map(|f| {
                                            TextFragment::new(
                                                if f.channel == TokenChannel::Content {
                                                    TextChannel::Content
                                                } else {
                                                    TextChannel::Reasoning
                                                },
                                                f.text,
                                            )
                                        })
                                        .collect::<Vec<_>>();
                                    rows = t.accumulator.delta(
                                        &text_id,
                                        at()? as f64,
                                        seq as f64,
                                        &fragments,
                                    )?;
                                }
                            }
                        }
                        Some("content_snapshot") => {
                            if let Some(content) = text(d, "content") {
                                rows.push(t.accumulator.snapshot(
                                    &text_id,
                                    at()? as f64,
                                    TextChannel::Content,
                                    content.clone(),
                                )?);
                            }
                        }
                        Some("reasoning_snapshot") => {
                            if let Some(content) = text(d, "reasoning") {
                                rows.push(t.accumulator.snapshot(
                                    &text_id,
                                    at()? as f64,
                                    TextChannel::Reasoning,
                                    content.clone(),
                                )?);
                            }
                        }
                        _ => {}
                    }
                    self.emit_text(&id, rows, event_time)?;
                }
            }
        }
        // Baseline MCP diagnostics are conversation-scoped notices, not
        // synthetic Send errors and not a failure of the Native stream.
        if string(event,"source") == Some("sessions_v2") && string(event,"type") == Some("mcp_error") {
            if let Some(error) = event.get("data").and_then(|d| d.get("error"))
                .and_then(|e| WireHhError::from_http_json(e.clone()).ok()) {
                self.hooks.emit("error",obj([
                    ("type",st("error")), ("conversationId",tx(&id.conversation_id)),
                    ("noticeId",st(&uuid::Uuid::new_v4().to_string())), ("error",error_value(&error)),
                ]))?;
            }
        }
        let n = state.received.entry(id).or_default();
        *n = n
            .checked_add(1)
            .filter(|n| *n <= MAX_SAFE)
            .ok_or_else(|| stream_fault("Send event count exceeds safe integer range"))?;
        Ok(None)
    }
    pub async fn begin(&self, id: &SendIdentity, profile: &ProviderProfile) -> R<bool> {
        id.validate()?;
        let mut state = self.state.lock().await;
        if let Some(e) = &state.failure {
            return Err(e.clone());
        }
        if !state.started || state.closed || self.shutdown.is_cancelled() {
            return Err(fault(
                "presentation_begin",
                "Session event stream is unavailable",
            ));
        }
        self.token
            .parse(profile.vendor.clone(), profile.endpoint.clone(), &obj([]))?;
        if state.transcripts.contains_key(id) {
            return Err(fault(
                "presentation_begin",
                "Send transcript was already opened",
            ));
        }
        state.transcripts.insert(
            id.clone(),
            ActiveTranscript {
                profile: profile.clone(),
                accumulator: TextTranscript::new(
                    row_id as fn(&TextIdentity, TextChannel) -> R<WireText>,
                ),
                finished: false,
            },
        );
        Ok(true)
    }
    fn barrier_error(
        op: &str,
        message: &str,
        id: &SendIdentity,
        through: u64,
        received: u64,
    ) -> WireHhError {
        let mut e = fault(op, message);
        e.data.push(obj([
            ("conversationId", tx(&id.conversation_id)),
            ("sendId", tx(&id.send_id)),
            ("through", num(through)),
            ("received", num(received)),
        ]));
        e
    }
    async fn barrier(&self, id: &SendIdentity, through: Option<u64>, op: &str) -> R<()> {
        id.validate()?;
        if through.is_some_and(|n| n > MAX_SAFE) {
            return Err(fault(op, "Expected a nonnegative Send event count"));
        }
        let through = {
            let state = self.state.lock().await;
            if let Some(e) = &state.failure {
                return Err(e.clone());
            }
            if !state.started || state.closed || self.shutdown.is_cancelled() {
                return Err(fault(op, "Session event subscription is unavailable"));
            }
            through.unwrap_or_else(|| *state.received.get(id).unwrap_or(&0))
        };
        let deadline = Instant::now() + BARRIER;
        loop {
            let notified = self.changed.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let state = self.state.lock().await;
                let received = *state.received.get(id).unwrap_or(&0);
                if let Some(e) = &state.failure {
                    return Err(e.clone());
                }
                if state.closed || self.shutdown.is_cancelled() {
                    return Err(Self::barrier_error(
                        op,
                        "Session event subscription closed before ordered events arrived",
                        id,
                        through,
                        received,
                    ));
                }
                if received >= through {
                    return Ok(());
                }
            }
            if timeout_at(deadline, notified).await.is_err() {
                let state = self.state.lock().await;
                let received = *state.received.get(id).unwrap_or(&0);
                if let Some(e) = &state.failure {
                    return Err(e.clone());
                }
                if state.closed || self.shutdown.is_cancelled() {
                    return Err(Self::barrier_error(
                        op,
                        "Session event subscription closed before ordered events arrived",
                        id,
                        through,
                        received,
                    ));
                }
                if received >= through {
                    return Ok(());
                }
                return Err(Self::barrier_error(
                    op,
                    "Timed out waiting for ordered Session events",
                    id,
                    through,
                    received,
                ));
            }
        }
    }
    pub async fn checkpoint(&self, id: &SendIdentity, through: Option<u64>) -> R<bool> {
        self.barrier(id, through, "presentation_checkpoint").await?;
        Ok(true)
    }
    pub async fn finish(&self, id: &SendIdentity, through: Option<u64>) -> R<Vec<W>> {
        self.barrier(id, through, "presentation_finish").await?;
        let mut state = self.state.lock().await;
        let t = state
            .transcripts
            .get_mut(id)
            .ok_or_else(|| fault("presentation_finish", "Send transcript was never opened"))?;
        if !t.finished {
            self.emit_text(id, t.accumulator.finish(now() as f64)?, None)?;
            t.finished = true;
        }
        Ok(t.accumulator.rows().into_iter().map(text_row).collect())
    }
    pub async fn file_changes_finish(
        &self,
        id: &SendIdentity,
        through: Option<u64>,
    ) -> R<Option<W>> {
        self.barrier(id, through, "file_changes_finish").await?;
        self.hooks.finish_file_changes(id.clone()).await
    }
    pub async fn mark_failed_user_message(
        &self,
        id: &SendIdentity,
        input_id: &WireText,
        through: u64,
    ) -> R<bool> {
        valid_identity(input_id, "inputId")?;
        self.barrier(id, Some(through), "presentation_mark_failed_user_message")
            .await?;
        self.state.lock().await.dispatcher.mark_failed_user_message(
            &id.conversation_id,
            &id.send_id,
            input_id,
        )
    }
    pub async fn native_commands(&self, id: &SendIdentity) -> R<Vec<NativeCommand>> {
        id.validate()?;
        Ok(self
            .state
            .lock()
            .await
            .dispatcher
            .native_commands(&id.conversation_id, &id.send_id))
    }
    pub async fn owns_active_terminal_run(
        &self,
        id: &SendIdentity,
        call: &WireText,
        terminal: &WireText,
    ) -> R<bool> {
        id.validate()?;
        valid_identity(call, "toolCallId")?;
        valid_identity(terminal, "terminalId")?;
        Ok(self.state.lock().await.dispatcher.owns_active_terminal_run(
            &id.conversation_id,
            &id.send_id,
            call,
            terminal,
        ))
    }
    /// Run a synchronous admission fence while the active presentation
    /// identity is still owned by this dispatcher. Never await external I/O
    /// from the callback.
    pub(crate) async fn with_active_terminal_run<T>(
        &self,
        id: &SendIdentity,
        call: &WireText,
        terminal: &WireText,
        admit: impl FnOnce() -> R<T>,
    ) -> R<Option<T>> {
        id.validate()?;
        valid_identity(call, "toolCallId")?;
        valid_identity(terminal, "terminalId")?;
        let state = self.state.lock().await;
        if !state.dispatcher.owns_active_terminal_run(
            &id.conversation_id,
            &id.send_id,
            call,
            terminal,
        ) {
            return Ok(None);
        }
        admit().map(Some)
    }
    pub async fn restore(&self, owner: &WireText, history: &ToolHistory) -> R<Vec<W>> {
        valid_identity(owner, "conversationId")?;
        let mut state = self.state.lock().await;
        let rows = state.dispatcher.restore(owner, history)?;
        for row in &rows {
            if let Some(id) = text(row, "id") {
                if !self.render.contains(owner, id) {
                    let send = text(row, "sendId").cloned().unwrap_or_else(|| "".into());
                    self.render.render(owner, &send, row.clone(), true, None)?;
                }
            }
        }
        Ok(rows)
    }
    /// Real Root receipt for every ordered frame. No physical inbox ACK is
    /// synthesized here: the inbox owner ACKs only after this returns success.
    pub async fn terminal(&self, owner: &WireText, batch: &TerminalBatch) -> R<bool> {
        valid_identity(owner, "conversationId")?;
        let _lane = self.terminal_lane.lock().await;
        {
            let mut state = self.state.lock().await;
            if state.closed || self.shutdown.is_cancelled() {
                return Err(fault("presentation_terminal", "Presentation is closed"));
            }
            state.dispatcher.terminal(owner, batch)?;
        }
        for (i, frame) in batch.frames.iter().enumerate() {
            let cursor = batch
                .after
                .checked_add(i as u64 + 1)
                .ok_or_else(|| fault("presentation_terminal", "Terminal cursor overflow"))?;
            let mut packet = obj([
                ("conversationId", tx(owner)),
                (
                    "frame",
                    obj([
                        ("stream_id", tx(&batch.stream_id)),
                        ("cursor", num(cursor)),
                        ("terminal_id", tx(&frame.native.terminal_id)),
                        ("command_id", num(1)),
                        ("bytes_base64", st(&frame.bytes_base64)),
                        (
                            "completed",
                            W::Bool(frame.kind == TerminalFrameKind::Completed),
                        ),
                    ]),
                ),
            ]);
            if let (Some(start), Some(end)) = (frame.started_at_ms, frame.finished_at_ms) {
                let mut value = packet.get("frame").expect("terminal frame").clone();
                put(&mut value, "started_at_ms", num(start));
                put(&mut value, "finished_at_ms", num(end));
                put(&mut packet, "frame", value);
            }
            let receipt = self
                .root
                .terminal_output(packet, self.shutdown.child_token())
                .await?;
            if receipt.get("duplicate").and_then(W::as_bool).is_none() {
                return Err(fault(
                    "presentation_terminal",
                    "Invalid Root terminal persistence receipt",
                ));
            }
        }
        Ok(true)
    }
    pub async fn display_delta(&self, input: &W) -> R<W> {
        let owner = identity(input, "conversationId")?;
        let (Some(events), Some(terminals)) = (
            input.get("events").and_then(W::as_array),
            input.get("terminals").and_then(W::as_array),
        ) else {
            return Err(fault(
                "presentation_display_delta",
                "Invalid display delta envelope",
            ));
        };
        if input.get("initial").is_some_and(|v| v.as_bool().is_none()) {
            return Err(fault(
                "presentation_display_delta",
                "Invalid display delta envelope",
            ));
        }
        let access = Arc::new(RootDisplayAccess {
            owner: owner.clone(),
            root: self.root.clone(),
            cancel: self.shutdown.child_token(),
        });
        let mut builder = DisplayProjection::new(owner, self.tools.clone(), access, now);
        for event in events {
            if !display::is_display_event(event)
                || nonempty(event, "source").is_none()
                || nonempty(event, "type").is_none()
                || !event
                    .get("references")
                    .and_then(W::as_array)
                    .is_some_and(|r| {
                        r.iter()
                            .all(|r| text(r, "type").is_some() && text(r, "value").is_some())
                    })
            {
                return Err(fault(
                    "presentation_display_delta",
                    "Invalid incremental event",
                ));
            }
            builder.event(event).await?;
        }
        for raw in terminals {
            let terminal = nonempty(raw, "terminal_id").filter(|s| !s.utf16().contains(&0));
            let command = raw.get("command_id").and_then(safe).filter(|n| *n > 0);
            let revision = nonempty(raw, "revision");
            let (Some(terminal_id), Some(command_id), Some(revision)) =
                (terminal, command, revision)
            else {
                return Err(fault(
                    "presentation_display_delta",
                    "Invalid terminal cache mutation",
                ));
            };
            builder
                .terminal(&DisplayTerminalChange {
                    terminal_id,
                    command_id,
                    revision,
                })
                .await?;
        }
        Ok(builder.changes())
    }
    /// Close wakes barriers immediately, cancels the reader and joins it,
    /// drains the terminal lane, and then releases local projection state.
    pub async fn close(&self) -> R<()> {
        self.shutdown.cancel();
        self.changed.notify_waiters();
        {
            let mut state = self.state.lock().await;
            state.closed = true;
            state.started = false;
        }
        self.changed.notify_waiters();
        let mut task = self.lifecycle.lock().await;
        let joined = if let Some(reader) = task.as_mut() {
            let joined = reader.await;
            task.take();
            joined.map_err(|e| {
                WireHhError::from(HhError::from_std_error(
                    "chat_workspace",
                    "presentation_close",
                    &e,
                ))
            })
        } else {
            Ok(())
        };
        let _lane = self.terminal_lane.lock().await;
        let mut state = self.state.lock().await;
        state.dispatcher.dispose();
        state.transcripts.clear();
        state.controls.clear();
        state.received.clear();
        state.finished.clear();
        self.render.clear();
        joined
    }
}
struct RootDisplayAccess {
    owner: WireText,
    root: Arc<dyn PresentationRoot>,
    cancel: CancellationToken,
}
impl DisplayAccess for RootDisplayAccess {
    fn tool(&self, _: ToolIdentity) -> BoxFuture<'_, R<Option<W>>> {
        Box::pin(async { Ok(None) })
    }
    fn row(&self, _: WireText) -> BoxFuture<'_, R<Option<W>>> {
        Box::pin(async { Ok(None) })
    }
    fn terminal(&self, id: WireText, command: u64) -> BoxFuture<'_, R<W>> {
        Box::pin(async move {
            let result = self
                .root
                .terminal_history(
                    obj([
                        ("conversationId", tx(&self.owner)),
                        ("terminal_id", tx(&id)),
                        ("command_id", num(command)),
                    ]),
                    self.cancel.child_token(),
                )
                .await?;
            let (Some(ansi), Some(completed)) = (
                text(&result, "ansiBase64"),
                result.get("completed").and_then(W::as_bool),
            ) else {
                return Err(HhError::new(
                    "desktop",
                    "history",
                    "protocol_error",
                    "Database returned invalid terminal history",
                )
                .into());
            };
            let mut history = obj([
                ("ansiBase64", tx(ansi)),
                ("completed", W::Bool(completed)),
            ]);
            match (result.get("startedAtMs"), result.get("finishedAtMs")) {
                (None, None) => {},
                (Some(start), Some(end)) if completed => {
                    let pair = safe(start).zip(safe(end)).filter(|(s,e)| s <= e);
                    let Some((start,end)) = pair else { return Err(fault("history", "Invalid terminal completion clock")); };
                    put(&mut history, "startedAtMs", num(start));
                    put(&mut history, "finishedAtMs", num(end));
                },
                _ => return Err(fault("history", "Invalid terminal completion clock")),
            }
            Ok(history)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use futures_util::stream;
    fn wire(s: &str) -> W {
        W::parse_js(s).unwrap()
    }
    const EPOCH: &str = "0123456789abcdef0123456789abcdef";
    struct FixtureRoot {
        receiver: SyncMutex<Option<tokio::sync::mpsc::UnboundedReceiver<R<Bytes>>>>,
        receipts: SyncMutex<Vec<W>>,
        cursors: SyncMutex<Vec<Option<String>>>,
    }
    impl PresentationRoot for FixtureRoot {
        fn events(&self, after: Option<String>, _: CancellationToken) -> BoxFuture<'_, R<ByteStream>> {
            Box::pin(async move {
                self.cursors.lock().unwrap().push(after);
                let rx = self
                    .receiver
                    .lock()
                    .unwrap()
                    .take()
                    .ok_or_else(|| stream_fault("no fixture stream"))?;
                Ok(Box::pin(stream::unfold(rx, |mut rx| async move {
                    rx.recv().await.map(|v| (v, rx))
                })) as ByteStream)
            })
        }
        fn terminal_history(&self, _: W, _: CancellationToken) -> BoxFuture<'_, R<W>> {
            Box::pin(async { Ok(obj([("ansiBase64", st("")), ("completed", W::Bool(false))])) })
        }
        fn terminal_output(&self, input: W, _: CancellationToken) -> BoxFuture<'_, R<W>> {
            Box::pin(async move {
                self.receipts.lock().unwrap().push(input);
                Ok(obj([("duplicate", W::Bool(false))]))
            })
        }
    }
    #[derive(Default)]
    struct Hooks {
        emitted: SyncMutex<Vec<(String, W)>>,
        controls: SyncMutex<Vec<W>>,
        fail_once: SyncMutex<Option<String>>,
        attempts: SyncMutex<Vec<String>>,
        changed: Notify,
    }
    impl Hooks {
        fn deliver(&self, frame: W) -> R<()> {
            let kind = string(&frame, "kind").unwrap().to_owned();
            self.attempts.lock().unwrap().push(kind.clone());
            let mut fail = self.fail_once.lock().unwrap();
            if fail.as_ref() == Some(&kind) {
                fail.take();
                return Err(stream_fault("injected owner delivery failure"));
            }
            self.controls.lock().unwrap().push(frame);
            self.changed.notify_one();
            Ok(())
        }
    }
    impl PresentationHooks for Hooks {
        fn emit(&self, event: &str, payload: W) -> R<()> {
            self.emitted.lock().unwrap().push((event.into(), payload));
            self.changed.notify_one();
            Ok(())
        }
        fn on_send_finished(&self, frame: W) -> R<()> {
            self.deliver(frame)
        }
        fn on_input_included(&self, frame: W) -> R<()> { self.deliver(frame) }
    }
    fn fixture() -> (
        Arc<PresentationOwner>,
        Arc<Hooks>,
        tokio::sync::mpsc::UnboundedSender<R<Bytes>>,
    ) {
        let (owner, hooks, _, tx) = reattach_fixture();
        (owner, hooks, tx)
    }
    fn reattach_fixture() -> (
        Arc<PresentationOwner>, Arc<Hooks>, Arc<FixtureRoot>,
        tokio::sync::mpsc::UnboundedSender<R<Bytes>>,
    ) {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let hooks = Arc::new(Hooks::default());
        let root = Arc::new(FixtureRoot {
            receiver: SyncMutex::new(Some(rx)),
            receipts: SyncMutex::new(vec![]),
            cursors: SyncMutex::new(vec![]),
        });
        let owner = PresentationOwner::new(
            root.clone(),
            hooks.clone(),
            &wire(include_str!("../../assets/tool_status.json")),
            &wire(include_str!("../../assets/token.json")),
        )
        .unwrap();
        (owner, hooks, root, tx)
    }
    fn frame(n: u64, payload: &str) -> Bytes {
        Bytes::from(format!("id: {EPOCH}.{n}\ndata: {payload}\n\n"))
    }
    async fn await_delivery_failure(owner: &PresentationOwner, hooks: &Hooks) {
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let wake = hooks.changed.notified();
                if let Some(error) = &owner.state.lock().await.failure {
                    assert_eq!(error.message.as_str(), Some("injected owner delivery failure"));
                    break;
                }
                wake.await;
            }
        }).await.unwrap();
    }
    async fn await_cursor(owner: &PresentationOwner, sequence: u64) {
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let wake = owner.changed.notified();
                tokio::pin!(wake);
                wake.as_mut().enable();
                if owner.last_transport_id().await == Some(format!("{EPOCH}.{sequence}")) { break; }
                wake.await;
            }
        }).await.unwrap();
    }
    #[tokio::test]
    async fn failed_first_terminal_callback_reattaches_from_observed_predecessor() {
        let (owner, hooks, root, tx) = reattach_fixture();
        let finished = r#"{"kind":"send_finished","conversationId":"conv","sendId":"send","status":"completed","throughPosition":"42"}"#;
        *hooks.fail_once.lock().unwrap() = Some("send_finished".into());
        owner.start().await.unwrap();
        tx.send(Ok(frame(7, finished))).unwrap();
        await_delivery_failure(&owner, &hooks).await;
        assert!(owner.last_transport_id().await.is_none());
        assert!(owner.state.lock().await.finished.is_empty());
        assert!(hooks.controls.lock().unwrap().is_empty());
        let (tx2, rx2) = tokio::sync::mpsc::unbounded_channel();
        *root.receiver.lock().unwrap() = Some(rx2);
        assert!(owner.ensure_started().await.unwrap());
        assert_eq!(*root.cursors.lock().unwrap(), vec![None, Some(format!("{EPOCH}.6"))]);
        tx2.send(Ok(frame(7, finished))).unwrap();
        tx2.send(Ok(frame(7, finished))).unwrap(); // exact transport replay
        tx2.send(Ok(frame(8, finished))).unwrap(); // duplicate terminal receipt, new cursor
        await_cursor(&owner, 8).await;
        assert_eq!(*hooks.attempts.lock().unwrap(), vec!["send_finished", "send_finished"]);
        assert_eq!(hooks.controls.lock().unwrap().len(), 1);
        assert_eq!(owner.state.lock().await.finished.len(), 1);
        owner.close().await.unwrap();
    }
    #[tokio::test]
    async fn reattach_replays_only_failed_control_after_last_committed_cursor() {
        let (owner, hooks, root, tx) = reattach_fixture();
        let input1 = r#"{"kind":"input_included","conversationId":"conv","sendId":"send","inputId":"i1","turnId":"1"}"#;
        let input2 = r#"{"kind":"input_included","conversationId":"conv","sendId":"send","inputId":"i2","turnId":"2"}"#;
        owner.start().await.unwrap();
        tx.send(Ok(frame(10, input1))).unwrap();
        await_cursor(&owner, 10).await;
        *hooks.fail_once.lock().unwrap() = Some("input_included".into());
        tx.send(Ok(frame(11, input2))).unwrap();
        await_delivery_failure(&owner, &hooks).await;
        assert_eq!(owner.last_transport_id().await, Some(format!("{EPOCH}.10")));
        let (tx2, rx2) = tokio::sync::mpsc::unbounded_channel();
        *root.receiver.lock().unwrap() = Some(rx2);
        owner.start().await.unwrap();
        assert_eq!(*root.cursors.lock().unwrap(), vec![None, Some(format!("{EPOCH}.10"))]);
        tx2.send(Ok(frame(10, input1))).unwrap();
        tx2.send(Ok(frame(11, input2))).unwrap();
        await_cursor(&owner, 11).await;
        let controls = hooks.controls.lock().unwrap();
        assert_eq!(controls.as_slice(), &[wire(input1), wire(input2)]);
        drop(controls);
        assert_eq!(hooks.attempts.lock().unwrap().len(), 3);
        owner.close().await.unwrap();
    }
    #[tokio::test]
    async fn concurrent_start_reuses_authoritative_stream_and_close_is_absorbing() {
        let (owner, _, _tx) = fixture();
        let (a, b) = tokio::join!(owner.ensure_started(), owner.ensure_started());
        assert_ne!(a.unwrap(), b.unwrap());
        assert!(owner.start().await.is_err());
        owner.close().await.unwrap();
        assert!(owner.ensure_started().await.is_err());
    }
    #[test]
    fn cursor_and_split_sse() {
        let mut cursor = Cursor::default();
        let (e, n) = cursor.inspect(&format!("{EPOCH}.7")).unwrap();
        cursor.commit(format!("{EPOCH}.7"), e, n);
        assert!(cursor.inspect(&format!("{EPOCH}.9")).is_err());
        assert!(cursor.inspect(&format!("{EPOCH}.6")).is_ok());
        let mut decoder = SseDecoder::default();
        let mut one = b"id: abc\r\ndata: \"\xc3".as_slice();
        assert!(decoder.take_line(&mut one).unwrap().unwrap().is_none());
        assert!(decoder.take_line(&mut one).unwrap().is_none());
        let mut two = b"\xa9\"\r\n\r\n".as_slice();
        assert!(decoder.take_line(&mut two).unwrap().unwrap().is_none());
        assert_eq!(
            decoder.take_line(&mut two).unwrap().unwrap().unwrap(),
            ("abc".into(), "\"é\"".into())
        );
    }
    #[tokio::test]
    async fn context_usage_is_projected_live_from_both_native_event_forms() {
        let (owner, hooks, tx) = fixture();
        owner.start().await.unwrap();
        let id = SendIdentity::new("conv", "send").unwrap();
        owner.begin(&id, &ProviderProfile {
            vendor: "openai".into(), endpoint: "chat_completions".into(),
        }).await.unwrap();
        for (i, (source, kind, data, expected)) in [
            ("session_runtime", "command_finished", serde_json::json!({
                "command":"declare_request","result":{"context_usage":{"$hh_type":"bigint","value":"49029"},"context_limit":"64000"}
            }), 49029),
            ("sessions_v2", "context_usage", serde_json::json!({"used":53000,"limit":64000}), 53000),
            ("sessions_v2", "context_usage", serde_json::json!({"used":"0","limit":64000}), 0),
        ].into_iter().enumerate() {
            let seq = (i+1) as u64;
            let envelope = serde_json::json!({"conversationId":"conv","sendId":"send","event":{
                "kind":"event","source":source,"type":kind,"sequence":seq,"timestamp_ms":seq*10,
                "level":2,"references":[{"type":"desktop_run_id","value":"send"}],"data":data
            }});
            tx.send(Ok(frame(seq, &envelope.to_string()))).unwrap();
            owner.checkpoint(&id, Some(seq)).await.unwrap();
            let events = hooks.emitted.lock().unwrap();
            let usage: Vec<_> = events.iter().filter(|(name,_)| name == "context_usage").collect();
            assert_eq!(usage.len(), i+1);
            assert_eq!(usage.last().unwrap().1.to_json(), wire(&serde_json::json!({
                "conversationId":"conv","usage":{"used":expected,"limit":64000}
            }).to_string()).to_json());
        }
        owner.close().await.unwrap();
    }
    #[test]
    fn context_usage_validation_matches_original_safe_integer_contract() {
        for invalid in ["-1", "0.5", "9007199254740992", "\"-1\"", "\"1e3\"", "null",
            r#"{"$hh_type":"bigint","value":"9007199254740992"}"#] {
            let event = wire(&format!(r#"{{"source":"sessions_v2","type":"context_usage","data":{{"used":{invalid},"limit":100}}}}"#));
            assert!(context_usage_from_event(&event).is_err(), "{invalid}");
        }
        assert!(context_usage_from_event(&wire(r#"{"source":"session_runtime","type":"command_finished","data":{"command":"close","result":{"context_usage":12}}}"#)).unwrap().is_none());
    }
    #[tokio::test]
    async fn session_controls_are_live_stable_rows_before_history_or_send_finished() {
        let (owner, hooks, tx) = fixture();
        owner.start().await.unwrap();
        let id = SendIdentity::new("conv", "send").unwrap();
        owner.begin(&id, &ProviderProfile {
            vendor: "openai".into(), endpoint: "chat_completions".into(),
        }).await.unwrap();
        let events = [
            ("chat_workspace", "retry_waiting", serde_json::json!({"upcoming_attempt":1,"maximum":3,"failed_turn_id":"1","origin_turn_id":"1","wait_until_ms":5000})),
            ("sessions_v2", "request_retry_started", serde_json::json!({"turn_id":2,"origin_turn_id":1,"attempt":1,"maximum":3})),
            ("sessions_v2", "request_retry_finished", serde_json::json!({"turn_id":2,"origin_turn_id":1,"attempt":1,"maximum":3})),
            ("sessions_v2", "cancel_started", serde_json::json!({"command_id":7})),
            ("sessions_v2", "cancel_finished", serde_json::json!({"command_id":7})),
        ];
        for (i, (source, kind, data)) in events.into_iter().enumerate() {
            let seq = (i+1) as u64;
            let envelope = serde_json::json!({"conversationId":"conv","sendId":"send","event":{
                "kind":"event","source":source,"type":kind,"sequence":seq,"timestamp_ms":seq*10,"level":2,
                "references":[{"type":"desktop_run_id","value":"send"}],"data":data
            }});
            tx.send(Ok(frame(seq, &envelope.to_string()))).unwrap();
            owner.checkpoint(&id, Some(seq)).await.unwrap();
            let emitted = hooks.emitted.lock().unwrap();
            let rows: Vec<_> = emitted.iter().filter(|(name,_)| name == "presentation.render").map(|(_,v)| v).collect();
            assert_eq!(rows.len(), i+1, "must emit live before the next event");
            let last = rows.last().unwrap();
            let row = last.get("row").unwrap();
            assert_eq!(string(row,"id"), Some(if i < 3 {"retry:conv:send:1"} else {"cancel:conv:send:7"}));
            assert_eq!(string(row,"sendId"),Some("send"));
            assert_eq!(last.get("initial").and_then(W::as_bool),Some(i==0 || i==3));
            let payload = row.get("payload").unwrap();
            assert_eq!(string(payload,"status"),Some(if i==2 || i==4 {"completed"} else {"running"}));
            if i<3 {
                assert_eq!(payload.get("attempt").and_then(safe),Some(if i==0 {0} else {1}));
            }
            if i==0 { assert_eq!(payload.get("waitUntilMs").and_then(safe),Some(5000)); }
            assert_eq!(row.get("lifecycle").and_then(|l|l.get("startedAtMs")).and_then(safe),Some(if i<3 {10} else {40}));
        }
        assert!(hooks.controls.lock().unwrap().is_empty());
        for (i,(source,kind,data)) in [
            ("sessions_v2", "request_retry_started", serde_json::json!({"turn_id":3,"origin_turn_id":1,"attempt":2,"maximum":3})),
            ("chat_workspace", "retry_waiting", serde_json::json!({"upcoming_attempt":2,"maximum":3,"failed_turn_id":"2","origin_turn_id":"1","wait_until_ms":5000})),
        ].into_iter().enumerate() {
            let seq = (i+6) as u64;
            let envelope = serde_json::json!({"conversationId":"conv","sendId":"send","event":{
                "kind":"event","source":source,"type":kind,"sequence":seq,"timestamp_ms":seq*10,"level":2,
                "references":[{"type":"desktop_run_id","value":"send"}],"data":data
            }});
            tx.send(Ok(frame(seq, &envelope.to_string()))).unwrap();
            owner.checkpoint(&id, Some(seq)).await.unwrap();
        }
        assert_eq!(hooks.emitted.lock().unwrap().iter().filter(|(name,_)|name=="presentation.render").count(),5);
        owner.close().await.unwrap();
    }
    #[tokio::test]
    async fn summary_rows_project_native_lifecycle_live_before_provider_proof() {
        let (owner, hooks, tx) = fixture();
        owner.start().await.unwrap();
        let id = SendIdentity::new("conv", "send").unwrap();
        owner.begin(&id, &ProviderProfile {
            vendor: "openai".into(), endpoint: "chat_completions".into(),
        }).await.unwrap();
        let events = [
            ("sessions_v2", "summary_started", "stream-a", 100, serde_json::json!({"phase":"summary","started_at_ms":90}), 1),
            ("sessions_v2", "summary_finished", "stream-a", 150, serde_json::json!({"phase":"summary","duration_ms":55}), 2),
            ("provider", "started", "stream-a", 160, serde_json::json!({"phase":"summary"}), 2),
            ("provider", "summary_snapshot", "stream-a", 170, serde_json::json!({"phase":"summary"}), 2),
            ("sessions_v2", "summary_started", "stream-a", 100, serde_json::json!({"phase":"summary","started_at_ms":90}), 2),
            ("sessions_v2", "summary_finished", "stream-a", 150, serde_json::json!({"phase":"summary","duration_ms":55}), 2),
            ("sessions_v2", "summary_started", "stream-b", 200, serde_json::json!({"phase":"summary","started_at_ms":190}), 3),
            ("sessions_v2", "summary_failed", "stream-b", 220, serde_json::json!({"phase":"summary","started_at_ms":195}), 4),
            ("provider", "summary_snapshot", "stream-b", 230, serde_json::json!({"phase":"summary"}), 4),
            ("provider", "started", "stream-c", 240, serde_json::json!({"phase":"request"}), 4),
        ];
        for (i, (source, kind, stream, at, data, expected)) in events.into_iter().enumerate() {
            let seq = (i+1) as u64;
            let envelope = serde_json::json!({"conversationId":"conv","sendId":"send","event":{
                "kind":"event","source":source,"type":kind,"sequence":seq,"timestamp_ms":at,"level":2,
                "references":[{"type":"desktop_run_id","value":"send"},{"type":"stream_id","value":stream}],"data":data
            }});
            tx.send(Ok(frame(seq, &envelope.to_string()))).unwrap();
            owner.checkpoint(&id, Some(seq)).await.unwrap();
            assert_eq!(hooks.emitted.lock().unwrap().iter().filter(|(name,_)|name=="presentation.render").count(),expected);
        }
        {
            let emitted = hooks.emitted.lock().unwrap();
            let rows: Vec<_> = emitted.iter().filter(|(name,_)|name=="presentation.render").map(|(_,v)|v).collect();
            for (i,(stream,status,start,end)) in [("stream-a","running",90,None),("stream-a","completed",95,Some(150)),("stream-b","running",190,None),("stream-b","failed",190,Some(220))].into_iter().enumerate() {
                let row = rows[i].get("row").unwrap();
                assert_eq!(string(row,"id"),Some(format!("summary:conv:send:{stream}").as_str()));
                assert_eq!(string(row,"name"),Some("summary"));
                assert_eq!(string(row,"sendId"),Some("send"));
                assert_eq!(rows[i].get("initial").and_then(W::as_bool),Some(i%2==0));
                assert_eq!(row.get("payload").and_then(|p|string(p,"status")),Some(status));
                let life=row.get("lifecycle").unwrap();
                assert_eq!(string(life,"status"),Some(status));
                assert_eq!(life.get("startedAtMs").and_then(safe),Some(start));
                assert_eq!(life.get("finishedAtMs").and_then(safe),end);
            }
        }
        assert!(hooks.controls.lock().unwrap().is_empty());
        owner.close().await.unwrap();
    }
    #[tokio::test]
    async fn generated_image_descriptor_live_lifecycle_never_reopens_or_duplicates() {
        let (owner,hooks,tx)=fixture();
        owner.start().await.unwrap();
        let id=SendIdentity::new("conv","send").unwrap();
        owner.begin(&id,&ProviderProfile{vendor:"openai".into(),endpoint:"chat_completions".into()}).await.unwrap();
        let asset=serde_json::json!({"id":"a".repeat(64),"mime":"image/png","size":123,"kind":"image"});
        for (i,(item,status,images,expected)) in [
            ("one","running",serde_json::json!([]),1),
            ("one","generating",serde_json::json!([]),2),
            ("one","running",serde_json::json!([]),2),
            ("one","completed",serde_json::json!([asset.clone()]),3),
            ("one","completed",serde_json::json!([asset.clone()]),3),
            ("one","failed",serde_json::json!([]),3),
            ("two","running",serde_json::json!([]),4),
            ("two","failed",serde_json::json!([]),5),
            ("two","generating",serde_json::json!([]),5),
        ].into_iter().enumerate() {
            let seq=i as u64+1;
            let envelope=serde_json::json!({"conversationId":"conv","sendId":"send","event":{
                "kind":"event","source":"chat_workspace","type":"generated_image","sequence":seq,"timestamp_ms":seq*10,"level":1,
                "references":[{"type":"desktop_run_id","value":"send"}],"data":{"output_item_id":item,"status":status,"images":images}
            }});
            tx.send(Ok(frame(seq,&envelope.to_string()))).unwrap();
            owner.checkpoint(&id,Some(seq)).await.unwrap();
            assert_eq!(hooks.emitted.lock().unwrap().iter().filter(|(name,_)|name=="presentation.render").count(),expected);
        }
        {
            let emitted=hooks.emitted.lock().unwrap();
            let rows:Vec<_>=emitted.iter().filter(|(name,_)|name=="presentation.render").map(|(_,r)|r).collect();
            for (i,(item,status,initial)) in [("one","running",true),("one","generating",false),("one","completed",false),("two","running",true),("two","failed",false)].into_iter().enumerate() {
                let row=rows[i].get("row").unwrap();
                assert_eq!(string(row,"id"),Some(format!("generated-image:conv:send:{item}").as_str()));
                assert_eq!(string(row,"type"),Some("generated_image"));
                assert_eq!(string(row,"status"),Some(status));
                assert_eq!(rows[i].get("initial").and_then(W::as_bool),Some(initial));
            }
            // SSE JSON has JS-wire number provenance; the local fixture's
            // serde numbers have Native provenance. Compare actual wire
            // content without erasing numeric fidelity in production.
            assert_eq!(rows[2].get("row").unwrap().get("images").unwrap().to_json(),
                wire(&serde_json::json!([asset]).to_string()).to_json());
        }
        owner.close().await.unwrap();
    }
    #[tokio::test]
    async fn native_mcp_error_is_scoped_notice_not_stream_failure() {
        let (owner,hooks,tx)=fixture();
        owner.start().await.unwrap();
        let id=SendIdentity::new("conv","send").unwrap();
        let error=serde_json::json!({"source":"mcp","operation":"list","type":"io_error","message":"fixture","data":[{"code":5}],"causes":[]});
        let envelope=serde_json::json!({"conversationId":"conv","sendId":"send","event":{
            "kind":"event","source":"sessions_v2","type":"mcp_error","sequence":1,"timestamp_ms":10,"level":3,"references":[],"data":{"error":error.clone()}
        }});
        tx.send(Ok(frame(1,&envelope.to_string()))).unwrap();
        tx.send(Ok(frame(1,&envelope.to_string()))).unwrap();
        owner.checkpoint(&id,Some(1)).await.unwrap();
        {
            let emitted=hooks.emitted.lock().unwrap();
            let notices:Vec<_>=emitted.iter().filter(|(name,_)|name=="error").collect();
            assert_eq!(notices.len(),1);
            let notice=&notices[0].1;
            assert_eq!(string(notice,"conversationId"),Some("conv"));
            assert!(uuid::Uuid::parse_str(string(notice,"noticeId").unwrap()).is_ok());
            assert_eq!(notice.get("error").unwrap().to_json(),wire(&error.to_string()).to_json());
        }
        owner.close().await.unwrap();
    }
    #[tokio::test]
    async fn native_lifecycle_is_forwarded_without_durable_completion() {
        let (owner, hooks, tx) = fixture();
        owner.start().await.unwrap();
        let id = SendIdentity::new("conv", "send").unwrap();
        for (i, payload) in [
            r#"{"conversationId":"conv","sendId":"send","event":{"kind":"event","source":"sessions_v2","type":"session_finished","sequence":1,"timestamp_ms":10,"level":2,"references":[],"data":{"turn_id":1,"loop_id":"loop"}}}"#,
            r#"{"kind":"send_cancel_requested","conversationId":"conv","sendId":"send","occurrenceId":"root:1","timestampMs":11,"phase":"native","activity":"external_tool_wait","activeRequestId":"tool:request","trigger":"workspace_error","operation":"session_control","cancelId":"root:cancel","requestId":"chat:failure"}"#,
            r#"{"kind":"send_cancel_failed","conversationId":"conv","sendId":"send","occurrenceId":"root:2","timestampMs":12,"phase":"native","activity":"cancel_session","stage":"submission","trigger":"workspace_error","operation":"session_control","cancelId":"root:cancel","requestId":"chat:failure","commandId":"7","error":{"source":"root","operation":"cancel","type":"system_error","message":"failed","data":[],"causes":[]}}"#,
            r#"{"kind":"send_aborted","conversationId":"conv","sendId":"send","occurrenceId":"root:3","timestampMs":13,"phase":"native","activity":"request_status","trigger":"execution_failure","operation":"send","error":{"source":"root","operation":"send","type":"system_error","message":"failed","data":[],"causes":[]}}"#,
            r#"{"kind":"native_process_exited","conversationId":"conv","sendId":"send","occurrenceId":"root:4","timestampMs":14,"phase":"native","activity":"request_status","trigger":"native_process_exit","operation":"runtime_process","processId":123,"exitCode":1,"error":{"source":"root","operation":"runtime_process","type":"process_error","message":"exited","data":[],"causes":[]}}"#,
            r#"{"kind":"send_cancel_confirmed","conversationId":"conv","sendId":"send","occurrenceId":"root:5","timestampMs":15,"phase":"native","activity":"cancel_session","stage":"settlement","trigger":"workspace_error","operation":"session_control","cancelId":"root:cancel","requestId":"chat:failure","commandId":"7","proof":"native_cancel_receipt"}"#,
        ].iter().enumerate() {
            tx.send(Ok(frame((i+1) as u64, payload))).unwrap();
        }
        // Only original EventPort envelopes count towards the native barrier.
        // A trailing raw event proves both preceding controls were accepted.
        tx.send(Ok(frame(7,r#"{"conversationId":"conv","sendId":"send","event":{"kind":"event","source":"session_runtime","type":"ready","sequence":2,"timestamp_ms":16,"level":2,"references":[],"data":{"protocol_version":5}}}"#))).unwrap();
        owner.checkpoint(&id, Some(2)).await.unwrap();
        let lifecycle: Vec<_> = hooks.emitted.lock().unwrap().iter().filter(|(n,_)|n=="send_lifecycle").map(|(_,v)|v.clone()).collect();
        assert_eq!(lifecycle.len(), 7);
        assert_eq!(string(lifecycle[0].get("event").unwrap(),"type"), Some("session_finished"));
        assert_eq!(string(&lifecycle[1],"kind"), Some("send_cancel_requested"));
        assert_eq!(string(&lifecycle[2],"kind"), Some("send_cancel_failed"));
        assert_eq!(string(&lifecycle[2],"requestId"), Some("chat:failure"));
        assert_eq!(string(&lifecycle[2],"commandId"), Some("7"));
        assert_eq!(string(&lifecycle[3],"kind"), Some("send_aborted"));
        assert_eq!(string(&lifecycle[4],"kind"), Some("native_process_exited"));
        assert_eq!(string(&lifecycle[5],"kind"), Some("send_cancel_confirmed"));
        assert_eq!(string(&lifecycle[1],"activeRequestId"), Some("tool:request"));
        assert_eq!(string(&lifecycle[5],"cancelId"), Some("root:cancel"));
        assert!(hooks.controls.lock().unwrap().is_empty());
        owner.close().await.unwrap();
    }
    #[tokio::test]
    async fn native_count_eof_is_not_send_finished_and_close_wakes_barrier() {
        let (owner, hooks, tx) = fixture();
        owner.start().await.unwrap();
        let id = SendIdentity::new("conv", "send").unwrap();
        owner
            .begin(
                &id,
                &ProviderProfile {
                    vendor: "openai".into(),
                    endpoint: "chat_completions".into(),
                },
            )
            .await
            .unwrap();
        tx.send(Ok(frame(1,r#"{"conversationId":"conv","sendId":"send","event":{"kind":"event","source":"host_desktop","type":"user_message","sequence":1,"timestamp_ms":10,"level":1,"references":[],"data":{"input_id":"send","content":"hello"}}}"#))).unwrap();
        owner.checkpoint(&id, Some(1)).await.unwrap();
        tx.send(Ok(frame(2,r#"{"kind":"native_eof","conversationId":"conv","sendId":"send","sendStartedAtMs":10,"sessionEndedAtMs":12}"#))).unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let wake = hooks.changed.notified();
                if hooks.emitted.lock().unwrap().iter().any(|(_, v)| {
                    v.get("row").and_then(|r| r.get("type")).and_then(W::as_str)
                        == Some("session_duration")
                }) {
                    break;
                }
                wake.await;
            }
        })
        .await
        .unwrap();
        assert!(hooks.controls.lock().unwrap().is_empty());
        let rows = hooks.emitted.lock().unwrap();
        let clock = rows
            .iter()
            .find_map(|(_, v)| {
                v.get("row")
                    .filter(|r| string(r, "type") == Some("session_duration"))
            })
            .unwrap();
        assert!(clock.get("finalized").is_none());
        drop(rows);
        tx.send(Ok(frame(3,r#"{"kind":"send_finished","conversationId":"conv","sendId":"send","status":"completed","throughPosition":"42"}"#))).unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let wake = hooks.changed.notified();
                if !hooks.controls.lock().unwrap().is_empty() {
                    break;
                }
                wake.await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            owner.last_transport_id().await.as_deref(),
            Some(format!("{EPOCH}.3").as_str())
        );
        let waiting = {
            let o = owner.clone();
            let id = id.clone();
            tokio::spawn(async move { o.checkpoint(&id, Some(2)).await })
        };
        owner.close().await.unwrap();
        assert!(
            tokio::time::timeout(Duration::from_secs(1), waiting)
                .await
                .unwrap()
                .unwrap()
                .is_err()
        );
    }
}
