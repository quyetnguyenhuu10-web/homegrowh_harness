//! Chat-local retry event parser. Native Session owns retry execution;
//! Display owns projection. This module only interprets the event contract.
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireText, WireValue},
};
use serde::Serialize;
use serde_json::json;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RetryKind {
    Started,
    Finished,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryEvent {
    pub kind: RetryKind,
    pub turn_id: String,
    pub origin_turn_id: String,
    pub attempt: u8,
    pub maximum: u8,
}

/// Native decoding must explicitly establish integer provenance. A JSON
/// decimal string or an exact native JSON number is not implicitly a BigInt.
#[derive(Debug, Clone, Copy)]
pub enum RetryField<'a> {
    Missing,
    Json(&'a WireValue),
    Number(f64),
    NativeUnsigned(u64),
}

/// The four fields actually consumed by the source parser. The Native
/// adapter supplies these only after real object/type admission.
#[derive(Debug, Clone, Copy)]
pub struct RetryFields<'a> {
    pub turn_id: RetryField<'a>,
    pub origin_turn_id: RetryField<'a>,
    pub attempt: RetryField<'a>,
    pub maximum: RetryField<'a>,
}

pub enum RetryInput<'a> {
    Json(&'a WireValue),
    Native {
        source: Option<&'a str>,
        event_type: Option<&'a str>,
        data: Option<RetryFields<'a>>,
    },
}

impl<'a> From<&'a WireValue> for RetryInput<'a> {
    fn from(value: &'a WireValue) -> Self {
        Self::Json(value)
    }
}

impl RetryField<'_> {
    fn number(self) -> Option<u64> {
        const MAX_SAFE: f64 = 9_007_199_254_740_991.0;
        match self {
            Self::Json(value) => value.as_number()?.safe_u64().filter(|n| *n > 0),
            Self::Number(n) if n.is_finite() && n >= 1.0 && n <= MAX_SAFE && n.fract() == 0.0 => {
                Some(n as u64)
            }
            _ => None,
        }
    }

    fn identity(self) -> Option<u64> {
        match self {
            Self::NativeUnsigned(n) if n > 0 => Some(n),
            other => other.number(),
        }
    }

    fn diagnostic(self, name: &str) -> WireValue {
        use crate::dependencies::json_wire::WireObject;
        let (category, value) = match self {
            Self::Missing => ("missing", WireValue::Null),
            Self::Json(v) => ("json", v.clone()),
            Self::Number(n) => {
                // Preserve actual floating facts even when JSON itself
                // cannot represent infinity, NaN or negative zero.
                let value = json!({"value":n,"binary64_bits":format!("{:016x}",n.to_bits())});
                ("number", value.into())
            }
            Self::NativeUnsigned(n) => ("native_unsigned", json!(n.to_string()).into()),
        };
        let mut fields = WireObject::new();
        fields.insert(WireText::from("field"), json!(name).into());
        fields.insert(WireText::from("category"), json!(category).into());
        fields.insert(WireText::from("value"), value);
        WireValue::Object(fields)
    }
}

fn invalid(message: &str, fields: [(&str, RetryField<'_>); 2]) -> WireHhError {
    let mut error: WireHhError =
        HhError::new("chat", "parse_retry_event", "protocol_error", message).into();
    error
        .data
        .extend(fields.map(|(name, field)| field.diagnostic(name)));
    error
}

/// Parse a JSON event or a decoded Native field view. No lifecycle,
/// persistence, cancellation, clock, scheduler or external I/O is owned here.
pub fn parse_retry_event<'a>(
    input: impl Into<RetryInput<'a>>,
) -> Result<Option<RetryEvent>, WireHhError> {
    let (source, event_type, fields) = match input.into() {
        RetryInput::Json(event) => {
            let Some(data) = event.get("data").filter(|v| v.as_object().is_some()) else {
                return Ok(None);
            };
            let field = |key: &str| data.get(key).map_or(RetryField::Missing, RetryField::Json);
            (
                event.get("source").and_then(WireValue::as_str),
                event.get("type").and_then(WireValue::as_str),
                Some(RetryFields {
                    turn_id: field("turn_id"),
                    origin_turn_id: field("origin_turn_id"),
                    attempt: field("attempt"),
                    maximum: field("maximum"),
                }),
            )
        }
        RetryInput::Native {
            source,
            event_type,
            data,
        } => (source, event_type, data),
    };
    if source != Some("sessions_v2") {
        return Ok(None);
    }
    let Some(fields) = fields else {
        return Ok(None);
    };
    let kind = match event_type {
        Some("request_retry_started") => RetryKind::Started,
        Some("request_retry_finished") => RetryKind::Finished,
        Some("request_retry_failed" | "request_retry_exhausted") => RetryKind::Failed,
        _ => return Ok(None),
    };
    let (Some(turn_id), Some(origin_turn_id)) =
        (fields.turn_id.identity(), fields.origin_turn_id.identity())
    else {
        return Err(invalid(
            "Retry native event requires turn_id and origin_turn_id",
            [
                ("turn_id", fields.turn_id),
                ("origin_turn_id", fields.origin_turn_id),
            ],
        ));
    };
    let counts = fields.attempt.number().zip(fields.maximum.number());
    let Some((attempt, maximum)) = counts.filter(|(a, m)| a <= m && *m <= 100) else {
        return Err(invalid(
            "Retry native event has invalid attempt/maximum",
            [("attempt", fields.attempt), ("maximum", fields.maximum)],
        ));
    };
    Ok(Some(RetryEvent {
        kind,
        turn_id: turn_id.to_string(),
        origin_turn_id: origin_turn_id.to_string(),
        attempt: attempt as u8,
        maximum: maximum as u8,
    }))
}
