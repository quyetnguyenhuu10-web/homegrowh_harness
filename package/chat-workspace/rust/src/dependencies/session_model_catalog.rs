//! Chat-owned data-only Session model catalog; no Session process or credential runtime.
use crate::dependencies::error_contract::HhError;
use serde_json::{Map, Value, json};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
};

pub(crate) type ConfigResult<T> = Result<T, HhError>;
pub(crate) fn error(op: &str, kind: &str, message: impl Into<String>) -> HhError {
    HhError::new("session_api", op, kind, message)
}
pub(crate) fn bad(op: &str, message: impl Into<String>) -> HhError {
    error(op, "configuration_error", message)
}
pub(crate) fn with_runtime(mut error: HhError, path: &Path) -> HhError {
    error.data.push(json!({"runtime_config_path":path}));
    error
}
pub(crate) fn io(op: &str, path: &Path, e: &std::io::Error) -> HhError {
    HhError::with_causes(
        "session_api",
        op,
        "configuration_error",
        e.to_string(),
        vec![json!({"path":path})],
        vec![HhError::from_std_error("session_api", op, e)],
    )
}
pub(crate) fn text(op: &str, path: &Path) -> ConfigResult<String> {
    fs::read(path)
        .map(|v| String::from_utf8_lossy(&v).into_owned())
        .map_err(|e| io(op, path, &e))
}
pub(crate) fn parse_json(op: &str, path: &Path) -> ConfigResult<Value> {
    serde_json::from_str(&text(op, path)?).map_err(|e| {
        HhError::with_causes(
            "session_api",
            op,
            "configuration_error",
            e.to_string(),
            vec![json!({"path":path})],
            vec![HhError::from_std_error("session_api", "JSON.parse", &e)],
        )
    })
}
pub(crate) fn parse_toml(op: &str, path: &Path) -> ConfigResult<Value> {
    let t: toml::Value = text(op, path)?.parse().map_err(|e: toml::de::Error| {
        HhError::with_causes(
            "session_api",
            op,
            "configuration_error",
            e.to_string(),
            vec![json!({"path":path})],
            vec![HhError::from_std_error("session_api", "parse_toml", &e)],
        )
    })?;
    serde_json::to_value(t).map_err(|e| HhError::from_std_error("session_api", op, &e))
}
pub(crate) fn absolute(op: &str, path: &Path) -> ConfigResult<PathBuf> {
    let abs = std::path::absolute(path).map_err(|e| io(op, path, &e))?;
    let mut out = PathBuf::new();
    for c in abs.components() {
        match c {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                if matches!(
                    out.components().next_back(),
                    Some(std::path::Component::Normal(_))
                ) {
                    out.pop();
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    Ok(out)
}
pub(crate) fn object<'a>(
    op: &str,
    v: Option<&'a Value>,
    field: &str,
) -> ConfigResult<&'a Map<String, Value>> {
    v.and_then(Value::as_object)
        .ok_or_else(|| bad(op, format!("{field} must be an object")))
}
pub(crate) fn string<'a>(op: &str, v: Option<&'a Value>, field: &str) -> ConfigResult<&'a str> {
    v.and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| bad(op, format!("{field} must be a non-empty string")))
}
pub(crate) fn integer(
    op: &str,
    v: Option<&Value>,
    field: &str,
    minus_one: bool,
) -> ConfigResult<i64> {
    let n = v
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite() && n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0)
        .ok_or_else(|| bad(op, format!("{field} must be an integer")))? as i64;
    if if minus_one { n != -1 && n <= 0 } else { n < 0 } {
        return Err(bad(op, format!("{field} has an invalid value")));
    }
    Ok(n)
}
pub(crate) fn positive(op: &str, v: Option<&Value>, field: &str) -> ConfigResult<i64> {
    let n = integer(op, v, field, false)?;
    if n == 0 {
        return Err(bad(op, format!("{field} must be positive")));
    }
    Ok(n)
}
pub(crate) fn read_runtime(op: &str, path: &Path) -> ConfigResult<Value> {
    let value = parse_toml(op, path)?;
    if value.get("version").and_then(Value::as_f64) != Some(2.0) {
        return Err(bad(op, "Only runtimev2.toml is supported"));
    }
    Ok(value)
}
pub(crate) fn settings(op: &str, path: &Path) -> ConfigResult<(Value, PathBuf)> {
    let p = path
        .parent()
        .expect("absolute runtime path")
        .join("settings.toml");
    Ok((parse_toml(op, &p)?, p))
}
pub(crate) fn registry_path(runtime: &Path) -> PathBuf {
    runtime
        .parent()
        .expect("absolute runtime path")
        .join("model_protocol.json")
}
pub(crate) fn vendor<'a>(
    op: &str,
    registry: &'a Value,
    model: &Map<String, Value>,
) -> ConfigResult<&'a str> {
    let protocol = string(op, model.get("protocol_id"), "model.protocol_id")?;
    let protocols = object(op, registry.get("protocols"), "protocols")?;
    let selected = object(op, protocols.get(protocol), "selected protocol")?;
    string(
        op,
        selected.get("transport_provider"),
        "protocol.transport_provider",
    )
}
pub(crate) fn transport(
    op: &str,
    runtime: &Path,
    model: &Map<String, Value>,
    volatile: bool,
) -> ConfigResult<&'static str> {
    let id = string(op, model.get("provider_id"), "model.provider_id")?;
    if volatile && let Some(v) = model.get("transport_id") {
        let t = string(op, Some(v), "model.transport_id")?;
        if t != "http_sse" {
            return Err(bad(op, format!("Unsupported model.transport_id: {t}")));
        }
        return Ok("http_sse");
    }
    let registry = parse_toml(
        op,
        &runtime
            .parent()
            .expect("absolute runtime path")
            .join("providers.toml"),
    )?;
    let providers = registry
        .get("provider")
        .and_then(Value::as_array)
        .ok_or_else(|| bad(op, "providers.toml must declare [[provider]]"))?;
    let mut seen = HashSet::new();
    let mut selected = None;
    for (i, v) in providers.iter().enumerate() {
        let p = object(op, Some(v), &format!("provider[{i}]"))?;
        let pid = string(op, p.get("id"), "provider.id")?;
        if !seen.insert(pid) {
            return Err(bad(op, "Duplicate provider.id"));
        }
        if pid == id {
            selected = Some(p);
        }
    }
    let p = selected.ok_or_else(|| bad(op, format!("Unknown model.provider_id: {id}")))?;
    let t = string(op, p.get("transport"), "provider.transport")?;
    if t != "http_sse" {
        return Err(bad(op, format!("Unsupported provider.transport: {t}")));
    }
    Ok("http_sse")
}
pub(crate) fn models<'a>(op: &str, s: &'a Value) -> ConfigResult<Vec<&'a Map<String, Value>>> {
    s.get("model")
        .and_then(Value::as_array)
        .ok_or_else(|| bad(op, "model must be an array of tables"))?
        .iter()
        .enumerate()
        .map(|(i, v)| object(op, Some(v), &format!("model[{i}]")))
        .collect()
}
pub(crate) fn modalities(
    op: &str,
    m: &Map<String, Value>,
    field: &str,
) -> ConfigResult<Vec<String>> {
    let Some(v) = m.get("multimodal") else {
        return Ok(vec![]);
    };
    let arr = v
        .as_array()
        .ok_or_else(|| bad(op, format!("{field} must be an array")))?;
    let mut out = Vec::new();
    for (i, v) in arr.iter().enumerate() {
        let s = v
            .as_str()
            .filter(|s| matches!(*s, "image" | "video" | "audio"))
            .ok_or_else(|| bad(op, format!("{field}[{i}] must be image, video, or audio")))?;
        if out.iter().any(|v| v == s) {
            return Err(bad(op, format!("{field} must not contain duplicates")));
        }
        out.push(s.to_owned());
    }
    Ok(out)
}
fn efforts(op: &str, m: &Map<String, Value>, field: &str) -> ConfigResult<Vec<String>> {
    let Some(v) = m.get("reasoning_efforts") else {
        return Ok(vec![]);
    };
    let arr = v
        .as_array()
        .ok_or_else(|| bad(op, format!("{field} must be a string array")))?;
    let mut out = Vec::new();
    for (i, v) in arr.iter().enumerate() {
        let s = string(op, Some(v), &format!("{field}[{i}]"))?;
        if out.iter().any(|v| v == s) {
            return Err(bad(op, format!("{field} must not contain duplicates")));
        }
        out.push(s.to_owned());
    }
    if !out.is_empty()
        && let Some(v) = m.get("reasoning_effort")
    {
        let e = string(op, Some(v), "model.reasoning_effort")?;
        if !out.iter().any(|v| v == e) {
            return Err(bad(
                op,
                "model.reasoning_effort must be included in reasoning_efforts",
            ));
        }
    }
    Ok(out)
}
fn summaries(
    op: &str,
    runtime: &Path,
    registry_path: &Path,
    s: &Value,
) -> ConfigResult<Vec<Value>> {
    let mut out = Vec::new();
    for (i, m) in models(op, s)?.into_iter().enumerate() {
        transport(op, runtime, m, false)?;
        let registry = parse_json(op, registry_path)?;
        let prefix = format!("model[{i}]");
        let mut v = json!({
            "provider":vendor(op,&registry,m)?,
            "model_id":string(op,m.get("model_id"),&format!("{prefix}.model_id"))?,
            "name":string(op,m.get("name"),&format!("{prefix}.name"))?,
            "credential_signature":string(op,m.get("credential_id"),&format!("{prefix}.credential_id"))?,
            "context_limit":positive(op,m.get("context_limit"),&format!("{prefix}.context_limit"))?,
            "reasoning_efforts":efforts(op,m,&format!("{prefix}.reasoning_efforts"))?,
            "multimodal":modalities(op,m,&format!("{prefix}.multimodal"))?
        });
        if let Some(e) = m.get("reasoning_effort") {
            v["reasoning_effort"] =
                json!(string(op, Some(e), &format!("{prefix}.reasoning_effort"))?);
        }
        out.push(v);
    }
    Ok(out)
}
pub fn list_models(runtime: &Path) -> ConfigResult<Vec<Value>> {
    let runtime = absolute("list_models", runtime)?;
    list_models_with_registry(&runtime, &registry_path(&runtime))
}
pub fn list_models_with_registry(runtime: &Path, registry: &Path) -> ConfigResult<Vec<Value>> {
    let op = "list_models";
    let runtime = absolute(op, runtime)?;
    (|| {
        read_runtime(op, &runtime)?;
        let (s, _) = settings(op, &runtime)?;
        summaries(op, &runtime, registry, &s)
    })()
    .map_err(|e| with_runtime(e, &runtime))
}
pub fn get_active_model(runtime: &Path) -> ConfigResult<Value> {
    let runtime = absolute("get_active_model", runtime)?;
    get_active_model_with_registry(&runtime, &registry_path(&runtime))
}
pub fn get_active_model_with_registry(runtime: &Path, registry: &Path) -> ConfigResult<Value> {
    let op = "get_active_model";
    let runtime = absolute(op, runtime)?;
    let (id, all) = (|| {
        read_runtime(op, &runtime)?;
        let (s, _) = settings(op, &runtime)?;
        let id = string(op, s.get("active_model"), "active_model")?.to_owned();
        Ok((id, summaries(op, &runtime, registry, &s)?))
    })()
    .map_err(|e| with_runtime(e, &runtime))?;
    let selection_error = |message: String| {
        let mut e = bad(op, message);
        e.data
            .push(json!({"runtime_config_path":runtime,"model_id":id}));
        e
    };
    let mut matches = all
        .into_iter()
        .filter(|v| v["model_id"].as_str() == Some(id.as_str()));
    let v = matches
        .next()
        .ok_or_else(|| selection_error(format!("active_model was not found: {id}")))?;
    if matches.next().is_some() {
        return Err(selection_error(format!("active_model is duplicated: {id}")));
    }
    Ok(v)
}
/// Explicit conditional Session settings command, not used for per-conversation selection.
pub fn set_active_model(runtime: &Path, model_id: &str, effort: Option<&str>) -> ConfigResult<()> {
    set_active_model_inner(runtime, None, model_id, effort)
}
pub fn set_active_model_with_registry(
    runtime: &Path,
    registry: &Path,
    model_id: &str,
    effort: Option<&str>,
) -> ConfigResult<()> {
    set_active_model_inner(runtime, Some(registry), model_id, effort)
}
fn set_active_model_inner(
    runtime: &Path,
    registry: Option<&Path>,
    model_id: &str,
    effort: Option<&str>,
) -> ConfigResult<()> {
    let op = "set_active_model";
    if model_id.is_empty() {
        return Err(error(
            op,
            "validation_error",
            "model_id must be a non-empty string",
        ));
    }
    if effort == Some("") {
        return Err(error(
            op,
            "validation_error",
            "reasoning_effort must be a non-empty string or null",
        ));
    }
    let runtime = absolute(op, runtime)?;
    let default_registry = registry_path(&runtime);
    let registry = registry.unwrap_or(&default_registry);
    let (all, path) = (|| {
        read_runtime(op, &runtime)?;
        let (s, path) = settings(op, &runtime)?;
        Ok((summaries(op, &runtime, registry, &s)?, path))
    })()
    .map_err(|e| with_runtime(e, &runtime))?;
    let ids: Vec<_> = all
        .iter()
        .enumerate()
        .filter(|(_, m)| m["model_id"].as_str() == Some(model_id))
        .collect();
    let [(index, model)] = ids.as_slice() else {
        return Err(with_runtime(
            bad(
                op,
                if ids.is_empty() {
                    format!("model was not found: {model_id}")
                } else {
                    format!("model_id is duplicated: {model_id}")
                },
            ),
            &runtime,
        ));
    };
    if let Some(e) = effort
        && !model["reasoning_efforts"]
            .as_array()
            .is_some_and(|a| a.iter().any(|v| v.as_str() == Some(e)))
    {
        let mut error = error(
            op,
            "validation_error",
            "reasoning_effort is not supported by model",
        );
        error
            .data
            .push(json!({"model_id":model_id,"reasoning_effort":e}));
        return Err(error);
    }
    (||{
        let source=text(op,&path)?;
        // Match exact single-line assignments; retain comments and original newline bytes.
        let active=regex::Regex::new(r#"(?m)^([ \t]*active_model[ \t]*=[ \t]*)("(?:\\.|[^"\r\n])*")([ \t]*(?:#[^\r\n]*)?)(\r?)$"#).expect("constant regex");
        if !active.is_match(&source){return Err(bad(op,"active_model is missing from settings"));}
        let mut changed=source.clone();
        if let Some(e)=effort {
            let headers=regex::Regex::new(r"(?m)^[ \t]*\[\[model\]\][ \t]*(?:#[^\r\n]*)?\r?$").expect("constant regex");
            let positions:Vec<_>=headers.find_iter(&source).map(|m|m.start()).collect();
            if positions.len()!=all.len(){return Err(bad(op,"model tables do not match settings"));}
            let start=positions[*index];let end=positions.get(*index+1).copied().unwrap_or(source.len());
            let section=&source[start..end];
            let line=regex::Regex::new(r#"(?m)^([ \t]*reasoning_effort[ \t]*=[ \t]*)(?:"(?:\\.|[^"\r\n])*"|'[^'\r\n]*')([ \t]*(?:#[^\r\n]*)?)(\r?)$"#).expect("constant regex");
            let quoted=serde_json::to_string(e).expect("string serializable");
            let replacement=if line.is_match(section) {
                line.replace(section,|c:&regex::Captures|format!("{}{}{}{}",&c[1],quoted,&c[2],&c[3])).into_owned()
            }else{
                let i=section.find('\n').ok_or_else(||bad(op,"invalid model table"))?+1;
                let newline=if source.contains("\r\n"){"\r\n"}else{"\n"};
                format!("{}reasoning_effort = {}{}{}",&section[..i],quoted,newline,&section[i..])
            };
            changed.replace_range(start..end,&replacement);
        }
        let quoted=serde_json::to_string(model_id).expect("string serializable");
        changed=active.replace(&changed,|c:&regex::Captures|format!("{}{}{}{}",&c[1],quoted,&c[3],&c[4])).into_owned();
        if changed!=source {fs::write(&path,changed).map_err(|e|io(op,&path,&e))?;}
        Ok(())
    })().map_err(|e|with_runtime(e,&runtime))
}
#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    pub(crate) struct Fixture(pub PathBuf);
    impl Fixture {
        pub(crate) fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "hh-session-model-{}-{}",
                std::process::id(),
                N.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&path).unwrap();
            fs::write(path.join("runtimev2.toml"), "version = 2\n[runtime]\n").unwrap();
            fs::write(
                path.join("providers.toml"),
                "[[provider]]\nid = 'physical'\ntransport = 'http_sse'\n",
            )
            .unwrap();
            fs::write(
                path.join("model_protocol.json"),
                r#"{"protocols":{"p":{"transport_provider":"vendor"}}}"#,
            )
            .unwrap();
            fs::write(path.join("settings.toml"),"active_model = \"m\" # keep\n[[model]]\nmodel_id = 'm'\nname = 'Model'\nprovider_id = 'physical'\nprotocol_id = 'p'\ncredential_id = 'secret-reference'\nactive_endpoint = 'https://example.invalid'\ncontext_limit = 100\ncompact_threshold = 80\ncompaction_prompt_path = 'prompt.txt'\nreasoning_efforts = ['low','high']\nmultimodal = ['audio']\n").unwrap();
            Self(path)
        }
        pub(crate) fn runtime(&self) -> PathBuf {
            self.0.join("runtimev2.toml")
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    #[test]
    fn model_summary_uses_protocol_vendor_and_selection() {
        let f = Fixture::new();
        let all = list_models(&f.runtime()).unwrap();
        assert_eq!(all[0]["provider"], "vendor");
        assert_eq!(all[0]["credential_signature"], "secret-reference");
        assert_eq!(get_active_model(&f.runtime()).unwrap(), all[0]);
    }
    #[test]
    fn setter_retains_comments_and_only_changes_selected_table() {
        let f = Fixture::new();
        set_active_model(&f.runtime(), "m", Some("high")).unwrap();
        let s = fs::read_to_string(f.0.join("settings.toml")).unwrap();
        assert!(s.contains("active_model = \"m\" # keep"));
        assert!(s.contains("[[model]]\nreasoning_effort = \"high\"\n"));
        assert_eq!(
            get_active_model(&f.runtime()).unwrap()["reasoning_effort"],
            "high"
        );
        let e = set_active_model(&f.runtime(), "m", Some("bad")).unwrap_err();
        assert_eq!(
            json!(e),
            json!({
                "source":"session_api",
                "operation":"set_active_model",
                "type":"validation_error",
                "message":"reasoning_effort is not supported by model",
                "data":[{"model_id":"m","reasoning_effort":"bad"}],
                "causes":[]
            })
        );
        assert_eq!(fs::read_to_string(f.0.join("settings.toml")).unwrap(), s);
    }
    #[test]
    fn active_model_lookup_error_has_one_context_object() {
        let f = Fixture::new();
        let path = f.0.join("settings.toml");
        let source = fs::read_to_string(&path).unwrap();
        let table = &source[source.find("[[model]]").unwrap()..];
        let duplicate = format!("{source}{table}");
        fs::write(&path, &duplicate).unwrap();
        let runtime = absolute("get_active_model", &f.runtime()).unwrap();
        let e = get_active_model(&f.runtime()).unwrap_err();
        assert_eq!(
            json!(e),
            json!({
                "source":"session_api",
                "operation":"get_active_model",
                "type":"configuration_error",
                "message":"active_model is duplicated: m",
                "data":[{"runtime_config_path":runtime,"model_id":"m"}],
                "causes":[]
            })
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), duplicate);
        let missing = source.replacen("active_model = \"m\"", "active_model = \"absent\"", 1);
        fs::write(&path, &missing).unwrap();
        let e = get_active_model(&f.runtime()).unwrap_err();
        assert_eq!(
            json!(e),
            json!({
                "source":"session_api",
                "operation":"get_active_model",
                "type":"configuration_error",
                "message":"active_model was not found: absent",
                "data":[{"runtime_config_path":runtime,"model_id":"absent"}],
                "causes":[]
            })
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), missing);
    }
    #[test]
    fn duplicate_provider_rejected() {
        let f = Fixture::new();
        fs::write(f.0.join("providers.toml"),"[[provider]]\nid='physical'\ntransport='http_sse'\n[[provider]]\nid='physical'\ntransport='http_sse'\n").unwrap();
        assert_eq!(
            list_models(&f.runtime()).unwrap_err().message,
            "Duplicate provider.id"
        );
    }
}
