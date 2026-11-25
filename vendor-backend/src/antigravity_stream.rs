//! Provider response adaptation only; no account or Session owner.
use super::*;
use futures_util::StreamExt;

fn failure(operation: &str, kind: &str, message: &str, data: Value) -> Value {
    error_value("antigravity", operation, kind, message, data)
}
fn reply(
    status: StatusCode,
    operation: &str,
    kind: &str,
    message: &str,
    data: Value,
) -> Response<Body> {
    full(
        json!({"error":failure(operation,kind,message,data)}),
        status,
    )
}
fn sse(event: Value) -> Frame<Bytes> {
    Frame::data(Bytes::from(format!("data: {event}\n\n")))
}
fn failed(error: Value) -> Frame<Bytes> {
    Frame::data(Bytes::from(format!(
        "event: error\ndata: {}\n\n",
        json!({"type":"response.failed","response":{"status":"failed","error":error}})
    )))
}
fn new_id(prefix: &str) -> String {
    format!("{prefix}{}", uuid::Uuid::new_v4().simple())
}

struct Translator {
    response_id: String,
    text_id: String,
    created: bool,
    text: String,
    usage: Option<Value>,
    incomplete: bool,
    calls: Vec<Value>,
}
impl Translator {
    fn new() -> Self {
        Self {
            response_id: new_id("resp_"),
            text_id: new_id("msg_"),
            created: false,
            text: String::new(),
            usage: None,
            incomplete: false,
            calls: Vec::new(),
        }
    }
    fn created(&mut self, events: &mut Vec<Value>) {
        if !self.created {
            self.created = true;
            events.push(json!({"type":"response.created","response":{"id":self.response_id,"status":"in_progress","output":[]}}));
        }
    }
    fn chunk(&mut self, packet: &Value) -> Result<Vec<Value>, Value> {
        let mut events = Vec::new();
        self.created(&mut events);
        let reply = packet
            .get("response")
            .filter(|v| !v.is_null())
            .unwrap_or(packet);
        if let Some(usage) = reply.get("usageMetadata").filter(|v| v.is_object()) {
            self.usage = Some(usage.clone());
        }
        let candidate = reply.pointer("/candidates/0");
        if let Some(parts) = candidate
            .and_then(|c| c.pointer("/content/parts"))
            .and_then(Value::as_array)
        {
            for part in parts {
                if part.get("thought").and_then(Value::as_bool) == Some(true) {
                    continue;
                }
                if let Some(text) = part.get("text").and_then(Value::as_str) {
                    self.text.push_str(text);
                    events.push(
                        json!({"type":"response.output_text.delta","delta":text,"output_index":0}),
                    );
                }
                if let Some(call) = part.get("functionCall").filter(|v| v.is_object()) {
                    let name = call
                        .get("name")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| {
                            failure(
                                "stream_response",
                                "protocol_error",
                                "Antigravity function call missing name",
                                json!([]),
                            )
                        })?;
                    let id = call
                        .get("id")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .unwrap_or_else(|| new_id("call_"));
                    let arguments = serde_json::to_string(
                        call.get("args")
                            .filter(|v| !v.is_null())
                            .unwrap_or(&json!({})),
                    )
                    .map_err(|_| {
                        failure(
                            "stream_response",
                            "protocol_error",
                            "Invalid Antigravity function arguments",
                            json!([]),
                        )
                    })?;
                    let mut item = json!({"id":new_id("fc_"),"type":"function_call","call_id":id,"name":name,"arguments":arguments,"status":"completed"});
                    if let Some(signature) = part.get("thoughtSignature").and_then(Value::as_str) {
                        item["thought_signature"] = json!(signature);
                    }
                    if let Some(prior) = self
                        .calls
                        .iter_mut()
                        .find(|v| v.get("call_id").and_then(Value::as_str) == Some(&id))
                    {
                        item["id"] = prior["id"].clone();
                        // Match Object.assign: keep a previously delivered opaque signature
                        // when an update omits it.
                        for (k, v) in item.as_object().unwrap() {
                            prior[k] = v.clone();
                        }
                    } else {
                        self.calls.push(item);
                    }
                }
            }
        }
        if let Some(reason) = candidate
            .and_then(|v| v.get("finishReason"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            if reason == "MAX_TOKENS" {
                self.incomplete = true;
            } else if reason != "STOP" {
                return Err(failure(
                    "stream_response",
                    "protocol_error",
                    &format!("Antigravity terminated the response: {reason}"),
                    json!([{"finish_reason":reason}]),
                ));
            }
        }
        Ok(events)
    }
    fn finish(mut self) -> Result<Vec<Value>, Value> {
        if self.text.is_empty() && self.calls.is_empty() {
            return Err(failure(
                "upstream_stream",
                "protocol_error",
                "Antigravity SSE ended without a model response",
                json!([]),
            ));
        }
        let mut events = Vec::new();
        self.created(&mut events);
        let mut output = Vec::new();
        if !self.text.is_empty() {
            output.push(json!({"id":self.text_id,"type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":self.text}]}));
        }
        output.extend(self.calls);
        for (i, item) in output.iter().enumerate() {
            events.push(json!({"type":"response.output_item.done","output_index":i,"item":item}));
        }
        let empty = json!({});
        let stats = self.usage.as_ref().unwrap_or(&empty);
        let n = |key: &str| stats.get(key).and_then(Value::as_u64).unwrap_or(0);
        let prompt = n("promptTokenCount");
        let thoughts = n("thoughtsTokenCount");
        let total = n("totalTokenCount");
        let mut candidates = n("candidatesTokenCount");
        if candidates == 0 && total > 0 {
            candidates = total.saturating_sub(prompt).saturating_sub(thoughts);
        }
        let completion = candidates.saturating_add(thoughts);
        let mut usage = json!({"input_tokens":prompt,"output_tokens":completion,"total_tokens":stats.get("totalTokenCount").and_then(Value::as_u64).unwrap_or_else(||prompt.saturating_add(completion))});
        if let Some(v) = stats.get("cachedContentTokenCount").and_then(Value::as_u64) {
            usage["input_tokens_details"] = json!({"cached_tokens":v});
        }
        if let Some(v) = stats.get("thoughtsTokenCount").and_then(Value::as_u64) {
            usage["output_tokens_details"] = json!({"reasoning_tokens":v});
        }
        let mut response = json!({"id":self.response_id,"status":if self.incomplete{"incomplete"}else{"completed"},"output":output,"usage":usage});
        if self.incomplete {
            response["incomplete_details"] = json!({"reason":"max_output_tokens"});
        }
        if let Some(stats) = self.usage {
            response["usage_metadata"] = stats;
        }
        events.push(json!({"type":if self.incomplete{"response.incomplete"}else{"response.completed"},"response":response}));
        Ok(events)
    }
}

// SSE parsing is byte-oriented so arbitrary chunk boundaries cannot split UTF-8.
// One bounded frame is consumed before yielding translated events downstream.
fn frame_end(buf: &[u8]) -> Option<(usize, usize)> {
    for i in 0..buf.len() {
        if buf[i..].starts_with(b"\n\n") {
            return Some((i, 2));
        }
        if buf[i..].starts_with(b"\r\n\r\n") {
            return Some((i, 4));
        }
        if buf[i..].starts_with(b"\r\n\n") {
            return Some((i, 3));
        }
        if buf[i..].starts_with(b"\n\r\n") {
            return Some((i, 3));
        }
    }
    None
}
fn process_frame(buf: &[u8], translator: &mut Translator) -> Result<Vec<Value>, Value> {
    let text = std::str::from_utf8(buf).map_err(|_| {
        failure(
            "parse_upstream_sse",
            "protocol_error",
            "Invalid SSE UTF-8",
            json!([]),
        )
    })?;
    let mut event = None;
    let mut lines = Vec::new();
    for line in text.lines() {
        if let Some(v) = line.strip_prefix("event:") {
            event = Some(v.trim());
        } else if let Some(v) = line.strip_prefix("data:") {
            lines.push(v.trim_start());
        }
    }
    let data = lines.join("\n");
    if data.is_empty() || data == "[DONE]" {
        return Ok(Vec::new());
    }
    let packet: Value = serde_json::from_str(&data).map_err(|_| {
        failure(
            "parse_upstream_sse",
            "protocol_error",
            "Antigravity returned malformed SSE JSON",
            json!([{"event":event,"upstream_body":data}]),
        )
    })?;
    if event == Some("error") || packet.get("error").is_some_and(|v| !v.is_null()) {
        let e = packet.get("error").unwrap_or(&packet);
        let message = e
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Upstream SSE error");
        return Err(failure(
            "upstream_stream",
            "http_error",
            message,
            json!([{"code":e.get("code"),"status":e.get("status"),"event":event,"upstream_body":data,"upstream_response":packet}]),
        ));
    }
    translator.chunk(&packet)
}

pub async fn forward(
    state: Arc<State>,
    guard: Busy,
    grant: Arc<Grant>,
    payload: Value,
    id: &str,
) -> Response<Body> {
    if payload.get("stream").and_then(Value::as_bool) == Some(false) {
        return reply(
            StatusCode::BAD_REQUEST,
            "forward",
            "validation_error",
            "Only streaming Responses are supported",
            json!([]),
        );
    }
    if payload
        .get("model")
        .and_then(Value::as_str)
        .is_some_and(|v| v.starts_with("codex/"))
    {
        return reply(
            StatusCode::BAD_REQUEST,
            "forward",
            "validation_error",
            "Model belongs to a different provider",
            json!([]),
        );
    }
    let shaped = match antigravity::shape(&payload, grant.project_id.as_deref(), id) {
        Ok(v) => v,
        Err(e) => {
            return reply(
                StatusCode::BAD_REQUEST,
                "translate_request",
                "validation_error",
                &e,
                json!([]),
            );
        }
    };
    let upstream = state
        .client
        .post(&state.antigravity_upstream)
        .bearer_auth(grant.token.as_str())
        .header("Content-Type", "application/json")
        .header("Accept", "text/event-stream")
        .header("User-Agent", "antigravity/hub/2.24.0 darwin/arm64")
        .body(shaped.to_string())
        .send()
        .await;
    drop(grant);
    let response = match upstream {
        Ok(v) => v,
        Err(_) => {
            return reply(
                StatusCode::BAD_GATEWAY,
                "upstream_request",
                "network_error",
                "Antigravity upstream request failed",
                json!([]),
            );
        }
    };
    let status = response.status();
    let hdr = |name: &str| {
        response
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned)
    };
    let content_type = hdr("content-type");
    if !status.is_success() {
        let retry = hdr("retry-after");
        let request_id = hdr("x-request-id").or_else(|| hdr("x-goog-request-id"));
        let mut stream = response.bytes_stream();
        let mut data = Vec::new();
        let mut truncated = false;
        while let Some(next) = stream.next().await {
            match next {
                Ok(chunk) => {
                    let remain = (1024usize * 1024).saturating_sub(data.len());
                    if chunk.len() > remain {
                        data.extend_from_slice(&chunk[..remain]);
                        truncated = true;
                        break;
                    }
                    data.extend_from_slice(&chunk);
                }
                Err(_) => {
                    truncated = true;
                    break;
                }
            }
        }
        let body = String::from_utf8_lossy(&data);
        let parsed = serde_json::from_slice::<Value>(&data).ok();
        let message = parsed
            .as_ref()
            .and_then(|v| v.get("error").unwrap_or(v).get("message"))
            .and_then(Value::as_str)
            .unwrap_or_else(|| {
                if body.trim().is_empty() {
                    status.canonical_reason().unwrap_or("Upstream error")
                } else {
                    body.trim()
                }
            });
        let error = failure(
            "upstream_request",
            "http_error",
            &format!("Antigravity upstream HTTP {}: {message}", status.as_u16()),
            json!([{"status_code":status.as_u16(),"status_text":status.canonical_reason(),"upstream_url":state.antigravity_upstream,"upstream_model":shaped.get("model"),"requested_model":payload.get("model"),"reasoning_effort":payload.pointer("/reasoning/effort"),"content_type":content_type,"retry_after":retry,"request_id":request_id,"upstream_body":body,"upstream_response":parsed,"body_truncated":truncated}]),
        );
        return full(json!({"error":error}), status);
    }
    if !content_type
        .as_deref()
        .is_some_and(|s| s.to_ascii_lowercase().contains("text/event-stream"))
    {
        return reply(
            StatusCode::BAD_GATEWAY,
            "upstream_request",
            "protocol_error",
            "Antigravity did not return text/event-stream",
            json!([{"content_type":content_type}]),
        );
    }
    let stream = async_stream::stream! {
        let _guard=guard;let mut translator=Translator::new();let mut source=response.bytes_stream();let mut buf=Vec::new();let mut failed_error=None;
        'read:while let Some(piece)=source.next().await{
            match piece{Ok(chunk)=>buf.extend_from_slice(&chunk),Err(_)=>{failed_error=Some(failure("upstream_stream","network_error","Antigravity upstream stream failed",json!([])));break;}}
            while let Some((end,delimiter))=frame_end(&buf){
                if end>8*1024*1024{failed_error=Some(failure("upstream_stream","protocol_error","Antigravity SSE frame exceeds size limit",json!([])));break 'read;}
                let events=process_frame(&buf[..end],&mut translator);buf.drain(..end+delimiter);
                match events{Ok(events)=>{for event in events{yield Ok::<_,Infallible>(sse(event));}},Err(e)=>{failed_error=Some(e);break 'read;}}
            }
            if buf.len()>8*1024*1024{failed_error=Some(failure("upstream_stream","protocol_error","Antigravity SSE frame exceeds size limit",json!([])));break;}
        }
        if failed_error.is_none()&&!buf.is_empty(){match process_frame(&buf,&mut translator){Ok(events)=>{for event in events{yield Ok(sse(event));}},Err(e)=>failed_error=Some(e)}}
        if let Some(e)=failed_error{yield Ok(failed(e));}else{match translator.finish(){Ok(events)=>{for event in events{yield Ok(sse(event));}},Err(e)=>yield Ok(failed(e))}}
    };
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "text/event-stream; charset=utf-8")
        .header("cache-control", "no-store")
        .header("x-content-type-options", "nosniff")
        .body(StreamBody::new(stream).boxed_unsync())
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn thought_signature_usage_and_text_remain_canonical() {
        let mut t = Translator::new();
        let e=t.chunk(&json!({"response":{"candidates":[{"content":{"parts":[{"text":"hidden","thought":true},{"text":"hello"},{"functionCall":{"id":"x","name":"run","args":{"a":1}},"thoughtSignature":"opaque"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":9,"thoughtsTokenCount":3,"candidatesTokenCount":2,"cachedContentTokenCount":4,"totalTokenCount":14}}})).unwrap();
        assert_eq!(e[1]["delta"], "hello");
        let end = t.finish().unwrap();
        let r = &end.last().unwrap()["response"];
        assert_eq!(r["output"][1]["thought_signature"], "opaque");
        assert_eq!(r["usage"]["output_tokens"], 5);
        assert_eq!(r["usage"]["input_tokens_details"]["cached_tokens"], 4);
    }
    #[test]
    fn no_empty_success_or_malformed_sse() {
        assert!(Translator::new().finish().is_err());
        let mut t = Translator::new();
        assert!(process_frame(b"data: {", &mut t).is_err());
        assert_eq!(frame_end(b"data: {}\r\n\r\n"), Some((8, 4)));
    }
}
