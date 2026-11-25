//! Ephemeral, explicitly driven tool projection. Durable events and PTY
//! delivery receipts belong to their external owners. No task polls for them.
use super::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireObject, WireText, WireValue as W},
    tool_lifecycle::{
        LifecycleEvent, LifecycleIdentity, LifecycleKind, LifecyclePhase, LifecycleRow,
        NativeCommand, step_lifecycle,
    },
    tool_status_parser::{ToolStatusParser, uint64 as wire_uint64},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::future::BoxFuture;
use indexmap::{IndexMap, IndexSet};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

pub type DispatchResult<T> = Result<T, WireHhError>;
type CallKey = (WireText, WireText, WireText, WireText);
type PendingKey = (WireText, WireText, WireText);
type RunKey = (WireText, WireText);
type NativeKey = (WireText, WireText);
type Observer = Box<dyn FnMut(&W) -> DispatchResult<()> + Send>;
const APPLIED_LIMIT: usize = 16384;
const OP: &str = "dispatch";

fn error(msg: impl Into<String>) -> WireHhError {
    HhError::new("tool_presentation_dispatcher", OP, "protocol_error", msg).into()
}
fn with_data(msg: &str, v: W) -> WireHhError {
    let mut e = error(msg);
    e.data.push(v);
    e
}
fn obj<const N: usize>(fields: [(&str, W); N]) -> W {
    W::Object(fields.into_iter().map(|(k, v)| (k.into(), v)).collect())
}
fn st(v: &str) -> W {
    W::String(v.into())
}
fn tx(v: &WireText) -> W {
    W::String(v.clone())
}
fn num(v: u64) -> W {
    serde_json::json!(v).into()
}
fn put(v: &mut W, k: &str, x: W) {
    if let W::Object(m) = v {
        m.insert(k.into(), x);
    }
}
fn txt<'a>(v: &'a W, k: &str) -> Option<&'a WireText> {
    v.get(k).and_then(W::as_text)
}
fn string<'a>(v: &'a W, k: &str) -> Option<&'a str> {
    v.get(k).and_then(W::as_str)
}
fn required(v: &W, k: &str) -> DispatchResult<WireText> {
    txt(v, k)
        .filter(|s| !s.utf16().is_empty())
        .cloned()
        .ok_or_else(|| error(format!("Missing or invalid {k}")))
}
fn identity(v: &WireText) -> DispatchResult<()> {
    if v.utf16().is_empty() {
        Err(error("Missing conversation or send identity"))
    } else {
        Ok(())
    }
}
fn uint64(v: Option<&W>) -> DispatchResult<u64> {
    Ok(wire_uint64(v.unwrap_or(&W::Null))?
        .parse()
        .expect("Tool Status uint64 already validated the range"))
}
fn key(parts: Vec<W>) -> String {
    W::Array(parts).to_json()
}
/// Exactly the Node JSON-array SHA256 identity. No separator ambiguity.
pub fn tool_row_id(
    conversation: &WireText,
    send: &WireText,
    turn: &WireText,
    call: &WireText,
) -> String {
    let input = key(vec![tx(conversation), tx(send), tx(turn), tx(call)]);
    format!("tool-{:x}", Sha256::digest(input.as_bytes()))
}
fn native_key(n: &NativeCommand) -> NativeKey {
    (n.conversation_id.clone(), n.terminal_id.clone())
}
fn native(owner: &WireText, id: &WireText) -> NativeCommand {
    NativeCommand {
        conversation_id: owner.clone(),
        terminal_id: id.clone(),
    }
}
fn stable(v: &W) -> W {
    match v {
        W::Array(a) => W::Array(a.iter().map(stable).collect()),
        W::Object(m) => {
            let mut entries: Vec<_> = m.iter().collect();
            entries.sort_by(|(a, _), (b, _)| a.utf16().cmp(&b.utf16()));
            W::Object(
                entries
                    .into_iter()
                    .map(|(k, v)| (k.clone(), stable(v)))
                    .collect(),
            )
        }
        _ => v.clone(),
    }
}
fn same(a: &W, b: &W) -> bool {
    stable(a).to_json() == stable(b).to_json()
}
fn is_terminal_id(t: &WireText) -> bool {
    t.as_str().is_some_and(|s| s.starts_with("term-"))
}
fn event_identity(owner: &WireText, send: &WireText, event: &W) -> DispatchResult<String> {
    let command = event
        .get("command_id")
        .filter(|v| !v.is_null())
        .or_else(|| event.get("data").and_then(|v| v.get("command_id")));
    let command = match command {
        None | Some(W::Null) => W::Null,
        Some(v) => st(&uint64(Some(v))?.to_string()),
    };
    Ok(key(vec![
        tx(owner),
        tx(send),
        event.get("kind").cloned().unwrap_or(W::Null),
        st(&uint64(event.get("sequence"))?.to_string()),
        event.get("source").cloned().unwrap_or(W::Null),
        event.get("type").cloned().unwrap_or(W::Null),
        command,
    ]))
}
#[derive(Clone, Debug, PartialEq, Eq)]
struct IndexedNative {
    native: NativeCommand,
    index: usize,
}
#[derive(Clone, Default)]
struct History {
    ansi_base64: String,
    completed: bool,
    clock: Option<(u64, u64)>,
}
impl History {
    fn wire(&self) -> W {
        let mut result = obj([
            ("ansiBase64", st(&self.ansi_base64)),
            ("completed", W::Bool(self.completed)),
        ]);
        self.apply_clock(&mut result);
        result
    }
    fn apply_clock(&self, result: &mut W) {
        if let Some((start, end)) = self.clock {
            put(result, "startedAtMs", num(start));
            put(result, "finishedAtMs", num(end));
        }
    }
}
struct Call {
    owner: WireText,
    send: WireText,
    snapshot: W,
    sequence: u64,
    started: u64,
    row: Option<W>,
    life: LifecycleRow,
    result: Option<W>,
    native: Option<NativeCommand>,
    early: HashMap<WireText, u64>,
    natives: Vec<IndexedNative>,
    batch: bool,
}
impl Call {
    fn name(&self) -> &str {
        self.snapshot
            .get("name")
            .and_then(W::as_str)
            .expect("validated tool name")
    }
    fn args(&self) -> &W {
        self.snapshot.get("arguments").expect("validated arguments")
    }
    fn origin(&self) -> Option<&W> {
        self.snapshot.get("origin")
    }
    fn matches_native(&self, k: &NativeKey) -> bool {
        self.native.as_ref().is_some_and(|n| native_key(n) == *k)
            || self.natives.iter().any(|n| native_key(&n.native) == *k)
    }
    fn step(&mut self, event: LifecycleEvent) {
        self.life = step_lifecycle(self.life.clone(), event);
    }
    fn set_finished(&mut self, t: u64) {
        if let Some(row) = &mut self.row
            && let Some(W::Object(life)) = row.get("lifecycle").cloned()
        {
            if self.life.phase == LifecyclePhase::Completed
                && !life.contains_key(&WireText::from("finishedAtMs"))
            {
                let mut life = life;
                life.insert("finishedAtMs".into(), num(self.started.max(t)));
                put(row, "lifecycle", W::Object(life));
            }
        }
    }
}
/// Synchronous notification port. Callback failures are reported, never used
/// as evidence that durable events or terminal receipts rolled back.
pub trait DispatcherUi: Send {
    fn buffer_exists(&mut self, owner: &WireText) -> DispatchResult<bool>;
    fn on_tool_ready(&mut self, owner: &WireText, row: W) -> DispatchResult<()>;
    fn contains(&mut self, owner: &WireText, id: &WireText) -> DispatchResult<bool>;
    fn update(&mut self, owner: &WireText, id: &WireText, row: W) -> DispatchResult<()>;
}
type ErrorObserver = Box<dyn FnMut(&WireHhError, Option<&WireText>) -> DispatchResult<()> + Send>;
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TerminalFrameKind {
    Output,
    Completed,
}
#[derive(Debug, Clone)]
pub struct TerminalFrame {
    pub native: NativeCommand,
    pub kind: TerminalFrameKind,
    pub bytes_base64: String,
    pub started_at_ms: Option<u64>,
    pub finished_at_ms: Option<u64>,
}
#[derive(Debug, Clone)]
pub struct TerminalBatch {
    pub stream_id: WireText,
    pub after: u64,
    pub through: u64,
    pub frames: Vec<TerminalFrame>,
}
/// Physical inbox authority. Only actual read and ACK results cross this port.
pub trait TerminalInbox: Send + Sync {
    fn read_batch(&self, owner: WireText) -> BoxFuture<'_, DispatchResult<TerminalBatch>>;
    fn ack(&self, owner: WireText, cursor: u64) -> BoxFuture<'_, DispatchResult<()>>;
}
#[derive(Clone)]
pub struct HistoryEvent {
    pub send_id: WireText,
    pub event: W,
}
#[derive(Clone)]
pub struct HistoryTerminal {
    pub terminal_id: WireText,
    pub ansi_base64: String,
    pub completed: bool,
    pub started_at_ms: Option<u64>,
    pub finished_at_ms: Option<u64>,
}
#[derive(Default)]
pub struct ToolHistory {
    pub events: Vec<HistoryEvent>,
    pub terminals: Vec<HistoryTerminal>,
}
pub struct ToolPresentationDispatcher {
    parser: Arc<ToolStatusParser>,
    calls: IndexMap<CallKey, Call>,
    commands: HashMap<NativeKey, History>,
    cursors: HashMap<(WireText, WireText), u64>,
    applied: IndexSet<String>,
    pending: HashMap<PendingKey, Vec<W>>,
    user_inputs: HashMap<RunKey, IndexMap<WireText, W>>,
    observers: HashMap<RunKey, Observer>,
    failures: Vec<WireHhError>,
    ui: Option<Box<dyn DispatcherUi>>,
    on_error: Option<ErrorObserver>,
    now: Box<dyn Fn() -> u64 + Send>,
    disposed: bool,
}
impl ToolPresentationDispatcher {
    pub fn new(parser: Arc<ToolStatusParser>, now: impl Fn() -> u64 + Send + 'static) -> Self {
        Self {
            parser,
            calls: IndexMap::new(),
            commands: HashMap::new(),
            cursors: HashMap::new(),
            applied: IndexSet::new(),
            pending: HashMap::new(),
            user_inputs: HashMap::new(),
            observers: HashMap::new(),
            failures: vec![],
            ui: None,
            on_error: None,
            now: Box::new(now),
            disposed: false,
        }
    }
    pub fn set_ui(&mut self, ui: Box<dyn DispatcherUi>) {
        self.ui = Some(ui);
    }
    pub fn set_error_observer(&mut self, cb: ErrorObserver) {
        self.on_error = Some(cb);
    }
    fn admission(&self) -> DispatchResult<()> {
        if self.disposed {
            Err(error("Dispatcher is disposed"))
        } else {
            Ok(())
        }
    }
    fn report(&mut self, e: WireHhError, owner: Option<&WireText>) {
        self.failures.push(e.clone());
        if let Some(cb) = &mut self.on_error
            && let Err(e) = cb(&e, owner)
        {
            self.failures.push(e);
        }
    }
    fn remember(&mut self, k: String) {
        self.applied.insert(k);
        if self.applied.len() > APPLIED_LIMIT {
            self.applied.shift_remove_index(0);
        }
    }
    fn user_input(&mut self, owner: &WireText, send: &WireText, event: &W) {
        if string(event, "source") == Some("host_desktop")
            && string(event, "type") == Some("user_message")
            && let Some(id) = event.get("data").and_then(|d| txt(d, "input_id"))
        {
            self.user_inputs
                .entry((owner.clone(), send.clone()))
                .or_default()
                .insert(id.clone(), event.clone());
        }
    }
    fn publish(&mut self, k: &CallKey, initial: bool) {
        let Some(call) = self.calls.get(k) else {
            return;
        };
        let Some(row) = call.row.clone() else { return };
        let owner = call.owner.clone();
        let r = (|| {
            let Some(ui) = &mut self.ui else {
                return Ok(());
            };
            if !ui.buffer_exists(&owner)? {
                return Ok(());
            }
            if initial {
                ui.on_tool_ready(&owner, row.clone())?;
            }
            let id = required(&row, "id")?;
            if ui.contains(&owner, &id)? {
                ui.update(&owner, &id, row)?;
            }
            Ok(())
        })();
        if let Err(e) = r {
            self.report(e, None);
        }
    }
    fn update(&mut self, k: &CallKey, initial: bool) -> DispatchResult<()> {
        let call = self.calls.get_mut(k).expect("call exists");
        if call.row.is_none() {
            return Ok(());
        }
        let history = call
            .native
            .as_ref()
            .and_then(|n| self.commands.get(&native_key(n)))
            .map(History::wire);
        let projection = self.parser.project(
            call.name(),
            call.args(),
            call.result.as_ref(),
            history.as_ref(),
            call.origin(),
        )?;
        let mut payload = projection
            .get("payload")
            .cloned()
            .ok_or_else(|| error("Invalid tool projection payload"))?;
        if call.name() == "TerminalRun"
            && call.result.is_none()
            && (call.native.is_some() || !call.natives.is_empty())
        {
            let preview = |n: &NativeCommand, index: Option<usize>| {
                let mut fields = WireObject::new();
                fields.insert("conversationId".into(), tx(&n.conversation_id));
                fields.insert("terminalId".into(), tx(&n.terminal_id));
                if let Some(i) = index {
                    fields.insert("index".into(), num(i as u64));
                }
                if let Some(t) = call.early.get(&n.terminal_id) {
                    fields.insert("startedAtMs".into(), num(*t));
                }
                W::Object(fields)
            };
            let list = if call.batch {
                call.args()
                    .get("commands")
                    .and_then(W::as_array)
                    .unwrap_or(&[])
                    .iter()
                    .enumerate()
                    .map(|(i, _)| {
                        call.natives
                            .iter()
                            .find(|n| n.index == i)
                            .map(|n| preview(&n.native, Some(i)))
                            .unwrap_or(W::Null)
                    })
                    .collect()
            } else {
                vec![
                    call.native
                        .as_ref()
                        .map(|n| preview(n, None))
                        .unwrap_or(W::Null),
                ]
            };
            put(&mut payload, "nativeCommands", W::Array(list));
            put(&mut payload, "earlyFinishPendingResult", W::Bool(true));
            let mut result = if let Some(n) = &call.native {
                obj([("terminalId", tx(&n.terminal_id))])
            } else {
                obj([("batch", W::Bool(true))])
            };
            put(&mut result, "pty", W::Bool(false));
            put(&mut result, "status", st("running"));
            put(&mut payload, "result", result);
        }
        if call.batch {
            let streams = call
                .natives
                .iter()
                .map(|n| {
                    let h = self
                        .commands
                        .get(&native_key(&n.native))
                        .cloned()
                        .unwrap_or_default();
                    obj([
                        ("terminalId", tx(&n.native.terminal_id)),
                        ("index", num(n.index as u64)),
                        ("ansiBase64", st(&h.ansi_base64)),
                        ("completed", W::Bool(h.completed)),
                    ])
                })
                .collect();
            put(&mut payload, "streams", W::Array(streams));
            if let Some(entries) = call
                .result
                .as_ref()
                .and_then(|r| r.get("value"))
                .and_then(|v| v.get("commands"))
                .and_then(W::as_array)
                && let Some(mut result) = payload
                    .get("result")
                    .filter(|v| v.as_object().is_some())
                    .cloned()
            {
                let entries = entries
                    .iter()
                    .enumerate()
                    .map(|(index, entry)| {
                        let mut entry = entry.clone();
                        if entry.as_object().is_some()
                            && let Some(history) = call
                                .natives
                                .iter()
                                .find(|n| n.index == index)
                                .and_then(|n| self.commands.get(&native_key(&n.native)))
                                .filter(|h| h.completed)
                        {
                            history.apply_clock(&mut entry);
                            let status = string(&entry, "status");
                            let failed = matches!(status, Some("failed" | "killed"))
                                || entry
                                    .get("exitCode")
                                    .and_then(W::as_number)
                                    .is_some_and(|n| {
                                        n.js_number()
                                            .or_else(|| n.native_number().and_then(|n| n.as_f64()))
                                            .is_some_and(|v| v != 0.0)
                                    });
                            let next = if status == Some("stopped_by_user") {
                                "stopped_by_user"
                            } else if failed {
                                if status == Some("killed") {
                                    "killed"
                                } else {
                                    "failed"
                                }
                            } else {
                                "completed"
                            };
                            put(&mut entry, "status", st(next));
                            put(&mut entry, "running", W::Bool(false));
                        }
                        entry
                    })
                    .collect();
                put(&mut result, "commands", W::Array(entries));
                put(&mut payload, "result", result);
            }
        }
        if !call.batch && let Some(h) = call.native.as_ref().and_then(|n| self.commands.get(&native_key(n)))
            && let Some(mut result) = payload.get("result").filter(|v| v.as_object().is_some()).cloned() {
            h.apply_clock(&mut result);
            put(&mut payload, "result", result);
        }
        let row = call.row.as_mut().unwrap();
        put(
            row,
            "name",
            projection
                .get("renderer")
                .cloned()
                .ok_or_else(|| error("Invalid tool renderer"))?,
        );
        put(row, "payload", payload);
        let mut life = row.get("lifecycle").cloned().unwrap();
        let completed = call.life.phase == LifecyclePhase::Completed;
        put(
            &mut life,
            "status",
            st(if completed { "completed" } else { "running" }),
        );
        if completed && life.get("finishedAtMs").is_none() {
            put(&mut life, "finishedAtMs", num((self.now)()));
        }
        put(row, "lifecycle", life);
        self.publish(k, initial);
        Ok(())
    }
    fn create_row(&mut self, k: &CallKey, projection: W, initial: bool) -> DispatchResult<()> {
        let call = self.calls.get_mut(k).unwrap();
        call.life.kind = if string(&projection, "lifecycle") == Some("terminal_command") {
            LifecycleKind::TerminalCommand
        } else {
            LifecycleKind::Ordinary
        };
        let row_id = tool_row_id(
            &call.owner,
            &call.send,
            &call.life.identity.turn_id,
            &call.life.identity.call_id,
        );
        call.row = Some(obj([
            ("type", st("tool")),
            ("id", st(&row_id)),
            (
                "name",
                projection
                    .get("renderer")
                    .cloned()
                    .ok_or_else(|| error("Invalid tool renderer"))?,
            ),
            ("callId", tx(&call.life.identity.call_id)),
            ("sendId", tx(&call.send)),
            (
                "payload",
                projection
                    .get("payload")
                    .cloned()
                    .ok_or_else(|| error("Invalid tool payload"))?,
            ),
            (
                "lifecycle",
                obj([
                    ("status", st("running")),
                    ("startedAtMs", num(call.started)),
                ]),
            ),
        ]));
        self.update(k, initial)
    }
    fn batch_complete(call: &Call, commands: &HashMap<NativeKey, History>) -> bool {
        call.batch
            && call.result.is_some()
            && call.natives.iter().all(|n| {
                commands
                    .get(&native_key(&n.native))
                    .is_some_and(|h| h.completed)
            })
    }
    fn finish_result(&mut self, k: &CallKey, result: W, timestamp: u64) -> DispatchResult<()> {
        let call = self.calls.get_mut(k).unwrap();
        if call.result.as_ref().is_some_and(|old| !same(old, &result)) {
            return Err(with_data(
                "Tool result changed after completion",
                tx(&call.life.identity.call_id),
            ));
        }
        call.result = Some(result.clone());
        let value = result.get("value").unwrap_or(&W::Null);
        if matches!(call.name(), "TerminalRun" | "TerminalWrite")
            && value.get("batch").and_then(W::as_bool) == Some(true)
        {
            let entries = value
                .get("commands")
                .and_then(W::as_array)
                .filter(|a| !a.is_empty())
                .ok_or_else(|| error("Native terminal batch lacks commands"))?;
            let mut ids = HashSet::new();
            let mut batch = vec![];
            for (index, entry) in entries.iter().enumerate() {
                if entry.as_object().is_none() {
                    return Err(error("Malformed native batch terminal"));
                }
                if string(entry, "status") == Some("failed") {
                    continue;
                }
                let id = entry
                    .get("terminalId")
                    .filter(|v| !v.is_null())
                    .or_else(|| entry.get("terminal_id").filter(|v| !v.is_null()))
                    .or_else(|| value.get("terminalId"))
                    .and_then(W::as_text)
                    .filter(|t| is_terminal_id(t))
                    .ok_or_else(|| error("Malformed native batch terminal identity"))?;
                if !ids.insert(id.clone()) {
                    return Err(error("Duplicate native terminal in one batch"));
                }
                batch.push(IndexedNative {
                    native: native(&call.owner, id),
                    index,
                });
            }
            if !call.natives.is_empty() && call.natives != batch {
                return Err(error("Terminal batch changed native identities"));
            }
            call.natives = batch;
            call.batch = true;
            if Self::batch_complete(call, &self.commands) {
                call.life.phase = LifecyclePhase::Completed;
            }
            call.set_finished(timestamp);
            return self.update(k, false);
        }
        let mut bound = None;
        if call.life.kind == LifecycleKind::TerminalCommand && value.as_object().is_some() {
            if let Some(v) = value
                .get("terminal_id")
                .filter(|v| !v.is_null())
                .or_else(|| value.get("terminalId"))
            {
                let id = v
                    .as_text()
                    .filter(|v| is_terminal_id(v))
                    .ok_or_else(|| error("Malformed native terminal identity"))?;
                let n = native(&call.owner, id);
                if call.native.as_ref().is_some_and(|old| old != &n) {
                    return Err(error("Tool result changed native identity"));
                }
                call.native = Some(n.clone());
                bound = Some(n.clone());
                if self
                    .commands
                    .get(&native_key(&n))
                    .is_some_and(|h| h.completed)
                {
                    call.step(LifecycleEvent::Delivered { native: n });
                }
            }
        }
        let id = call.life.identity.clone();
        if call.life.kind == LifecycleKind::TerminalCommand && bound.is_none() {
            if result.get("success").and_then(W::as_bool) == Some(false) {
                call.step(LifecycleEvent::CreationFailed { identity: id });
            } else {
                return Err(error("Successful terminal result has no native command"));
            }
        } else {
            call.step(LifecycleEvent::Result {
                identity: id,
                native: bound,
            });
        }
        call.set_finished(timestamp);
        self.update(k, false)
    }
    fn latest(
        &self,
        owner: &WireText,
        send: &WireText,
        call_id: &WireText,
        turn: Option<&WireText>,
        seq: u64,
        early: bool,
    ) -> Option<CallKey> {
        self.calls
            .iter()
            .filter(|(_, c)| {
                &c.owner == owner
                    && &c.send == send
                    && &c.life.identity.call_id == call_id
                    && turn.is_none_or(|t| t == &c.life.identity.turn_id)
                    && if early {
                        c.sequence < seq
                            && c.name() == "TerminalRun"
                            && c.result.is_none()
                            && c.life.phase == LifecyclePhase::Running
                    } else {
                        c.sequence <= seq
                    }
            })
            .max_by_key(|(_, c)| c.sequence)
            .map(|(k, _)| k.clone())
    }
    fn terminal_started(
        &mut self,
        owner: &WireText,
        send: &WireText,
        event: &W,
    ) -> DispatchResult<()> {
        let d = event
            .get("data")
            .ok_or_else(|| error("Malformed native terminal start identity"))?;
        let id = txt(d, "tool_call_id")
            .filter(|t| !t.utf16().is_empty())
            .ok_or_else(|| error("Malformed native terminal start identity"))?;
        let term = txt(d, "terminal_id")
            .filter(|t| is_terminal_id(t))
            .ok_or_else(|| error("Malformed native terminal start identity"))?;
        if d.get("pty").and_then(W::as_bool) != Some(false) {
            return Err(error("Malformed native terminal start identity"));
        }
        let index = d
            .get("command_index")
            .map(|v| {
                v.as_number()
                    .and_then(|n| n.safe_u64())
                    .and_then(|n| usize::try_from(n).ok())
                    .ok_or_else(|| error("Malformed native terminal start identity"))
            })
            .transpose()?;
        let k = self
            .latest(owner, send, id, None, uint64(event.get("sequence"))?, true)
            .ok_or_else(|| {
                with_data("Terminal start has no active TerminalRun snapshot", tx(id))
            })?;
        let call = self.calls.get_mut(&k).unwrap();
        let n = native(owner, term);
        if let Some(commands) = call.args().get("commands").and_then(W::as_array) {
            let i = index
                .filter(|i| *i < commands.len())
                .ok_or_else(|| error("Terminal batch start has no command index"))?;
            if let Some(old) = call.natives.iter().find(|n| n.index == i) {
                if old.native != n {
                    return Err(error("Terminal command index changed identity"));
                }
            } else {
                if call.natives.iter().any(|old| old.native == n) {
                    return Err(error("Duplicate native terminal in one batch"));
                }
                call.natives.push(IndexedNative {
                    native: n,
                    index: i,
                });
                call.batch = true;
            }
        } else {
            if call.native.as_ref().is_some_and(|old| old != &n) {
                return Err(error("Terminal command changed identity before result"));
            }
            call.native = Some(n);
        }
        call.early
            .insert(term.clone(), uint64(event.get("timestamp_ms"))?);
        self.update(&k, false)
    }
    fn apply(
        &mut self,
        owner: &WireText,
        send: &WireText,
        event: &W,
        restored: bool,
    ) -> DispatchResult<()> {
        if string(event, "source") == Some("sessions_v2")
            && string(event, "type") == Some("terminal_started")
        {
            return self.terminal_started(owner, send, event);
        }
        let Some(parsed) = self.parser.parse(event)? else {
            return Ok(());
        };
        let call_id = required(&parsed, "callId")?;
        let seq = uint64(event.get("sequence"))?;
        if string(&parsed, "kind") == Some("result") {
            if let Some(k) = self.latest(owner, send, &call_id, txt(&parsed, "turnId"), seq, false)
            {
                let call = self.calls.get_mut(&k).unwrap();
                if let Some(origin) = parsed.get("origin") {
                    if call.origin().is_some_and(|o| !same(o, origin)) {
                        return Err(with_data(
                            "MCP result origin changed after tool snapshot",
                            tx(&call_id),
                        ));
                    }
                    if call.origin().is_none() {
                        put(&mut call.snapshot, "origin", origin.clone());
                    }
                }
                let projection = if call.row.is_none()
                    && call.origin().is_some()
                    && self.parser.has_tool(call.name(), call.origin())
                {
                    Some(self.parser.project(
                        call.name(),
                        call.args(),
                        None,
                        None,
                        call.origin(),
                    )?)
                } else {
                    None
                };
                if let Some(p) = projection {
                    self.create_row(&k, p, !restored)?;
                }
                self.finish_result(
                    &k,
                    parsed
                        .get("result")
                        .cloned()
                        .ok_or_else(|| error("Missing result"))?,
                    uint64(event.get("timestamp_ms"))?,
                )?;
            } else {
                self.pending
                    .entry((owner.clone(), send.clone(), call_id))
                    .or_default()
                    .push(event.clone());
            }
            return Ok(());
        }
        let turn = required(&parsed, "turnId")?;
        let k = (owner.clone(), send.clone(), turn.clone(), call_id.clone());
        if let Some(existing) = self.calls.get(&k) {
            if existing.snapshot.get("name") != parsed.get("name")
                || existing.snapshot.get("toolIndex") != parsed.get("toolIndex")
                || !same(
                    existing.args(),
                    parsed
                        .get("arguments")
                        .ok_or_else(|| error("Missing arguments"))?,
                )
            {
                return Err(error("Ready tool call changed"));
            }
            return Ok(());
        }
        let name = string(&parsed, "name").ok_or_else(|| error("Missing tool name"))?;
        let args = parsed
            .get("arguments")
            .ok_or_else(|| error("Missing arguments"))?;
        let origin = parsed.get("origin");
        let projection = if self.parser.has_tool(name, origin) {
            Some(self.parser.project(name, args, None, None, origin)?)
        } else {
            None
        };
        let life = LifecycleRow {
            identity: LifecycleIdentity {
                conversation_id: owner.clone(),
                turn_id: turn,
                call_id: call_id.clone(),
            },
            kind: LifecycleKind::Ordinary,
            phase: LifecyclePhase::Running,
            native: None,
            delivered: vec![],
        };
        self.calls.insert(
            k.clone(),
            Call {
                owner: owner.clone(),
                send: send.clone(),
                snapshot: parsed,
                sequence: seq,
                started: uint64(event.get("timestamp_ms"))?,
                row: None,
                life,
                result: None,
                native: None,
                early: HashMap::new(),
                natives: vec![],
                batch: false,
            },
        );
        if let Some(p) = projection {
            self.create_row(&k, p, !restored)?;
        }
        if let Some(events) = self.pending.remove(&(owner.clone(), send.clone(), call_id)) {
            for e in events {
                self.apply(owner, send, &e, restored)?;
            }
        }
        Ok(())
    }
    /// Ordered, exclusive admission. Non-object events are ignored; real parse
    /// and observer failures are reported per event without synthetic success.
    pub fn push(
        &mut self,
        owner: &WireText,
        send: &WireText,
        events: &[W],
    ) -> DispatchResult<usize> {
        self.admission()?;
        identity(owner)?;
        identity(send)?;
        let mut count = 0;
        for e in events.iter().filter(|e| e.as_object().is_some()) {
            let result = (|| {
                let id = event_identity(owner, send, e)?;
                if self.applied.contains(&id) {
                    return Ok(false);
                }
                self.apply(owner, send, e, false)?;
                self.remember(id);
                self.user_input(owner, send, e);
                if let Some(obs) = self.observers.get_mut(&(owner.clone(), send.clone())) {
                    obs(e)?;
                }
                Ok(true)
            })();
            match result {
                Ok(true) => count += 1,
                Ok(false) => {}
                Err(e) => self.report(e, Some(owner)),
            }
        }
        Ok(count)
    }
    pub fn observe(
        &mut self,
        owner: WireText,
        send: WireText,
        observer: Observer,
    ) -> DispatchResult<()> {
        self.admission()?;
        identity(&owner)?;
        identity(&send)?;
        let key = (owner, send);
        if self.observers.contains_key(&key) {
            return Err(error("Session event observer is already registered"));
        }
        self.observers.insert(key, observer);
        Ok(())
    }
    pub fn mark_failed_user_message(
        &mut self,
        owner: &WireText,
        send: &WireText,
        id: &WireText,
    ) -> DispatchResult<bool> {
        self.admission()?;
        identity(id)?;
        let Some(e) = self
            .user_inputs
            .get_mut(&(owner.clone(), send.clone()))
            .and_then(|m| m.get_mut(id))
        else {
            return Ok(false);
        };
        let Some(mut data) = e.get("data").filter(|v| v.as_object().is_some()).cloned() else {
            return Ok(false);
        };
        put(&mut data, "user_message_failed", W::Bool(true));
        put(
            &mut data,
            "user_message_failure_stage",
            st("before_request"),
        );
        put(e, "data", data);
        Ok(true)
    }
    pub fn user_input_event(&self, owner: &WireText, send: &WireText, id: &WireText) -> Option<W> {
        self.user_inputs
            .get(&(owner.clone(), send.clone()))?
            .get(id)
            .cloned()
    }
    fn terminal_validate(&self, owner: &WireText, batch: &TerminalBatch) -> DispatchResult<()> {
        self.admission()?;
        identity(owner)?;
        identity(&batch.stream_id)?;
        if batch.after > 9_007_199_254_740_991
            || batch.after.checked_add(batch.frames.len() as u64) != Some(batch.through)
            || batch.through > 9_007_199_254_740_991
        {
            return Err(error("Invalid terminal batch cursor"));
        }
        Ok(())
    }
    fn terminal_frame(
        &mut self,
        owner: &WireText,
        stream: &WireText,
        cursor: u64,
        frame: &TerminalFrame,
    ) -> DispatchResult<()> {
        if &frame.native.conversation_id != owner {
            return Err(error("PTY frame belongs to another conversation"));
        }
        let sk = (owner.clone(), stream.clone());
        if cursor <= self.cursors.get(&sk).copied().unwrap_or(0) {
            return Ok(());
        }
        let k = native_key(&frame.native);
        let clock = match (frame.started_at_ms, frame.finished_at_ms) {
            (None, None) => None,
            (Some(start), Some(end)) if frame.kind == TerminalFrameKind::Completed && start <= end && end <= 9_007_199_254_740_991 => Some((start,end)),
            _ => return Err(error("Invalid native terminal completion clock")),
        };
        let history = self.commands.entry(k.clone()).or_default();
        if let Some(clock) = clock {
            if history.clock.is_some_and(|old| old != clock) {
                return Err(error("Native terminal completion clock changed"));
            }
            history.clock = Some(clock);
        }
        // Node Buffer.from base64 accepts whitespace, missing padding and URL alphabet.
        // Decode the fragments separately before joining bytes.
        let bytes = decode_base64(&frame.bytes_base64);
        if !bytes.is_empty() {
            let mut prior = decode_base64(&history.ansi_base64);
            prior.extend(bytes);
            history.ansi_base64 = STANDARD.encode(prior);
        }
        history.completed |= frame.kind == TerminalFrameKind::Completed;
        let ids: Vec<_> = self
            .calls
            .iter()
            .filter(|(_, c)| c.matches_native(&k))
            .map(|(k, _)| k.clone())
            .collect();
        for id in ids {
            let call = self.calls.get_mut(&id).unwrap();
            if frame.kind == TerminalFrameKind::Completed {
                if call.native.as_ref().is_some_and(|n| native_key(n) == k) {
                    call.step(LifecycleEvent::Delivered {
                        native: frame.native.clone(),
                    });
                } else if Self::batch_complete(call, &self.commands) {
                    call.life.phase = LifecyclePhase::Completed;
                }
            }
            self.update(&id, false)?;
        }
        self.cursors.insert(sk, cursor);
        Ok(())
    }
    /// Projection-only path for physical owner that already read its batch.
    /// Returns the actual processed cursor, not an ACK. Physical owner must ACK.
    pub fn terminal(&mut self, owner: &WireText, batch: &TerminalBatch) -> DispatchResult<u64> {
        self.terminal_validate(owner, batch)?;
        for (i, frame) in batch.frames.iter().enumerate() {
            self.terminal_frame(owner, &batch.stream_id, batch.after + i as u64 + 1, frame)?;
        }
        Ok(batch.through)
    }
    /// Explicit availability admission. Exclusive owner serializes dispatch and
    /// disposal. Each frame is acknowledged by actual inbox, even on replay.
    pub async fn dispatch_terminal(
        &mut self,
        owner: &WireText,
        inbox: &dyn TerminalInbox,
    ) -> DispatchResult<()> {
        self.admission()?;
        identity(owner)?;
        let batch = inbox.read_batch(owner.clone()).await?;
        self.terminal_validate(owner, &batch)?;
        for (i, frame) in batch.frames.iter().enumerate() {
            let cursor = batch.after + i as u64 + 1;
            self.terminal_frame(owner, &batch.stream_id, cursor, frame)?;
            inbox.ack(owner.clone(), cursor).await?;
        }
        Ok(())
    }
    pub fn rows(&self, owner: &WireText) -> Vec<W> {
        self.calls
            .values()
            .filter(|c| &c.owner == owner)
            .filter_map(|c| c.row.clone())
            .collect()
    }
    pub fn native_commands(&self, owner: &WireText, send: &WireText) -> Vec<NativeCommand> {
        self.calls
            .values()
            .filter(|c| &c.owner == owner && &c.send == send)
            .flat_map(|c| {
                c.native
                    .iter()
                    .cloned()
                    .chain(c.natives.iter().map(|n| n.native.clone()))
            })
            .collect()
    }
    pub fn owns_active_terminal_run(
        &self,
        owner: &WireText,
        send: &WireText,
        call_id: &WireText,
        terminal_id: &WireText,
    ) -> bool {
        let k = (owner.clone(), terminal_id.clone());
        self.calls.values().any(|c| {
            &c.owner == owner
                && &c.send == send
                && &c.life.identity.call_id == call_id
                && c.name() == "TerminalRun"
                && c.early.contains_key(terminal_id)
                && c.life.phase == LifecyclePhase::Running
                && c.result.is_none()
                && c.matches_native(&k)
                && !self.commands.get(&k).is_some_and(|h| h.completed)
        })
    }
    pub fn refresh(&mut self, owner: &WireText) {
        let keys: Vec<_> = self
            .calls
            .iter()
            .filter(|(_, c)| &c.owner == owner)
            .map(|(k, _)| k.clone())
            .collect();
        for k in keys {
            self.publish(&k, false);
        }
    }
    pub fn restore(&mut self, owner: &WireText, history: &ToolHistory) -> DispatchResult<Vec<W>> {
        self.admission()?;
        identity(owner)?;
        for e in &history.events {
            let id = event_identity(owner, &e.send_id, &e.event)?;
            if self.applied.contains(&id) {
                continue;
            }
            self.apply(owner, &e.send_id, &e.event, true)?;
            self.remember(id);
            self.user_input(owner, &e.send_id, &e.event);
        }
        for t in &history.terminals {
            let k = (owner.clone(), t.terminal_id.clone());
            self.commands.insert(
                k.clone(),
                History {
                    ansi_base64: t.ansi_base64.clone(),
                    completed: t.completed,
                    clock: match (t.started_at_ms, t.finished_at_ms) {
                        (None, None) => None,
                        (Some(start), Some(end)) if t.completed && start <= end && end <= 9_007_199_254_740_991 => Some((start,end)),
                        _ => return Err(error("Invalid restored terminal completion clock")),
                    },
                },
            );
            if t.completed {
                let keys: Vec<_> = self
                    .calls
                    .iter()
                    .filter(|(_, c)| &c.owner == owner)
                    .map(|(k, _)| k.clone())
                    .collect();
                for id in keys {
                    let c = self.calls.get_mut(&id).unwrap();
                    if c.native.as_ref().is_some_and(|n| native_key(n) == k) {
                        c.step(LifecycleEvent::Delivered {
                            native: native(owner, &t.terminal_id),
                        });
                    }
                    if Self::batch_complete(c, &self.commands) {
                        c.life.phase = LifecyclePhase::Completed;
                    }
                    self.update(&id, false)?;
                }
            }
        }
        Ok(self.rows(owner))
    }
    pub fn errors(&self) -> &[WireHhError] {
        &self.failures
    }
    pub fn dispose(&mut self) {
        self.disposed = true;
        self.observers.clear();
        self.pending.clear();
        self.user_inputs.clear();
        self.calls.clear();
        self.commands.clear();
        self.applied.clear();
        self.cursors.clear();
        self.ui = None;
    }
}
fn decode_base64(text: &str) -> Vec<u8> {
    let bytes: Vec<_> = text
        .bytes()
        .take_while(|b| *b != b'=')
        .filter_map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'+' | b'/' => Some(b),
            b'-' => Some(b'+'),
            b'_' => Some(b'/'),
            _ => None,
        })
        .collect();
    // Tolerant Buffer semantics: discard unmatched final sextet and trailing bits.
    let mut out = Vec::with_capacity(bytes.len() * 3 / 4);
    let mut acc = 0u32;
    let mut bits = 0;
    for b in bytes {
        let n = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            _ => 63,
        };
        acc = (acc << 6) | u32::from(n);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    fn w(s: &str) -> W {
        W::parse_js(s).unwrap()
    }
    fn dispatcher() -> ToolPresentationDispatcher {
        ToolPresentationDispatcher::new(Arc::new(ToolStatusParser::canonical().unwrap()), || 1000)
    }
    #[test]
    fn identity_is_json_tuple_and_base64_fragments() {
        let a = tool_row_id(&"a".into(), &"b".into(), &"c".into(), &"d".into());
        assert_eq!(
            a,
            format!("tool-{:x}", Sha256::digest(br#"["a","b","c","d"]"#))
        );
        assert_ne!(
            a,
            tool_row_id(&"ab".into(), &"".into(), &"c".into(), &"d".into())
        );
        assert_eq!(decode_base64("8J8"), vec![0xf0, 0x9f]);
        assert_eq!(decode_base64("mIA="), vec![0x98, 0x80]);
    }
    #[test]
    fn terminal_cursor_replay_and_no_fake_completion() {
        let mut d = dispatcher();
        let owner = WireText::from("a");
        let n = native(&owner, &"term-1".into());
        let batch = TerminalBatch {
            stream_id: "s".into(),
            after: 0,
            through: 2,
            frames: vec![
                TerminalFrame {
                    native: n.clone(),
                    kind: TerminalFrameKind::Output,
                    bytes_base64: "8J8=".into(),
                    started_at_ms: None,
                    finished_at_ms: None,
                },
                TerminalFrame {
                    native: n.clone(),
                    kind: TerminalFrameKind::Output,
                    bytes_base64: "mIA=".into(),
                    started_at_ms: None,
                    finished_at_ms: None,
                },
            ],
        };
        d.terminal(&owner, &batch).unwrap();
        d.terminal(&owner, &batch).unwrap();
        let h = d.commands.get(&native_key(&n)).unwrap();
        assert_eq!(decode_base64(&h.ansi_base64), "😀".as_bytes());
        assert!(!h.completed);
        let last = TerminalBatch {
            stream_id: "s".into(),
            after: 2,
            through: 3,
            frames: vec![TerminalFrame {
                native: n.clone(),
                kind: TerminalFrameKind::Completed,
                bytes_base64: String::new(),
                started_at_ms: None,
                finished_at_ms: None,
            }],
        };
        d.terminal(&owner, &last).unwrap();
        assert!(d.commands.get(&native_key(&n)).unwrap().completed);
        assert!(d.terminal(&"other".into(), &last).is_err());
    }
    #[test]
    fn dedup_and_failed_user_message_are_owner_scoped() {
        let mut d = dispatcher();
        let o = "owner".into();
        let s = "send".into();
        let e = w(
            r#"{"source":"host_desktop","type":"user_message","kind":"event","sequence":"1","data":{"input_id":"i"}}"#,
        );
        assert_eq!(d.push(&o, &s, &[e.clone(), e.clone()]).unwrap(), 1);
        assert!(d.mark_failed_user_message(&o, &s, &"i".into()).unwrap());
        assert_eq!(
            d.user_input_event(&o, &s, &"i".into())
                .unwrap()
                .get("data")
                .unwrap()
                .get("user_message_failed")
                .unwrap()
                .as_bool(),
            Some(true)
        );
        assert!(
            !d.mark_failed_user_message(&"other".into(), &s, &"i".into())
                .unwrap()
        );
        d.dispose();
        assert!(d.push(&o, &s, &[e]).is_err());
    }
    #[test]
    fn todo_snapshot_and_result_accept_native_tagged_identities() {
        let mut d = dispatcher();
        let owner = WireText::from("c");
        let send = WireText::from("s");
        let snapshot = w(r#"{"kind":"event","source":"sessions_v2","type":"tool_snapshot","sequence":1,"timestamp_ms":10,"data":{"ready":true,"turn_id":{"$hh_type":"bigint","value":"1"},"tool_index":{"$hh_type":"bigint","value":"0"},"tool_call":{"id":"todo","function":{"name":"todowrite","arguments":{"todos":[{"content":"Task","status":"in_progress","priority":"high"}]}}}}}"#);
        let result = w(r#"{"kind":"event","source":"sessions_v2","type":"tool_result","sequence":2,"timestamp_ms":11,"data":{"turn_id":{"$hh_type":"bigint","value":"1"},"call_id":"todo","result":{"tool_call_id":"todo","content":"{\"ok\":true,\"value\":{}}"}}}"#);
        assert_eq!(d.push(&owner, &send, &[snapshot, result]).unwrap(), 2);
        let rows = d.rows(&owner);
        assert_eq!(rows.len(), 1);
        assert_eq!(string(&rows[0], "name"), Some("todowrite"));
        assert_eq!(string(&rows[0], "sendId"), Some("s"));
        assert_eq!(rows[0].get("payload").unwrap().get("todos").unwrap().as_array().unwrap().len(), 1);
        assert_eq!(string(rows[0].get("lifecycle").unwrap(), "status"), Some("completed"));
        assert!(d.errors().is_empty());
    }
    #[test]
    fn real_tool_snapshot_result_and_native_delivery_order() {
        let mut d = dispatcher();
        let owner = WireText::from("c");
        let send = WireText::from("s");
        let snapshot = w(
            r#"{"kind":"event","source":"sessions_v2","type":"tool_snapshot","sequence":1,"timestamp_ms":10,"data":{"ready":true,"turn_id":1,"tool_index":0,"tool_call":{"id":"call","function":{"name":"TerminalRun","arguments":{"command":"echo ok"}}}}}"#,
        );
        let start = w(
            r#"{"kind":"event","source":"sessions_v2","type":"terminal_started","sequence":2,"timestamp_ms":11,"data":{"tool_call_id":"call","terminal_id":"term-1","pty":false}}"#,
        );
        let result = w(
            r#"{"kind":"event","source":"sessions_v2","type":"tool_result","sequence":3,"timestamp_ms":12,"data":{"call_id":"call","result":{"tool_call_id":"call","content":"{\"ok\":true,\"value\":{\"terminalId\":\"term-1\",\"status\":\"running\"}}"}}}"#,
        );
        assert_eq!(d.push(&owner, &send, &[snapshot, start]).unwrap(), 2);
        assert!(d.owns_active_terminal_run(&owner, &send, &"call".into(), &"term-1".into()));
        assert_eq!(d.push(&owner, &send, &[result]).unwrap(), 1);
        assert_eq!(
            string(d.rows(&owner)[0].get("lifecycle").unwrap(), "status"),
            Some("running")
        );
        let n = native(&owner, &"term-1".into());
        let output = TerminalBatch {
            stream_id: "s".into(),
            after: 0,
            through: 1,
            frames: vec![TerminalFrame {
                native: n.clone(),
                kind: TerminalFrameKind::Output,
                bytes_base64: "YQ==".into(),
                started_at_ms: None,
                finished_at_ms: None,
            }],
        };
        d.terminal(&owner, &output).unwrap();
        assert_eq!(
            string(d.rows(&owner)[0].get("lifecycle").unwrap(), "status"),
            Some("running")
        );
        let completion = TerminalBatch {
            stream_id: "s".into(),
            after: 1,
            through: 2,
            frames: vec![TerminalFrame {
                native: n,
                kind: TerminalFrameKind::Completed,
                bytes_base64: String::new(),
                started_at_ms: None,
                finished_at_ms: None,
            }],
        };
        d.terminal(&owner, &completion).unwrap();
        assert_eq!(
            string(d.rows(&owner)[0].get("lifecycle").unwrap(), "status"),
            Some("completed")
        );
        assert!(d.errors().is_empty());
    }
    #[test]
    fn late_completion_clock_updates_batch_result_without_mutating_tool_result() {
        let mut d = dispatcher();
        let owner = WireText::from("c");
        let send = WireText::from("s");
        let snapshot = w(r#"{"kind":"event","source":"sessions_v2","type":"tool_snapshot","sequence":1,"timestamp_ms":10,"data":{"ready":true,"turn_id":1,"tool_index":0,"tool_call":{"id":"call","function":{"name":"TerminalRun","arguments":{"commands":["sleep"],"pty":false}}}}}"#);
        let start = w(r#"{"kind":"event","source":"sessions_v2","type":"terminal_started","sequence":2,"timestamp_ms":11,"data":{"tool_call_id":"call","terminal_id":"term-1","command_index":0,"pty":false}}"#);
        let result = w(r#"{"kind":"event","source":"sessions_v2","type":"tool_result","sequence":3,"timestamp_ms":12,"data":{"call_id":"call","result":{"tool_call_id":"call","content":"{\"ok\":true,\"value\":{\"batch\":true,\"commands\":[{\"terminalId\":\"term-1\",\"status\":\"running\",\"running\":true,\"startedAtMs\":11}]}}"}}}"#);
        d.push(&owner,&send,&[snapshot,start,result.clone()]).unwrap();
        let completion = TerminalBatch { stream_id:"stream".into(), after:0, through:1,
            frames: vec![TerminalFrame { native:native(&owner,&"term-1".into()), kind:TerminalFrameKind::Completed,
                bytes_base64:String::new(), started_at_ms:Some(11), finished_at_ms:Some(432221) }] };
        d.terminal(&owner,&completion).unwrap();
        let rows=d.rows(&owner);
        let entry=&rows[0].get("payload").unwrap().get("result").unwrap().get("commands").unwrap().as_array().unwrap()[0];
        assert_eq!(entry.get("startedAtMs").unwrap().to_json(),"11");
        assert_eq!(entry.get("finishedAtMs").unwrap().to_json(),"432221");
        assert_eq!(entry.get("running").and_then(W::as_bool),Some(false));
        assert!(d.calls.values().next().unwrap().result.as_ref().unwrap().get("value").unwrap().get("commands").unwrap().as_array().unwrap()[0].get("finishedAtMs").is_none());
        d.terminal(&owner,&completion).unwrap();
        assert_eq!(rows,d.rows(&owner));
    }
    #[tokio::test]
    async fn ack_failure_propagates_and_replay_does_not_duplicate_bytes() {
        use std::sync::Mutex;
        struct Inbox {
            batch: TerminalBatch,
            acks: Mutex<Vec<u64>>,
            fail: Mutex<bool>,
        }
        impl TerminalInbox for Inbox {
            fn read_batch(&self, _: WireText) -> BoxFuture<'_, DispatchResult<TerminalBatch>> {
                Box::pin(async { Ok(self.batch.clone()) })
            }
            fn ack(&self, _: WireText, c: u64) -> BoxFuture<'_, DispatchResult<()>> {
                Box::pin(async move {
                    self.acks.lock().unwrap().push(c);
                    let mut f = self.fail.lock().unwrap();
                    if *f {
                        *f = false;
                        Err(error("actual ACK failure"))
                    } else {
                        Ok(())
                    }
                })
            }
        }
        let mut d = dispatcher();
        let owner = "a".into();
        let n = native(&owner, &"term-1".into());
        let inbox = Inbox {
            batch: TerminalBatch {
                stream_id: "s".into(),
                after: 0,
                through: 1,
                frames: vec![TerminalFrame {
                    native: n.clone(),
                    kind: TerminalFrameKind::Output,
                    bytes_base64: "YQ==".into(),
                    started_at_ms: None,
                    finished_at_ms: None,
                }],
            },
            acks: Mutex::new(vec![]),
            fail: Mutex::new(true),
        };
        assert!(d.dispatch_terminal(&owner, &inbox).await.is_err());
        d.dispatch_terminal(&owner, &inbox).await.unwrap();
        assert_eq!(*inbox.acks.lock().unwrap(), vec![1, 1]);
        assert_eq!(d.commands.get(&native_key(&n)).unwrap().ansi_base64, "YQ==");
    }
}
