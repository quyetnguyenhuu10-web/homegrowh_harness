//! Root-owned shared SSE replay stream for the private Session event channel.
//!
//! This module owns bounded RAM frames, authenticated-subscription admission
//! state, and cursor advancement. The future HTTP transport owns actual
//! response headers, socket writes, drain notifications and connection close.
//! A caller must authenticate and validate its HTTP request BEFORE subscribe,
//! then pump accepted frames. Replaying these bytes is NOT permission to run a
//! tool again or conclude that Native Session/SQLite has completed.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::fmt::Write as _;
use std::time::Duration;

use crate::error::{HHError, JsonValue};

pub const MAX_REPLAY_FRAMES: usize = 8192;
pub const MAX_REPLAY_WIRE_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_SUBSCRIPTIONS: usize = 32;
pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);
pub const HEARTBEAT_WIRE: &str = ": heartbeat\n\n";
const MAX_SAFE_CURSOR: u64 = 9_007_199_254_740_991;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct SubscriptionId(u64);

/// A successful transport write may still signal its internal output queue is
/// full. Both variants mean the frame was ACCEPTED, so its cursor advances.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WriteAcceptance {
    Accepted,
    AcceptedBackpressured,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PumpOutcome {
    pub accepted_frames: usize,
    pub blocked: bool,
    /// Last accepted sequence; heartbeats do not change this cursor.
    pub position: u64,
}

#[derive(Debug)]
struct Frame {
    wire: String,
    bytes: usize,
}

#[derive(Clone, Copy, Debug)]
struct Subscription {
    position: u64,
    blocked: bool,
}

/// Mutable state is owned by the single Root SSE publisher. A future
/// cross-thread adapter must serialize calls, not clone separate replay stores.
#[derive(Debug)]
pub struct EventStream {
    epoch: String,
    frames: VecDeque<Frame>,
    retained_bytes: usize,
    first: u64,
    next: u64,
    subscribers: HashMap<SubscriptionId, Subscription>,
    next_subscription: u64,
    closed: bool,
}

impl EventStream {
    /// The epoch is generated with the OS CSPRNG, formatted like the original
    /// Node randomUUID().replaceAll("-", "") UUIDv4 source. Never use timestamps,
    /// process IDs, a constant value, or an untrusted client-supplied epoch.
    pub fn new() -> Result<Self, HHError> {
        let mut random = [0u8; 16];
        fill_system_random(&mut random)?;
        random[6] = (random[6] & 0x0f) | 0x40;
        random[8] = (random[8] & 0x3f) | 0x80;
        Ok(Self::from_epoch(epoch_hex(&random)))
    }

    fn from_epoch(epoch: String) -> Self {
        Self {
            epoch,
            frames: VecDeque::new(),
            retained_bytes: 0,
            first: 1,
            next: 1,
            subscribers: HashMap::new(),
            next_subscription: 1,
            closed: false,
        }
    }

    pub fn epoch(&self) -> &str {
        &self.epoch
    }

    pub fn first_retained_sequence(&self) -> u64 {
        self.first
    }

    pub fn next_sequence(&self) -> u64 {
        self.next
    }

    pub fn retained_frames(&self) -> usize {
        self.frames.len()
    }

    pub fn retained_bytes(&self) -> usize {
        self.retained_bytes
    }

    pub fn subscriber_count(&self) -> usize {
        self.subscribers.len()
    }

    pub fn subscriber_ids(&self) -> Vec<SubscriptionId> {
        self.subscribers.keys().copied().collect()
    }

    pub fn sse_headers() -> [(&'static str, &'static str); 3] {
        [
            ("Content-Type", "text/event-stream; charset=utf-8"),
            ("Cache-Control", "no-store, no-transform"),
            ("X-Accel-Buffering", "no"),
        ]
    }

    /// Accept a single-line, already serialized JSON event. No key order or
    /// numeric spelling is normalized; SSE carries the original event bytes.
    /// A frame exceeding the wire cap is rejected without consuming sequence.
    pub fn publish_json(&mut self, json: &str) -> Result<String, HHError> {
        if self.closed {
            return Err(HHError::root(
                "publish_event",
                "unavailable",
                "Root event stream is closed",
            ));
        }
        if self.next > MAX_SAFE_CURSOR {
            return Err(capacity(
                "publish_event",
                "SSE sequence exceeds the safe integer range",
            ));
        }
        let sequence = self.next;
        let frame_bytes = self
            .epoch
            .len()
            .checked_add(sequence.to_string().len())
            .and_then(|n| n.checked_add(json.len()))
            .and_then(|n| n.checked_add(14)) // "id: " + "." + "\n" + "data: " + "\n\n"
            .ok_or_else(|| {
                capacity(
                    "publish_event",
                    "Original event exceeds the replay capacity",
                )
            })?;
        if frame_bytes > MAX_REPLAY_WIRE_BYTES {
            return Err(capacity(
                "publish_event",
                "Original event exceeds the replay capacity",
            ));
        }
        if json.contains(['\r', '\n']) || serde_json::from_str::<serde_json::Value>(json).is_err() {
            return Err(HHError::root(
                "publish_event",
                "validation_error",
                "Event must be single-line valid JSON",
            ));
        }

        let id = format!("{}.{}", self.epoch, sequence);
        let wire = format!("id: {id}\ndata: {json}\n\n");
        debug_assert_eq!(wire.len(), frame_bytes);
        self.frames.push_back(Frame {
            bytes: wire.len(),
            wire,
        });
        self.retained_bytes += frame_bytes;
        self.next += 1;
        while self.frames.len() > MAX_REPLAY_FRAMES || self.retained_bytes > MAX_REPLAY_WIRE_BYTES {
            if let Some(evicted) = self.frames.pop_front() {
                self.retained_bytes -= evicted.bytes;
                self.first += 1;
            }
        }
        Ok(id)
    }

    /// Validate replay position before the HTTP adapter commits SSE headers.
    /// None means start at current tail; "0" means replay from absolute start.
    /// An existing epoch cursor may reference only an available retained range.
    pub fn subscribe(&mut self, after: Option<&str>) -> Result<SubscriptionId, HHError> {
        if self.closed {
            return Err(HHError::root(
                "subscribe",
                "unavailable",
                "Root event stream is closed",
            ));
        }
        if self.subscribers.len() >= MAX_SUBSCRIPTIONS || self.next_subscription == u64::MAX {
            return Err(capacity(
                "subscribe",
                "Root event subscription capacity reached",
            ));
        }
        let position = match after {
            None => self.next - 1,
            Some("0") => 0,
            Some(cursor) => {
                let suffix = cursor
                    .strip_prefix(&self.epoch)
                    .and_then(|rest| rest.strip_prefix('.'))
                    .ok_or_else(invalid_cursor)?;
                if suffix != "0" && (suffix.starts_with('0') || suffix.is_empty()) {
                    return Err(invalid_cursor());
                }
                if suffix.is_empty() || !suffix.bytes().all(|b| b.is_ascii_digit()) {
                    return Err(invalid_cursor());
                }
                suffix.parse::<u64>().map_err(|_| invalid_cursor())?
            }
        };
        if position > MAX_SAFE_CURSOR || position < self.first - 1 || position >= self.next {
            return Err(invalid_cursor());
        }
        let id = SubscriptionId(self.next_subscription);
        self.next_subscription += 1;
        self.subscribers.insert(
            id,
            Subscription {
                position,
                blocked: false,
            },
        );
        Ok(id)
    }

    /// Pump all available replay frames in original order. The writer MUST use
    /// a synchronous write accepting the entire frame into its transport queue.
    /// Returning AcceptedBackpressured means it took the frame; we advance once
    /// and pause until on_drain, exactly as Node response.write(false).
    ///
    /// A sink error or discovered cursor eviction ends this subscription; the
    /// adapter must close the corresponding socket without sending a second
    /// HTTP error body after SSE headers.
    pub fn pump<F>(&mut self, id: SubscriptionId, mut write: F) -> Result<PumpOutcome, HHError>
    where
        F: FnMut(&str) -> Result<WriteAcceptance, HHError>,
    {
        let (position, blocked) = self.subscription_state(id)?;
        if self.is_gap(position) {
            self.unsubscribe(id);
            return Err(invalid_cursor());
        }
        if blocked {
            return Ok(PumpOutcome {
                accepted_frames: 0,
                blocked: true,
                position,
            });
        }
        let mut sent = 0;
        loop {
            let (position, blocked) = self.subscription_state(id)?;
            if blocked || position >= self.next - 1 {
                return Ok(PumpOutcome {
                    accepted_frames: sent,
                    blocked,
                    position,
                });
            }
            if self.is_gap(position) {
                self.unsubscribe(id);
                return Err(invalid_cursor());
            }
            let index = usize::try_from(position + 1 - self.first).map_err(|_| invalid_cursor())?;
            let frame = self.frames.get(index).ok_or_else(invalid_cursor)?;
            let accepted = match write(&frame.wire) {
                Ok(accepted) => accepted,
                Err(error) => {
                    self.unsubscribe(id);
                    return Err(error);
                }
            };
            let sub = self
                .subscribers
                .get_mut(&id)
                .expect("subscription remains live");
            sub.position += 1;
            sub.blocked = accepted == WriteAcceptance::AcceptedBackpressured;
            sent += 1;
        }
    }

    /// Async-transport preparation: borrow an immutable snapshot of the next
    /// replay frame without moving the cursor. This is needed when the real
    /// TCP/TLS write is awaited outside the Root stream mutex.
    pub fn pending_wire(&mut self, id: SubscriptionId) -> Result<Option<(u64, String)>, HHError> {
        let (position, blocked) = self.subscription_state(id)?;
        if self.is_gap(position) {
            self.unsubscribe(id);
            return Err(invalid_cursor());
        }
        if blocked {
            return Err(HHError::root(
                "subscribe",
                "conflict",
                "SSE subscription must drain before another write",
            ));
        }
        if position >= self.next - 1 {
            return Ok(None);
        }
        let index = usize::try_from(position + 1 - self.first).map_err(|_| invalid_cursor())?;
        let frame = self.frames.get(index).ok_or_else(invalid_cursor)?;
        Ok(Some((position + 1, frame.wire.clone())))
    }

    /// The HTTP transport calls this ONLY after writing the entire SSE frame
    /// through its owned TCP/TLS writer. A partial/failed write closes that
    /// connection without ACK; it may replay on reconnect with the same ID.
    pub fn acknowledge_wire(&mut self, id: SubscriptionId, sequence: u64) -> Result<(), HHError> {
        let sub = self.subscribers.get_mut(&id).ok_or_else(|| {
            HHError::root("subscribe", "not_found", "SSE subscription is not active")
        })?;
        if sub.blocked || sub.position.checked_add(1) != Some(sequence) {
            return Err(HHError::root(
                "subscribe",
                "conflict",
                "SSE frame acknowledgement was out of order",
            ));
        }
        sub.position = sequence;
        Ok(())
    }

    /// Resume a previously backpressured response after an actual transport
    /// drain notification. Call pump again after this transition.
    pub fn on_drain(&mut self, id: SubscriptionId) -> Result<(), HHError> {
        let (position, _) = self.subscription_state(id)?;
        if self.is_gap(position) {
            self.unsubscribe(id);
            return Err(invalid_cursor());
        }
        self.subscribers
            .get_mut(&id)
            .expect("live subscriber")
            .blocked = false;
        Ok(())
    }

    /// Called by the future HTTP owner's 15-second timer. Heartbeats do not
    /// consume a sequence or enter the replay log. A blocked client gets no
    /// heartbeat. Transport must install/release its own timer and drain hooks.
    pub fn heartbeat<F>(&mut self, id: SubscriptionId, mut write: F) -> Result<bool, HHError>
    where
        F: FnMut(&str) -> Result<WriteAcceptance, HHError>,
    {
        let (position, blocked) = self.subscription_state(id)?;
        if self.is_gap(position) {
            self.unsubscribe(id);
            return Err(invalid_cursor());
        }
        if blocked || position < self.next - 1 {
            return Ok(false);
        }
        match write(HEARTBEAT_WIRE) {
            Ok(accepted) => {
                self.subscribers
                    .get_mut(&id)
                    .expect("live subscriber")
                    .blocked = accepted == WriteAcceptance::AcceptedBackpressured;
                Ok(true)
            }
            Err(error) => {
                self.unsubscribe(id);
                Err(error)
            }
        }
    }

    /// The HTTP adapter calls this on socket close and on cancellation. It
    /// owns the actual socket/periodic timer and must close both independently.
    pub fn unsubscribe(&mut self, id: SubscriptionId) -> bool {
        self.subscribers.remove(&id).is_some()
    }

    /// Shutdown is a fence: no further event publication or subscription is
    /// allowed. Return the former subscribers so the transport can close each
    /// socket/timer. Dropping EventStream frees the retained frame storage.
    pub fn shutdown(&mut self) -> Vec<SubscriptionId> {
        self.closed = true;
        let ids = self.subscriber_ids();
        self.subscribers.clear();
        ids
    }

    fn subscription_state(&self, id: SubscriptionId) -> Result<(u64, bool), HHError> {
        let sub = self.subscribers.get(&id).ok_or_else(|| {
            HHError::root("subscribe", "not_found", "SSE subscription is not active")
        })?;
        Ok((sub.position, sub.blocked))
    }

    fn is_gap(&self, position: u64) -> bool {
        position < self.first - 1
    }
}

fn invalid_cursor() -> HHError {
    HHError::root(
        "subscribe",
        "invalid_cursor",
        "Event cursor is outside the retained stream",
    )
}

fn capacity(operation: &str, message: &str) -> HHError {
    HHError::root(operation, "capacity", message)
}

fn epoch_hex(bytes: &[u8; 16]) -> String {
    let mut value = String::with_capacity(32);
    for byte in bytes {
        write!(value, "{byte:02x}").expect("write to String");
    }
    value
}

fn random_failure(message: &str, api: &str, code: Option<i64>) -> HHError {
    let mut error = HHError::root("event_stream", "system_error", message);
    let mut item = BTreeMap::new();
    item.insert("api".into(), JsonValue::String(api.into()));
    if let Some(code) = code {
        item.insert("code".into(), JsonValue::integer(code));
    }
    error.data.push(JsonValue::Object(item));
    error
}

#[cfg(windows)]
fn fill_system_random(bytes: &mut [u8; 16]) -> Result<(), HHError> {
    // Windows system-preferred CSPRNG, no algorithm handle or sidecar.
    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(
            algorithm: *mut std::ffi::c_void,
            buffer: *mut u8,
            length: u32,
            flags: u32,
        ) -> i32;
    }
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
    let result = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            bytes.as_mut_ptr(),
            bytes.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if result < 0 {
        return Err(random_failure(
            "BCryptGenRandom failed",
            "BCryptGenRandom",
            Some(i64::from(result)),
        ));
    }
    Ok(())
}

#[cfg(unix)]
fn fill_system_random(bytes: &mut [u8; 16]) -> Result<(), HHError> {
    use std::io::Read;

    let result = std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(bytes));
    result.map_err(|cause| {
        let mut error = random_failure(
            "OS random device failed",
            "read_exact(/dev/urandom)",
            cause.raw_os_error().map(i64::from),
        );
        error.data.push(JsonValue::String(cause.to_string()));
        error
    })
}

#[cfg(not(any(windows, unix)))]
fn fill_system_random(_bytes: &mut [u8; 16]) -> Result<(), HHError> {
    Err(random_failure(
        "No supported OS secure random source",
        "fill_system_random",
        None,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::status_for_error;

    fn deterministic() -> EventStream {
        EventStream::from_epoch("0123456789ab4def8abc0123456789ab".into())
    }

    fn accepted(wire: &mut Vec<String>, chunk: &str) -> Result<WriteAcceptance, HHError> {
        wire.push(chunk.to_owned());
        Ok(WriteAcceptance::Accepted)
    }

    #[test]
    fn secure_epoch_is_fresh_uuidv4_lowercase_without_sidecar() {
        let first = EventStream::new().unwrap();
        let second = EventStream::new().unwrap();
        assert_eq!(first.epoch().len(), 32);
        assert!(first
            .epoch()
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
        assert_eq!(&first.epoch()[12..13], "4");
        assert!(matches!(&first.epoch()[16..17], "8" | "9" | "a" | "b"));
        assert_ne!(first.epoch(), second.epoch());
        assert_eq!(first.next_sequence(), 1);
        assert_eq!(first.first_retained_sequence(), 1);
        assert_eq!(
            EventStream::sse_headers()[0].1,
            "text/event-stream; charset=utf-8"
        );
        assert_eq!(HEARTBEAT_INTERVAL, Duration::from_secs(15));
    }

    #[test]
    fn serializes_exact_json_bytes_including_utf8_without_rewriting_identity() {
        let mut stream = deterministic();
        let json = r#"{"conversationId":"c1","sendId":"s1","event":{"emoji":"✨","number":9007199254740993123}}"#;
        let id = stream.publish_json(json).unwrap();
        assert_eq!(id, format!("{}.1", stream.epoch()));
        assert_eq!(stream.retained_frames(), 1);
        let subscriber = stream.subscribe(Some("0")).unwrap();
        let mut received = vec![];
        let state = stream
            .pump(subscriber, |text| accepted(&mut received, text))
            .unwrap();
        assert_eq!(state.accepted_frames, 1);
        assert_eq!(state.position, 1);
        assert_eq!(received, vec![format!("id: {id}\ndata: {json}\n\n")]);
        assert_eq!(stream.retained_bytes(), received[0].len());
        assert!(stream.retained_bytes() > received[0].chars().count());
        assert_eq!(
            stream
                .pump(subscriber, |text| accepted(&mut received, text))
                .unwrap()
                .accepted_frames,
            0
        );
        assert_eq!(received.len(), 1);
    }

    #[test]
    fn invalid_json_and_crlf_injection_do_not_consume_sequence() {
        let mut stream = deterministic();
        for invalid in [
            "{bad}",
            r#"{"message":"x"}
id: forged"#,
            "null\n",
            " \r ",
            r#"{"bad":"\u0000"#,
        ] {
            let error = stream.publish_json(invalid).unwrap_err();
            assert_eq!(error.r#type, "validation_error");
            assert_eq!(error.source, "root");
            assert_eq!(error.operation, "publish_event");
            assert_eq!(stream.next_sequence(), 1);
            assert_eq!(stream.retained_frames(), 0);
        }
        assert!(stream.publish_json(r#"{"safe":"\n","ok":true}"#).is_ok());
        assert_eq!(stream.next_sequence(), 2);
    }

    #[test]
    fn missing_cursor_starts_at_tail_and_zero_replays_from_beginning() {
        let mut stream = deterministic();
        let a = stream.publish_json(r#"{"index":1}"#).unwrap();
        let b = stream.publish_json(r#"{"index":2}"#).unwrap();
        let tail = stream.subscribe(None).unwrap();
        let from_zero = stream.subscribe(Some("0")).unwrap();
        let from_first = stream.subscribe(Some(&a)).unwrap();
        let mut tail_events = vec![];
        let mut all = vec![];
        let mut one = vec![];
        assert_eq!(
            stream
                .pump(tail, |t| accepted(&mut tail_events, t))
                .unwrap()
                .accepted_frames,
            0
        );
        assert_eq!(
            stream
                .pump(from_zero, |t| accepted(&mut all, t))
                .unwrap()
                .accepted_frames,
            2
        );
        assert_eq!(
            stream
                .pump(from_first, |t| accepted(&mut one, t))
                .unwrap()
                .accepted_frames,
            1
        );
        assert!(all[0].starts_with(&format!("id: {a}")));
        assert!(all[1].starts_with(&format!("id: {b}")));
        assert_eq!(one, all[1..]);
        let c = stream.publish_json(r#"{"index":3}"#).unwrap();
        assert_eq!(
            stream
                .pump(tail, |t| accepted(&mut tail_events, t))
                .unwrap()
                .accepted_frames,
            1
        );
        assert_eq!(
            tail_events,
            vec![format!("id: {c}\ndata: {{\"index\":3}}\n\n")]
        );
    }

    #[test]
    fn stale_foreign_malformed_noncannonical_and_future_cursors_reject_before_subscription() {
        let mut stream = deterministic();
        let first = stream.publish_json(r#"{"a":1}"#).unwrap();
        for invalid in [
            "another-epoch.1",
            "0.1",
            "1",
            " ",
            "00",
            "01",
            ".1",
            "ABC.1",
            "0123456789ab4def8abc0123456789ab.01",
            "0123456789ab4def8abc0123456789ab.+1",
            "0123456789ab4def8abc0123456789ab.-1",
            "0123456789ab4def8abc0123456789ab.2",
            "0123456789ab4def8abc0123456789ab.9007199254740992",
            "0123456789ab4def8abc0123456789ab.18446744073709551616",
            "0123456789ab4def8abc0123456789ab.1.0",
        ] {
            let error = stream.subscribe(Some(invalid)).unwrap_err();
            assert_eq!(error.r#type, "invalid_cursor", "{invalid}");
            assert_eq!(status_for_error(&error), 409);
        }
        assert_eq!(stream.subscriber_count(), 0);
        assert!(stream.subscribe(Some(&first)).is_ok());
        assert_eq!(stream.subscriber_count(), 1);
    }

    #[test]
    fn frame_limit_evicts_in_fifo_without_reordering_or_ghost_replay() {
        let mut stream = deterministic();
        for n in 0..=MAX_REPLAY_FRAMES {
            stream.publish_json(&format!(r#"{{"index":{n}}}"#)).unwrap();
        }
        assert_eq!(stream.retained_frames(), MAX_REPLAY_FRAMES);
        assert_eq!(stream.first_retained_sequence(), 2);
        assert_eq!(stream.next_sequence(), 8194);
        assert!(stream.retained_bytes() <= MAX_REPLAY_WIRE_BYTES);
        assert_eq!(
            stream.subscribe(Some("0")).unwrap_err().r#type,
            "invalid_cursor"
        );
        let after_first = stream
            .subscribe(Some(&format!("{}.1", stream.epoch())))
            .unwrap();
        let mut seen = 0;
        let outcome = stream
            .pump(after_first, |text| {
                seen += 1;
                if seen == 1 {
                    assert!(text.contains(r#""index":1"#));
                }
                Ok(WriteAcceptance::Accepted)
            })
            .unwrap();
        assert_eq!(seen, MAX_REPLAY_FRAMES);
        assert_eq!(outcome.position, 8193);
    }

    #[test]
    fn byte_limit_evicts_older_frames_and_retained_size_counts_whole_wire() {
        let mut stream = deterministic();
        let large = format!(r#"{{"text":"{}"}}"#, "é".repeat(9_000_000));
        let one = stream.publish_json(&large).unwrap();
        assert_eq!(stream.retained_frames(), 1);
        assert_eq!(
            stream.retained_bytes(),
            large.len() + 14 + stream.epoch().len() + 1
        );
        let two = stream.publish_json(&large).unwrap();
        assert_eq!(stream.retained_frames(), 1);
        assert_eq!(stream.first_retained_sequence(), 2);
        assert_eq!(
            stream.retained_bytes(),
            large.len() + 14 + stream.epoch().len() + 1
        );
        assert!(stream.subscribe(Some("0")).is_err());
        let after_one = stream.subscribe(Some(&one)).unwrap();
        let mut ids = vec![];
        stream
            .pump(after_one, |wire| {
                ids.push(wire.lines().next().unwrap().to_owned());
                Ok(WriteAcceptance::Accepted)
            })
            .unwrap();
        assert_eq!(ids, vec![format!("id: {two}")]);
    }

    #[test]
    fn oversized_wire_is_rejected_before_sequence_allocation_or_eviction() {
        let mut stream = deterministic();
        let before = stream.publish_json(r#"{"small":true}"#).unwrap();
        let too_large = format!(r#"{{"text":"{}"}}"#, "a".repeat(MAX_REPLAY_WIRE_BYTES));
        let error = stream.publish_json(&too_large).unwrap_err();
        assert_eq!(error.r#type, "capacity");
        assert_eq!(status_for_error(&error), 503);
        assert_eq!(stream.next_sequence(), 2);
        assert_eq!(stream.first_retained_sequence(), 1);
        assert_eq!(stream.retained_frames(), 1);
        assert!(stream.subscribe(Some(&before)).is_ok());
        assert_eq!(
            stream.publish_json(r#"{"small":false}"#).unwrap(),
            format!("{}.2", stream.epoch())
        );
    }

    #[test]
    fn at_most_thirty_two_subscriptions_and_unsubscribe_reclaims_capacity() {
        let mut stream = deterministic();
        let ids: Vec<_> = (0..MAX_SUBSCRIPTIONS)
            .map(|_| stream.subscribe(None).unwrap())
            .collect();
        assert_eq!(stream.subscriber_count(), MAX_SUBSCRIPTIONS);
        let error = stream.subscribe(None).unwrap_err();
        assert_eq!(error.r#type, "capacity");
        assert_eq!(status_for_error(&error), 503);
        assert!(stream.unsubscribe(ids[0]));
        assert!(!stream.unsubscribe(ids[0]));
        assert!(stream.subscribe(None).is_ok());
        assert_eq!(stream.subscriber_count(), MAX_SUBSCRIPTIONS);
    }

    #[test]
    fn backpressured_accepted_frame_advances_once_and_drain_resumes_remaining() {
        let mut stream = deterministic();
        stream.publish_json(r#"{"seq":1}"#).unwrap();
        stream.publish_json(r#"{"seq":2}"#).unwrap();
        let id = stream.subscribe(Some("0")).unwrap();
        let mut calls = vec![];
        let first = stream
            .pump(id, |wire| {
                calls.push(wire.to_owned());
                Ok(WriteAcceptance::AcceptedBackpressured)
            })
            .unwrap();
        assert_eq!(first.accepted_frames, 1);
        assert!(first.blocked);
        assert_eq!(first.position, 1);
        assert_eq!(
            stream
                .pump(id, |_| panic!("must not re-send while blocked"))
                .unwrap()
                .accepted_frames,
            0
        );
        stream.publish_json(r#"{"seq":3}"#).unwrap();
        stream.on_drain(id).unwrap();
        let resumed = stream.pump(id, |wire| accepted(&mut calls, wire)).unwrap();
        assert_eq!(resumed.accepted_frames, 2);
        assert!(!resumed.blocked);
        assert_eq!(resumed.position, 3);
        assert_eq!(calls.len(), 3);
        assert!(calls[0].contains(r#""seq":1"#));
        assert!(calls[1].contains(r#""seq":2"#));
        assert!(calls[2].contains(r#""seq":3"#));
    }

    #[test]
    fn heartbeat_never_changes_replay_position_and_pauses_on_backpressure() {
        let mut stream = deterministic();
        let id = stream.subscribe(None).unwrap();
        let before = stream.next_sequence();
        let mut heartbeats = vec![];
        assert!(stream
            .heartbeat(id, |wire| {
                heartbeats.push(wire.to_owned());
                Ok(WriteAcceptance::AcceptedBackpressured)
            })
            .unwrap());
        assert_eq!(heartbeats, vec![HEARTBEAT_WIRE]);
        assert!(!stream
            .heartbeat(id, |_| panic!("blocked heartbeat"))
            .unwrap());
        stream.publish_json(r#"{"after":"heartbeat"}"#).unwrap();
        assert_eq!(
            stream
                .pump(id, |_| panic!("blocked pump"))
                .unwrap()
                .accepted_frames,
            0
        );
        stream.on_drain(id).unwrap();
        let mut after = vec![];
        assert_eq!(
            stream
                .pump(id, |wire| accepted(&mut after, wire))
                .unwrap()
                .accepted_frames,
            1
        );
        assert_eq!(stream.next_sequence(), before + 1);
        assert!(after[0].contains("after"));
        assert!(stream
            .heartbeat(id, |wire| accepted(&mut heartbeats, wire))
            .unwrap());
        assert_eq!(stream.next_sequence(), before + 1);
    }

    #[test]
    fn heartbeat_cannot_overtake_a_queued_event() {
        let mut stream = deterministic();
        let id = stream.subscribe(None).unwrap();
        stream.publish_json(r#"{"queued":true}"#).unwrap();
        assert!(!stream
            .heartbeat(id, |_| panic!("heartbeat overtook an event"))
            .unwrap());
        let mut writes = vec![];
        assert_eq!(
            stream
                .pump(id, |wire| accepted(&mut writes, wire))
                .unwrap()
                .accepted_frames,
            1
        );
        assert!(stream
            .heartbeat(id, |wire| accepted(&mut writes, wire))
            .unwrap());
        assert!(writes[0].contains("queued"));
        assert_eq!(writes[1], HEARTBEAT_WIRE);
    }

    #[test]
    fn last_safe_cursor_is_valid_but_rollover_is_rejected_without_wraparound() {
        let mut stream = deterministic();
        stream.first = MAX_SAFE_CURSOR;
        stream.next = MAX_SAFE_CURSOR;
        let id = stream.publish_json(r#"{"last":true}"#).unwrap();
        assert_eq!(id, format!("{}.{}", stream.epoch(), MAX_SAFE_CURSOR));
        assert_eq!(stream.next_sequence(), MAX_SAFE_CURSOR + 1);
        assert!(stream.subscribe(Some(&id)).is_ok());
        let from_start = stream
            .subscribe(Some(&format!("{}.{}", stream.epoch(), MAX_SAFE_CURSOR - 1)))
            .unwrap();
        assert_eq!(
            stream
                .pump(from_start, |_| Ok(WriteAcceptance::Accepted))
                .unwrap()
                .position,
            MAX_SAFE_CURSOR
        );
        assert_eq!(
            stream
                .publish_json(r#"{"overflow":true}"#)
                .unwrap_err()
                .r#type,
            "capacity"
        );
        assert_eq!(stream.next_sequence(), MAX_SAFE_CURSOR + 1);
    }

    #[test]
    fn buffer_eviction_of_stalled_subscription_fails_closed_on_resume() {
        let mut stream = deterministic();
        stream.publish_json(r#"{"n":0}"#).unwrap();
        let id = stream.subscribe(Some("0")).unwrap();
        stream
            .pump(id, |_| Ok(WriteAcceptance::AcceptedBackpressured))
            .unwrap();
        for n in 1..=MAX_REPLAY_FRAMES + 1 {
            stream.publish_json(&format!(r#"{{"n":{n}}}"#)).unwrap();
        }
        assert_eq!(stream.first_retained_sequence(), 3);
        let error = stream.on_drain(id).unwrap_err();
        assert_eq!(error.r#type, "invalid_cursor");
        assert_eq!(stream.subscriber_count(), 0);
        assert_eq!(
            stream.pump(id, |_| panic!("closed")).unwrap_err().r#type,
            "not_found"
        );
    }

    #[test]
    fn writer_error_preserves_original_hherror_and_removes_subscription() {
        let mut stream = deterministic();
        stream.publish_json(r#"{"one":1}"#).unwrap();
        let id = stream.subscribe(Some("0")).unwrap();
        let mut cause = HHError::new("win32", "WriteFile", "system_error", "broken pipe");
        let mut data = BTreeMap::new();
        data.insert("code".to_owned(), JsonValue::unsigned(232));
        cause.data.push(JsonValue::Object(data));
        let report = stream.pump(id, |_| Err(cause.clone())).unwrap_err();
        assert_eq!(report, cause);
        assert_eq!(stream.subscriber_count(), 0);
        assert_eq!(stream.next_sequence(), 2);
        assert!(stream.subscribe(Some("0")).is_ok());
    }

    #[test]
    fn async_socket_ack_is_ordered_and_never_preemptively_advances_cursor() {
        let mut stream = deterministic();
        let one = stream.publish_json(r#"{"n":1}"#).unwrap();
        stream.publish_json(r#"{"n":2}"#).unwrap();
        let sub = stream.subscribe(Some("0")).unwrap();
        let (seq, wire) = stream.pending_wire(sub).unwrap().unwrap();
        assert_eq!(seq, 1);
        assert!(wire.contains(&one));
        assert_eq!(stream.pending_wire(sub).unwrap().unwrap().0, 1);
        assert_eq!(
            stream.acknowledge_wire(sub, 2).unwrap_err().r#type,
            "conflict"
        );
        stream.acknowledge_wire(sub, 1).unwrap();
        assert_eq!(stream.pending_wire(sub).unwrap().unwrap().0, 2);
        stream.acknowledge_wire(sub, 2).unwrap();
        assert!(stream.pending_wire(sub).unwrap().is_none());
    }

    #[test]
    fn shared_stream_across_sends_preserves_one_sequence_and_replay_is_not_execution() {
        let mut stream = deterministic();
        let message =
            r#"{"conversationId":"a","sendId":"s1","kind":"tool_request","requestId":"req"}"#;
        let result = r#"{"conversationId":"b","sendId":"s2","event":{"type":"tool_result"}}"#;
        let terminal =
            r#"{"conversationId":"a","sendId":"s1","kind":"send_finished","status":"completed"}"#;
        let ids: Vec<_> = [message, result, terminal]
            .iter()
            .map(|text| stream.publish_json(text).unwrap())
            .collect();
        let replay = stream.subscribe(Some(&ids[0])).unwrap();
        let mut received = vec![];
        assert_eq!(
            stream
                .pump(replay, |wire| accepted(&mut received, wire))
                .unwrap()
                .accepted_frames,
            2
        );
        assert!(received[0].contains(result));
        assert!(received[1].contains(terminal));
        assert_eq!(stream.next_sequence(), 4);
        assert_eq!(stream.retained_frames(), 3);
        assert!(stream.unsubscribe(replay));
    }

    #[test]
    fn shutdown_fences_publication_and_subscription_and_releases_subscription_ids() {
        let mut stream = deterministic();
        stream.publish_json(r#"{"a":1}"#).unwrap();
        let first = stream.subscribe(Some("0")).unwrap();
        let second = stream.subscribe(None).unwrap();
        let closed = stream.shutdown();
        assert_eq!(closed.len(), 2);
        assert!(closed.contains(&first));
        assert!(closed.contains(&second));
        assert_eq!(stream.subscriber_count(), 0);
        assert_eq!(
            stream.publish_json(r#"{"a":2}"#).unwrap_err().r#type,
            "unavailable"
        );
        assert_eq!(stream.subscribe(None).unwrap_err().r#type, "unavailable");
        assert_eq!(
            stream.pump(first, |_| panic!("closed")).unwrap_err().r#type,
            "not_found"
        );
    }
}
