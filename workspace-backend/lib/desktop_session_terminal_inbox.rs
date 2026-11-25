//! Chat-owned in-process terminal inbox. Enqueue is the mailbox commit;
//! notification follows commit, so a consumer never observes a speculative push.
//! Producer barrier is a future external protocol capability, NOT present in Native v1.
use crate::backend::terminal_delta_worker::{
    DeltaKind, MAX_SAFE_CURSOR, TerminalDeltaBatch, TerminalDeltaFrame, TerminalDeltaWorker,
};
use crate::dependencies::error_contract::HhError;
use serde_json::Value;
use std::{
    collections::{BTreeSet, HashMap},
    sync::{Arc, Mutex, MutexGuard},
};
use tokio::sync::watch;
use uuid::Uuid;

fn err(op: &str, message: &str) -> HhError {
    HhError::new("desktop_terminal_inbox", op, "state_error", message)
}
pub fn valid_conversation_id(id: &str) -> bool {
    let b = id.as_bytes();
    !b.is_empty()
        && b.len() <= 160
        && b[0].is_ascii_alphanumeric()
        && b.iter()
            .all(|x| x.is_ascii_alphanumeric() || *x == b'_' || *x == b'-')
}
pub fn decode_terminal_delta(payload: &[u8]) -> Result<TerminalDeltaFrame, HhError> {
    let v: Value = serde_json::from_slice(payload)
        .map_err(|e| HhError::from_std_error("desktop_terminal_inbox", "decode", &e))?;
    if !v.is_object() {
        return Err(err("decode", "Terminal delta must be a JSON object"));
    }
    let frame: TerminalDeltaFrame = serde_json::from_value(v).map_err(|_| {
        err(
            "decode",
            "Terminal delta has an invalid terminal or conversation identity",
        )
    })?;
    validate_frame(&frame)?;
    Ok(frame)
}
fn validate_frame(f: &TerminalDeltaFrame) -> Result<(), HhError> {
    let b = f.bytes_base64.as_bytes();
    // Preserve the source's padded base64 lexical grammar (including nonzero unused bits).
    let body = b.iter().position(|x| *x == b'=').unwrap_or(b.len());
    let pad = b.len() - body;
    if !valid_conversation_id(&f.conversation_id)
        || !f.terminal_id.starts_with("term-")
        || b.len() % 4 != 0
        || pad > 2
        || !b[..body]
            .iter()
            .all(|x| x.is_ascii_alphanumeric() || *x == b'+' || *x == b'/')
        || !b[body..].iter().all(|x| *x == b'=')
        || (f.kind == DeltaKind::Completed && !b.is_empty())
        || !match (f.started_at_ms, f.finished_at_ms) {
            (None, None) => true,
            (Some(start), Some(end)) => f.kind == DeltaKind::Completed && start <= end && end <= 9_007_199_254_740_991,
            _ => false,
        }
    {
        return Err(err(
            "decode",
            "Terminal delta has an invalid terminal or conversation identity",
        ));
    }
    Ok(())
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProducerBarrier {
    pub conversation_id: String,
    pub stream_id: String,
    pub generation: u64,
    pub barrier_id: String,
    pub request_id: String,
    pub final_cursor: u64,
}
#[derive(Debug, Clone, Copy)]
pub struct InboxLimits {
    pub conversations: usize,
    pub frames: usize,
    pub bytes: usize,
}
impl Default for InboxLimits {
    fn default() -> Self {
        Self {
            conversations: 4096,
            frames: 65536,
            bytes: 64 * 1024 * 1024,
        }
    }
}
#[derive(Default)]
struct Lane {
    queue: TerminalDeltaWorker,
    barrier: Option<ProducerBarrier>,
    blocked: bool,
}
struct State {
    generation: u64,
    started: bool,
    closed: bool,
    transport_failure: Option<HhError>,
    continuity_lost: bool,
    owners: HashMap<String, usize>,
    loads: Vec<usize>,
    lanes: HashMap<String, Lane>,
    dirty: BTreeSet<String>,
    frames: usize,
    bytes: usize,
}
#[derive(Clone)]
pub struct TerminalDeltaInbox {
    pub address: String,
    pub endpoint: String,
    pub stream_id: String,
    limits: InboxLimits,
    state: Arc<Mutex<State>>,
    changed: watch::Sender<()>,
}
impl TerminalDeltaInbox {
    pub fn new(
        endpoint: String,
        address: Option<String>,
        worker_count: Option<usize>,
        limits: InboxLimits,
    ) -> Result<Self, HhError> {
        let address =
            address.unwrap_or_else(|| format!("desktop.terminal.delta.{}", Uuid::new_v4()));
        let count = worker_count.unwrap_or_else(|| {
            std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(2)
                .clamp(2, 4)
        });
        if endpoint.is_empty() || address.is_empty() || address.len() > 128 {
            return Err(err(
                "create",
                "Terminal delta inbox requires a valid Message Hub endpoint and address",
            ));
        }
        if !(1..=64).contains(&count) {
            return Err(err(
                "create",
                "Terminal delta worker count must be between 1 and 64",
            ));
        }
        if limits.conversations == 0 || limits.frames == 0 || limits.bytes == 0 {
            return Err(err("create", "Invalid terminal delta inbox capacity"));
        }
        let (changed, _) = watch::channel(());
        Ok(Self {
            address,
            endpoint,
            stream_id: Uuid::new_v4().to_string(),
            limits,
            changed,
            state: Arc::new(Mutex::new(State {
                generation: 0,
                started: false,
                closed: false,
                transport_failure: None,
                continuity_lost: false,
                owners: HashMap::new(),
                loads: vec![0; count],
                lanes: HashMap::new(),
                dirty: BTreeSet::new(),
                frames: 0,
                bytes: 0,
            })),
        })
    }
    fn lock(&self) -> Result<MutexGuard<'_, State>, HhError> {
        self.state
            .lock()
            .map_err(|_| err("state", "Terminal delta mailbox poisoned"))
    }
    pub fn subscribe(&self) -> watch::Receiver<()> {
        self.changed.subscribe()
    }
    fn signal(&self) {
        self.changed.send_replace(());
    }
    pub(crate) fn signal_consumer(&self) {
        self.signal();
    }
    /// Caller must have completed the actual Hub registration before publishing this generation.
    pub fn start_registered(&self) -> Result<u64, HhError> {
        let mut s = self.lock()?;
        if s.started || s.closed {
            return Err(err(
                "start",
                "Terminal delta inbox already started or closed",
            ));
        }
        s.started = true;
        s.generation = 1;
        Ok(1)
    }
    pub fn generation(&self) -> Result<u64, HhError> {
        Ok(self.lock()?.generation)
    }
    fn active(s: &State) -> Result<(), HhError> {
        if !s.started || s.closed {
            Err(err("state", "Terminal delta inbox is not active"))
        } else {
            Ok(())
        }
    }
    fn ensure_lane(&self, s: &mut State, id: &str) -> Result<usize, HhError> {
        if !valid_conversation_id(id) {
            return Err(err("worker", "Invalid conversation ID"));
        }
        if let Some(slot) = s.owners.get(id) {
            return Ok(*slot);
        }
        if s.owners.len() >= self.limits.conversations {
            return Err(err(
                "worker",
                "Terminal delta conversation capacity exceeded",
            ));
        }
        let slot = s
            .loads
            .iter()
            .enumerate()
            .min_by_key(|(_, n)| **n)
            .unwrap()
            .0;
        s.loads[slot] += 1;
        s.owners.insert(id.into(), slot);
        s.lanes.insert(id.into(), Lane::default());
        Ok(slot)
    }
    pub fn worker_for(&self, id: &str) -> Result<usize, HhError> {
        self.ensure_lane(&mut *self.lock()?, id)
    }
    pub fn worker_count(&self) -> Result<usize, HhError> {
        Ok(self.lock()?.loads.len())
    }
    pub fn ingest(&self, generation: u64, payload: &[u8]) -> Result<(), HhError> {
        self.enqueue(generation, decode_terminal_delta(payload)?)
    }
    pub fn enqueue(&self, generation: u64, frame: TerminalDeltaFrame) -> Result<(), HhError> {
        if self.try_enqueue(generation, frame)?.is_some() {
            return Err(HhError::new(
                "desktop_terminal_inbox",
                "push",
                "buffer_full",
                "Terminal delta buffer capacity exceeded before acceptance",
            ));
        }
        Ok(())
    }
    /// Some(frame) is definitive non-acceptance: ownership remains with caller.
    /// The same frame may be retried after an ACK frees capacity.
    pub(crate) fn try_enqueue(
        &self,
        generation: u64,
        frame: TerminalDeltaFrame,
    ) -> Result<Option<TerminalDeltaFrame>, HhError> {
        validate_frame(&frame)?;
        let mut s = self.lock()?;
        Self::active(&s)?;
        if generation != s.generation {
            return Err(err("push", "Stale terminal delta generation"));
        }
        if let Some(e) = &s.transport_failure {
            return Err(e.clone());
        }
        let id = frame.conversation_id.clone();
        self.ensure_lane(&mut s, &id)?;
        if s.lanes[&id].barrier.is_some() {
            let e = err("push", "Terminal delta arrived after producer barrier");
            s.continuity_lost = true;
            s.transport_failure = Some(e.clone());
            drop(s);
            self.signal();
            return Err(e);
        }
        let bytes = frame.retained_bytes();
        if bytes > self.limits.bytes {
            let mut e = err("push", "Terminal delta frame exceeds total inbox capacity");
            e.data
                .push(serde_json::json!({"frameBytes":bytes,"capacityBytes":self.limits.bytes}));
            return Err(e);
        }
        if s.lanes[&id].blocked {
            return Err(err(
                "push",
                "Terminal delta lane has unresolved presentation failure",
            ));
        }
        if s.frames >= self.limits.frames || bytes > self.limits.bytes.saturating_sub(s.bytes) {
            let (blocked_frames, blocked_bytes) = s
                .lanes
                .values()
                .filter(|lane| lane.blocked)
                .map(|lane| lane.queue.retained())
                .fold((0usize, 0usize), |(frames, bytes), (f, b)| {
                    (frames + f, bytes + b)
                });
            if blocked_frames >= self.limits.frames
                || bytes > self.limits.bytes.saturating_sub(blocked_bytes)
            {
                return Err(err(
                    "push",
                    "Terminal delta capacity cannot recover after presentation failure",
                ));
            }
            return Ok(Some(frame));
        }
        s.lanes.get_mut(&id).unwrap().queue.push(frame)?;
        s.frames += 1;
        s.bytes += bytes;
        s.dirty.insert(id);
        drop(s);
        self.signal();
        Ok(None)
    }
    pub fn peek(&self, id: &str) -> Result<Vec<TerminalDeltaFrame>, HhError> {
        let mut s = self.lock()?;
        Self::active(&s)?;
        self.ensure_lane(&mut s, id)?;
        Ok(s.lanes[id].queue.peek())
    }
    pub fn drain_compat(&self, id: &str) -> Result<Vec<TerminalDeltaFrame>, HhError> {
        self.peek(id)
    }
    pub fn read_batch(&self, id: &str) -> Result<TerminalDeltaBatch, HhError> {
        let mut s = self.lock()?;
        Self::active(&s)?;
        self.ensure_lane(&mut s, id)?;
        Ok(s.lanes.get_mut(id).unwrap().queue.batch(&self.stream_id))
    }
    pub fn ack(&self, id: &str, cursor: u64) -> Result<(), HhError> {
        let mut s = self.lock()?;
        Self::active(&s)?;
        self.ensure_lane(&mut s, id)?;
        let (count, bytes) = s.lanes.get_mut(id).unwrap().queue.ack(cursor)?;
        s.frames -= count;
        s.bytes -= bytes;
        if s.lanes[id].queue.through() > cursor {
            s.dirty.insert(id.into());
        }
        drop(s);
        self.signal();
        Ok(())
    }
    pub(crate) fn block_lane(&self, id: &str) -> Result<(), HhError> {
        let mut s = self.lock()?;
        Self::active(&s)?;
        self.ensure_lane(&mut s, id)?;
        s.lanes.get_mut(id).unwrap().blocked = true;
        drop(s);
        self.signal();
        Ok(())
    }
    pub fn take_ready(&self) -> Result<Vec<String>, HhError> {
        let mut s = self.lock()?;
        Self::active(&s)?;
        Ok(std::mem::take(&mut s.dirty).into_iter().collect())
    }
    /// A received and authenticated same-lane producer marker. Only an external
    /// transport that implements the new barrier contract may call this method.
    /// Native v1 output/completed JSON and command receipts never call it.
    pub fn record_producer_barrier(&self, proof: ProducerBarrier) -> Result<(), HhError> {
        let mut s = self.lock()?;
        Self::active(&s)?;
        if s.continuity_lost
            || s.transport_failure.is_some()
            || proof.generation != s.generation
            || proof.stream_id != self.stream_id
            || proof.barrier_id.is_empty()
            || proof.request_id.is_empty()
            || proof.final_cursor > MAX_SAFE_CURSOR
        {
            return Err(err(
                "barrier",
                "Invalid or unprovable terminal producer frontier",
            ));
        }
        let id = proof.conversation_id.clone();
        self.ensure_lane(&mut s, &id)?;
        let lane = s.lanes.get_mut(&id).unwrap();
        if let Some(prior) = &lane.barrier {
            if prior == &proof {
                return Ok(());
            }
            return Err(err("barrier", "Conflicting terminal producer barrier"));
        }
        if lane.queue.through() != proof.final_cursor {
            return Err(err(
                "barrier",
                "Terminal producer frontier does not match received frames",
            ));
        }
        lane.barrier = Some(proof);
        s.dirty.insert(id);
        drop(s);
        self.signal();
        Ok(())
    }
    pub fn drain_status(&self, proof: &ProducerBarrier) -> Result<bool, HhError> {
        let s = self.lock()?;
        Self::active(&s)?;
        if let Some(e) = &s.transport_failure {
            return Err(e.clone());
        }
        if s.continuity_lost
            || proof.generation != s.generation
            || proof.stream_id != self.stream_id
            || !valid_conversation_id(&proof.conversation_id)
            || proof.barrier_id.is_empty()
            || proof.request_id.is_empty()
            || proof.final_cursor > MAX_SAFE_CURSOR
        {
            return Err(err(
                "barrier",
                "Invalid or unprovable terminal producer frontier",
            ));
        }
        let Some(lane) = s.lanes.get(&proof.conversation_id) else {
            return Ok(false);
        };
        match &lane.barrier {
            None => Ok(false),
            Some(marker) if marker == proof => Ok(lane.queue.acknowledged() == proof.final_cursor),
            Some(_) => Err(err("barrier", "Conflicting terminal producer barrier")),
        }
    }
    pub fn observed(&self) -> Result<Vec<(String, Option<ProducerBarrier>)>, HhError> {
        let s = self.lock()?;
        let mut lanes: Vec<_> = s
            .lanes
            .iter()
            .filter(|(_, l)| l.queue.through() > 0 || l.barrier.is_some())
            .map(|(id, l)| (id.clone(), l.barrier.clone()))
            .collect();
        lanes.sort_by(|a, b| a.0.cmp(&b.0));
        Ok(lanes)
    }
    pub fn failure(&self) -> Result<Option<HhError>, HhError> {
        Ok(self.lock()?.transport_failure.clone())
    }
    pub fn fail_transport(&self, generation: u64, error: HhError) -> Result<(), HhError> {
        let mut s = self.lock()?;
        Self::active(&s)?;
        if generation == s.generation && s.transport_failure.is_none() {
            s.transport_failure = Some(error);
            s.continuity_lost = true;
            drop(s);
            self.signal();
        }
        Ok(())
    }
    /// Reconnect never proves replay continuity. Existing queues and stream ID
    /// survive, but shutdown proof is unavailable until a real recovery protocol exists.
    pub fn reconnect_registered(&self, endpoint: &str) -> Result<u64, HhError> {
        let mut s = self.lock()?;
        if !s.started || s.closed || endpoint != self.endpoint {
            return Err(err(
                "reconnect",
                "Reconnect requires a live worker set and the same endpoint",
            ));
        }
        s.generation = s
            .generation
            .checked_add(1)
            .ok_or_else(|| err("reconnect", "Terminal delta generation overflow"))?;
        s.transport_failure = None;
        s.continuity_lost = true;
        let g = s.generation;
        drop(s);
        self.signal();
        Ok(g)
    }
    pub fn close(&self) -> Result<(), HhError> {
        let mut s = self.lock()?;
        s.closed = true;
        s.dirty.clear();
        drop(s);
        self.signal();
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn inbox() -> TerminalDeltaInbox {
        let i =
            TerminalDeltaInbox::new("peer".into(), None, Some(4), InboxLimits::default()).unwrap();
        i.start_registered().unwrap();
        i
    }
    fn payload(id: &str) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({"conversationId":id,"terminalId":"term-a","kind":"output","bytesBase64":"YQ=="})).unwrap()
    }
    #[test]
    fn completion_clock_is_atomic_safe_and_completed_only() {
        let i = inbox();
        for (kind,start,end) in [("completed",Some(9),None),("completed",Some(10),Some(9)),("output",Some(1),Some(2)),("completed",Some(0),Some(9_007_199_254_740_992u64))] {
            let payload = serde_json::json!({"conversationId":"c","terminalId":"term-a","kind":kind,"bytesBase64":"","startedAtMs":start,"finishedAtMs":end});
            assert!(i.ingest(1,&serde_json::to_vec(&payload).unwrap()).is_err());
        }
        let payload = serde_json::json!({"conversationId":"c","terminalId":"term-a","kind":"completed","bytesBase64":"","startedAtMs":11,"finishedAtMs":432221});
        i.ingest(1,&serde_json::to_vec(&payload).unwrap()).unwrap();
        let batch=i.read_batch("c").unwrap();
        assert_eq!(batch.frames[0].started_at_ms,Some(11));
        assert_eq!(batch.frames[0].finished_at_ms,Some(432221));
    }
    #[test]
    fn stable_workers_and_generation_fence() {
        let i = inbox();
        let mut loads = [0; 4];
        for n in 0..25 {
            let id = format!("c{n}");
            let slot = i.worker_for(&id).unwrap();
            loads[slot] += 1;
            assert_eq!(slot, i.worker_for(&id).unwrap());
        }
        assert_eq!(loads, [7, 6, 6, 6]);
        i.ingest(1, &payload("c0")).unwrap();
        let b = i.read_batch("c0").unwrap();
        assert_eq!(i.reconnect_registered("peer").unwrap(), 2);
        assert_eq!(i.read_batch("c0").unwrap(), b);
        assert!(i.ingest(1, &payload("c0")).is_err());
        i.ack("c0", b.through).unwrap();
        assert!(
            i.record_producer_barrier(ProducerBarrier {
                conversation_id: "c0".into(),
                stream_id: i.stream_id.clone(),
                generation: 2,
                barrier_id: "b".into(),
                request_id: "r".into(),
                final_cursor: 1
            })
            .is_err()
        );
    }
    #[test]
    fn lexical_validation_and_barrier_after_ack() {
        let i = inbox();
        assert!(i.ingest(1, b"{").is_err());
        assert!(i.ingest(1, &payload("../escape")).is_err());
        i.ingest(1, &payload("c")).unwrap();
        let p = ProducerBarrier {
            conversation_id: "c".into(),
            stream_id: i.stream_id.clone(),
            generation: 1,
            barrier_id: "b".into(),
            request_id: "r".into(),
            final_cursor: 1,
        };
        assert!(!i.drain_status(&p).unwrap());
        i.record_producer_barrier(p.clone()).unwrap();
        assert!(!i.drain_status(&p).unwrap());
        assert!(i.ack("c", 1).is_err());
        i.read_batch("c").unwrap();
        i.ack("c", 1).unwrap();
        assert!(i.drain_status(&p).unwrap());
        assert!(i.ingest(1, &payload("c")).is_err());
        assert!(i.drain_status(&p).is_err());
    }
    #[test]
    fn temporary_capacity_rejection_does_not_advance_cursor_or_poison() {
        let i = TerminalDeltaInbox::new(
            "peer".into(),
            None,
            Some(1),
            InboxLimits {
                conversations: 4,
                frames: 1,
                bytes: 64,
            },
        )
        .unwrap();
        i.start_registered().unwrap();
        i.ingest(1, &payload("c")).unwrap();
        let f = decode_terminal_delta(&payload("c")).unwrap();
        let pending = i.try_enqueue(1, f.clone()).unwrap().unwrap();
        assert_eq!(pending, f);
        assert!(i.failure().unwrap().is_none());
        let b = i.read_batch("c").unwrap();
        assert_eq!(b.through, 1);
        i.ack("c", b.through).unwrap();
        assert!(i.try_enqueue(1, pending).unwrap().is_none());
        let next = i.read_batch("c").unwrap();
        assert_eq!((next.after, next.through), (1, 2));
        assert_eq!(next.frames, vec![f]);
        let proof = ProducerBarrier {
            conversation_id: "c".into(),
            stream_id: i.stream_id.clone(),
            generation: 1,
            barrier_id: "b".into(),
            request_id: "r".into(),
            final_cursor: 2,
        };
        i.record_producer_barrier(proof.clone()).unwrap();
        i.ack("c", 2).unwrap();
        assert!(i.drain_status(&proof).unwrap());
    }
    #[test]
    fn permanent_capacity_obstruction_is_not_retried() {
        let i = TerminalDeltaInbox::new(
            "peer".into(),
            None,
            Some(1),
            InboxLimits {
                conversations: 4,
                frames: 1,
                bytes: 64,
            },
        )
        .unwrap();
        i.start_registered().unwrap();
        i.ingest(1, &payload("c")).unwrap();
        i.block_lane("c").unwrap();
        assert!(
            i.try_enqueue(1, decode_terminal_delta(&payload("other")).unwrap())
                .is_err()
        );
        assert_eq!(i.peek("c").unwrap().len(), 1);
    }
}
