//! Chat-local map_static_config. Only installation data and caller-owned model
//! definitions are read; no Session process, credential access, or Root internals.
use super::session_model_catalog as config;
use crate::dependencies::error_contract::HhError;
use serde_json::{Map, Value, json};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

pub struct StaticConfigInput<'a> {
    pub workspace_path: &'a str,
    pub runtime_config_path: &'a str,
    pub model_id: &'a str,
    /// Trusted extension definition; never persisted by this operation.
    pub model_override: Option<&'a Value>,
}
const OP: &str = "map_static_config";
type R<T> = Result<T, HhError>;
fn bad(message: impl Into<String>) -> HhError {
    config::bad(OP, message)
}
fn str_field<'a>(m: &'a Map<String, Value>, key: &str, field: &str) -> R<&'a str> {
    config::string(OP, m.get(key), field)
}
fn bool_default(m: &Map<String, Value>, key: &str) -> R<bool> {
    match m.get(key) {
        None => Ok(true),
        Some(v) => v
            .as_bool()
            .ok_or_else(|| bad(format!("model.{key} must be a boolean"))),
    }
}
fn configured_path(path: &Path, value: Option<&Value>, field: &str) -> R<PathBuf> {
    let s = config::string(OP, value, field)?;
    let bytes = s.as_bytes();
    if Path::new(s).is_absolute()
        || s.starts_with("\\\\")
        || (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'/' | b'\\'))
    {
        return Ok(PathBuf::from(s));
    }
    config::absolute(OP, &path.parent().expect("absolute config path").join(s))
}
fn select_model<'a>(
    settings: &'a Value,
    id: &str,
    override_value: Option<&'a Value>,
) -> R<&'a Map<String, Value>> {
    let models = if let Some(value) = override_value {
        vec![config::object(OP, Some(value), "model[0]")?]
    } else {
        config::models(OP, settings)?
    };
    let mut matches = models
        .into_iter()
        .filter(|v| v.get("model_id").and_then(Value::as_str) == Some(id));
    let m = matches
        .next()
        .ok_or_else(|| bad(format!("active_model was not found: {id}")))?;
    if matches.next().is_some() {
        return Err(bad(format!("active_model is duplicated: {id}")));
    }
    Ok(m)
}
fn read_definitions(
    path: &Path,
    image: bool,
    names: &mut HashSet<String>,
    location: &str,
    nonarray_message: &str,
) -> R<Vec<Value>> {
    let doc = config::parse_json(OP, path)?;
    let entries = doc.as_array().ok_or_else(|| bad(nonarray_message))?;
    let mut out = Vec::new();
    for value in entries {
        if !image {
            let definition = config::object(OP, Some(value), "tool definition")?;
            let function = config::object(OP, definition.get("function"), "tool.function")?;
            if matches!(
                function.get("name").and_then(Value::as_str),
                Some("view_image" | "ComputerScreenshotWindow")
            ) {
                continue;
            }
        }
        let definition = config::object(OP, Some(value), &format!("{location}[{}]", out.len()))?;
        let function = config::object(OP, definition.get("function"), "function")?;
        let name = config::string(OP, function.get("name"), "function.name")?;
        config::object(OP, function.get("parameters"), "function.parameters")?;
        if !names.insert(name.to_owned()) {
            return Err(bad(format!("Duplicate tool definition: {name}")));
        }
        out.push(value.clone());
    }
    Ok(out)
}
fn map_inner(
    input: StaticConfigInput<'_>,
    runtime_path: &Path,
    explicit_registry: Option<&Path>,
) -> R<Value> {
    let runtime_source = config::read_runtime(OP, runtime_path)?;
    let runtime = config::object(OP, runtime_source.get("runtime"), "runtime")?;
    let (settings, settings_path) = config::settings(OP, runtime_path)?;
    let mut registry_path = explicit_registry
        .map(Path::to_owned)
        .unwrap_or_else(|| config::registry_path(runtime_path));
    if explicit_registry.is_none() && !registry_path.exists() {
        // This is the documented source selection, not recovery after I/O failure.
        registry_path = config::absolute(
            OP,
            &Path::new(input.workspace_path).join("configs/model_protocol.json"),
        )?;
    }
    let registry = config::parse_json(OP, &registry_path)?;
    let model = select_model(&settings, input.model_id, input.model_override)?;
    config::vendor(OP, &registry, model)?;
    let credential = str_field(model, "credential_id", "model.credential_id")?;
    let url = str_field(model, "active_endpoint", "model.active_endpoint")?;
    let provider = str_field(model, "provider_id", "model.provider_id")?;
    let protocol = str_field(model, "protocol_id", "model.protocol_id")?;
    let transport = config::transport(OP, runtime_path, model, input.model_override.is_some())?;
    let reasoning = match model.get("reasoning_effort") {
        None | Some(Value::Null) => None,
        Some(v) => Some(config::string(OP, Some(v), "model.reasoning_effort")?),
    };
    let include_thinking = bool_default(model, "include_thinking_in_history")?;
    let transcript = bool_default(model, "transcript")?;
    let id = str_field(model, "model_id", "model.model_id")?;
    let limit = config::positive(OP, model.get("context_limit"), "model.context_limit")?;
    let threshold = config::integer(
        OP,
        model.get("compact_threshold"),
        "model.compact_threshold",
        false,
    )?;
    let prompt_path = configured_path(
        &settings_path,
        model.get("compaction_prompt_path"),
        "model.compaction_prompt_path",
    )?;
    let modalities = config::modalities(OP, model, "model.multimodal")?;
    let image = modalities.iter().any(|m| m == "image");
    let definitions_entry = config::object(
        OP,
        runtime.get("tool_definitions"),
        "runtime.tool_definitions",
    )?;
    let definitions_path = configured_path(
        runtime_path,
        definitions_entry.get("path"),
        "runtime.tool_definitions.path",
    )?;
    let prompt = config::text(OP, &prompt_path)?;
    let mut names = HashSet::new();
    let definitions = read_definitions(
        &definitions_path,
        image,
        &mut names,
        "tools.definitions",
        "tool_definitions_path must contain a JSON array",
    )?;
    let mut groups = Map::new();
    if let Some(value) = runtime.get("tool_groups") {
        for (name, entry) in config::object(OP, Some(value), "runtime.tool_groups")? {
            let b = name.as_bytes();
            if b.is_empty()
                || !b[0].is_ascii_lowercase()
                || !b
                    .iter()
                    .all(|v| v.is_ascii_lowercase() || v.is_ascii_digit() || *v == b'_')
            {
                return Err(bad(format!("Invalid tool group: {name}")));
            }
            let entry = config::object(OP, Some(entry), &format!("runtime.tool_groups.{name}"))?;
            let path = configured_path(
                runtime_path,
                entry.get("path"),
                &format!("runtime.tool_groups.{name}.path"),
            )?;
            let visible = read_definitions(
                &path,
                image,
                &mut names,
                &format!("tools.groups.{name}"),
                &format!("Tool group must be an array: {name}"),
            )?;
            groups.insert(name.clone(), Value::Array(visible));
        }
    }
    let result_timeout = config::integer(
        OP,
        runtime.get("tool_result_timeout_ms"),
        "runtime.tool_result_timeout_ms",
        true,
    )?;
    let session_timeout = config::integer(
        OP,
        runtime.get("session_timeout_ms"),
        "runtime.session_timeout_ms",
        true,
    )?;
    let mut model_wire = json!({"id":id,"url":url,"provider_id":provider,"protocol_id":protocol,"transport_id":transport,"credential_signature":credential,"transcript":transcript,"multimodal":modalities});
    if let Some(e) = reasoning {
        model_wire["reasoning_effort"] = json!(e);
    }
    Ok(json!({
        "model":model_wire,
        "protocol":{"registry_path":registry_path,"include_thinking_in_history":include_thinking},
        "conversation":{"compaction_prompt":prompt},
        "tools":{"definitions":definitions,"groups":groups,"result_timeout_ms":result_timeout},
        "context":{"limit_tokens":limit,"compact_threshold_tokens":threshold},
        "runtime":{"runtime_path":runtime_path,"session_timeout_ms":session_timeout}
    }))
}
/// Explicit config load before Send. Caller owns admission and strips local paths
/// at the external Root wire boundary; this method returns the local static config.
pub fn map_static_config(input: StaticConfigInput<'_>) -> R<Value> {
    map_static_config_inner(input, None)
}
pub fn map_static_config_with_registry(input: StaticConfigInput<'_>, registry: &Path) -> R<Value> {
    map_static_config_inner(input, Some(registry))
}
fn map_static_config_inner(input: StaticConfigInput<'_>, registry: Option<&Path>) -> R<Value> {
    for (s, field) in [
        (input.workspace_path, "workspace_path"),
        (input.runtime_config_path, "runtime_config_path"),
    ] {
        if s.is_empty() || s.contains('\0') {
            return Err(config::error(
                OP,
                "validation_error",
                format!("{field} must be a non-empty path"),
            ));
        }
    }
    if input.model_id.is_empty() {
        return Err(config::error(
            OP,
            "validation_error",
            "model_id must be a non-empty string",
        ));
    }
    let runtime_path = config::absolute(OP, Path::new(input.runtime_config_path))?;
    let workspace = input.workspace_path.to_owned();
    map_inner(input, &runtime_path, registry).map_err(|mut e| {
        e.data
            .push(json!({"runtime_config_path":runtime_path,"workspace_path":workspace}));
        e
    })
}
#[cfg(test)]
mod tests {
    use super::config::tests::Fixture;
    use super::*;
    use std::fs;
    fn setup(f: &Fixture) {
        fs::write(f.runtime(),"version=2\n[runtime]\ntool_result_timeout_ms=-1\nsession_timeout_ms=1000\n[runtime.tool_definitions]\npath='defs.json'\n[runtime.tool_groups.standard]\npath='group.json'\n").unwrap();
        fs::write(f.0.join("prompt.txt"), "compaction").unwrap();
        fs::write(f.0.join("defs.json"),r#"[{"function":{"name":"read","parameters":{}}},{"function":{"name":"view_image","parameters":{}}}]"#).unwrap();
        fs::write(f.0.join("group.json"),r#"[{"function":{"name":"Shell","parameters":{}}},{"function":{"name":"ComputerScreenshotWindow","parameters":{}}}]"#).unwrap();
    }
    fn get(f: &Fixture, over: Option<&Value>) -> R<Value> {
        let runtime = f.runtime();
        map_static_config(StaticConfigInput {
            workspace_path: f.0.to_str().unwrap(),
            runtime_config_path: runtime.to_str().unwrap(),
            model_id: "m",
            model_override: over,
        })
    }
    #[test]
    fn maps_all_local_config_and_filters_both_image_tool_groups() {
        let f = Fixture::new();
        setup(&f);
        let result = get(&f, None).unwrap();
        assert_eq!(result["model"]["credential_signature"], "secret-reference");
        assert_eq!(result["model"]["provider_id"], "physical");
        assert_eq!(result["protocol"]["include_thinking_in_history"], true);
        assert_eq!(result["conversation"]["compaction_prompt"], "compaction");
        assert_eq!(result["tools"]["definitions"].as_array().unwrap().len(), 1);
        assert_eq!(
            result["tools"]["groups"]["standard"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            result["context"],
            json!({"limit_tokens":100,"compact_threshold_tokens":80})
        );
    }
    #[test]
    fn volatile_override_keeps_settings_and_uses_explicit_transport() {
        let f = Fixture::new();
        setup(&f);
        let p = f.0.join("settings.toml");
        let before = fs::read(&p).unwrap();
        let model = json!({"model_id":"m","provider_id":"extension","protocol_id":"p","transport_id":"http_sse","credential_id":"ext/key","active_endpoint":"https://example.invalid","context_limit":100,"compact_threshold":0,"compaction_prompt_path":"prompt.txt","multimodal":["image"],"transcript":false});
        let r = get(&f, Some(&model)).unwrap();
        assert_eq!(r["model"]["provider_id"], "extension");
        assert_eq!(r["model"]["transcript"], false);
        assert_eq!(r["tools"]["definitions"].as_array().unwrap().len(), 2);
        assert_eq!(
            r["tools"]["groups"]["standard"].as_array().unwrap().len(),
            2
        );
        assert_eq!(before, fs::read(p).unwrap());
    }
    #[test]
    fn duplicate_definitions_and_io_errors_are_not_success() {
        let f = Fixture::new();
        setup(&f);
        fs::write(
            f.0.join("group.json"),
            r#"[{"function":{"name":"read","parameters":{}}}]"#,
        )
        .unwrap();
        assert_eq!(
            get(&f, None).unwrap_err().message,
            "Duplicate tool definition: read"
        );
        fs::remove_file(f.0.join("prompt.txt")).unwrap();
        assert!(!get(&f, None).unwrap_err().causes.is_empty());
    }
}
