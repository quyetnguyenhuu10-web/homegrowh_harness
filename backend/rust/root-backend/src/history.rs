//! Canonical history replay. Source: conversation-store/message_body.ts and
//! tool_history_validation.ts. Stored normalized fragments are authoritative;
//! never recanonicalize raw provider data during bootstrap.
use crate::{
    native_session::uint64_value,
    protocol::{is_canonical_event, validate_runtime_event},
    HHError,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

fn fault(message: &str) -> HHError {
    HHError::new("database", "read_message_body", "protocol_error", message)
}

#[derive(Debug, Default)]
pub struct CanonicalHistory {
    pub events: Vec<Value>,
    pub fragments: Vec<Option<Value>>,
}

impl CanonicalHistory {
    pub fn messages(&self) -> Result<Vec<Value>, HHError> {
        let result = reconstruct(&self.events, &self.fragments)?;
        validate_tools(&result)?;
        Ok(result)
    }
    /// Root HTTP's rootJson turns BigInts into safe numbers or decimal strings.
    /// Preserve the marker internally for lossless Native CBOR replay.
    pub fn wire(&self) -> Value {
        let mut value = json!({"events":self.events,"fragments":self.fragments});
        http_integers(&mut value);
        value
    }
}

pub(crate) fn http_integers(value: &mut Value) {
    if value["$hh_type"] == "bigint" {
        if let Some(s) = value["value"].as_str() {
            *value = if let Ok(n) = s.parse::<i64>() {
                if (-9_007_199_254_740_991..=9_007_199_254_740_991).contains(&n) {
                    json!(n)
                } else {
                    json!(s)
                }
            } else {
                json!(s)
            };
            return;
        }
    }
    match value {
        Value::Array(a) => a.iter_mut().for_each(http_integers),
        Value::Object(m) => m.values_mut().for_each(http_integers),
        _ => {}
    }
}

fn reference<'a>(event: &'a Value, name: &str) -> Option<&'a str> {
    event["references"]
        .as_array()?
        .iter()
        .find(|r| r["type"] == name)?["value"]
        .as_str()
}
fn stream(event: &Value) -> Option<String> {
    let id = reference(event, "stream_id")?;
    let refs: Vec<_> = event["references"]
        .as_array()?
        .iter()
        .filter(|r| {
            matches!(
                r["type"].as_str(),
                Some("session_run_id" | "session_id" | "runtime_id" | "loop_id")
            )
        })
        .collect();
    Some(json!([refs, id]).to_string())
}
fn integer_text(value: &Value) -> Option<String> {
    if let Some(n) = uint64_value(value) {
        Some(n.to_string())
    } else {
        value.as_str().map(str::to_owned)
    }
}
fn row_key(event: &Value) -> String {
    integer_text(event.get("row_position").unwrap_or(&event["sequence"])).unwrap_or_default()
}
fn action(fragment: &Option<Value>) -> &str {
    fragment
        .as_ref()
        .and_then(|f| f["action"].as_str())
        .unwrap_or("")
}
fn turn_stream(v: Option<&Value>) -> Result<String, HHError> {
    match v {
        None => Ok("turn:undefined".into()),
        Some(v) => integer_text(v)
            .map(|s| format!("turn:{s}"))
            .ok_or_else(|| fault("Invalid tool snapshot turn_id")),
    }
}

#[derive(Default)]
struct Request {
    stream: String,
    content: String,
    reasoning: String,
    reasoning_content: String,
    calls: BTreeMap<u64, Value>,
    results: Vec<Value>,
}
impl Request {
    fn new(stream: String) -> Self {
        Self {
            stream,
            ..Default::default()
        }
    }
}
fn flush(messages: &mut Vec<Value>, request: &mut Option<Request>) {
    let Some(mut r) = request.take() else {
        return;
    };
    if !r.content.is_empty()
        || !r.reasoning.is_empty()
        || !r.reasoning_content.is_empty()
        || !r.calls.is_empty()
    {
        let mut a = json!({"role":"assistant"});
        if !r.content.is_empty() {
            a["content"] = json!(r.content);
        }
        if !r.reasoning.is_empty() {
            a["reasoning"] = json!(r.reasoning);
        }
        if !r.reasoning_content.is_empty() {
            if r.content.is_empty() && r.calls.is_empty() && r.reasoning.is_empty() {
                a["reasoning"] = json!(r.reasoning_content);
            }
            a["reasoning_content"] = json!(r.reasoning_content);
        }
        if !r.calls.is_empty() {
            a["tool_calls"] = json!(r.calls.into_values().collect::<Vec<_>>());
        }
        messages.push(a);
    }
    messages.append(&mut r.results);
}
fn align_stream(messages: &mut Vec<Value>, request: &mut Option<Request>, stream: &str) {
    if let Some(r) = request {
        if r.stream.starts_with("turn:") {
            r.stream = stream.to_owned();
        }
        if r.stream != stream {
            flush(messages, request);
        }
    }
}
fn native_message(item: &Value) -> Option<Value> {
    let kind = item["type"].as_str()?;
    let mut m = json!({"role":"assistant","response_item":item});
    if kind == "message" && item["role"] == "assistant" {
        if let Some(parts) = item["content"].as_array() {
            let text: String = parts
                .iter()
                .filter(|p| p["type"] == "output_text")
                .filter_map(|p| p["text"].as_str())
                .collect();
            m["content"] = json!(text);
        }
        if item["phase"].is_string() {
            m["phase"] = item["phase"].clone();
        }
    } else if kind == "function_call"
        && ["call_id", "name", "arguments"]
            .iter()
            .all(|k| item[*k].is_string())
    {
        m["tool_calls"] = json!([{"id":item["call_id"],"type":"function","function":{"name":item["name"],"arguments":item["arguments"]}}]);
    }
    Some(m)
}
fn generated_image(value: &Value) -> Result<Value, HHError> {
    let images = value
        .as_array()
        .filter(|a| !a.is_empty())
        .ok_or_else(|| fault("Generated image history requires a nonempty array"))?;
    let mut parts = Vec::new();
    for image in images {
        let id = image["id"]
            .as_str()
            .filter(|s| {
                s.len() == 64
                    && s.bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            })
            .ok_or_else(|| fault("Invalid generated image asset identity"))?;
        let ext = match image["mime"].as_str() {
            Some("image/png") => "png",
            Some("image/jpeg") => "jpg",
            Some("image/webp") => "webp",
            Some("image/gif") => "gif",
            _ => return Err(fault("Invalid generated image asset MIME")),
        };
        if !image["size"]
            .as_u64()
            .is_some_and(|s| s > 0 && s <= 9_007_199_254_740_991)
        {
            return Err(fault("Invalid generated image asset size"));
        }
        parts.push(json!({"type":"input_image","image_url":format!("hhasset:{id}.{ext}")}));
    }
    Ok(json!({"role":"assistant","content":parts}))
}

fn reconstruct(events: &[Value], fragments: &[Option<Value>]) -> Result<Vec<Value>, HHError> {
    if events.len() != fragments.len() {
        return Err(fault("Raw and canonical event counts differ"));
    }
    let mut native_calls = HashSet::new();
    let mut native_images = HashSet::new();
    for (event, f) in events.iter().zip(fragments) {
        validate_runtime_event(event)?;
        let Some(f) = f else {
            continue;
        };
        if !is_canonical_event(f) {
            return Err(fault(
                "Legacy or invalid normalized_json; explicit rematerialization required",
            ));
        }
        if f["origin"] != "native" {
            continue;
        }
        if f["action"] == "tool_call" {
            if let Some(id) = f["value"]["id"].as_str() {
                native_calls.insert(id.to_owned());
            }
        } else if f["action"] == "response_output" {
            for item in f["value"].as_array().unwrap() {
                if item["type"] == "function_call" {
                    if let Some(id) = item["call_id"].as_str() {
                        native_calls.insert(id.to_owned());
                    }
                }
                if item["type"] == "image_generation_call" {
                    if let Some(result) = item["result"].as_str().filter(|s| !s.is_empty()) {
                        if let Some(id) = item["id"].as_str().filter(|s| !s.is_empty()) {
                            native_images.insert(id.to_owned());
                        } else {
                            let bytes = BASE64
                                .decode(result)
                                .map_err(|_| fault("Invalid original native image result"))?;
                            native_images.insert(crate::sha256::hex_sha256(&bytes));
                        }
                    }
                }
            }
        }
    }
    let fragments: Vec<_> = events
        .iter()
        .zip(fragments)
        .map(|(event, f)| {
            f.as_ref()
                .filter(|f| {
                    !(f["origin"] == "session"
                        && ((f["action"] == "tool_call"
                            && f["value"]["id"]
                                .as_str()
                                .is_some_and(|id| native_calls.contains(id)))
                            || (f["action"] == "generated_image"
                                && event["data"]["output_item_id"]
                                    .as_str()
                                    .is_some_and(|id| native_images.contains(id)))))
                })
                .cloned()
        })
        .collect();
    let mut summaries = HashMap::new();
    let mut compaction = None;
    for (i, (event, f)) in events.iter().zip(&fragments).enumerate() {
        let Some(s) = stream(event) else {
            continue;
        };
        let Some(f) = f else {
            continue;
        };
        if f["action"] == "summary" {
            if let Some(text) = f["value"].as_str() {
                summaries.insert(s.clone(), text.to_owned());
            }
        } else if f["action"] == "summary_finished" {
            if let Some(text) = summaries.get(&s) {
                compaction = Some((i, s, text.clone()));
            }
        }
    }
    let mut messages = Vec::new();
    let mut start = 0;
    if let Some((i, s, summary)) = compaction {
        messages.push(json!({"role":"user","content":summary}));
        start = i + 1;
        if let Some(loop_id) = reference(&events[i], "loop_id").filter(|s| !s.is_empty()) {
            for j in start..events.len() {
                let f = &fragments[j];
                if action(f) == "compaction_session_current" {
                    if stream(&events[j]).as_deref() != Some(&s) {
                        continue;
                    }
                    let f = f.as_ref().unwrap();
                    let snapshot = f["value"]
                        .as_array()
                        .filter(|a| {
                            a.iter().all(|m| {
                                m.is_object() && m["role"].as_str().is_some_and(|s| !s.is_empty())
                            })
                        })
                        .ok_or_else(|| fault("Invalid compaction session current snapshot"))?;
                    if events[j]["data"]["loop_id"] != loop_id {
                        return Err(fault("Compaction snapshot loop identity mismatch"));
                    }
                    messages.extend(snapshot.iter().cloned());
                    start = j + 1;
                    break;
                }
                if matches!(
                    action(f),
                    "user"
                        | "response_output"
                        | "content"
                        | "reasoning"
                        | "tool_call"
                        | "tool_result"
                        | "generated_image"
                        | "summary"
                        | "summary_finished"
                ) {
                    break;
                }
            }
        }
    }
    let mut request: Option<Request> = None;
    let mut last_native: Option<(String, String)> = None;
    for (event, f) in events.iter().zip(&fragments).skip(start) {
        let Some(f) = f else {
            continue;
        };
        let s = stream(event);
        match f["action"].as_str().unwrap_or("") {
            "response_output" => {
                let mut native: Vec<_> = f["value"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter_map(native_message)
                    .collect();
                if native.is_empty() {
                    continue;
                }
                if let Some(r) = request.as_mut().filter(|r| s.as_deref() == Some(&r.stream)) {
                    for m in &mut native {
                        if m["response_item"]["type"] == "message"
                            && m["response_item"]["role"] == "assistant"
                            && !r.content.is_empty()
                        {
                            m["content"] = json!(std::mem::take(&mut r.content));
                        }
                        if m["response_item"]["type"] == "reasoning" {
                            if !r.reasoning.is_empty() {
                                m["reasoning"] = json!(std::mem::take(&mut r.reasoning));
                            }
                            if !r.reasoning_content.is_empty() {
                                m["reasoning_content"] =
                                    json!(std::mem::take(&mut r.reasoning_content));
                            }
                        }
                    }
                }
                flush(&mut messages, &mut request);
                let text: String = native
                    .iter()
                    .filter(|m| m["response_item"]["type"] == "message")
                    .filter_map(|m| m["content"].as_str())
                    .collect();
                last_native = s.filter(|_| !text.is_empty()).map(|s| (s, text));
                messages.extend(native);
            }
            "generated_image" => {
                if f["value"].as_array().is_some_and(Vec::is_empty)
                    && matches!(
                        event["data"]["status"].as_str(),
                        Some("running" | "generating" | "failed")
                    )
                {
                    continue;
                }
                flush(&mut messages, &mut request);
                messages.push(generated_image(&f["value"])?);
            }
            "request_start" => {
                last_native = None;
                flush(&mut messages, &mut request);
            }
            "declare_request" | "complete_request" => flush(&mut messages, &mut request),
            "user" => {
                last_native = None;
                flush(&mut messages, &mut request);
                if let Some(text) = f["content"].as_str() {
                    let images = crate::assets::parse_send_images(event["data"].get("images"))?;
                    if images.is_empty() {
                        messages.push(json!({"role":"user","content":text}));
                    } else {
                        let mut parts = Vec::new();
                        if !text.is_empty() {
                            parts.push(json!({"type":"input_text","text":text}));
                        }
                        for image in images {
                            parts
                                .push(json!({"type":"input_image","image_url":image.asset_url()?}));
                        }
                        messages.push(json!({"role":"user","content":parts}));
                    }
                }
            }
            "content" | "reasoning" => {
                let s = s.unwrap_or_else(|| format!("row:{}", row_key(event)));
                if f["action"] == "content"
                    && last_native
                        .as_ref()
                        .is_some_and(|(old, text)| old == &s && f["value"].as_str() == Some(text))
                {
                    continue;
                }
                align_stream(&mut messages, &mut request, &s);
                let r = request.get_or_insert_with(|| Request::new(s));
                if let (Some(text), Some(outputs)) = (f["value"].as_str(), f["outputs"].as_array())
                {
                    for output in outputs {
                        match output.as_str() {
                            Some("content") => r.content = text.into(),
                            Some("reasoning") => r.reasoning = text.into(),
                            Some("reasoning_content") => r.reasoning_content = text.into(),
                            _ => {}
                        }
                    }
                }
            }
            "tool_call" if f["value"].is_object() => {
                let request_stream = match &s {
                    Some(s) => s.clone(),
                    None => turn_stream(f.get("turnId"))?,
                };
                if request.as_ref().is_some_and(|r| !r.results.is_empty()) {
                    flush(&mut messages, &mut request);
                }
                if let Some(s) = s {
                    align_stream(&mut messages, &mut request, &s);
                } else if request.as_ref().is_some_and(|r| {
                    r.stream.starts_with("turn:")
                        && f.get("turnId").is_some()
                        && r.stream != request_stream
                }) {
                    flush(&mut messages, &mut request);
                }
                let r = request.get_or_insert_with(|| Request::new(request_stream));
                if let Some(index) = integer_text(&f["index"])
                    .and_then(|s| s.parse::<u64>().ok())
                    .filter(|n| *n <= 9_007_199_254_740_991)
                {
                    r.calls.insert(index, f["value"].clone());
                }
            }
            "tool_result" if f["value"].is_object() => {
                request
                    .get_or_insert_with(|| Request::new(format!("tool:{}", row_key(event))))
                    .results
                    .push(f["value"].clone());
            }
            _ => {}
        }
    }
    flush(&mut messages, &mut request);
    Ok(messages)
}

pub fn validate_tools(messages: &[Value]) -> Result<(), HHError> {
    let mut pending = HashSet::new();
    let incomplete = || {
        HHError::new(
            "database",
            "validate_tool_history",
            "protocol_error",
            "Thiếu kết quả tool trong lịch sử hội thoại. Không thể tiếp tục gửi model.",
        )
    };
    for m in messages {
        if m["role"] != "tool" && !pending.is_empty() && !m["response_item"].is_object() {
            return Err(incomplete());
        }
        if m["role"] == "assistant" {
            if let Some(calls) = m["tool_calls"].as_array() {
                for call in calls {
                    if let Some(id) = call["id"].as_str().filter(|s| !s.is_empty()) {
                        pending.insert(id.to_owned());
                    }
                }
            }
        } else if m["role"] == "tool" {
            if let Some(id) = m["tool_call_id"].as_str() {
                pending.remove(id);
            }
        }
    }
    if !pending.is_empty() {
        return Err(incomplete());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn event(i: u64, refs: Value, data: Value) -> Value {
        json!({"row_position":i,"kind":"event","sequence":i,"timestamp_ms":1,"source":"fixture","type":"fixture","level":2,"references":refs,"data":data})
    }
    fn frag(origin: &str, action: &str, value: Value) -> Option<Value> {
        Some(json!({"version":1,"origin":origin,"action":action,"value":value}))
    }
    #[test]
    fn native_items_suppress_duplicate_tool_call_and_late_text_snapshot() {
        let refs = json!([{"type":"stream_id","value":"s"},{"type":"loop_id","value":"l"}]);
        let call = json!({"id":"c","type":"function","function":{"name":"read","arguments":"{}"}});
        let item = json!({"type":"function_call","call_id":"c","name":"read","arguments":"{}"});
        let text = json!({"type":"message","role":"assistant","phase":"final_answer","content":[{"type":"output_text","text":"answer"}]});
        let result = json!({"role":"tool","tool_call_id":"c","content":"ok"});
        let events = (1..=4).map(|i| event(i, refs.clone(), json!({}))).collect();
        let fragments = vec![
            frag("session", "tool_call", call),
            frag("native", "response_output", json!([item, text])),
            Some(
                json!({"version":1,"origin":"session","action":"content","value":"answer","outputs":["content"]}),
            ),
            frag("session", "tool_result", result.clone()),
        ];
        let mut history = CanonicalHistory { events, fragments };
        let messages = history.messages().unwrap();
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[0]["response_item"], item);
        assert_eq!(messages[1]["content"], "answer");
        assert_eq!(messages[2], result);
        history.fragments.pop();
        history.events.pop();
        assert_eq!(
            history.messages().unwrap_err().operation,
            "validate_tool_history"
        );
    }
    #[test]
    fn latest_completed_summary_accepts_only_matching_current_snapshot() {
        let refs = json!([{"type":"stream_id","value":"s"},{"type":"loop_id","value":"l"}]);
        let events = (1..=5)
            .map(|i| event(i, refs.clone(), json!({"loop_id":"l"})))
            .collect();
        let mut history = CanonicalHistory {
            events,
            fragments: vec![
                Some(json!({"version":1,"origin":"session","action":"user","content":"old"})),
                frag("session", "summary", json!("summary")),
                frag("session", "summary_finished", Value::Null),
                frag(
                    "session",
                    "compaction_session_current",
                    json!([{"role":"user","content":"surviving"}]),
                ),
                Some(
                    json!({"version":1,"origin":"session","action":"content","value":"new","outputs":["content"]}),
                ),
            ],
        };
        assert_eq!(
            history.messages().unwrap(),
            vec![
                json!({"role":"user","content":"summary"}),
                json!({"role":"user","content":"surviving"}),
                json!({"role":"assistant","content":"new"})
            ]
        );
        history.events[3]["data"]["loop_id"] = json!("foreign");
        assert!(history.messages().is_err());
    }
    #[test]
    fn canonical_wire_preserves_large_integer_without_loss() {
        let mut value = event(
            1,
            json!([]),
            json!({"n":{"$hh_type":"bigint","value":"18446744073709551615"},"m":{"$hh_type":"bigint","value":"-2"}}),
        );
        value["sequence"] = json!({"$hh_type":"bigint","value":"18446744073709551615"});
        let history = CanonicalHistory {
            events: vec![value],
            fragments: vec![None],
        };
        assert_eq!(
            history.wire()["events"][0]["sequence"],
            "18446744073709551615"
        );
        assert_eq!(
            history.wire()["events"][0]["data"]["n"],
            "18446744073709551615"
        );
        assert_eq!(history.wire()["events"][0]["data"]["m"], -2);
        assert!(history.messages().unwrap().is_empty());
    }
}
