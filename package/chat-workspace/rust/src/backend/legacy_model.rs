//! Validate a model selection against the caller's authoritative catalog snapshot.
//! Persistence is owned exclusively by the repository; no legacy disk fallback.
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireObject, WireValue},
};

fn invalid(message: &str, data: WireObject) -> WireHhError {
    let mut error: WireHhError =
        HhError::new("desktop", "model_active", "protocol_error", message).into();
    error.data.push(WireValue::Object(data));
    error
}

/// Project only model_id and (when supported) reasoning_effort. Explicit null
/// is different from an absent property; duplicate IDs select the first row.
/// The caller owns the catalog and its structural validation.
pub fn validate_active_model(
    selection: &WireValue,
    models: &[WireValue],
) -> Result<WireValue, WireHhError> {
    let id = selection.get("model_id").and_then(WireValue::as_text);
    let id_data: WireObject = selection
        .get("model_id")
        .map(|value| [("model_id".into(), value.clone())].into_iter().collect())
        .unwrap_or_default();
    let model = models
        .iter()
        .find(|model| id.is_some() && model.get("model_id").and_then(WireValue::as_text) == id)
        .ok_or_else(|| {
            invalid(
                "Selected model is not in the current catalog",
                id_data.clone(),
            )
        })?;
    let efforts = model
        .get("reasoning_efforts")
        .and_then(WireValue::as_array)
        .ok_or_else(|| invalid("Invalid model catalog reasoning efforts", id_data.clone()))?;
    let mut output = id_data.clone();
    let effort = selection.get("reasoning_effort");
    if efforts.is_empty() {
        if effort.is_some() {
            return Err(invalid("Model does not support reasoning effort", id_data));
        }
    } else {
        let supported = effort
            .and_then(WireValue::as_text)
            .is_some_and(|value| efforts.iter().any(|item| item.as_text() == Some(value)));
        if !supported {
            let mut data = id_data;
            if let Some(value) = effort {
                data.insert("reasoning_effort".into(), value.clone());
            }
            return Err(invalid(
                "Reasoning effort is not supported by the model",
                data,
            ));
        }
        if let Some(value) = effort {
            output.insert("reasoning_effort".into(), value.clone());
        }
    }
    Ok(WireValue::Object(output))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wire(s: &str) -> WireValue {
        WireValue::parse_js(s).unwrap()
    }
    fn catalog() -> Vec<WireValue> {
        wire(r#"[{"model_id":"plain","reasoning_efforts":[]},{"model_id":"reason","reasoning_efforts":["high","low"]},{"model_id":"plain","reasoning_efforts":["high"]}]"#)
            .as_array().unwrap().to_vec()
    }

    #[test]
    fn projects_selection_and_respects_first_match() {
        let models = catalog();
        assert_eq!(
            validate_active_model(&wire(r#"{"model_id":"plain","extra":true}"#), &models)
                .unwrap()
                .to_json(),
            r#"{"model_id":"plain"}"#
        );
        assert_eq!(
            validate_active_model(
                &wire(r#"{"model_id":"reason","reasoning_effort":"high"}"#),
                &models
            )
            .unwrap()
            .to_json(),
            r#"{"model_id":"reason","reasoning_effort":"high"}"#
        );
    }

    #[test]
    fn missing_null_unknown_and_unsupported_are_distinct() {
        let models = catalog();
        for (input, message) in [
            (
                r#"{"model_id":"unknown"}"#,
                "Selected model is not in the current catalog",
            ),
            (
                r#"{"model_id":"plain","reasoning_effort":null}"#,
                "Model does not support reasoning effort",
            ),
            (
                r#"{"model_id":"plain","reasoning_effort":"high"}"#,
                "Model does not support reasoning effort",
            ),
            (
                r#"{"model_id":"reason"}"#,
                "Reasoning effort is not supported by the model",
            ),
            (
                r#"{"model_id":"reason","reasoning_effort":null}"#,
                "Reasoning effort is not supported by the model",
            ),
            (
                r#"{"model_id":"reason","reasoning_effort":"HIGH"}"#,
                "Reasoning effort is not supported by the model",
            ),
        ] {
            let error = validate_active_model(&wire(input), &models).unwrap_err();
            assert_eq!(error.operation.as_str(), Some("model_active"));
            assert_eq!(error.message.as_str(), Some(message));
        }
        let omitted =
            validate_active_model(&wire(r#"{"model_id":"reason"}"#), &models).unwrap_err();
        let null = validate_active_model(
            &wire(r#"{"model_id":"reason","reasoning_effort":null}"#),
            &models,
        )
        .unwrap_err();
        assert!(omitted.data[0].get("reasoning_effort").is_none());
        assert!(null.data[0].get("reasoning_effort").unwrap().is_null());
    }
}
