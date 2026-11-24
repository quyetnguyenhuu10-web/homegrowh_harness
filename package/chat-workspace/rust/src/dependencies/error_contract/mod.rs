//! Chat-local implementation of the six-field HHError wire contract.
//! Provenance: docs/ERROR_SCHEMA.md; package/error_contract/src/error.public.ts.
//! JS-specific arbitrary object introspection is not a Rust wire operation.
use crate::dependencies::json_wire::{WireObject, WireText, WireValue};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{error::Error, fmt, io};

mod normalization;

/// Context supplied by the actual caller at the error boundary. It is ignored
/// when forwarding an existing HHError without adding semantic context.
#[derive(Debug, Clone, Copy)]
pub struct ErrorContext<'a> {
    pub source: &'a str,
    pub operation: &'a str,
    pub data: &'a [Value],
}

impl<'a> ErrorContext<'a> {
    pub fn new(source: &'a str, operation: &'a str) -> Self {
        Self {
            source,
            operation,
            data: &[],
        }
    }

    pub fn with_data(mut self, data: &'a [Value]) -> Self {
        self.data = data;
        self
    }
}

/// Limits for the new bounded diagnostic entry points, not the legacy wire
/// parser or the transport's serialized-byte limit. Depth starts at zero.
pub const MAX_DIAGNOSTIC_DEPTH: usize = 64;
pub const MAX_DIAGNOSTIC_NODES: usize = 65_536;
/// Sum of UTF-8 key/string bytes and numeric lexical bytes (not wire bytes).
pub const MAX_DIAGNOSTIC_SCALAR_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct HhError<D = Value, T = String> {
    pub source: T,
    pub operation: T,
    #[serde(rename = "type")]
    pub kind: T,
    pub message: T,
    pub data: Vec<D>,
    pub causes: Vec<Self>,
}

impl HhError {
    pub fn new(source: &str, operation: &str, kind: &str, message: impl Into<String>) -> Self {
        Self {
            source: source.into(),
            operation: operation.into(),
            kind: kind.into(),
            message: message.into(),
            data: Vec::new(),
            causes: Vec::new(),
        }
    }

    pub fn from_wire(value: Value) -> Result<Self, serde_json::Error> {
        Self::parse_wire(value).map_err(serde::de::Error::custom)
    }

    /// Structural validation of a borrowed JSON value, without cloning it.
    /// Opaque diagnostic data is not interpreted; only causes are validated.
    pub fn is_wire(value: &Value) -> bool {
        normalization::is_wire(value)
    }

    /// Structural validation with explicit resource limits for untrusted JSON.
    /// Ok(false) means malformed envelope; Err means the diagnostic budget was
    /// exceeded. The caller retains the original value in both cases.
    pub fn validate_wire_bounded(value: &Value, context: ErrorContext<'_>) -> Result<bool, Self> {
        normalization::validate_wire_bounded(value, context)
    }

    /// Normalize a JSON-representable thrown value. Existing HHError values
    /// pass through exactly. A limit failure is separate from a captured error;
    /// the borrowed original and context remain with their caller.
    pub fn normalize_json(value: &Value, context: ErrorContext<'_>) -> Result<Self, Self> {
        normalization::normalize_json(value, context)
    }

    /// Capture actual Rust error facts and source chain, with diagnostic
    /// context and resource limits. No JavaScript runtime metadata is invented.
    pub fn from_std_error_with_context(
        error: &(dyn Error + 'static),
        context: ErrorContext<'_>,
    ) -> Result<Self, Self> {
        normalization::from_std_error_with_context(error, context)
    }

    /// Explicit composition by the caller that owns the operation. Every
    /// independent failure (including cleanup) stays intact and in order.
    /// This constructor transfers already-owned local diagnostics.
    pub fn with_causes(
        source: &str,
        operation: &str,
        kind: &str,
        message: impl Into<String>,
        data: Vec<Value>,
        causes: Vec<Self>,
    ) -> Self {
        Self {
            data,
            causes,
            ..Self::new(source, operation, kind, message)
        }
    }

    /// Explicit aggregate of independently captured failures. The caller
    /// supplies genuine causes rather than inferring them from a string/tag.
    pub fn aggregate(
        source: &str,
        operation: &str,
        message: impl Into<String>,
        data: Vec<Value>,
        causes: Vec<Self>,
    ) -> Self {
        Self::with_causes(source, operation, "aggregate_error", message, data, causes)
    }

    fn parse_wire(value: Value) -> Result<Self, &'static str> {
        parse_envelope(value)
    }

    /// Preserve an existing structured error; otherwise capture actual Rust/OS facts.
    pub fn from_std_error(source: &str, operation: &str, error: &(dyn Error + 'static)) -> Self {
        let mut chain = Vec::new();
        let mut current = Some(error);
        while let Some(cause) = current {
            // A Rust Error implementation may expose a cyclic source chain.
            if let Some(index) = chain
                .iter()
                .position(|previous: &&(dyn Error + 'static)| std::ptr::eq(*previous, cause))
            {
                let last = chain.pop().expect("cycle requires an ancestor");
                let mut terminal = Self::capture(source, operation, last);
                terminal.data.push(
                    json!({"field": "source", "$ref": format!("${}", "/source".repeat(index))}),
                );
                return chain.into_iter().rev().fold(terminal, |child, item| {
                    let mut parent = Self::capture(source, operation, item);
                    parent.causes.push(child);
                    parent
                });
            }
            if let Some(existing) = cause.downcast_ref::<Self>() {
                return chain
                    .into_iter()
                    .rev()
                    .fold(existing.clone(), |child, item| {
                        let mut parent = Self::capture(source, operation, item);
                        parent.causes.push(child);
                        parent
                    });
            }
            chain.push(cause);
            current = cause.source();
        }
        let mut iter = chain.into_iter().rev();
        let first = iter.next().expect("initial error exists");
        iter.fold(Self::capture(source, operation, first), |child, item| {
            let mut parent = Self::capture(source, operation, item);
            parent.causes.push(child);
            parent
        })
    }

    fn capture(source: &str, operation: &str, error: &(dyn Error + 'static)) -> Self {
        if let Some(os) = error.downcast_ref::<io::Error>() {
            let mut result = Self::new(source, operation, "system_error", os.to_string());
            result.data.push(json!({"kind": format!("{:?}", os.kind()), "code": os.raw_os_error(), "category": "system"}));
            result
        } else {
            Self::new(source, operation, "exception", error.to_string())
        }
    }
}

/// Same six-field envelope at the HTTP JSON boundary.
pub type WireHhError = HhError<WireValue, WireText>;

trait EnvelopeValue: Sized {
    type Text;
    type Members;
    fn into_object(self) -> Option<Self::Members>;
    fn len(object: &Self::Members) -> usize;
    fn remove(object: &mut Self::Members, key: &str) -> Option<Self>;
    fn into_text(self) -> Option<Self::Text>;
    fn into_array(self) -> Option<Vec<Self>>;
}
impl EnvelopeValue for Value {
    type Text = String;
    type Members = serde_json::Map<String, Value>;
    fn into_object(self) -> Option<Self::Members> {
        if let Self::Object(v) = self {
            Some(v)
        } else {
            None
        }
    }
    fn len(o: &Self::Members) -> usize {
        o.len()
    }
    fn remove(o: &mut Self::Members, k: &str) -> Option<Self> {
        o.remove(k)
    }
    fn into_text(self) -> Option<String> {
        if let Self::String(v) = self {
            Some(v)
        } else {
            None
        }
    }
    fn into_array(self) -> Option<Vec<Self>> {
        if let Self::Array(v) = self {
            Some(v)
        } else {
            None
        }
    }
}
impl EnvelopeValue for WireValue {
    type Text = WireText;
    type Members = WireObject;
    fn into_object(self) -> Option<Self::Members> {
        if let Self::Object(v) = self {
            Some(v)
        } else {
            None
        }
    }
    fn len(o: &Self::Members) -> usize {
        o.len()
    }
    fn remove(o: &mut Self::Members, k: &str) -> Option<Self> {
        o.shift_remove(&WireText::from(k))
    }
    fn into_text(self) -> Option<WireText> {
        if let Self::String(v) = self {
            Some(v)
        } else {
            None
        }
    }
    fn into_array(self) -> Option<Vec<Self>> {
        if let Self::Array(v) = self {
            Some(v)
        } else {
            None
        }
    }
}
fn parse_envelope<V: EnvelopeValue>(value: V) -> Result<HhError<V, V::Text>, &'static str> {
    let mut object = value.into_object().ok_or("HHError must be an object")?;
    if V::len(&object) != 6 {
        return Err("HHError must have exactly six fields");
    }
    fn text<V: EnvelopeValue>(object: &mut V::Members, key: &str) -> Result<V::Text, &'static str> {
        V::remove(object, key)
            .and_then(V::into_text)
            .ok_or("HHError text field missing or not a string")
    }
    let source = text::<V>(&mut object, "source")?;
    let operation = text::<V>(&mut object, "operation")?;
    let kind = text::<V>(&mut object, "type")?;
    let message = text::<V>(&mut object, "message")?;
    let data = V::remove(&mut object, "data")
        .and_then(V::into_array)
        .ok_or("HHError data must be an array")?;
    let causes = V::remove(&mut object, "causes")
        .and_then(V::into_array)
        .ok_or("HHError causes must be an array")?
        .into_iter()
        .map(parse_envelope)
        .collect::<Result<Vec<_>, _>>()?;
    Ok(HhError {
        source,
        operation,
        kind,
        message,
        data,
        causes,
    })
}
impl WireHhError {
    pub fn from_http_json(value: WireValue) -> Result<Self, serde_json::Error> {
        parse_envelope(value).map_err(serde::de::Error::custom)
    }
}
impl From<HhError> for WireHhError {
    fn from(e: HhError) -> Self {
        Self {
            source: e.source.into(),
            operation: e.operation.into(),
            kind: e.kind.into(),
            message: e.message.into(),
            data: e.data.into_iter().map(Into::into).collect(),
            causes: e.causes.into_iter().map(Into::into).collect(),
        }
    }
}

impl<'de> Deserialize<'de> for HhError {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Self::parse_wire(Value::deserialize(deserializer)?).map_err(serde::de::Error::custom)
    }
}

impl<D, T: fmt::Display> fmt::Display for HhError<D, T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{} / {} / {}: {}",
            self.source, self.operation, self.kind, self.message
        )
    }
}
impl Error for HhError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        self.causes
            .first()
            .map(|cause| cause as &(dyn Error + 'static))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_recursive_envelope_and_open_data() {
        let wire = json!({"source":"native","operation":"edit","type":"system_error","message":"failed","data":[{"code":5,"uint":18446744073709551615u64},null,{"value_type":"bigint","value":"9007199254740993"}],"causes":[{"source":"os","operation":"open","type":"exception","message":"denied","data":[],"causes":[]}]});
        let error = HhError::from_wire(wire.clone()).unwrap();
        assert_eq!(serde_json::to_value(&error).unwrap(), wire);
        assert_eq!(HhError::from_std_error("chat", "forward", &error), error);
        for key in ["source", "operation", "type", "message", "data", "causes"] {
            let mut invalid = wire.clone();
            invalid.as_object_mut().unwrap().remove(key);
            assert!(HhError::from_wire(invalid).is_err());
        }
        let mut invalid = wire.clone();
        invalid["causes"][0]["extra"] = json!(true);
        assert!(HhError::from_wire(invalid).is_err());
        let mut invalid = wire;
        invalid["data"] = json!({});
        assert!(HhError::from_wire(invalid).is_err());
        assert!(HhError::from_wire(json!(["source", "op", "type", "message", [], []])).is_err());
        assert!(
            serde_json::from_value::<HhError>(json!(["source", "op", "type", "message", [], []]))
                .is_err()
        );
    }

    #[test]
    fn captures_actual_os_code() {
        let os = io::Error::from_raw_os_error(5);
        let error = HhError::from_std_error("chat", "open", &os);
        assert_eq!(error.kind, "system_error");
        assert_eq!(error.data[0]["code"], 5);
        assert_eq!(error.message, os.to_string());
    }
}
