use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HhError {
    pub source: String,
    pub operation: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub message: String,
    pub data: Vec<Value>,
    pub causes: Vec<HhError>,
}
pub type HostResult<T> = Result<T, HhError>;

impl std::fmt::Display for HhError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}:{}: {}", self.source, self.operation, self.message)
    }
}
impl std::error::Error for HhError {}

pub fn fault(operation: &str, message: impl Into<String>, data: Vec<Value>) -> HhError {
    HhError {
        source: "desktop".into(),
        operation: operation.into(),
        kind: "protocol_error".into(),
        message: message.into(),
        data,
        causes: vec![],
    }
}
pub fn system(operation: &str, error: std::io::Error, context: Value) -> HhError {
    HhError {
        source: "desktop".into(),
        operation: operation.into(),
        kind: "system_error".into(),
        message: error.to_string(),
        data: vec![
            context,
            json!({"code":error.raw_os_error(), "kind":format!("{:?}",error.kind())}),
        ],
        causes: vec![],
    }
}
pub fn combined(operation: &str, message: &str, causes: Vec<HhError>) -> HhError {
    HhError {
        source: "desktop".into(),
        operation: operation.into(),
        kind: "dependency_error".into(),
        message: message.into(),
        data: vec![],
        causes,
    }
}
pub fn envelope(result: HostResult<Value>) -> Value {
    match result {
        Ok(value) => json!({"value":value,"error":null}),
        Err(error) => json!({"value":null,"error":error}),
    }
}
pub fn unwrap_envelope(value: Value, operation: &str) -> HostResult<Value> {
    let obj = value
        .as_object()
        .ok_or_else(|| fault(operation, "Invalid Result", vec![]))?;
    match (obj.get("value"), obj.get("error")) {
        (Some(value), Some(Value::Null)) => Ok(value.clone()),
        (Some(Value::Null), Some(error)) => Err(serde_json::from_value(error.clone())
            .map_err(|_| fault(operation, "Invalid Result error", vec![]))?),
        _ => Err(fault(operation, "Invalid Result", vec![])),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn structured_nested_error_is_forwarded_without_rewriting() {
        let original = HhError {
            source: "plugin_loader".into(),
            operation: "api_invoke".into(),
            kind: "validation_error".into(),
            message: "Invalid input".into(),
            data: vec![json!({"path":"/input"})],
            causes: vec![fault("child", "original", vec![])],
        };
        assert_eq!(
            unwrap_envelope(envelope(Err(original.clone())), "workspace"),
            Err(original)
        );
        assert!(
            unwrap_envelope(
                json!({"value":true,"error":{"message":"malformed"}}),
                "workspace"
            )
            .is_err()
        );
    }
}
