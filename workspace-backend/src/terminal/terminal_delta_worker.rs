//! Chat-local ordered terminal mailbox. No transport or presentation ownership.
use crate::dependencies::error_contract::HhError;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::VecDeque;

pub const MAX_SAFE_CURSOR: u64 = 9_007_199_254_740_991;
pub(crate) const MAX_BATCH_FRAMES: usize = 128;
const TARGET_BATCH_BYTES: usize = 1024 * 1024;
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DeltaKind {
    Output,
    Completed,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalDeltaFrame {
    pub conversation_id: String,
    pub terminal_id: String,
    pub kind: DeltaKind,
    pub bytes_base64: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at_ms: Option<u64>,
}
impl TerminalDeltaFrame {
    pub(crate) fn retained_bytes(&self) -> usize {
        self.conversation_id
            .len()
            .saturating_add(self.terminal_id.len())
            .saturating_add(self.bytes_base64.len())
    }
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalDeltaBatch {
    pub stream_id: String,
    pub after: u64,
    pub through: u64,
    pub frames: Vec<TerminalDeltaFrame>,
}
#[derive(Default)]
pub(crate) struct TerminalDeltaWorker {
    frames: VecDeque<TerminalDeltaFrame>,
    acknowledged: u64,
    last_read: u64,
}
impl TerminalDeltaWorker {
    pub(crate) fn through(&self) -> u64 {
        self.acknowledged + self.frames.len() as u64
    }
    pub(crate) fn acknowledged(&self) -> u64 {
        self.acknowledged
    }
    pub(crate) fn push(&mut self, frame: TerminalDeltaFrame) -> Result<(), HhError> {
        if self.through() == MAX_SAFE_CURSOR {
            return Err(HhError::new(
                "desktop_terminal_inbox",
                "push",
                "state_error",
                "Terminal delta cursor overflow",
            ));
        }
        self.frames.push_back(frame);
        Ok(())
    }
    pub(crate) fn peek(&self) -> Vec<TerminalDeltaFrame> {
        self.frames.iter().cloned().collect()
    }
    pub(crate) fn retained(&self) -> (usize, usize) {
        (
            self.frames.len(),
            self.frames
                .iter()
                .map(TerminalDeltaFrame::retained_bytes)
                .sum(),
        )
    }
    pub(crate) fn batch(&mut self, stream_id: &str) -> TerminalDeltaBatch {
        let mut bytes = 0usize;
        let frames: Vec<_> = self
            .frames
            .iter()
            .take(MAX_BATCH_FRAMES)
            .take_while(|frame| {
                let next = bytes.saturating_add(frame.retained_bytes());
                // An individually admitted frame must always make progress.
                if bytes != 0 && next > TARGET_BATCH_BYTES {
                    return false;
                }
                bytes = next;
                true
            })
            .cloned()
            .collect();
        self.last_read = self.acknowledged + frames.len() as u64;
        TerminalDeltaBatch {
            stream_id: stream_id.into(),
            after: self.acknowledged,
            through: self.last_read,
            frames,
        }
    }
    pub(crate) fn ack(&mut self, cursor: u64) -> Result<(usize, usize), HhError> {
        if cursor < self.acknowledged || cursor > self.last_read {
            let mut error = HhError::new(
                "desktop_terminal_inbox",
                "ack",
                "state_error",
                "ACK must cover an observed cursor of this conversation",
            );
            error.data.push(json!({"cursor": cursor}));
            return Err(error);
        }
        let count = (cursor - self.acknowledged) as usize;
        let bytes = self.frames.drain(..count).map(|f| f.retained_bytes()).sum();
        self.acknowledged = cursor;
        Ok((count, bytes))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn frame() -> TerminalDeltaFrame {
        TerminalDeltaFrame {
            conversation_id: "c".into(),
            terminal_id: "term-a".into(),
            kind: DeltaKind::Output,
            bytes_base64: "YQ==".into(),
            started_at_ms: None,
            finished_at_ms: None,
        }
    }
    #[test]
    fn read_does_not_ack_and_partial_ack_cannot_exceed_observation() {
        let mut q = TerminalDeltaWorker::default();
        q.push(frame()).unwrap();
        assert_eq!(q.peek().len(), 1);
        assert!(q.ack(1).is_err());
        let b = q.batch("s");
        assert_eq!((b.after, b.through), (0, 1));
        q.push(frame()).unwrap();
        assert!(q.ack(2).is_err());
        assert_eq!(q.ack(1).unwrap().0, 1);
        assert_eq!(q.ack(1).unwrap().0, 0);
        assert!(q.ack(0).is_err());
        assert_eq!(q.batch("s").through, 2);
        assert_eq!(q.ack(2).unwrap().0, 1);
    }
    #[test]
    fn bounded_batches_preserve_order_and_unread_cursor() {
        let mut q = TerminalDeltaWorker::default();
        for n in 0..(MAX_BATCH_FRAMES + 3) {
            let mut f = frame();
            f.terminal_id = format!("term-{n}");
            q.push(f).unwrap();
        }
        let b = q.batch("s");
        assert_eq!(b.frames.len(), MAX_BATCH_FRAMES);
        assert_eq!(b.through, MAX_BATCH_FRAMES as u64);
        assert!(q.ack(b.through + 1).is_err());
        assert_eq!(q.batch("s"), b);
        q.ack(b.through).unwrap();
        let next = q.batch("s");
        assert_eq!(next.after, b.through);
        assert_eq!(next.frames.len(), 3);
        assert_eq!(
            next.frames[0].terminal_id,
            format!("term-{MAX_BATCH_FRAMES}")
        );
        q.ack(next.through).unwrap();
        assert!(q.peek().is_empty());
    }
    #[test]
    fn byte_budget_always_admits_one_large_frame() {
        let mut q = TerminalDeltaWorker::default();
        let mut large = frame();
        large.bytes_base64 = "A".repeat(TARGET_BATCH_BYTES + 4);
        q.push(large.clone()).unwrap();
        q.push(frame()).unwrap();
        let b = q.batch("s");
        assert_eq!(b.frames, vec![large]);
        q.ack(b.through).unwrap();
        assert_eq!(q.batch("s").frames, vec![frame()]);
    }
}
