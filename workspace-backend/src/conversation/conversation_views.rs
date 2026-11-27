//! Chat-owned view lifecycle and render projection. Ports are external owners;
//! this module never writes durable history or manufactures a Session seal.
//! Synchronous notify must be nonblocking and must not reenter this owner.
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireObject, WireText, WireValue as W},
    timeline_window::TimelineWindow,
};
use futures_util::future::{BoxFuture, FutureExt, Shared};
use super::history_stream::{Bounds, Range};
use indexmap::IndexMap;
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex, MutexGuard},
};
use tokio::sync::oneshot;

// Root supplies normalized stable render rows. Chat owns the original
// 120-row page and 240-row viewport policy.
const PAGE: usize = 120;
const MAX_ROWS: usize = 240;
const MAX_LIVE_ROWS: usize = MAX_ROWS;
const MAX_SEALS: usize = 8192;
const SEAL_BATCH: usize = 256;
pub type ViewResult<T = W> = Result<T, WireHhError>;
type Opening = Shared<BoxFuture<'static, ViewResult>>;
type Pair = (WireText, WireText);

/// The service/Root boundary. Every asynchronous port returns the original
/// structured failure, including its diagnostic data and recursive causes.
pub trait ConversationViewPorts: Send + Sync + 'static {
    fn read_history(&self, conversation: WireText, range: Range) -> BoxFuture<'_, ViewResult>;
    fn read_send_states(
        &self,
        conversation: WireText,
        sends: Vec<WireText>,
    ) -> BoxFuture<'_, ViewResult>;
    fn service_handle(&self, method: &'static str, input: W) -> BoxFuture<'_, ViewResult>;
    fn file_change_rows(&self, conversation: WireText, sends: Vec<String>) -> BoxFuture<'_, ViewResult<Vec<W>>>;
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
    pages: VecDeque<HistoryPage>,
    revision: u64,
    window: TimelineWindow,
    loading: bool,
    opening: Opening,
}
struct HistoryPage {
    bounds: Bounds,
    // Only normalized Root rows own range identities. Local files have no
    // Root ordinal until a durable Root projection contract exists.
    rows: Vec<W>,
    local_files: Vec<W>,
}
fn is_file_change(row: &W) -> bool {
    row.get("type").and_then(W::as_str) == Some("file_changes")
}
impl View {
    fn edges(&self) -> (bool, bool) {
        (self.pages.front().is_some_and(|p| p.bounds.older),
         self.pages.back().is_some_and(|p| p.bounds.newer))
    }
    fn durable(&self) -> impl Iterator<Item = &W> {
        self.pages.iter().flat_map(|p| &p.rows)
    }
    /// Do not split a Chat-only card from its Root duration at the window
    /// boundary. The next adjacent request can then recover the whole pair.
    fn trim(&self, rows: &mut Vec<W>, maximum: usize, older: bool) -> bool {
        if rows.len() <= maximum { return false; }
        let local_only = |row: &W| is_file_change(row)
            && self.pages.iter().any(|p| p.local_files.iter().any(|r| row_id(r) == row_id(row)))
            && !self.durable().any(|r| row_id(r) == row_id(row));
        let cut = if older { maximum } else { rows.len() - maximum };
        let split = local_only(&rows[cut - 1]) && member(&rows[cut - 1], "sendId")
            .is_some_and(|send| duration(&rows[cut], send));
        if older { rows.truncate(cut - usize::from(split)); }
        else { rows.drain(..cut + usize::from(split)); }
        true
    }
    /// Evict precisely the rows trimmed from the visible window, retaining
    /// actual normalized IDs as cursor anchors even on a partial range.
    fn retain_window(&mut self, rows: &[W], older: bool, newer: bool) {
        let ids: std::collections::HashSet<_>=rows.iter().filter_map(row_id).collect();
        for page in &mut self.pages {
            page.rows.retain(|r|row_id(r).is_some_and(|id|ids.contains(id)));
            page.local_files.retain(|r|row_id(r).is_some_and(|id|ids.contains(id)));
            if let Some(id)=page.rows.first().and_then(row_id).and_then(WireText::as_str) {
                page.bounds.first_id=Some(id.to_owned());
            }
            if let Some(id)=page.rows.last().and_then(row_id).and_then(WireText::as_str) {
                page.bounds.last_id=Some(id.to_owned());
            }
        }
        // An all-live tail still needs a real durable anchor until the next
        // seal refresh. Do not manufacture a Root cursor for a live-only row.
        if self.pages.iter().any(|p|!p.rows.is_empty()) {self.pages.retain(|p|!p.rows.is_empty());}
        else {while self.pages.len()>1 {self.pages.pop_front();}}
        if let Some(front)=self.pages.front_mut() {front.bounds.older=older;}
        if let Some(back)=self.pages.back_mut() {back.bounds.newer=newer;}
        self.window.replace_range(rows,older,newer);
    }
}
fn page_result(mutations: Vec<W>, direction: Option<&str>, request: u64, older: bool, newer: bool) -> W {
    let mut value = batch(mutations);
    if let Some(direction) = direction { put(&mut value, "direction", string(direction)); }
    put(&mut value, "response", obj([
        ("requestId", number(request)),
        ("hasMore", W::Bool(if direction == Some("newer") { newer } else { older })),
        ("hasOlder", W::Bool(older)), ("hasNewer", W::Bool(newer)),
    ]));
    value
}
/// Preserve mounted stable IDs when an adjacent range overlaps the viewport.
/// An uncommon non-edge replacement still retains the exact ordered snapshot.
fn page_mutations(previous: &[WireText], rows: &[W], older: bool) -> Vec<W> {
    let next: Vec<_> = rows.iter().filter_map(row_id).cloned().collect();
    let overlap = (0..=previous.len().min(next.len())).rev().find(|&n| {
        if older { previous[..n] == next[next.len()-n..] }
        else { previous[previous.len()-n..] == next[..n] }
    }).unwrap_or(0);
    let removed = previous.len() - overlap;
    let added = next.len() - overlap;
    if rows.len() != next.len() || next.iter().filter(|id| previous.contains(id)).count() != overlap {
        return vec![obj([("type",string("clear"))]),append(rows.to_vec())];
    }
    let mut changes = vec![if older {
        obj([("type",string("prepend")),("items",array(rows[..added].to_vec()))])
    } else { append(rows[overlap..].to_vec()) }];
    if removed > 0 {
        changes.push(if older { obj([("type",string("trim_end")),("count",number(removed as u64))]) }
            else { trim_start(removed) });
    }
    changes
}

#[derive(Default)]
struct State {
    views: IndexMap<WireText, View>,
    primary: Option<WireText>,
    live: HashMap<WireText, IndexMap<WireText, W>>,
    live_overflow: std::collections::HashSet<WireText>,
    refreshing: std::collections::HashSet<WireText>,
    activities: IndexMap<Pair, W>,
    // UI-only terminal evidence. Never turns a live lease into a sealed Send.
    presentation_ended: std::collections::HashSet<Pair>,
    // Normal native completion awaiting the durable Send receipt. This is
    // presentation evidence only; it never releases the executor lease.
    finalizing: HashMap<Pair, W>,
    // Latest explicit cancellation evidence for an unsealed Send. Replays
    // and viewport snapshots must not infer it from a generic HTTP failure.
    cancel_lifecycle: HashMap<Pair, W>,
    usages: HashMap<WireText, W>,
    error_notices: HashMap<WireText, VecDeque<W>>,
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
        let Some(view) = self.views.shift_remove(id) else { return false; };
        if self.primary.as_ref() == Some(id) {
            self.primary = None;
        }
        if !self.views.values().any(|v| v.conversation == view.conversation) &&
            !self.activities.iter().any(|((c,_),a)| c == &view.conversation && a.get("status").and_then(W::as_str) == Some("running")) {
            self.live.remove(&view.conversation);
            self.live_overflow.remove(&view.conversation);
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
            .durable()
            .map(|row| {
                (
                    member(row, "id").cloned(),
                    self.apply_seal(&view.conversation, row.clone()),
                )
            })
            .collect();
        // Merge after all Root rows are present: a local card can share its ID
        // with a legacy durable row on another retained page. Keep that row's
        // original position, or attach the new card just before its duration.
        for file in view.pages.iter().flat_map(|p| &p.local_files) {
            let key = row_id(file).cloned();
            if let Some(existing) = rows.get(&key) {
                if is_file_change(existing) && member(existing, "sendId") == member(file, "sendId") {
                    rows.insert(key, file.clone());
                }
            } else if let Some(send) = member(file, "sendId") {
                if let Some(index) = rows.values().position(|r| duration(r, send)) {
                    rows.shift_insert(index, key, file.clone());
                }
            }
        }
        if let Some(live) = self.live.get(&view.conversation) {
            for (id, row) in live {
                if view.edges().1 && !rows.contains_key(&Some(id.clone())) { continue; }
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
        self.live_overflow.remove(conversation);
        self.refreshing.remove(conversation);
        self.usages.remove(conversation);
        self.error_notices.remove(conversation);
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
        range: Range,
    ) -> ViewResult<HistoryPage> {
        let count=range.count;
        let projection = self.inner.ports.read_history(conversation.clone(), range).await?;
        let bounds = Bounds::parse(projection.get("bounds")
            .ok_or_else(|| fault("history", "Missing Root range completion"))?)?;
        let projected = projection
            .get("rows")
            .and_then(W::as_array)
            .ok_or_else(|| fault("history", "Invalid Chat history projection"))?;
        let rows: Vec<W> = projected
            .iter()
            .map(|entry| {
                entry
                    .get("row")
                    .filter(|r| r.as_object().is_some())
                    .cloned()
                    .ok_or_else(|| fault("history", "Invalid Chat history projection row"))
            })
            .collect::<ViewResult<_>>()?;
        if rows.len()>count ||
            rows.first().and_then(row_id).and_then(WireText::as_str)!=bounds.first_id.as_deref() ||
            rows.last().and_then(row_id).and_then(WireText::as_str)!=bounds.last_id.as_deref() {
            return Err(fault("history","Normalized range row count or identity mismatch"));
        }
        let file_sends: indexmap::IndexSet<String> = rows.iter()
            .filter(|r| is_file_change(r) || r.get("type").and_then(W::as_str) == Some("session_duration"))
            .filter_map(|row| row.get("sendId").and_then(W::as_str).map(str::to_owned)).collect();
        let local = if files {
            self.inner.ports.file_change_rows(conversation.clone(),file_sends.into_iter().collect()).await?
        } else { vec![] };
        let mut local_files = IndexMap::new();
        for row in local {
            if row.as_object().is_none() {
                return Err(fault("history", "Invalid file change row"));
            }
            let (Some(id), Some(send)) = (row_id(&row).cloned(), member(&row, "sendId")) else { continue; };
            if !is_file_change(&row) || member(&row, "conversationId") != Some(conversation) {
                continue;
            }
            if rows.iter().any(|r| duration(r, send) || (is_file_change(r)
                && row_id(r) == Some(&id) && member(r, "sendId") == Some(send))) {
                local_files.insert(id, row);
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
        let rows = if state.generation(conversation) == generation {
            rows
                .into_iter()
                .map(|row| state.apply_seal(conversation, row))
                .collect()
        } else {
            rows
        };
        Ok(HistoryPage { bounds, rows, local_files: local_files.into_values().collect() })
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
                        pages: VecDeque::new(),
                        revision: 0,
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
        let durable = self.load(conversation, generation, true, Range::latest(PAGE)).await?;
        {
            let mut state = self.state();
            if !state.same(id, identity) {
                return Ok(selection);
            }
            state.views.get_mut(id).expect("owned view").pages.push_back(durable);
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
            let mut rows = state.rows(state.views.get(id).expect("owned view"));
            let view = state.views.get_mut(id).expect("owned view");
            let (mut older,newer) = view.edges();
            if view.trim(&mut rows, PAGE, false) {older=true;}
            view.retain_window(&rows, older, newer);
            let change = page_result(vec![obj([("type",string("clear"))]),append(rows)], None, 0, older, newer);
            // Publish and transition in one critical section: a live event
            // cannot slip between initial render and the loaded flag.
            self.notify(render(conversation, id, change));
            view.loading = false;
        }
        Ok(selection)
    }

    async fn page(&self, input: &W) -> ViewResult {
        let (Some(id), Some(conversation)) = (member(input, "viewId"), member(input, "conversationId")) else {
            return Ok(W::Bool(false));
        };
        let request = input.get("page").ok_or_else(|| fault("page","Missing page request"))?;
        let direction = request.get("direction").and_then(W::as_str)
            .filter(|s| matches!(*s, "older" | "newer"))
            .ok_or_else(|| fault("page", "Invalid page direction"))?;
        let older = direction == "older";
        let request_id = request.get("requestId").and_then(W::as_number).and_then(|n| n.safe_u64())
            .ok_or_else(|| fault("page","Invalid page request identity"))?;
        let (identity, revision, generation, range) = {
            let mut state = self.state();
            let generation = state.generation(conversation);
            let Some(view) = state.views.get_mut(id).filter(|v| &v.conversation == conversation && !v.loading) else {
                return Ok(W::Bool(false));
            };
            let (has_older, has_newer) = view.edges();
            if !(if older { has_older } else { has_newer }) {
                return Ok(page_result(vec![], Some(direction), request_id, has_older, has_newer));
            }
            let edge = if older { view.pages.front() } else { view.pages.back() }
                .ok_or_else(|| fault("page","Missing owned history range"))?;
            let boundary = if older { edge.bounds.first_id.clone() } else { edge.bounds.last_id.clone() }
                .ok_or_else(|| fault("page","Missing Root cursor for continuation"))?;
            let range = Range {
                selector: if older {"before"} else {"after"},
                start: Some(boundary),
                // Stable normalized row identities survive a new revision.
                // Request a fresh range explicitly, never retry a stale pin.
                snapshot: None,
                revision: None,
                count: PAGE,
            };
            view.revision = view.revision.checked_add(1).expect("page revision exhausted");
            (view.identity, view.revision, generation, range)
        };
        let page = self.load(conversation, generation, true, range).await?;
        let mut state = self.state();
        let Some(view) = state.views.get_mut(id).filter(|v| v.identity == identity && v.revision == revision) else {
            return Ok(W::Bool(false));
        };
        let previous = view.window.ids();
        if page.bounds.first_id.is_none() {
            // Root proved an empty continuation; preserve the existing range
            // identity for later calls while applying the requested edge proof.
            if older {
                if let Some(edge) = view.pages.front_mut() { edge.bounds.older = page.bounds.older; }
            } else if let Some(edge) = view.pages.back_mut() { edge.bounds.newer = page.bounds.newer; }
        } else if older {
            // A requested adjacent range must not overlap retained durable IDs.
            if page.rows.iter().any(|r|view.durable().any(|old|row_id(r)==row_id(old))) {
                return Err(fault("page","Root adjacent normalized range overlaps retained rows"));
            }
            view.pages.push_front(page);
        } else {
            if page.rows.iter().any(|r|view.durable().any(|old|row_id(r)==row_id(old))) {
                return Err(fault("page","Root adjacent normalized range overlaps retained rows"));
            }
            view.pages.push_back(page);
        }
        let mut rows = state.rows(state.views.get(id).expect("owned view"));
        let view = state.views.get_mut(id).expect("owned view");
        let (mut has_older,mut has_newer) = view.edges();
        if view.trim(&mut rows, MAX_ROWS, older) {
            if older {has_newer=true;}
            else {has_older=true;}
        }
        let mutations = page_mutations(&previous, &rows, older);
        view.retain_window(&rows,has_older,has_newer);
        Ok(page_result(mutations, Some(direction), request_id, has_older, has_newer))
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
        let live = state
            .live
            .entry(conversation.clone())
            .or_default();
        live.insert(id.clone(), current.clone());
        if live.len() > MAX_LIVE_ROWS {
            live.shift_remove_index(0);
            state.live_overflow.insert(conversation.clone());
        }
        // Keep updates to already retained rows even when the active overlay
        // is subsequently released or its bounded cache replaces that ID.
        for view in state.views.values_mut().filter(|v| &v.conversation == conversation) {
            for page in &mut view.pages {
                if let Some(row) = page.rows.iter_mut().find(|r| row_id(r) == Some(&id)) {
                    *row = current.clone();
                }
                if let Some(row) = page.local_files.iter_mut().find(|r| row_id(r) == Some(&id)) {
                    *row = current.clone();
                }
            }
        }
        let views: Vec<_> = state.views.iter().filter(|(_,v)| &v.conversation == conversation && !v.loading)
            .map(|(id,_)| id.clone()).collect();
        for view_id in views {
            let view = state.views.get(&view_id).expect("owned view");
            let ids = view.window.ids();
            let (mut older,newer) = view.edges();
            let mut rows = state.rows(view);
            if view.trim(&mut rows, MAX_ROWS, false) {older=true;}
            let next: Vec<_> = rows.iter().filter_map(row_id).cloned().collect();
            let change = if ids == next && ids.contains(&id) {
                Some(update(&id, current.clone()))
            } else if (initial || ids.contains(&id)) && !newer {
                state.views.get_mut(&view_id).expect("owned view").retain_window(&rows,older,newer);
                if next.len() == ids.len()+1 && next.starts_with(&ids) {
                    Some(append(vec![current.clone()]))
                } else {
                    let mut mutations=page_mutations(&ids,&rows,false);
                    if ids.contains(&id) && next.contains(&id) {mutations.push(update(&id,current.clone()));}
                    Some(batch(mutations))
                }
            } else { None };
            if let Some(change) = change { self.notify(render(conversation, &view_id, change)); }
        }
    }

    /// A long active Send may replace rows in its small live overlay before
    /// the durable range includes them. Once Root seals that Send, reacquire
    /// the authoritative newest range so every evicted row is reachable
    /// through the new Root boundary, rather than an invented live cursor.
    fn start_tail_refresh(&self, state: &mut State, conversation: &WireText, send: &WireText) {
        let targets: Vec<_> = state.views.iter()
            .filter(|(_,v)| &v.conversation == conversation && !v.loading && !v.edges().1)
            .map(|(id,v)|(id.clone(),v.identity,v.revision)).collect();
        if targets.is_empty() || !state.refreshing.insert(conversation.clone()) {return;}
        let generation=state.generation(conversation);
        let conversation=conversation.clone();
        let send=send.clone();
        let owner=self.clone();
        tokio::spawn(async move {
            let result=owner.load(&conversation,generation,true,Range::latest(PAGE)).await;
            let mut state=owner.state();
            if state.generation(&conversation)!=generation {return;}
            state.refreshing.remove(&conversation);
            match result {
                Ok(page) => {
                    let eligible: Vec<_>=targets.into_iter().filter(|(id,identity,revision)|
                        state.views.get(id).is_some_and(|v| v.identity==*identity && v.revision==*revision && !v.edges().1)).collect();
                    if eligible.is_empty() {return;}
                    let completed: std::collections::HashSet<_> = state.activities.iter()
                        .filter(|((c,_),a)| c==&conversation && a.get("status").and_then(W::as_str)!=Some("running"))
                        .map(|((_,s),_)|s.clone()).collect();
                    if let Some(live)=state.live.get_mut(&conversation) {
                        live.retain(|_,r| member(r,"sendId").is_none_or(|s| s!=&send && !completed.contains(s)));
                    }
                    state.live_overflow.remove(&conversation);
                    for (id,_,_) in eligible {
                        let view=state.views.get_mut(&id).expect("eligible view");
                        view.pages.clear();
                        view.pages.push_back(HistoryPage {bounds:page.bounds.clone(),rows:page.rows.clone(),local_files:page.local_files.clone()});
                        let mut rows=state.rows(state.views.get(&id).expect("eligible view"));
                        let view=state.views.get_mut(&id).expect("eligible view");
                        let (mut older,newer)=view.edges();
                        if view.trim(&mut rows, MAX_ROWS, false) {older=true;}
                        view.retain_window(&rows,older,newer);
                        owner.notify(render(&conversation,&id,page_result(
                            vec![obj([("type",string("clear"))]),append(rows)],None,0,older,newer)));
                    }
                }
                Err(cause)=>owner.notify(obj([("type",string("error")),("error",error_value(WireHhError {
                    source:"chat_workspace".into(),operation:"history_tail_refresh".into(),kind:"dependency_error".into(),
                    message:"Could not refresh the sealed history tail".into(),
                    data:vec![obj([("conversationId",text(&conversation)),("sendId",text(&send))])],
                    causes:vec![cause],
                }))])),
            }
        });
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
            let result = owner.load(conversation, generation, false, Range::latest(PAGE)).await;
            let mut state = owner.state();
            if state.recovery.get(&pair) != Some(&generation)
                || state.generation(conversation) != generation
            {
                return;
            }
            state.recovery.remove(&pair);
            match result {
                Ok(page) => {
                    if let Some(row) = page.rows.into_iter().find(|row| duration(row, send)) {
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
        if name == "send_lifecycle" {
            if let (Some(conversation), Some(send)) = (member(&payload,"conversationId"), member(&payload,"sendId")) {
                let event = payload.get("event");
                let source = event.and_then(|e| e.get("source")).and_then(W::as_str);
                let kind = event.and_then(|e| e.get("type")).and_then(W::as_str);
                let data = event.and_then(|e| e.get("data"));
                let ended = matches!(payload.get("kind").and_then(W::as_str), Some("native_eof" | "send_finished" | "send_aborted" | "native_process_exited" | "workspace_send_failed" | "send_cancel_confirmed"))
                    || source == Some("sessions_v2") && matches!(kind, Some("session_finished" | "failed" | "cancel_finished"))
                    || source == Some("session_runtime") && (kind == Some("runtime_failed")
                        || kind == Some("command_finished") && data.and_then(|d| d.get("state")).and_then(W::as_str) == Some("closed")
                            && matches!(data.and_then(|d| d.get("command")).and_then(W::as_str), Some("close" | "cancel_session")));
                let key = (conversation.clone(), send.clone());
                let kind = payload.get("kind").and_then(W::as_str);
                let is_cancel = matches!(kind, Some("send_cancel_requested" | "send_cancel_failed" | "send_cancel_confirmed"));
                let settled = state.activities.get(&key).is_some_and(|v| v.get("status").and_then(W::as_str)!=Some("running"));
                if ended && !settled {
                    let normal = kind == Some("native_eof")
                        || source == Some("sessions_v2") && event.and_then(|e| e.get("type")).and_then(W::as_str) == Some("session_finished")
                        || source == Some("session_runtime") && event.and_then(|e| e.get("type")).and_then(W::as_str) == Some("command_finished")
                            && data.and_then(|d| d.get("command")).and_then(W::as_str) == Some("close");
                    if normal && (!state.presentation_ended.contains(&key) || state.finalizing.contains_key(&key)) {
                        let mut phase = state.finalizing.get(&key).cloned().unwrap_or_else(|| obj([]));
                        if kind == Some("native_eof") {
                            if let (Some(start), Some(end)) = (payload.get("sendStartedAtMs"), payload.get("sessionEndedAtMs")) {
                                put(&mut phase, "startedAtMs", start.clone());
                                put(&mut phase, "endedAtMs", end.clone());
                            }
                        }
                        state.finalizing.insert(key.clone(), phase);
                    } else if !normal && !(kind == Some("send_finished") && payload.get("status").and_then(W::as_str) == Some("completed")) {
                        state.finalizing.remove(&key);
                    }
                    state.presentation_ended.insert(key.clone());
                    let finalizing = state.finalizing.get(&key).cloned();
                    if let Some(activity) = state.activities.get_mut(&key) {
                        put(activity,"presentationEnded",W::Bool(true));
                        if let Some(phase) = finalizing { put(activity, "finalizing", phase); }
                        else if let W::Object(fields) = activity { fields.shift_remove(&WireText::from("finalizing")); }
                    }
                }
                let mut message = payload;
                put(&mut message,"type",string("send_lifecycle"));
                if is_cancel && !settled {
                    // SSE delivery is ordered, but a replay must not replace
                    // confirmed cancellation with a request/failure.
                    let replace = state.cancel_lifecycle.get(&key).is_none_or(|old| {
                        old.get("kind").and_then(W::as_str)!=Some("send_cancel_confirmed")
                            && !(old.get("cancelId")==message.get("cancelId")
                                && old.get("kind").and_then(W::as_str)==Some("send_cancel_failed")
                                && message.get("kind").and_then(W::as_str)==Some("send_cancel_requested"))
                    });
                    if replace {
                        state.cancel_lifecycle.insert(key.clone(),message.clone());
                        if let Some(activity) = state.activities.get_mut(&key) {
                            put(activity,"cancelLifecycle",message.clone());
                        }
                    }
                }
                self.notify(message);
            }
            return;
        }
        if name == "presentation.render" {
            if let (Some(conversation), Some(row)) =
                (member(&payload, "conversationId"), payload.get("row"))
            {
                let mut row = row.clone();
                if row.get("sendId").is_none() {
                    if let Some(send) = member(&payload,"sendId") {
                        put(&mut row,"sendId",text(send));
                    }
                }
                self.render_event_locked(
                    &mut state,
                    conversation,
                    row,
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
                        .or_else(|| view.durable().find(|row| duration(row, send)));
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
                if state.live_overflow.contains(conversation) {
                    self.start_tail_refresh(&mut state,conversation,send);
                } else if !exists {
                    self.start_recovery(&mut state, conversation, send);
                }
                if !state.views.values().any(|v| &v.conversation == conversation) {
                    state.live.remove(conversation);
                    state.live_overflow.remove(conversation);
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
                let mut payload = payload;
                if state.presentation_ended.contains(&key) {
                    put(&mut payload,"presentationEnded",W::Bool(true));
                }
                if payload.get("status").and_then(W::as_str) != Some("running") {
                    state.presentation_ended.remove(&key);
                    state.finalizing.remove(&key);
                    state.cancel_lifecycle.remove(&key);
                } else if let Some(frame) = state.cancel_lifecycle.get(&key) {
                    put(&mut payload,"cancelLifecycle",frame.clone());
                }
                if payload.get("status").and_then(W::as_str) == Some("running") {
                    if let Some(phase) = state.finalizing.get(&key) { put(&mut payload, "finalizing", phase.clone()); }
                }
                state.activities.insert(key, payload.clone());
                self.notify(obj([("type", string("activity")), ("activity", payload)]));
            }
            return;
        }
        if name == "context_usage" {
            if let (Some(conversation), Some(usage)) =
                (member(&payload, "conversationId"), payload.get("usage"))
            {
                let valid = |key| usage.get(key).and_then(W::as_number)
                    .and_then(|n| n.safe_u64()).is_some();
                if !conversation.utf16().is_empty() && valid("used") && valid("limit") {
                    state.usages.insert(conversation.clone(), usage.clone());
                    self.notify(obj([
                        ("type", string("context_usage")),
                        ("conversationId", text(conversation)),
                        ("usage", usage.clone()),
                    ]));
                }
            }
            return;
        }
        if name == "error" && payload.get("type").and_then(W::as_str) == Some("error") {
            if let (Some(conversation), Some(notice), Some(error)) = (member(&payload,"conversationId"), member(&payload,"noticeId"), payload.get("error")) {
                let notices = state.error_notices.entry(conversation.clone()).or_default();
                if notices.iter().any(|r| member(r,"id") == Some(notice)) { return; }
                notices.push_back(obj([("id",text(notice)),("error",error.clone())]));
                if notices.len()>8 { notices.pop_front(); }
            }
            self.notify(payload);
            return;
        }
        match name {
            "workspace_catalog" => {
                let mut message = obj([("type", string("catalog"))]);
                if let Some(conversations) = payload.get("conversations") {
                    put(&mut message, "conversations", conversations.clone());
                }
                if let Some(repositories) = payload.get("repositoryPaths") {
                    put(&mut message, "repositoryPaths", repositories.clone());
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
            | "workspace_access_requested"
            | "workspace_access_resolved"
            | "terminal_unsandboxed_requested"
            | "extension_deploy_requested"
            | "extension_deploy_resolved"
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
            Some("page") => self.page(&input).await,
            Some("release_view") => {
                let (Some(id), Some(conversation)) =
                    (member(&input, "viewId"), member(&input, "conversationId"))
                else {
                    return Ok(W::Bool(false));
                };
                let mut state = self.state();
                let Some(_) = state.own(id, conversation) else {
                    return Ok(W::Bool(false));
                };
                Ok(W::Bool(state.release(id)))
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
                let mut rows = state.rows(state.views.get(id).expect("owned view"));
                let activities: Vec<_> = state
                    .activities
                    .iter()
                    .filter(|((c, _), _)| c == conversation)
                    .map(|(_, v)| v.clone())
                    .collect();
                let activities = activities[activities.len().saturating_sub(64)..].to_vec();
                let view = state.views.get_mut(id).expect("owned view");
                let (mut older,newer) = view.edges();
                if view.trim(&mut rows, MAX_ROWS, false) {older=true;}
                view.retain_window(&rows,older,newer);
                let mut snapshot = obj([
                    ("conversationId", text(conversation)),
                    ("viewId", text(id)),
                    ("atTail", W::Bool(!newer)),
                    ("hasOlder", W::Bool(older)),
                    ("hasNewer", W::Bool(newer)),
                    ("rows", array(if newer { vec![] } else { rows })),
                    ("conversations", conversations),
                    ("status", string("")),
                    ("activities", array(activities)),
                ]);
                if let Some(usage) = state.usages.get(conversation) {
                    put(&mut snapshot, "usage", usage.clone());
                }
                put(&mut snapshot, "errorNotices", array(state.error_notices.get(conversation)
                    .map(|rows| rows.iter().cloned().collect()).unwrap_or_default()));
                Ok(snapshot)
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
