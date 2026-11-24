//! Chat-local provider-neutral transcript accumulator.
//! The Presentation owner supplies row identity, decoded fragments and confirmed
//! presentation boundary timestamps. This owner cannot infer durable completion.
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::WireText,
};
use indexmap::IndexMap;
use serde::Serialize;
use std::collections::HashMap;

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextIdentity {
    pub conversation_id: WireText,
    pub send_id: WireText,
    pub stream_id: WireText,
}

impl TextIdentity {
    pub fn new(
        conversation_id: impl Into<WireText>,
        send_id: impl Into<WireText>,
        stream_id: impl Into<WireText>,
    ) -> Self {
        Self {
            conversation_id: conversation_id.into(),
            send_id: send_id.into(),
            stream_id: stream_id.into(),
        }
    }
    fn validate(&self) -> Result<(), WireHhError> {
        for id in [&self.conversation_id, &self.send_id, &self.stream_id] {
            validate_identity(id, "transcript")?;
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TextChannel {
    Content,
    Reasoning,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TextFragment {
    pub channel: TextChannel,
    pub text: WireText,
}

impl TextFragment {
    pub fn new(channel: TextChannel, text: impl Into<WireText>) -> Self {
        Self {
            channel,
            text: text.into(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TextRowKind {
    Reply,
    Thinking,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TextStatus {
    Running,
    Completed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextLifecycle {
    pub status: TextStatus,
    pub started_at_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at_ms: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenStream {
    pub owner_id: WireText,
    pub frame: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextRow {
    pub id: WireText,
    #[serde(rename = "type")]
    pub kind: TextRowKind,
    pub content: WireText,
    pub stream_id: WireText,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_stream: Option<TokenStream>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lifecycle: Option<TextLifecycle>,
}

struct Entry {
    row: TextRow,
    frame: u64,
    reasoning_start: Option<u64>,
}

/// One accumulator per caller-owned transcript. Entry order is the insertion
/// order of caller row IDs, not arrival-time sorting or a second event log.
pub struct TextTranscript<F> {
    row_id: F,
    rows: IndexMap<WireText, Entry>,
    sequences: HashMap<TextIdentity, u64>,
}

fn invalid(operation: &str, message: &str) -> WireHhError {
    HhError::new(
        "conversation_timeline",
        operation,
        "validation_error",
        message,
    )
    .into()
}
fn validate_identity(value: &WireText, operation: &str) -> Result<(), WireHhError> {
    if value.as_str() == Some("") {
        return Err(invalid(operation, "Identity must be a nonempty string"));
    }
    Ok(())
}
fn safe_number(value: f64) -> Option<u64> {
    (value.is_finite() && (0.0..=9_007_199_254_740_991.0).contains(&value) && value.fract() == 0.0)
        .then_some(value as u64)
}
fn timestamp(value: f64, operation: &str) -> Result<u64, WireHhError> {
    safe_number(value)
        .ok_or_else(|| invalid(operation, "Timestamp must be a nonnegative safe integer"))
}

fn append(previous: &WireText, fragment: &WireText) -> WireText {
    if let (Some(a), Some(b)) = (previous.as_str(), fragment.as_str()) {
        let mut combined = String::with_capacity(a.len() + b.len());
        combined.push_str(a);
        combined.push_str(b);
        return combined.into();
    }
    // A high surrogate in one fragment can pair with the low surrogate of
    // the next. Never concatenate lossy UTF-8 replacement characters.
    let mut units = previous.utf16().into_owned();
    units.extend_from_slice(&fragment.utf16());
    WireText::from_utf16(units)
}

impl<F> TextTranscript<F>
where
    F: FnMut(&TextIdentity, TextChannel) -> Result<WireText, WireHhError>,
{
    pub fn new(row_id: F) -> Self {
        Self {
            row_id,
            rows: IndexMap::new(),
            sequences: HashMap::new(),
        }
    }

    fn resolve_id(
        &mut self,
        identity: &TextIdentity,
        channel: TextChannel,
    ) -> Result<WireText, WireHhError> {
        let id = (self.row_id)(identity, channel)?;
        validate_identity(&id, "row_id")?;
        Ok(id)
    }

    fn make(
        &mut self,
        id: WireText,
        identity: &TextIdentity,
        at_ms: u64,
        channel: TextChannel,
        content: WireText,
        streaming: bool,
    ) -> TextRow {
        let (mut frame, mut reasoning_start) = self
            .rows
            .get(&id)
            .map_or((0, None), |entry| (entry.frame, entry.reasoning_start));
        if streaming {
            // JavaScript Number stops increasing at 2^53 for successive +1
            // operations. In practical streams frame remains a safe integer.
            frame = (frame + 1).min(1_u64 << 53);
        }
        let lifecycle = if channel == TextChannel::Reasoning {
            let start = *reasoning_start.get_or_insert(at_ms);
            Some(TextLifecycle {
                status: if streaming {
                    TextStatus::Running
                } else {
                    TextStatus::Completed
                },
                started_at_ms: start,
                finished_at_ms: (!streaming).then_some(at_ms),
            })
        } else {
            None
        };
        let row = TextRow {
            id: id.clone(),
            kind: if channel == TextChannel::Content {
                TextRowKind::Reply
            } else {
                TextRowKind::Thinking
            },
            content,
            stream_id: identity.stream_id.clone(),
            token_stream: streaming.then(|| TokenStream {
                owner_id: id.clone(),
                frame,
            }),
            lifecycle,
        };
        self.rows.insert(
            id,
            Entry {
                row: row.clone(),
                frame,
                reasoning_start,
            },
        );
        row
    }

    /// Used by the real wire adapter before decoding duplicate fragments.
    pub fn last_sequence(&self, identity: &TextIdentity) -> Result<Option<u64>, WireHhError> {
        identity.validate()?;
        Ok(self.sequences.get(identity).copied())
    }

    /// Fragment channel/text shapes are enforced by the typed boundary.
    /// All IDs resolve before any accumulated content or sequence is mutated.
    pub fn delta(
        &mut self,
        identity: &TextIdentity,
        timestamp_ms: f64,
        sequence: f64,
        fragments: &[TextFragment],
    ) -> Result<Vec<TextRow>, WireHhError> {
        identity.validate()?;
        let at_ms = timestamp(timestamp_ms, "transcript")?;
        let sequence = safe_number(sequence).ok_or_else(|| {
            invalid(
                "transcript",
                "Fragment sequence must be a nonnegative safe integer",
            )
        })?;
        if self
            .sequences
            .get(identity)
            .is_some_and(|last| sequence <= *last)
        {
            return Ok(Vec::new());
        }
        let resolved: Vec<_> = fragments
            .iter()
            .map(|fragment| self.resolve_id(identity, fragment.channel))
            .collect::<Result<_, _>>()?;
        let mut result = Vec::with_capacity(fragments.len());
        for (fragment, id) in fragments.iter().zip(resolved) {
            let content = self.rows.get(&id).map_or_else(
                || fragment.text.clone(),
                |entry| append(&entry.row.content, &fragment.text),
            );
            result.push(self.make(id, identity, at_ms, fragment.channel, content, true));
        }
        self.sequences.insert(identity.clone(), sequence);
        Ok(result)
    }

    pub fn snapshot(
        &mut self,
        identity: &TextIdentity,
        timestamp_ms: f64,
        channel: TextChannel,
        content: WireText,
    ) -> Result<TextRow, WireHhError> {
        identity.validate()?;
        let at_ms = timestamp(timestamp_ms, "transcript")?;
        let id = self.resolve_id(identity, channel)?;
        Ok(self.make(id, identity, at_ms, channel, content, false))
    }

    pub fn rows(&self) -> Vec<TextRow> {
        self.rows.values().map(|entry| entry.row.clone()).collect()
    }

    /// This is presentation EOF only. It never seals SQLite/Native sends.
    pub fn finish(&mut self, timestamp_ms: f64) -> Result<Vec<TextRow>, WireHhError> {
        let at_ms = timestamp(timestamp_ms, "finish")?;
        for entry in self.rows.values_mut() {
            entry.row.token_stream = None;
            if let Some(lifecycle) = entry.row.lifecycle.as_mut() {
                if lifecycle.status == TextStatus::Running {
                    lifecycle.status = TextStatus::Completed;
                    lifecycle.finished_at_ms = Some(at_ms.max(lifecycle.started_at_ms));
                }
            }
        }
        Ok(self.rows())
    }
}
