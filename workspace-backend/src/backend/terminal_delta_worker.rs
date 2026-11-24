//! Chat-local ordered terminal mailbox. No transport or presentation ownership.
use crate::dependencies::error_contract::HhError;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::VecDeque;

pub const MAX_SAFE_CURSOR: u64 = 9_007_199_254_740_991;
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
    pub(crate) fn batch(&mut self, stream_id: &str) -> TerminalDeltaBatch {
        self.last_read = self.through();
        TerminalDeltaBatch {
            stream_id: stream_id.into(),
            after: self.acknowledged,
            through: self.last_read,
            frames: self.peek(),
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
        let bytes = self
            .frames
            .drain(..count)
            .map(|f| f.conversation_id.len() + f.terminal_id.len() + f.bytes_base64.len())
            .sum();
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
}
