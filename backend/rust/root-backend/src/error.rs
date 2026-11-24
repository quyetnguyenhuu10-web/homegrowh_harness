use std::collections::BTreeMap;

/// Valid JSON number spelling without lossy f64 conversion.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct JsonNumber(String);

impl JsonNumber {
    pub fn parse(text: &str) -> Option<Self> {
        let bytes = text.as_bytes();
        let mut i = 0;
        if bytes.get(i) == Some(&b'-') {
            i += 1;
        }
        match bytes.get(i) {
            Some(b'0') => i += 1,
            Some(b'1'..=b'9') => {
                while bytes.get(i).is_some_and(u8::is_ascii_digit) {
                    i += 1;
                }
            }
            _ => return None,
        }
        if bytes.get(i) == Some(&b'.') {
            i += 1;
            let start = i;
            while bytes.get(i).is_some_and(u8::is_ascii_digit) {
                i += 1;
            }
            if i == start {
                return None;
            }
        }
        if matches!(bytes.get(i), Some(b'e' | b'E')) {
            i += 1;
            if matches!(bytes.get(i), Some(b'+' | b'-')) {
                i += 1;
            }
            let start = i;
            while bytes.get(i).is_some_and(u8::is_ascii_digit) {
                i += 1;
            }
            if i == start {
                return None;
            }
        }
        (i == bytes.len()).then(|| Self(text.to_owned()))
    }
}

/// JSON data payloads, preserving nested objects, arrays and numeric spelling.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum JsonValue {
    Null,
    Bool(bool),
    Number(JsonNumber),
    String(String),
    Array(Vec<JsonValue>),
    Object(BTreeMap<String, JsonValue>),
}

impl JsonValue {
    pub fn integer(number: i64) -> Self {
        Self::Number(JsonNumber(number.to_string()))
    }

    pub fn unsigned(number: u64) -> Self {
        Self::Number(JsonNumber(number.to_string()))
    }

    fn write_json(&self, into: &mut String) {
        match self {
            Self::Null => into.push_str("null"),
            Self::Bool(value) => into.push_str(if *value { "true" } else { "false" }),
            Self::Number(number) => into.push_str(&number.0),
            Self::String(value) => write_json_string(value, into),
            Self::Array(items) => {
                into.push('[');
                for (i, item) in items.iter().enumerate() {
                    if i != 0 {
                        into.push(',');
                    }
                    item.write_json(into);
                }
                into.push(']');
            }
            Self::Object(fields) => {
                into.push('{');
                for (i, (key, value)) in fields.iter().enumerate() {
                    if i != 0 {
                        into.push(',');
                    }
                    write_json_string(key, into);
                    into.push(':');
                    value.write_json(into);
                }
                into.push('}');
            }
        }
    }
}

fn write_json_string(value: &str, into: &mut String) {
    into.push('"');
    for ch in value.chars() {
        match ch {
            '"' => into.push_str("\\\""),
            '\\' => into.push_str("\\\\"),
            '\n' => into.push_str("\\n"),
            '\r' => into.push_str("\\r"),
            '\t' => into.push_str("\\t"),
            '\u{08}' => into.push_str("\\b"),
            '\u{0c}' => into.push_str("\\f"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write;
                write!(into, "\\u{:04x}", c as u32).expect("write to String");
            }
            c => into.push(c),
        }
    }
    into.push('"');
}

/// Six-field HHError schema: no flattened cause strings or top-level code.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HHError {
    pub source: String,
    pub operation: String,
    pub r#type: String,
    pub message: String,
    pub data: Vec<JsonValue>,
    pub causes: Vec<HHError>,
}

impl HHError {
    pub fn new(
        source: impl Into<String>,
        operation: impl Into<String>,
        kind: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            source: source.into(),
            operation: operation.into(),
            r#type: kind.into(),
            message: message.into(),
            data: vec![],
            causes: vec![],
        }
    }

    pub fn root(operation: &str, kind: &str, message: &str) -> Self {
        Self::new("root", operation, kind, message)
    }

    pub fn context(
        source: &str,
        operation: &str,
        kind: &str,
        message: &str,
        original: Self,
    ) -> Self {
        let mut error = Self::new(source, operation, kind, message);
        error.causes.push(original);
        error
    }

    /// Preserve the original as the first cause and independent cleanup failures.
    /// If cleanup succeeded, return the original unchanged.
    pub fn with_cleanup(operation: &str, original: Self, independent_failures: Vec<Self>) -> Self {
        if independent_failures.is_empty() {
            return original;
        }
        let mut error = Self::context(
            "root",
            operation,
            "dependency_error",
            "Operation and independent cleanup failed",
            original,
        );
        error.causes.extend(independent_failures);
        error
    }

    /// Valid JSON for the canonical six-field envelope, independent of serde.
    pub fn to_json(&self) -> String {
        let mut result = String::new();
        self.write_json(&mut result);
        result
    }

    fn write_json(&self, into: &mut String) {
        into.push('{');
        for (i, (key, value)) in [
            ("source", &self.source),
            ("operation", &self.operation),
            ("type", &self.r#type),
            ("message", &self.message),
        ]
        .into_iter()
        .enumerate()
        {
            if i != 0 {
                into.push(',');
            }
            write_json_string(key, into);
            into.push(':');
            write_json_string(value, into);
        }
        into.push_str(",\"data\":[");
        for (i, value) in self.data.iter().enumerate() {
            if i != 0 {
                into.push(',');
            }
            value.write_json(into);
        }
        into.push_str("],\"causes\":[");
        for (i, cause) in self.causes.iter().enumerate() {
            if i != 0 {
                into.push(',');
            }
            cause.write_json(into);
        }
        into.push_str("]}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn number_lexing_preserves_arbitrary_json_precision() {
        for good in ["0", "-0", "123456789012345678901234", "1.04e-50", "-20E+3"] {
            assert!(JsonNumber::parse(good).is_some(), "{good}");
        }
        for bad in ["", "01", "--1", "1.", "1e", "NaN", "Infinity", "+2", "1\n2"] {
            assert!(JsonNumber::parse(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn six_fields_and_independent_causes_keep_exact_data() {
        let mut low = HHError::new("win32", "CloseHandle", "system_error", "fail \"close\"");
        let mut fields = BTreeMap::new();
        fields.insert("code".to_owned(), JsonValue::integer(5));
        fields.insert("path".to_owned(), JsonValue::String("C:\\tmp\nfile".into()));
        low.data.push(JsonValue::Object(fields));
        let original = HHError::new("root", "listen", "system_error", "listener failed");
        let report = HHError::with_cleanup("startup", original.clone(), vec![low.clone()]);
        assert_eq!(report.causes, vec![original, low]);
        assert_eq!(report.to_json().matches("\"causes\"").count(), 3);
        assert!(report.to_json().contains(r#""path":"C:\\tmp\nfile""#));
        assert!(report.to_json().contains("\"type\":\"dependency_error\""));
        let untouched = HHError::with_cleanup("startup", report.clone(), vec![]);
        assert_eq!(untouched, report);
    }
}
