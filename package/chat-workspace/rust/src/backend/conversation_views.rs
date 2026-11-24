//! Chat-owned view lifecycle and render projection. Ports are external owners;
//! this module never writes durable history or manufactures a Session seal.
//! Synchronous notify must be nonblocking and must not reenter this owner.
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireObject, WireText, WireValue as W},
    timeline_window::{Direction, Mutation, TimelineWindow, WindowChange},
};
use futures_util::future::{BoxFuture, FutureExt, Shared};
use indexmap::IndexMap;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, MutexGuard},
};
use tokio::sync::oneshot;

const PAGE: usize = 120;
const MAX_ROWS: usize = 240;
const MAX_SEALS: usize = 8192;
const SEAL_BATCH: usize = 256;
pub type ViewResult<T = W> = Result<T, WireHhError>;
type Opening = Shared<BoxFuture<'static, ViewResult>>;
type Pair = (WireText, WireText);

/// The service/Root boundary. Every asynchronous port returns the original
/// structured failure, including its diagnostic data and recursive causes.
pub trait ConversationViewPorts: Send + Sync + 'static {
    fn read_history(&self, conversation: WireText) -> BoxFuture<'_, ViewResult>;
    fn read_send_states(
        &self,
        conversation: WireText,
        sends: Vec<WireText>,
    ) -> BoxFuture<'_, ViewResult>;
    fn service_handle(&self, method: &'static str, input: W) -> BoxFuture<'_, ViewResult>;
    fn file_change_rows(&self, conversation: WireText) -> BoxFuture<'_, ViewResult<Vec<W>>>;
    fn desktop_bootstrap(
        &self,
        known_model_catalog_token: Option<W>,
        activities: Vec<W>,
    ) -> BoxFuture<'_, ViewResult>;
    fn desktop_request(&self, input: W) -> BoxFuture<'_, ViewResult>;
    /// Called synchronously in owner order; no waiting/reentrancy.
    fn notify(&self, payload: W);
}

fn obj<const N: usize>(fields: [(&str, W); N]) -> W {
    W::Object(fields.into_iter().map(|(k, v)| (k.into(), v)).collect())
}
fn string(value: &str) -> W {
    W::String(value.into())
}
fn text(value: &WireText) -> W {
    W::String(value.clone())
}
fn number(value: u64) -> W {
    W::from(serde_json::Value::from(value))
}
fn array(values: Vec<W>) -> W {
    W::Array(values)
}
fn member<'a>(value: &'a W, name: &str) -> Option<&'a WireText> {
    value.get(name).and_then(W::as_text)
}
fn put(value: &mut W, name: &str, field: W) {
    if let W::Object(object) = value {
        object.insert(name.into(), field);
    }
}
fn fault(operation: &str, message: &str) -> WireHhError {
    HhError::new("chat_workspace", operation, "state_error", message).into()
}
fn required(value: &W, name: &str, op: &str) -> ViewResult<WireText> {
    member(value, name)
        .cloned()
        .ok_or_else(|| fault(op, &format!("Missing or invalid {name}")))
}
fn positive_decimal(value: Option<&W>) -> bool {
    value.and_then(W::as_str).is_some_and(|s| {
        let mut bytes = s.bytes();
        matches!(bytes.next(), Some(b'1'..=b'9')) && bytes.all(|b| b.is_ascii_digit())
    })
}
fn duration(row: &W, send: &WireText) -> bool {
    row.get("type").and_then(W::as_str) == Some("session_duration")
        && member(row, "sendId") == Some(send)
}
fn row_id(row: &W) -> Option<&WireText> {
    member(row, "id").filter(|id| id.as_str() != Some(""))
}
fn update(id: &WireText, row: W) -> W {
    obj([("type", string("update")), ("id", text(id)), ("item", row)])
}
fn append(rows: Vec<W>) -> W {
    obj([("type", string("append")), ("items", array(rows))])
}
fn trim_start(count: usize) -> W {
    obj([
        ("type", string("trim_start")),
        ("count", number(count as u64)),
    ])
}
fn batch(mutations: Vec<W>) -> W {
    obj([("type", string("batch")), ("mutations", array(mutations))])
}
fn window_change(change: WindowChange<'_>) -> W {
    let WindowChange::Batch {
        mutations,
        direction,
        response,
    } = change;
    let mut value = batch(
        mutations
            .into_iter()
            .map(|m| match m {
                Mutation::Clear => obj([("type", string("clear"))]),
                Mutation::Append { items } => append(items.into_iter().cloned().collect()),
                Mutation::Prepend { items } => obj([
                    ("type", string("prepend")),
                    ("items", array(items.into_iter().cloned().collect())),
                ]),
                Mutation::TrimStart { count } => trim_start(count),
                Mutation::TrimEnd { count } => obj([
                    ("type", string("trim_end")),
                    ("count", number(count as u64)),
                ]),
            })
            .collect(),
    );
    if let Some(direction) = direction {
        put(
            &mut value,
            "direction",
            string(match direction {
                Direction::Older => "older",
                Direction::Newer => "newer",
            }),
        );
    }
    if let Some(r) = response {
        put(
            &mut value,
            "response",
            obj([
                ("requestId", number(r.request_id)),
                ("hasMore", W::Bool(r.has_more)),
                ("hasOlder", W::Bool(r.has_older)),
                ("hasNewer", W::Bool(r.has_newer)),
            ]),
        );
    }
    value
}
fn render(conversation: &WireText, view: &WireText, change: W) -> W {
    obj([
        ("type", string("render")),
        ("conversationId", text(conversation)),
        ("viewId", text(view)),
        ("change", change),
    ])
}
fn error_value(error: WireHhError) -> W {
    obj([
        ("source", W::String(error.source)),
        ("operation", W::String(error.operation)),
        ("type", W::String(error.kind)),
        ("message", W::String(error.message)),
        ("data", array(error.data)),
        (
            "causes",
            array(error.causes.into_iter().map(error_value).collect()),
        ),
    ])
}

struct View {
    conversation: WireText,
    identity: u64,
    durable: Vec<W>,
    window: TimelineWindow,
    loading: bool,
    opening: Opening,
}

#[derive(Default)]
struct State {
    views: IndexMap<WireText, View>,
    primary: Option<WireText>,
    live: HashMap<WireText, IndexMap<WireText, W>>,
    activities: IndexMap<Pair, W>,
    seals: IndexMap<Pair, Option<W>>,
    recovery: HashMap<Pair, u64>,
    generations: HashMap<WireText, u64>,
    next_identity: u64,
}
impl State {
    fn generation(&self, conversation: &WireText) -> u64 {
        self.generations.get(conversation).copied().unwrap_or(0)
    }
    fn own(&self, id: &WireText, conversation: &WireText) -> Option<&View> {
        self.views
            .get(id)
            .filter(|v| &v.conversation == conversation)
    }
    fn same(&self, id: &WireText, identity: u64) -> bool {
        self.views.get(id).is_some_and(|v| v.identity == identity)
    }
    fn release(&mut self, id: &WireText) -> bool {
        if self.views.shift_remove(id).is_none() {
            return false;
        }
        if self.primary.as_ref() == Some(id) {
            self.primary = None;
        }
        true
    }
    fn remember_seal(&mut self, conversation: &WireText, send: &WireText, rating: Option<W>) {
        let stored = self
            .seals
            .entry((conversation.clone(), send.clone()))
            .or_default();
        if rating.is_some() {
            *stored = rating;
        }
        if self.seals.len() > MAX_SEALS {
            self.seals.shift_remove_index(0);
        }
    }
    fn apply_seal(&self, conversation: &WireText, mut row: W) -> W {
        if row.get("type").and_then(W::as_str) == Some("session_duration") {
            if let Some(send) = member(&row, "sendId") {
                if let Some(rating) = self.seals.get(&(conversation.clone(), send.clone())) {
                    put(&mut row, "finalized", W::Bool(true));
                    if let Some(rating) = rating {
                        put(&mut row, "rating", rating.clone());
                    }
                }
            }
        }
        row
    }
    fn rows(&self, view: &View) -> Vec<W> {
        // JS Map preserves original insertion position on replacement.
        let mut rows: IndexMap<Option<WireText>, W> = view
            .durable
            .iter()
            .map(|row| {
                (
                    member(row, "id").cloned(),
                    self.apply_seal(&view.conversation, row.clone()),
                )
            })
            .collect();
        if let Some(live) = self.live.get(&view.conversation) {
            for (id, row) in live {
                rows.insert(
                    Some(id.clone()),
                    self.apply_seal(&view.conversation, row.clone()),
                );
            }
        }
        rows.into_values().collect()
    }
    fn delete(&mut self, conversation: &WireText) {
        let ids: Vec<_> = self
            .views
            .iter()
            .filter(|(_, v)| &v.conversation == conversation)
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            self.release(&id);
        }
        self.live.remove(conversation);
        self.seals.retain(|(c, _), _| c != conversation);
        self.recovery.retain(|(c, _), _| c != conversation);
        // Keep activity history as in the original owner. Invalidate only
        // outstanding history/recovery publications, not the external Send.
        let generation = self.generations.entry(conversation.clone()).or_default();
        *generation = generation
            .checked_add(1)
            .expect("conversation generation exhausted");
    }
}

struct Inner<P> {
    ports: P,
    state: Mutex<State>,
}
pub struct ConversationViews<P> {
    inner: Arc<Inner<P>>,
}
impl<P> Clone for ConversationViews<P> {
    fn clone(&self) -> Self {
        Self {
            inner: Arc::clone(&self.inner),
        }
    }
}
impl<P: ConversationViewPorts> ConversationViews<P> {
    pub fn new(ports: P) -> Self {
        Self {
            inner: Arc::new(Inner {
                ports,
                state: Mutex::new(State::default()),
            }),
        }
    }
    fn state(&self) -> MutexGuard<'_, State> {
        self.inner
            .state
            .lock()
            .expect("conversation views state poisoned")
    }
    fn notify(&self, payload: W) {
        self.inner.ports.notify(payload);
    }

    async fn load(
        &self,
        conversation: &WireText,
        generation: u64,
        files: bool,
    ) -> ViewResult<Vec<W>> {
        let snapshot = self.inner.ports.read_history(conversation.clone()).await?;
        let events = snapshot
            .get("events")
            .and_then(W::as_array)
            .ok_or_else(|| fault("history", "Invalid Root conversation history"))?;
        let mut positioned = Vec::with_capacity(events.len());
        for (index, event) in events.iter().enumerate() {
            let mut event = event.clone();
            if event.as_object().is_none() {
                return Err(fault("history", "Invalid Root history event"));
            }
            if event.get("row_position").is_none_or(W::is_null) {
                put(&mut event, "row_position", number(index as u64 + 1));
            }
            positioned.push(event);
        }
        let projection = self
            .inner
            .ports
            .service_handle(
                "presentation.displayDelta",
                obj([
                    ("conversationId", text(conversation)),
                    ("initial", W::Bool(true)),
                    ("terminals", array(vec![])),
                    ("events", array(positioned)),
                ]),
            )
            .await?;
        let projected = projection
            .get("rows")
            .and_then(W::as_array)
            .ok_or_else(|| fault("history", "Invalid Chat history projection"))?;
        let local = if files {
            self.inner
                .ports
                .file_change_rows(conversation.clone())
                .await?
        } else {
            vec![]
        };
        let mut rows: Vec<W> = projected
            .iter()
            .map(|entry| {
                entry
                    .get("row")
                    .filter(|r| r.as_object().is_some())
                    .cloned()
                    .ok_or_else(|| fault("history", "Invalid Chat history projection row"))
            })
            .collect::<ViewResult<_>>()?;
        for row in local {
            if row.as_object().is_none() {
                return Err(fault("history", "Invalid file change row"));
            }
            if let Some(index) = rows
                .iter()
                .position(|candidate| member(candidate, "id") == member(&row, "id"))
            {
                rows[index] = row;
            } else {
                let send = member(&row, "sendId");
                let index = rows
                    .iter()
                    .rposition(|candidate| {
                        member(candidate, "sendId") == send || member(candidate, "inputId") == send
                    })
                    .map_or(rows.len(), |i| i + 1);
                rows.insert(index, row);
            }
        }
        let mut sends = indexmap::IndexSet::new();
        for row in &rows {
            if row.get("type").and_then(W::as_str) == Some("session_duration") {
                if let Some(send) = member(row, "sendId") {
                    sends.insert(send.clone());
                }
            }
        }
        let sends: Vec<_> = sends.into_iter().collect();
        for chunk in sends.chunks(SEAL_BATCH) {
            let response = self
                .inner
                .ports
                .read_send_states(conversation.clone(), chunk.to_vec())
                .await?;
            let states = response.as_object().ok_or_else(|| {
                fault("history", "Root returned invalid durable Send seal states")
            })?;
            let mut state = self.state();
            for send in chunk {
                let entry = states.get(send).ok_or_else(|| {
                    fault("history", "Root returned invalid durable Send seal state")
                })?;
                let sealed = entry.get("sealed").and_then(W::as_bool);
                let rating = entry
                    .get("feedback")
                    .filter(|v| v.is_null() || matches!(v.as_str(), Some("like" | "dislike")));
                if sealed.is_none()
                    || rating.is_none()
                    || (sealed == Some(true) && !positive_decimal(entry.get("through_position")))
                {
                    return Err(fault(
                        "history",
                        "Root returned invalid durable Send seal state",
                    ));
                }
                if sealed == Some(true) && state.generation(conversation) == generation {
                    state.remember_seal(conversation, send, rating.cloned());
                }
            }
        }
        let state = self.state();
        if state.generation(conversation) == generation {
            Ok(rows
                .into_iter()
                .map(|row| state.apply_seal(conversation, row))
                .collect())
        } else {
            Ok(rows)
        }
    }

    async fn open(&self, input: &W) -> ViewResult {
        let id = required(input, "viewId", "open")?;
        let conversation = required(input, "conversationId", "open")?;
        let secondary = input.get("secondary").and_then(W::as_bool).unwrap_or(false);
        let opening = {
            let mut state = self.state();
            if let Some(prior) = state.views.get(&id) {
                if prior.conversation != conversation {
                    return Err(fault("open", "View belongs to another conversation"));
                }
                prior.opening.clone()
            } else {
                let window = TimelineWindow::new(PAGE as f64, MAX_ROWS as f64, Some(false))
                    .map_err(WireHhError::from)?;
                if !secondary {
                    if let Some(primary) = state.primary.clone() {
                        state.release(&primary);
                    }
                    state.primary = Some(id.clone());
                }
                let identity = state.next_identity;
                state.next_identity = identity.checked_add(1).expect("view identity exhausted");
                let generation = state.generation(&conversation);
                let (tx, rx) = oneshot::channel();
                let opening = async move {
                    rx.await
                        .map_err(|_| fault("open", "Conversation open owner terminated"))?
                }
                .boxed()
                .shared();
                state.views.insert(
                    id.clone(),
                    View {
                        conversation: conversation.clone(),
                        identity,
                        durable: vec![],
                        window,
                        loading: true,
                        opening: opening.clone(),
                    },
                );
                let owner = self.clone();
                // Spawn once: cancellation of an individual request must not
                // cancel the shared opening or the underlying Send.
                tokio::spawn(async move {
                    let result = owner
                        .run_open(&id, &conversation, identity, generation, secondary)
                        .await;
                    {
                        let mut state = owner.state();
                        if state.same(&id, identity) {
                            if result.is_err() {
                                state.release(&id);
                            } else if let Some(view) = state.views.get_mut(&id) {
                                view.loading = false;
                            }
                        }
                    }
                    let _ = tx.send(result);
                });
                opening
            }
        };
        opening.await
    }

    async fn run_open(
        &self,
        id: &WireText,
        conversation: &WireText,
        identity: u64,
        generation: u64,
        secondary: bool,
    ) -> ViewResult {
        let selection = self
            .inner
            .ports
            .service_handle(
                "model.open",
                obj([("owner", obj([("id", text(conversation))]))]),
            )
            .await?;
        let durable = self.load(conversation, generation, true).await?;
        {
            let mut state = self.state();
            if !state.same(id, identity) {
                return Ok(selection);
            }
            state.views.get_mut(id).expect("owned view").durable = durable;
        }
        if !secondary {
            self.inner
                .ports
                .service_handle(
                    "conversation.select",
                    obj([("conversationId", text(conversation))]),
                )
                .await?;
        }
        let mut state = self.state();
        if state.same(id, identity) {
            let rows = state.rows(state.views.get(id).expect("owned view"));
            let view = state.views.get_mut(id).expect("owned view");
            let change = window_change(view.window.open(&rows));
            // Publish and transition in one critical section: a live event
            // cannot slip between initial render and the loaded flag.
            self.notify(render(conversation, id, change));
            view.loading = false;
        }
        Ok(selection)
    }

    fn render_event_locked(
        &self,
        state: &mut State,
        conversation: &WireText,
        row: W,
        initial: bool,
    ) {
        let Some(id) = row_id(&row).cloned() else {
            return;
        };
        let current = state.apply_seal(conversation, row);
        state
            .live
            .entry(conversation.clone())
            .or_default()
            .insert(id.clone(), current.clone());
        for (view_id, view) in &mut state.views {
            if &view.conversation != conversation || view.loading {
                continue;
            }
            let ids = view.window.ids();
            let change = if ids.contains(&id) {
                Some(update(&id, current.clone()))
            } else if initial && view.window.at_tail() {
                view.window.live(&current);
                let append = append(vec![current.clone()]);
                Some(if ids.len() >= MAX_ROWS {
                    batch(vec![append, trim_start(1)])
                } else {
                    append
                })
            } else {
                None
            };
            if let Some(change) = change {
                self.notify(render(conversation, view_id, change));
            }
        }
    }

    fn start_recovery(&self, state: &mut State, conversation: &WireText, send: &WireText) {
        if !state
            .views
            .values()
            .any(|v| &v.conversation == conversation)
        {
            return;
        }
        let pair = (conversation.clone(), send.clone());
        if state.recovery.contains_key(&pair) {
            return;
        }
        let generation = state.generation(conversation);
        state.recovery.insert(pair.clone(), generation);
        let owner = self.clone();
        tokio::spawn(async move {
            let (conversation, send) = &pair;
            let result = owner.load(conversation, generation, false).await;
            let mut state = owner.state();
            if state.recovery.get(&pair) != Some(&generation)
                || state.generation(conversation) != generation
            {
                return;
            }
            state.recovery.remove(&pair);
            match result {
                Ok(rows) => {
                    if let Some(row) = rows.into_iter().find(|row| duration(row, send)) {
                        owner.render_event_locked(&mut state, conversation, row, true);
                    }
                }
                Err(cause) => {
                    let error = WireHhError {
                        source: "chat_workspace".into(),
                        operation: "duration_restore".into(),
                        kind: "dependency_error".into(),
                        message: "Could not restore the sealed Session duration from Root history"
                            .into(),
                        data: vec![obj([
                            ("conversationId", text(conversation)),
                            ("sendId", text(send)),
                        ])],
                        causes: vec![cause], // preserve full original cause per repository contract
                    };
                    owner.notify(obj([
                        ("type", string("error")),
                        ("error", error_value(error)),
                    ]));
                }
            }
        });
    }

    /// Event entry point for already-admitted JSON domain payloads. Malformed
    /// identities are ignored; this owner does not perform arbitrary JS coercion.
    pub fn on_event(&self, name: &str, payload: W) {
        let mut state = self.state();
        if name == "presentation.render" {
            if let (Some(conversation), Some(row)) =
                (member(&payload, "conversationId"), payload.get("row"))
            {
                self.render_event_locked(
                    &mut state,
                    conversation,
                    row.clone(),
                    payload.get("initial").and_then(W::as_bool) == Some(true),
                );
            }
            return;
        }
        if name == "send_persisted" && positive_decimal(payload.get("throughPosition")) {
            if let (Some(conversation), Some(send)) = (
                member(&payload, "conversationId"),
                member(&payload, "sendId"),
            ) {
                state.remember_seal(conversation, send, payload.get("rating").cloned());
                let mut exists = false;
                if let Some(rows) = state.live.get(conversation) {
                    let changed: Vec<_> = rows
                        .iter()
                        .filter(|(_, row)| duration(row, send))
                        .map(|(id, row)| (id.clone(), state.apply_seal(conversation, row.clone())))
                        .collect();
                    exists = !changed.is_empty();
                    if let Some(rows) = state.live.get_mut(conversation) {
                        for (id, row) in changed {
                            rows.insert(id, row);
                        }
                    }
                }
                for (view_id, view) in &state.views {
                    if &view.conversation != conversation {
                        continue;
                    }
                    let found = state
                        .live
                        .get(conversation)
                        .and_then(|rows| rows.values().find(|row| duration(row, send)))
                        .or_else(|| view.durable.iter().find(|row| duration(row, send)));
                    if let Some(row) = found {
                        exists = true;
                        if !view.loading {
                            if let Some(id) =
                                row_id(row).filter(|id| view.window.ids().contains(id))
                            {
                                self.notify(render(
                                    conversation,
                                    view_id,
                                    update(id, state.apply_seal(conversation, row.clone())),
                                ));
                            }
                        }
                    }
                }
                if !exists {
                    self.start_recovery(&mut state, conversation, send);
                }
            }
        }
        if name == "activity" {
            if let (Some(conversation), Some(send)) = (
                member(&payload, "conversationId"),
                member(&payload, "sendId"),
            ) {
                let key = (conversation.clone(), send.clone());
                if state
                    .activities
                    .get(&key)
                    .is_some_and(|old| old.get("status").and_then(W::as_str) != Some("running"))
                    && payload.get("status").and_then(W::as_str) == Some("running")
                {
                    return;
                }
                state.activities.insert(key, payload.clone());
                self.notify(obj([("type", string("activity")), ("activity", payload)]));
            }
            return;
        }
        match name {
            "workspace_catalog" => {
                let mut message = obj([("type", string("catalog"))]);
                if let Some(conversations) = payload.get("conversations") {
                    put(&mut message, "conversations", conversations.clone());
                }
                self.notify(message);
            }
            "workspace_error" => self.notify(obj([("type", string("error")), ("error", payload)])),
            _ if payload.get("type").and_then(W::as_str) == Some(name) => self.notify(payload),
            "model_catalog"
            | "mcp_catalog"
            | "file_undo_result"
            | "file_undo_finished"
            | "send_persisted"
            | "ui_preferences_changed"
            | "context_usage"
            | "workspace_access_requested"
            | "workspace_access_resolved"
            | "terminal_unsandboxed_requested"
            | "terminal_unsandboxed_resolved"
            | "draft_queue"
            | "draft_confirmed" => {
                let mut message = WireObject::new();
                message.insert("type".into(), string(name));
                if let W::Object(payload) = payload {
                    message.extend(payload);
                }
                self.notify(W::Object(message));
            }
            _ => {}
        }
    }

    pub async fn request(&self, input: W) -> ViewResult {
        match input.get("method").and_then(W::as_str) {
            Some("bootstrap") => {
                let activities = self.state().activities.values().cloned().collect();
                self.inner
                    .ports
                    .desktop_bootstrap(input.get("knownModelCatalogToken").cloned(), activities)
                    .await
            }
            Some("activity_snapshot") => {
                Ok(array(self.state().activities.values().cloned().collect()))
            }
            Some("open") => self.open(&input).await,
            Some("release_view") | Some("page") => {
                let method = input.get("method").and_then(W::as_str).unwrap_or_default();
                let (Some(id), Some(conversation)) =
                    (member(&input, "viewId"), member(&input, "conversationId"))
                else {
                    return Ok(W::Bool(false));
                };
                let mut state = self.state();
                let Some(view) = state.own(id, conversation) else {
                    return Ok(W::Bool(false));
                };
                if method == "release_view" {
                    return Ok(W::Bool(state.release(id)));
                }
                if view.loading {
                    return Ok(W::Bool(false));
                }
                let rows = state.rows(view);
                let page = input.get("page");
                let direction = page
                    .and_then(|p| p.get("direction"))
                    .and_then(W::as_str)
                    .unwrap_or_default();
                let request_id = page
                    .and_then(|p| p.get("requestId"))
                    .and_then(W::as_number)
                    .and_then(|n| n.safe_u64())
                    .map_or(f64::NAN, |n| n as f64);
                let view = state.views.get_mut(id).expect("owned view");
                Ok(window_change(
                    view.window
                        .page(&rows, direction, request_id, false)
                        .map_err(WireHhError::from)?,
                ))
            }
            Some("resync") => {
                let (Some(id), Some(conversation)) =
                    (member(&input, "viewId"), member(&input, "conversationId"))
                else {
                    return Ok(W::Null);
                };
                let identity = {
                    let state = self.state();
                    let Some(view) = state.own(id, conversation).filter(|v| !v.loading) else {
                        return Ok(W::Null);
                    };
                    view.identity
                };
                let conversations = self
                    .inner
                    .ports
                    .service_handle("navigation.snapshot", obj([]))
                    .await?;
                let mut state = self.state();
                if !state.same(id, identity) {
                    return Ok(W::Null);
                }
                let rows = state.rows(state.views.get(id).expect("owned view"));
                let activities: Vec<_> = state
                    .activities
                    .iter()
                    .filter(|((c, _), _)| c == conversation)
                    .map(|(_, v)| v.clone())
                    .collect();
                let activities = activities[activities.len().saturating_sub(64)..].to_vec();
                let sync = state
                    .views
                    .get_mut(id)
                    .expect("owned view")
                    .window
                    .sync(&rows);
                Ok(obj([
                    ("conversationId", text(conversation)),
                    ("viewId", text(id)),
                    ("atTail", W::Bool(sync.at_tail)),
                    ("rows", array(sync.rows.to_vec())),
                    ("conversations", conversations),
                    ("status", string("")),
                    ("activities", array(activities)),
                ]))
            }
            Some("delete_conversation") => {
                let result = self.inner.ports.desktop_request(input).await?;
                if let Some(conversation) = member(&result, "deletedId") {
                    self.state().delete(conversation);
                }
                Ok(result)
            }
            _ => self.inner.ports.desktop_request(input).await,
        }
    }
}
