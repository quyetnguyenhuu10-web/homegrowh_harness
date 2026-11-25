//! Pure Responses -> Antigravity request translation. No network or account state.
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

const FAMILY_TIERS: &[(&str, &str, &[(&str, &str)])] = &[
    (
        "gemini-4-carbon",
        "medium",
        &[
            ("low", "gemini-4-carbon-low"),
            ("medium", "gemini-4-carbon-medium"),
            ("high", "gemini-4-carbon-high"),
        ],
    ),
    (
        "gemini-4-argon",
        "medium",
        &[
            ("low", "gemini-4-argon-low"),
            ("medium", "gemini-4-argon-medium"),
            ("high", "gemini-4-argon-high"),
        ],
    ),
    (
        "gemini-3.8-flash",
        "medium",
        &[
            ("low", "gemini-3.8-flash-low"),
            ("medium", "gemini-3.8-flash-medium"),
            ("high", "gemini-3.8-flash-high"),
        ],
    ),
    (
        "gemini-3.7-flash",
        "medium",
        &[
            ("low", "gemini-3.7-flash-tiered"),
            ("medium", "gemini-3.7-flash-tiered"),
            ("high", "gemini-3.7-flash-tiered"),
        ],
    ),
    (
        "gemini-3.6-flash",
        "medium",
        &[
            ("low", "gemini-3.6-flash-tiered"),
            ("medium", "gemini-3.6-flash-tiered"),
            ("high", "gemini-3.6-flash-tiered"),
        ],
    ),
    (
        "gemini-3.1-pro",
        "high",
        &[("low", "gemini-3.1-pro-low"), ("high", "gemini-pro-agent")],
    ),
    (
        "claude-sonnet-5-5",
        "high",
        &[
            ("low", "claude-sonnet-5-5-low"),
            ("medium", "claude-sonnet-5-5-medium"),
            ("high", "claude-sonnet-5-5-high"),
        ],
    ),
    (
        "claude-opus-5-5",
        "high",
        &[
            ("low", "claude-opus-5-5-low"),
            ("medium", "claude-opus-5-5-medium"),
            ("high", "claude-opus-5-5-high"),
        ],
    ),
];
fn resolve(
    model: &str,
    effort: Option<&Value>,
) -> Result<(&'static str, Option<&'static str>), String> {
    let local = model.strip_prefix("antigravity/").unwrap_or(model);
    if let Some((_, default, variants)) =
        FAMILY_TIERS.iter().find(|(family, _, _)| *family == local)
    {
        let level = match effort {
            None => *default,
            Some(v) => v
                .as_str()
                .ok_or("Unsupported reasoning effort for Antigravity model")?,
        };
        return variants
            .iter()
            .find(|(k, _)| *k == level)
            .map(|(k, v)| (*v, Some(*k)))
            .ok_or_else(|| "Unsupported reasoning effort for Antigravity model".into());
    }
    if effort.is_some() {
        return Err("Model does not support a reasoning effort override".into());
    }
    for (family, _, variants) in FAMILY_TIERS {
        for (level, upstream) in *variants {
            if local == format!("{family}-{level}") {
                return Ok((*upstream, None));
            }
        }
    }
    for id in [
        "claude-sonnet-4-6",
        "claude-opus-4-6-thinking",
        "gpt-oss-120b-medium",
    ] {
        if local == id {
            return Ok((id, None));
        }
    }
    Err("Unsupported Antigravity model".into())
}
fn truth(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        _ => true,
    }
}
fn name(s: &str) -> String {
    // JS replace operates on UTF-16 code units, then truncates to 64.
    let mut s: String = s
        .encode_utf16()
        .map(|c| {
            if c <= 127 {
                let c = c as u8 as char;
                if c.is_ascii_alphanumeric() || "_.:-".contains(c) {
                    c
                } else {
                    '_'
                }
            } else {
                '_'
            }
        })
        .take(64)
        .collect();
    if !s.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') {
        s.truncate(63);
        s.insert(0, '_');
    }
    s
}
fn parts(content: Option<&Value>) -> Result<Vec<Value>, String> {
    let Some(content) = content.filter(|v| !v.is_null()) else {
        return Ok(vec![]);
    };
    if let Some(s) = content.as_str() {
        return Ok(vec![json!({"text":s})]);
    }
    let items = content
        .as_array()
        .ok_or("Responses message content must be text or an array")?;
    let mut result = Vec::new();
    for item in items {
        if !item.is_object() {
            return Err("Invalid Responses content item".into());
        }
        match item.get("type").and_then(Value::as_str){
            Some("input_text"|"output_text"|"text")=>result.push(json!({"text":item.get("text").and_then(Value::as_str).ok_or("Invalid text content")?})),
            Some("input_image")=>{
                let source=item.get("image_url").and_then(Value::as_str).filter(|s|s.starts_with("data:")).ok_or("Antigravity requires an inline data: image URL; external image URLs are unsupported")?;
                let (header,data)=source.split_once(',').ok_or("Invalid inline image data URL")?;
                let mime=header.get(5..header.len().saturating_sub(7)).ok_or("Invalid inline image data URL")?;
                if !header.to_ascii_lowercase().ends_with(";base64")||!matches!(mime.to_ascii_lowercase().as_str(),"image/png"|"image/jpeg"|"image/webp"|"image/gif")||data.is_empty()||!data.bytes().all(|c|c.is_ascii_alphanumeric()||matches!(c,b'+'|b'/'|b'=')){return Err("Invalid inline image data URL".into());}
                result.push(json!({"inlineData":{"mimeType":mime,"data":data}}));
            }
            _=>return Err("Unsupported Responses message content type".into())
        }
    }
    Ok(result)
}
fn push(contents: &mut Vec<Value>, role: &str, parts: Vec<Value>) {
    if let Some(last) = contents.last_mut().filter(|v| v["role"] == role) {
        last["parts"].as_array_mut().unwrap().extend(parts);
    } else {
        contents.push(json!({"role":role,"parts":parts}));
    }
}
fn project() -> String {
    let u = Uuid::new_v4();
    let b = u.as_bytes();
    let adj = ["useful", "bright", "swift", "calm", "bold"];
    let noun = ["fuze", "wave", "spark", "flow", "core"];
    format!(
        "{}-{}-{}",
        adj[b[6] as usize % 5],
        noun[b[9] as usize % 5],
        &u.simple().to_string()[..5]
    )
}
pub fn shape(input: &Value, project_id: Option<&str>, session_id: &str) -> Result<Value, String> {
    let model = input
        .get("model")
        .and_then(Value::as_str)
        .filter(|_| !session_id.is_empty())
        .ok_or("Antigravity request is missing model or conversation identity")?;
    let (upstream, level) = resolve(model, input.pointer("/reasoning/effort"))?;
    let items = input
        .get("input")
        .and_then(Value::as_array)
        .ok_or("Responses input must be an array")?;
    let mut contents = Vec::new();
    let mut system = Vec::new();
    let mut calls = HashMap::new();
    if let Some(s) = input
        .get("instructions")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        system.push(s.to_owned());
    }
    for item in items {
        if !item.is_object() {
            return Err("Invalid Responses input item".into());
        }
        match item.get("type").and_then(Value::as_str) {
            Some("function_call") => {
                let id = item
                    .get("call_id")
                    .and_then(Value::as_str)
                    .ok_or("Function call is missing call_id or name")?;
                let n = name(
                    item.get("name")
                        .and_then(Value::as_str)
                        .ok_or("Function call is missing call_id or name")?,
                );
                calls.insert(id.to_owned(), n.clone());
                let args = if truth(item.get("arguments")) {
                    let v = &item["arguments"];
                    if let Some(s) = v.as_str() {
                        serde_json::from_str(s).unwrap_or_else(|_| v.clone())
                    } else {
                        v.clone()
                    }
                } else {
                    json!({})
                };
                let mut part = json!({"functionCall":{"id":id,"name":n,"args":args}});
                if let Some(s) = item.get("thought_signature").and_then(Value::as_str) {
                    part["thoughtSignature"] = json!(s);
                }
                push(&mut contents, "model", vec![part]);
                continue;
            }
            Some("function_call_output") => {
                let id = item.get("call_id").and_then(Value::as_str).ok_or(
                    "Orphaned function_call_output lacks a previous matching function_call",
                )?;
                let n = calls.get(id).ok_or(
                    "Orphaned function_call_output lacks a previous matching function_call",
                )?;
                let mut p = Vec::new();
                let response = if let Some(s) = item.get("output").and_then(Value::as_str) {
                    p.push(json!({"text":s}));
                    json!({"output_location":"following_text_part"})
                } else if let Some(v) = item.get("output") {
                    json!({"result":v})
                } else {
                    json!({})
                };
                p.insert(
                    0,
                    json!({"functionResponse":{"id":id,"name":n,"response":response}}),
                );
                push(&mut contents, "user", p);
                continue;
            }
            Some("message") => {}
            _ if !truth(item.get("type")) => {}
            _ => return Err("Unsupported Responses input item".into()),
        }
        let p = parts(item.get("content"))?;
        match item.get("role").and_then(Value::as_str) {
            Some("system" | "developer") => {
                let text = p
                    .iter()
                    .map(|x| {
                        x.get("text")
                            .and_then(Value::as_str)
                            .ok_or("System and developer instructions must be text")
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                system.push(text.join("\n"));
            }
            Some("assistant") => {
                if !p.is_empty() {
                    push(&mut contents, "model", p);
                }
            }
            Some("user") => {
                if !p.is_empty() {
                    push(&mut contents, "user", p);
                }
            }
            _ => return Err("Unsupported Responses input role".into()),
        }
    }
    if contents.is_empty() {
        return Err("Antigravity request has no content".into());
    }
    let mut declarations = Vec::new();
    let mut declared = HashSet::new();
    if let Some(tools) = input.get("tools") {
        for tool in tools.as_array().ok_or("Responses tools must be an array")? {
            if tool.get("type").and_then(Value::as_str) != Some("function") {
                return Err("Unsupported tool type for Antigravity".into());
            }
            let n = name(
                tool.get("name")
                    .and_then(Value::as_str)
                    .ok_or("Unsupported tool type for Antigravity")?,
            );
            if !declared.insert(n.clone()) {
                return Err("Tool names collide after Gemini function-name sanitization".into());
            }
            let schema = if truth(tool.get("parameters")) {
                tool["parameters"].clone()
            } else {
                json!({"type":"object","properties":{}})
            };
            declarations.push(json!({"name":n,"description":if truth(tool.get("description")){tool["description"].clone()}else{json!("")},"parameters":super::antigravity_schema::clean(&schema)}));
        }
    }
    let hash = format!("{:x}", Sha256::digest(session_id.as_bytes()));
    let stable = format!(
        "{}-{}-5{}-a{}-{}",
        &hash[..8],
        &hash[8..12],
        &hash[13..16],
        &hash[17..20],
        &hash[20..32]
    );
    let numeric = u64::from_str_radix(&hash[..13], 16)
        .map_err(|e| e.to_string())?
        .to_string();
    let step = contents.len().saturating_mul(2).saturating_sub(1).max(1);
    let mut request = json!({"contents":contents,"sessionId":numeric,"generationConfig":{"maxOutputTokens":16384}});
    if !system.is_empty() {
        request["systemInstruction"] = json!({"parts":[{"text":system.join("\n\n")}]});
    }
    if !declarations.is_empty() {
        request["tools"] = json!([{"functionDeclarations":declarations}]);
        request["toolConfig"] = json!({"functionCallingConfig":{"mode":"VALIDATED"}});
    }
    if let Some(level) = level {
        request["generationConfig"]["thinkingConfig"] =
            json!({"thinkingLevel":level,"includeThoughts":true});
    }
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis();
    Ok(
        json!({"project":project_id.filter(|s|!s.is_empty()).map(str::to_owned).unwrap_or_else(project),"model":upstream,"userAgent":"antigravity","requestId":format!("agent/{stable}/{ms}/{}/{step}",Uuid::new_v4()),"request":request}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn every_model_mapping() {
        for (family, default, tiers) in FAMILY_TIERS {
            let base = json!({"model":format!("antigravity/{family}"),"input":[{"role":"user","content":"hi"}]});
            let expected = tiers.iter().find(|(l, _)| l == default).unwrap();
            assert_eq!(
                shape(&base, Some("project"), "conversation").unwrap()["model"],
                expected.1
            );
            for (level, id) in *tiers {
                let mut body = base.clone();
                body["reasoning"] = json!({"effort":level});
                let wire = shape(&body, Some("project"), "conversation").unwrap();
                assert_eq!(wire["model"], *id);
                assert_eq!(
                    wire["request"]["generationConfig"]["thinkingConfig"]["thinkingLevel"],
                    *level
                );
                body["model"] = json!(format!("{family}-{level}"));
                body.as_object_mut().unwrap().remove("reasoning");
                let wire = shape(&body, Some("project"), "conversation").unwrap();
                assert_eq!(wire["model"], *id);
                assert!(
                    wire["request"]["generationConfig"]
                        .get("thinkingConfig")
                        .is_none()
                );
            }
        }
        assert!(resolve("gemini-3.1-pro", Some(&json!("medium"))).is_err());
        for id in [
            "claude-sonnet-4-6",
            "claude-opus-4-6-thinking",
            "gpt-oss-120b-medium",
        ] {
            assert_eq!(resolve(id, None), Ok((id, None)));
            assert!(resolve(id, Some(&json!("high"))).is_err());
        }
    }
    #[test]
    fn tool_and_image_identity() {
        let body = json!({"model":"antigravity/gemini-3.1-pro","instructions":"system","input":[{"role":"assistant","content":"Reading"},{"type":"function_call","call_id":"a","name":"read-file","arguments":"{\"path\":\"a\"}","thought_signature":"signed"},{"type":"function_call_output","call_id":"a","output":"{\"literal\":\"\\\\\"}"},{"role":"user","content":[{"type":"input_image","image_url":"data:image/png;base64,YWJj"}]}],"tools":[{"type":"function","name":"read-file","parameters":{"type":"object","properties":{"path":{"type":"string","minLength":1}}}}]});
        let left = shape(&body, Some("project"), "conversation").unwrap();
        let right = shape(&body, Some("project"), "conversation").unwrap();
        assert_eq!(left["request"]["sessionId"], right["request"]["sessionId"]);
        assert_ne!(left["requestId"], right["requestId"]);
        assert_eq!(
            left["request"]["contents"][0]["parts"][1]["thoughtSignature"],
            "signed"
        );
        assert_eq!(
            left["request"]["contents"][1]["parts"][0]["functionResponse"]["response"],
            json!({"output_location":"following_text_part"})
        );
        assert_eq!(
            left["request"]["contents"][1]["parts"][1]["text"],
            body["input"][2]["output"]
        );
        assert_eq!(
            left["request"]["contents"][1]["parts"][2]["inlineData"]["data"],
            "YWJj"
        );
        assert!(left.get("requestType").is_none());
    }
}
