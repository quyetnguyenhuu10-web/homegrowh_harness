//! Chat-owned JSON representation for the legacy Fetch/JavaScript boundary.
//! Native exact numbers are not silently coerced. Incoming JS-observed numbers
//! retain their original lexical token and their explicit binary64 observation.
use indexmap::IndexMap;
use serde::{Serialize, Serializer};
use serde_json::{Number, Value, value::RawValue};
use std::{borrow::Cow, fmt, fmt::Write as _};

mod parser;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum TextStorage {
    Scalar(String),
    Units(Vec<u16>),
}

/// JSON strings are UTF-16 code-unit sequences at the source boundary. Store
/// ordinary scalar strings compactly; retain unpaired units without replacement.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct WireText(TextStorage);

impl WireText {
    pub fn from_utf16(units: Vec<u16>) -> Self {
        match String::from_utf16(&units) {
            Ok(text) => Self(TextStorage::Scalar(text)),
            Err(_) => Self(TextStorage::Units(units)),
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match &self.0 {
            TextStorage::Scalar(text) => Some(text),
            TextStorage::Units(_) => None,
        }
    }

    pub fn utf16(&self) -> Cow<'_, [u16]> {
        match &self.0 {
            TextStorage::Scalar(text) => Cow::Owned(text.encode_utf16().collect()),
            TextStorage::Units(units) => Cow::Borrowed(units),
        }
    }

    fn write_json(&self, out: &mut String) {
        out.push('"');
        match &self.0 {
            TextStorage::Scalar(text) => {
                for ch in text.chars() {
                    escape_char(out, ch);
                }
            }
            TextStorage::Units(units) => {
                for unit in char::decode_utf16(units.iter().copied()) {
                    match unit {
                        Ok(ch) => escape_char(out, ch),
                        Err(unpaired) => {
                            write!(out, "\\u{:04x}", unpaired.unpaired_surrogate()).unwrap();
                        }
                    }
                }
            }
        }
        out.push('"');
    }

    // ECMAScript enumerates array-index property names first, in numeric order.
    // 2^32-1 is NOT an array-index property name.
    fn array_index(&self) -> Option<u32> {
        let key = self.as_str()?;
        if key.is_empty()
            || (key.len() > 1 && key.starts_with('0'))
            || !key.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        let index = key.parse::<u32>().ok()?;
        (index != u32::MAX).then_some(index)
    }
}

fn escape_char(out: &mut String, ch: char) {
    match ch {
        '"' => out.push_str("\\\""),
        '\\' => out.push_str("\\\\"),
        '\u{8}' => out.push_str("\\b"),
        '\u{c}' => out.push_str("\\f"),
        '\n' => out.push_str("\\n"),
        '\r' => out.push_str("\\r"),
        '\t' => out.push_str("\\t"),
        '\0'..='\u{1f}' => write!(out, "\\u{:04x}", ch as u32).unwrap(),
        _ => out.push(ch),
    }
}

impl From<String> for WireText {
    fn from(text: String) -> Self {
        Self(TextStorage::Scalar(text))
    }
}

impl From<&str> for WireText {
    fn from(text: &str) -> Self {
        text.to_owned().into()
    }
}

impl PartialEq<str> for WireText {
    fn eq(&self, other: &str) -> bool {
        self.as_str() == Some(other)
    }
}
impl PartialEq<&str> for WireText {
    fn eq(&self, other: &&str) -> bool {
        self == *other
    }
}
impl PartialEq<String> for WireText {
    fn eq(&self, other: &String) -> bool {
        self == other.as_str()
    }
}

impl fmt::Display for WireText {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if let Some(text) = self.as_str() {
            return f.write_str(text);
        }
        let mut escaped = String::new();
        self.write_json(&mut escaped);
        f.write_str(&escaped[1..escaped.len() - 1])
    }
}

impl Serialize for WireText {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        if let Some(text) = self.as_str() {
            return serializer.serialize_str(text);
        }
        let mut raw = String::new();
        self.write_json(&mut raw);
        serialize_raw(raw, serializer)
    }
}

/// Native and observed JSON numbers have different provenance. A native u64
/// or arbitrary-precision diagnostic is not a JavaScript Number by default.
#[derive(Clone, Debug, PartialEq)]
pub struct WireNumber(NumberStorage);

#[derive(Clone, Debug, PartialEq)]
enum NumberStorage {
    Native(Number),
    Js { token: Box<str>, observed: f64 },
}

impl WireNumber {
    fn observed(token: &str, observed: f64) -> Self {
        Self(NumberStorage::Js {
            token: token.into(),
            observed,
        })
    }

    pub fn source_lexeme(&self) -> &str {
        match &self.0 {
            NumberStorage::Native(number) => number.as_str(),
            NumberStorage::Js { token, .. } => token,
        }
    }

    /// Only values parsed by the source JS-compatible boundary carry this
    /// observation. Callers must not infer safe integer identity from it.
    pub fn js_number(&self) -> Option<f64> {
        match self.0 {
            NumberStorage::Js { observed, .. } => Some(observed),
            NumberStorage::Native(_) => None,
        }
    }

    pub fn native_number(&self) -> Option<&Number> {
        match &self.0 {
            NumberStorage::Native(number) => Some(number),
            NumberStorage::Js { .. } => None,
        }
    }

    pub fn safe_u64(&self) -> Option<u64> {
        const MAX_SAFE: u64 = 9_007_199_254_740_991;
        match &self.0 {
            NumberStorage::Native(number) => number.as_u64().filter(|n| *n <= MAX_SAFE),
            NumberStorage::Js { observed, .. }
                if observed.is_finite()
                    && *observed >= 0.0
                    && *observed <= MAX_SAFE as f64
                    && observed.fract() == 0.0 =>
            {
                Some(*observed as u64)
            }
            _ => None,
        }
    }

    fn write_json(&self, out: &mut String) {
        match &self.0 {
            NumberStorage::Native(number) => out.push_str(number.as_str()),
            NumberStorage::Js { observed, .. } if observed.is_finite() => {
                out.push_str(ryu_js::Buffer::new().format_finite(*observed));
            }
            NumberStorage::Js { .. } => out.push_str("null"),
        }
    }
}

pub type WireObject = IndexMap<WireText, WireValue>;

/// Values at the source JSON boundary, not a new wire format. The only
/// serialization is JSON; no reserved marker keys or surrogate sentinels.
#[derive(Clone, Debug, PartialEq)]
pub enum WireValue {
    Null,
    Bool(bool),
    Number(WireNumber),
    String(WireText),
    Array(Vec<Self>),
    Object(WireObject),
}

impl WireValue {
    /// Parse exactly the JSON grammar and retain JS observations where needed.
    /// This entry point is explicit; converting native Value never rounds it.
    pub fn parse_js(text: &str) -> Result<Self, serde_json::Error> {
        parser::parse(text)
    }

    pub fn as_number(&self) -> Option<&WireNumber> {
        match self {
            Self::Number(number) => Some(number),
            _ => None,
        }
    }
    pub fn as_text(&self) -> Option<&WireText> {
        match self {
            Self::String(text) => Some(text),
            _ => None,
        }
    }
    pub fn as_str(&self) -> Option<&str> {
        self.as_text()?.as_str()
    }
    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Self::Bool(value) => Some(*value),
            _ => None,
        }
    }
    pub fn as_array(&self) -> Option<&[Self]> {
        match self {
            Self::Array(values) => Some(values),
            _ => None,
        }
    }
    pub fn as_object(&self) -> Option<&WireObject> {
        match self {
            Self::Object(object) => Some(object),
            _ => None,
        }
    }
    pub fn get(&self, key: &str) -> Option<&Self> {
        self.as_object()?.get(&WireText::from(key))
    }
    pub fn is_null(&self) -> bool {
        matches!(self, Self::Null)
    }

    /// Serialize the observed JS value, or the exact native value if supplied
    /// by a native caller. The original numeric lexeme remains accessible.
    pub fn to_json(&self) -> String {
        let mut out = String::new();
        self.write_json(&mut out);
        out
    }

    fn write_json(&self, out: &mut String) {
        match self {
            Self::Null => out.push_str("null"),
            Self::Bool(value) => out.push_str(if *value { "true" } else { "false" }),
            Self::Number(number) => number.write_json(out),
            Self::String(text) => text.write_json(out),
            Self::Array(values) => {
                out.push('[');
                for (i, value) in values.iter().enumerate() {
                    if i != 0 {
                        out.push(',');
                    }
                    value.write_json(out);
                }
                out.push(']');
            }
            Self::Object(object) => {
                out.push('{');
                let mut indexed: Vec<_> = object
                    .iter()
                    .filter_map(|(key, value)| key.array_index().map(|n| (n, key, value)))
                    .collect();
                indexed.sort_unstable_by_key(|(n, _, _)| *n);
                let mut first = true;
                for (key, value) in indexed
                    .into_iter()
                    .map(|(_, key, value)| (key, value))
                    .chain(object.iter().filter(|(key, _)| key.array_index().is_none()))
                {
                    if !first {
                        out.push(',');
                    }
                    first = false;
                    key.write_json(out);
                    out.push(':');
                    value.write_json(out);
                }
                out.push('}');
            }
        }
    }
}

impl From<Value> for WireValue {
    fn from(value: Value) -> Self {
        match value {
            Value::Null => Self::Null,
            Value::Bool(value) => Self::Bool(value),
            Value::Number(number) => Self::Number(WireNumber(NumberStorage::Native(number))),
            Value::String(text) => Self::String(text.into()),
            Value::Array(values) => Self::Array(values.into_iter().map(Self::from).collect()),
            Value::Object(object) => Self::Object(
                object
                    .into_iter()
                    .map(|(k, v)| (k.into(), v.into()))
                    .collect(),
            ),
        }
    }
}

// RawValue serialization avoids serde's scalar-only map-key API. It does not
// reserve any key in the actual JSON data. Callers must serialize to JSON text,
// not assume serde_json::Value can represent all UTF-16 strings.
fn serialize_raw<S: Serializer>(json: String, serializer: S) -> Result<S::Ok, S::Error> {
    let raw = RawValue::from_string(json).map_err(serde::ser::Error::custom)?;
    raw.serialize(serializer)
}
impl Serialize for WireValue {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serialize_raw(self.to_json(), serializer)
    }
}

// Comparisons to native representable values are explicit and do not lose
// surrogate strings. Useful to existing Rust clients comparing ordinary data.
impl PartialEq<Value> for WireValue {
    fn eq(&self, other: &Value) -> bool {
        match (self, other) {
            (Self::Null, Value::Null) => true,
            (Self::Bool(a), Value::Bool(b)) => a == b,
            (Self::String(a), Value::String(b)) => a == b,
            (Self::Number(a), Value::Number(b)) => match a.native_number() {
                Some(n) => n == b,
                None => {
                    let mut serialized = String::new();
                    a.write_json(&mut serialized);
                    serialized == b.as_str()
                }
            },
            (Self::Array(a), Value::Array(b)) => a == b,
            (Self::Object(a), Value::Object(b)) => {
                a.len() == b.len()
                    && b.iter()
                        .all(|(k, v)| a.get(&WireText::from(k.as_str())).is_some_and(|a| a == v))
            }
            _ => false,
        }
    }
}
impl PartialEq<bool> for WireValue {
    fn eq(&self, other: &bool) -> bool {
        self.as_bool() == Some(*other)
    }
}
impl PartialEq<str> for WireValue {
    fn eq(&self, other: &str) -> bool {
        self.as_str() == Some(other)
    }
}
impl PartialEq<&str> for WireValue {
    fn eq(&self, other: &&str) -> bool {
        self.as_str() == Some(*other)
    }
}
