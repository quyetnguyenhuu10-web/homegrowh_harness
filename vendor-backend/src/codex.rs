use serde_json::{Map, Value, json};
use uuid::Uuid;

fn uuid_v5(namespace: &Uuid, content: &[u8]) -> Uuid {
    // UUID v5 requires SHA-1 for name hashing, not for authentication.
    let mut context = ring::digest::Context::new(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY);
    context.update(namespace.as_bytes());
    context.update(content);
    let digest = context.finish();
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest.as_ref()[..16]);
    bytes[6] = (bytes[6] & 15) | 80;
    bytes[8] = (bytes[8] & 63) | 128;
    Uuid::from_bytes(bytes)
}

pub fn lite(model: &str) -> bool {
    matches!(model, "gpt-6.1-sol" | "gpt-6-sol" | "gpt-6-luna")
}
fn model_id(model: &str) -> String {
    if model == "codex/gpt_test_compaction" {
        return "gpt-5.6-luna".into();
    }
    let id = model.strip_prefix("codex/").unwrap_or(model);
    let id = id.strip_suffix("[1m]").unwrap_or(id);
    if id != "codex-auto-review" {
        id.strip_suffix("-review").unwrap_or(id).into()
    } else {
        id.into()
    }
}
fn sorted(v: &Value) -> Value {
    match v {
        Value::Object(o) => {
            let mut keys = o.keys().collect::<Vec<_>>();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            Value::Object(
                keys.into_iter()
                    .map(|k| (k.clone(), sorted(&o[k])))
                    .collect(),
            )
        }
        Value::Array(a) => Value::Array(a.iter().map(sorted).collect()),
        _ => v.clone(),
    }
}
pub fn wire(v: &Value) -> Result<Vec<u8>, String> {
    serde_json::to_vec(&sorted(v)).map_err(|e| e.to_string())
}
fn server_id(s: &str) -> bool {
    ["rs_", "fc_", "resp_", "msg_"]
        .iter()
        .any(|p| s.starts_with(p))
}
fn normalize(v: &Value, lite: bool) -> Value {
    match v {
        Value::Array(a) => Value::Array(a.iter().map(|v| normalize(v, lite)).collect()),
        Value::Object(o) => Value::Object(
            o.iter()
                .filter(|(k, v)| {
                    !(lite && *k == "not"
                        || *k == "pattern" && v.as_str().is_some_and(|s| s.contains("\\p{")))
                })
                .map(|(k, v)| (k.clone(), normalize(v, lite)))
                .collect(),
        ),
        _ => v.clone(),
    }
}
fn tools(v: &Value, lite: bool) -> Result<Option<Vec<Value>>, String> {
    let Some(a) = v.as_array() else {
        return Ok(None);
    };
    let mut out = Vec::new();
    for t in a {
        let kind = t
            .get("type")
            .and_then(Value::as_str)
            .ok_or("Invalid tool definition")?;
        if kind != "function" {
            if !matches!(
                kind,
                "image_generation"
                    | "web_search"
                    | "web_search_preview"
                    | "file_search"
                    | "computer"
                    | "computer_use_preview"
                    | "code_interpreter"
                    | "mcp"
                    | "local_shell"
                    | "tool_search"
                    | "namespace"
                    | "custom"
            ) {
                return Err("Unsupported Codex tool type".into());
            }
            out.push(t.clone());
            continue;
        }
        let f = t.get("function").filter(|v| !v.is_null()).unwrap_or(t);
        let name = f
            .get("name")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .ok_or("Invalid function name")?;
        let mut item = json!({"type":"function","name":name,"parameters":normalize(f.get("parameters").filter(|v|!v.is_null()).unwrap_or(&json!({"type":"object","properties":{}})),lite)});
        if let Some(d) = f.get("description").and_then(Value::as_str) {
            item["description"] = json!(d);
        }
        if let Some(s) = f.get("strict").and_then(Value::as_bool) {
            item["strict"] = json!(s);
        }
        out.push(item);
    }
    Ok(Some(out))
}
fn add_image(a: &mut Vec<Value>) {
    if !a
        .iter()
        .any(|v| v.get("type").and_then(Value::as_str) == Some("image_generation"))
    {
        a.push(json!({"type":"image_generation","action":"auto"}));
    }
}
fn encrypted(o: &mut Map<String, Value>) {
    let mut a = o
        .get("include")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut unique = Vec::new();
    a.push(json!("reasoning.encrypted_content"));
    for v in a {
        if !unique.contains(&v) {
            unique.push(v);
        }
    }
    o.insert("include".into(), json!(unique));
}
fn effort(o: &Map<String, Value>) -> bool {
    o.get("reasoning")
        .and_then(|v| v.get("effort"))
        .and_then(Value::as_str)
        .is_some_and(|v| !v.is_empty() && v != "none")
}
fn instructions_item(s: &str) -> Value {
    json!({"type":"message","role":"developer","content":[{"type":"input_text","text":s}]})
}
fn instruction_text(v: &Value) -> Option<&str> {
    if v.get("type")?.as_str()? != "message" || v.get("role")?.as_str()? != "developer" {
        return None;
    }
    let a = v.get("content")?.as_array()?;
    if a.len() != 1 || a[0].get("type")?.as_str()? != "input_text" {
        return None;
    }
    a[0].get("text")?.as_str()
}
fn ttl_supported(m: &str) -> bool {
    let v = m
        .strip_prefix("gpt-")
        .unwrap_or("")
        .split('-')
        .next()
        .unwrap_or("");
    let (a, b) = v.split_once('.').unwrap_or((v, ""));
    match a {
        "5" => b.parse::<u64>().is_ok_and(|x| x >= 6),
        "6" | "7" | "8" | "9" => b.is_empty() || b.bytes().all(|x| x.is_ascii_digit()),
        _ => false,
    }
}

pub fn shape(input: Value, conversation_id: &str, ttl: Option<&str>) -> Result<Value, String> {
    let mut o = input
        .as_object()
        .ok_or("Responses request must be an object")?
        .clone();
    o.retain(|k, _| {
        matches!(
            k.as_str(),
            "model"
                | "input"
                | "instructions"
                | "tools"
                | "tool_choice"
                | "stream"
                | "store"
                | "reasoning"
                | "service_tier"
                | "include"
                | "prompt_cache_key"
                | "prompt_cache_options"
                | "client_metadata"
                | "text"
                | "parallel_tool_calls"
        )
    });
    let model = model_id(
        o.get("model")
            .and_then(Value::as_str)
            .ok_or("Missing model")?,
    );
    if model.trim().is_empty() {
        return Err("Empty model".into());
    }
    let lite = lite(&model);
    o.insert("model".into(), json!(model));
    o.insert("stream".into(), json!(true));
    o.insert("store".into(), json!(false));
    let mut items = match o.remove("input") {
        Some(Value::Array(a)) => a,
        Some(Value::String(s)) => {
            vec![json!({"role":"user","content":[{"type":"input_text","text":s}]})]
        }
        _ => return Err("Missing input".into()),
    };
    items.retain_mut(|v| {
        if let Some(s) = v.as_str() {
            return !server_id(s);
        }
        let Some(item) = v.as_object_mut() else {
            return true;
        };
        let kind = item.get("type").and_then(Value::as_str).unwrap_or("");
        let role = item.get("role").and_then(Value::as_str).unwrap_or("");
        if kind == "item_reference" {
            return false;
        }
        let native = matches!(kind, "reasoning" | "function_call")
            || kind == "message" && role == "assistant";
        if !native
            && item
                .get("id")
                .and_then(Value::as_str)
                .is_some_and(server_id)
        {
            item.remove("id");
        }
        if item.get("role").and_then(Value::as_str) == Some("system") {
            item.insert("role".into(), json!("developer"));
        }
        true
    });
    if items.is_empty() {
        return Err("Empty input".into());
    }
    if let Some(t) = o.get("tools") {
        match tools(t, lite)? {
            Some(a) => {
                o.insert("tools".into(), json!(a));
            }
            None => {
                o.remove("tools");
            }
        }
    }
    let auto = o.get("tool_choice").and_then(Value::as_str) != Some("none");
    if auto {
        let mut a = o
            .get("tools")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        add_image(&mut a);
        o.insert("tools".into(), json!(a));
    }
    if let Some(r) = o.get_mut("reasoning").and_then(Value::as_object_mut) {
        if !lite
            && r.get("summary")
                .is_none_or(|v| v.is_null() || v.as_str() == Some("") || v.as_bool() == Some(false))
        {
            r.insert("summary".into(), json!("auto"));
        }
    }
    if effort(&o) {
        encrypted(&mut o);
    }
    if auto {
        if let Some(r) = o.get_mut("reasoning").and_then(Value::as_object_mut) {
            r.remove("effort");
        }
    }
    match o.get("service_tier").and_then(Value::as_str) {
        Some("fast") => {
            o.insert("service_tier".into(), json!("priority"));
        }
        Some(s) if !s.is_empty() && s != "priority" => {
            o.remove("service_tier");
        }
        _ => {}
    }
    let instructions = o
        .get("instructions")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned);
    if lite {
        let existing = items
            .iter()
            .position(|v| v.get("type").and_then(Value::as_str) == Some("additional_tools"));
        if let Some(i) = existing {
            if auto {
                let mut a = items[i]
                    .get("tools")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                add_image(&mut a);
                items[i]["tools"] = json!(a);
            }
            if let Some(s) = &instructions {
                if !items.iter().any(|v| instruction_text(v) == Some(s)) {
                    items.insert(i + 1, instructions_item(s));
                }
            }
        } else {
            let a = o
                .get("tools")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            items.insert(
                0,
                json!({"type":"additional_tools","role":"developer","tools":a}),
            );
            if let Some(s) = &instructions {
                items.insert(1, instructions_item(s));
            }
        }
        o.insert("instructions".into(), json!(""));
        o.insert("tools".into(), Value::Null);
        if o.get("tool_choice")
            .is_none_or(|v| v.is_null() || v.as_str() == Some("") || v.as_bool() == Some(false))
        {
            o.insert("tool_choice".into(), json!("auto"));
        }
        o.insert("parallel_tool_calls".into(), json!(false));
        let mut r = o
            .get("reasoning")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_else(|| {
                if auto {
                    Map::new()
                } else {
                    json!({"effort":"medium"}).as_object().unwrap().clone()
                }
            });
        r.insert("context".into(), json!("all_turns"));
        o.insert("reasoning".into(), json!(r));
        if auto || effort(&o) {
            encrypted(&mut o);
        }
    } else {
        if let Some(s) = &instructions {
            if items.first().and_then(instruction_text) != Some(s) {
                items.insert(0, instructions_item(s));
            }
        }
        o.remove("instructions");
        if o.get("parallel_tool_calls").is_none_or(Value::is_null) {
            o.insert("parallel_tool_calls".into(), json!(true));
        }
    }
    if let Some(ttl) = ttl {
        if !matches!(ttl, "30m" | "12h") {
            return Err("Invalid TTL".into());
        }
        if !o.contains_key("prompt_cache_options") && ttl_supported(&model) {
            o.insert("prompt_cache_options".into(), json!({"ttl":ttl}));
        }
    }
    if !conversation_id.is_empty() {
        o.insert("prompt_cache_key".into(), json!(conversation_id));
        let ns = uuid_v5(&Uuid::NAMESPACE_OID, conversation_id.as_bytes());
        let mut index = 0;
        if lite
            && items.first().is_some_and(|v| {
                v.get("type").and_then(Value::as_str) == Some("additional_tools")
                    && v.get("role").and_then(Value::as_str) == Some("developer")
            })
        {
            if items[0].get("id").is_none() {
                let data = wire(items[0].get("tools").unwrap_or(&json!([])))?;
                items[0]["id"] = json!(format!("at_{}", uuid_v5(&ns, &data)));
            }
            index = 1;
        }
        if let Some(v) = items.get_mut(index) {
            if v.get("id").is_none() {
                if let Some(s) = instruction_text(v) {
                    let id = format!("msg_{}", uuid_v5(&ns, s.as_bytes()));
                    v["id"] = json!(id);
                }
            }
        }
    }
    o.insert("input".into(), json!(items));
    Ok(Value::Object(o))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lite_keeps_opaque_reasoning_and_stable_prefix() {
        let r = json!({"model":"codex/gpt-6-sol","instructions":"sys","input":[{"role":"user","content":"hi","id":"msg_old"},{"type":"reasoning","id":"rs_original","encrypted_content":"opaque"}],"reasoning":{"effort":"high"}});
        let a = shape(r.clone(), "c", None).unwrap();
        let b = shape(r, "c", None).unwrap();
        assert_eq!(wire(&a).unwrap(), wire(&b).unwrap());
        assert_eq!(a["input"][3]["id"], "rs_original");
        assert_eq!(a["input"][3]["encrypted_content"], "opaque");
        assert_eq!(a["parallel_tool_calls"], false);
        assert_eq!(a["prompt_cache_key"], "c");
        assert!(a["reasoning"].get("effort").is_none());
    }
    #[test]
    fn full_keeps_explicit_no_tools() {
        let v=shape(json!({"model":"codex/gpt-5.6-sol","input":"hello","tool_choice":"none","reasoning":{"effort":"high"}}),"c",Some("30m")).unwrap();
        assert_eq!(v["reasoning"]["effort"], "high");
        assert_eq!(v["prompt_cache_options"]["ttl"], "30m");
        assert_eq!(v["parallel_tool_calls"], true);
        assert!(v.get("tools").is_none());
    }
}
