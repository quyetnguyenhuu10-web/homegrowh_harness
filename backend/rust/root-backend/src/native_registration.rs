//! Per-Send Chat-prepared model validation and Native registration projection.
//! Never read settings.toml or resolve credentials independently of Chat.
use crate::{
    assets::ImageAttachment, catalog::Conversation, native_session::SessionCommand,
    static_config::RootConfig, HHError, JsonValue,
};
use serde_json::{json, Value};
use std::{fs, path::Path};
use url::Url;

fn invalid(message: &str) -> HHError {
    HHError::root("build_session_config", "validation_error", message)
}

/// The current input is owned by this Send, independent of persisted history.
/// Chat has already attached its MCP references to the request text. Only
/// content-addressed image references cross registration; Native Session
/// materializes them using the trusted conversation directory at request time.
pub fn session_current_from_input(
    send_id: &str,
    text: &str,
    model_id: &str,
    provider: &str,
    images: &[ImageAttachment],
) -> Result<Value, HHError> {
    let fault = |message: &str, key: &str, value: &str| {
        let mut error = HHError::new(
            "chat_workspace",
            "session_current_from_input",
            "validation_error",
            message,
        );
        error
            .data
            .push(JsonValue::Object(std::collections::BTreeMap::from([(
                key.to_owned(),
                JsonValue::String(value.to_owned()),
            )])));
        error
    };
    if model_id.is_empty() || provider.is_empty() {
        return Err(fault(
            "Current Session input requires text, model identity and provider",
            "input_id",
            send_id,
        ));
    }
    let content = if images.is_empty() {
        json!(text)
    } else {
        let mut parts = Vec::with_capacity(images.len() + 1);
        if !text.is_empty() {
            parts.push(json!({"type":"input_text","text":text}));
        }
        for image in images {
            let url = image
                .asset_url()
                .map_err(|_| fault("Invalid current Session image attachment", "id", &image.id))?;
            parts.push(json!({"type":"input_image","image_url":url}));
        }
        json!(parts)
    };
    Ok(json!({
        "provider":provider,
        "model_id":model_id,
        "messages":[{"role":"user","content":content}]
    }))
}

pub struct ModelProfile {
    pub vendor: String,
    pub endpoint: String,
}

pub struct ProtocolRegistry(Value);

impl ProtocolRegistry {
    pub fn load(path: &Path) -> Result<Self, HHError> {
        let data = fs::read(path).map_err(|_| invalid("Cannot read protocol registry"))?;
        let value: Value =
            serde_json::from_slice(&data).map_err(|_| invalid("Invalid protocol registry JSON"))?;
        if !value["protocols"].is_object() {
            return Err(invalid("Invalid protocol registry"));
        }
        Ok(Self(value))
    }

    pub fn profile(&self, id: &str) -> Result<ModelProfile, HHError> {
        let p = &self.0["protocols"][id];
        Ok(ModelProfile {
            vendor: p["transport_provider"]
                .as_str()
                .ok_or_else(|| invalid("Unknown or invalid protocol ID"))?
                .to_owned(),
            endpoint: p["request"]["endpoint"]
                .as_str()
                .ok_or_else(|| invalid("Unknown or invalid protocol ID"))?
                .to_owned(),
        })
    }
}

// Deliberately no Debug implementation: contains a credential signature.
pub struct PreparedModel {
    config: Value,
    pub profile: ModelProfile,
}

fn only(value: &Value, keys: &[&str]) -> bool {
    value
        .as_object()
        .is_some_and(|m| m.keys().all(|k| keys.contains(&k.as_str())))
}

fn endpoint(value: &Value) -> Result<Url, HHError> {
    let url = Url::parse(
        value
            .as_str()
            .ok_or_else(|| invalid("Invalid model endpoint"))?,
    )
    .map_err(|_| invalid("Invalid model endpoint"))?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid("Invalid model endpoint transport URL"));
    }
    Ok(url)
}

impl PreparedModel {
    pub fn from_chat(
        value: &Value,
        registry: &ProtocolRegistry,
        root: &RootConfig,
    ) -> Result<Self, HHError> {
        let mut config = value["staticConfig"].clone();
        let groups = [
            "model",
            "protocol",
            "conversation",
            "tools",
            "context",
            "runtime",
        ];
        if !only(&config, &groups)
            || groups.iter().any(|k| !config[*k].is_object())
            || !only(&config["protocol"], &["include_thinking_in_history"])
            || !only(&config["runtime"], &["session_timeout_ms"])
        {
            return Err(invalid("Invalid prepared model configuration"));
        }
        if config["model"]["id"].as_str().is_none_or(str::is_empty)
            || config["model"]["credential_signature"]
                .as_str()
                .is_none_or(str::is_empty)
        {
            return Err(invalid(
                "Missing Chat-prepared model ID or credential signature",
            ));
        }
        endpoint(&config["model"]["url"])?;
        let profile = registry.profile(
            config["model"]["protocol_id"]
                .as_str()
                .ok_or_else(|| invalid("Missing protocol ID"))?,
        )?;
        if value["provider"].as_str() != Some(&profile.vendor)
            || value["profile"] != json!({"vendor":profile.vendor,"endpoint":profile.endpoint})
        {
            return Err(invalid(
                "Model profile does not match the Root protocol registry",
            ));
        }
        let conversation = config["conversation"].as_object().unwrap();
        if !conversation.get("context_prompt").is_some_and(Value::is_string) {
            return Err(invalid("model.staticConfig.conversation.context_prompt must be a string"));
        }
        if conversation.contains_key("history")
            || conversation.contains_key("current")
            || !config["conversation"]["compaction_prompt"].is_string()
            || !config["runtime"]["session_timeout_ms"]
                .as_i64()
                .is_some_and(|v| v == -1 || (v > 0 && v <= 9_007_199_254_740_991))
        {
            return Err(invalid("Invalid static conversation or Session timeout"));
        }
        config["protocol"]["registry_path"] = path_value(&root.protocol_path)?;
        config["runtime"]["runtime_path"] = path_value(&root.runtime_path)?;
        // Preserve the admitted Chat-owned context_prompt literally.
        Ok(Self { config, profile })
    }

    pub fn model_id(&self) -> &str {
        self.config["model"]["id"]
            .as_str()
            .expect("validated model ID")
    }
    pub fn provider(&self) -> &str {
        &self.profile.vendor
    }

    pub fn current_from_input(
        &self,
        send_id: &str,
        text: &str,
        images: &[ImageAttachment],
    ) -> Result<Value, HHError> {
        session_current_from_input(send_id, text, self.model_id(), self.provider(), images)
    }

    /// Cold Send bootstrap uses only Catalog-owned committed canonical history.
    /// The caller must recover pending journals and fence competing Sends
    /// before invoking this; current input is still supplied by Chat.
    pub fn build_registration_from_store(
        &self,
        owner: &Conversation,
        current: &Value,
        executor: &str,
        previous: Option<&PreviousContext>,
    ) -> Result<Value, HHError> {
        let store = crate::event_store::ConversationEventStore::open(owner)?;
        let history = store.read_normalized_history_all()?;
        self.build_registration(RegistrationInputs {
            owner,
            history: &history,
            current,
            executor,
            previous,
        })
    }

    pub fn build_registration(&self, inputs: RegistrationInputs<'_>) -> Result<Value, HHError> {
        let RegistrationInputs {
            owner,
            history,
            current,
            executor,
            previous,
        } = inputs;
        if current["model_id"].as_str() != Some(self.model_id())
            || !current["messages"]
                .as_array()
                .is_some_and(|m| m.len() == 1 && m[0]["role"] == "user")
        {
            return Err(invalid(
                "Current user message does not match selected model",
            ));
        }
        if !executor.starts_with(r"\\.\pipe\hh-session-tool-")
            || executor.len() <= r"\\.\pipe\hh-session-tool-".len()
            || executor.contains('\0')
        {
            return Err(invalid("Invalid Root-local tool execution route"));
        }
        let mut config = self.config.clone();
        config["model"]
            .as_object_mut()
            .unwrap()
            .remove("provider_tools");
        let mut url = endpoint(&config["model"]["url"])?;
        if self.model_id().starts_with("codex/")
            && url.scheme() == "http"
            && url.host_str() == Some("127.0.0.1")
            && url.port() == Some(20128)
            && url.path() == "/v1/responses"
            && url.query().is_none()
        {
            url.query_pairs_mut()
                .append_pair("hh_conversation_id", &owner.id);
            config["model"]["url"] = json!(url.as_str());
        }
        let include_thinking = config["protocol"]["include_thinking_in_history"]
            .as_bool()
            .unwrap_or(true);
        let image_enabled = config["model"]["multimodal"]
            .as_array()
            .is_some_and(|a| a.iter().any(|v| v == "image"));
        let mut current = current.clone();
        let mut history = project_thinking(history, include_thinking);
        let mut messages =
            project_thinking(current["messages"].as_array().unwrap(), include_thinking);
        if !image_enabled {
            project_images(&mut history, &mut messages);
        }
        current["messages"] = json!(messages);
        let conv = config["conversation"].as_object_mut().unwrap();
        // These coordinates belong to the Catalog, not the caller's static model.
        conv.insert("history".into(), json!(history));
        conv.insert("current".into(), current);
        conv.insert("terminal_owner_id".into(), json!(owner.id));
        conv.insert("conversation_id".into(), json!(owner.id));
        conv.insert("conversation_db_path".into(), path_value(&owner.directory)?);
        let context = config["context"].as_object_mut().unwrap();
        for key in [
            "previous_request_context_usage",
            "previous_history_message_count",
            "previous_history_fingerprint",
        ] {
            context.remove(key);
        }
        if let Some(p) = previous.filter(|p| p.reusable(&config)) {
            config["context"]["previous_request_context_usage"] = json!(p.used);
            config["context"]["previous_history_message_count"] = json!(p.history_count);
            config["context"]["previous_history_fingerprint"] = json!(p.fingerprint);
        }
        config["runtime"]["tool_executor"] =
            json!({"endpoint":executor,"address":"tool.execution"});
        // Reuse real wire validator. Never include original values in public
        // validation errors, as grouped config contains credentials and history.
        let wire = SessionCommand::RegisterSession {
            command_id: 1,
            config,
        }
        .to_wire_value()
        .map_err(|_| invalid("Prepared configuration failed Native registration validation"))?;
        Ok(wire[2].clone())
    }
}

fn path_value(path: &Path) -> Result<Value, HHError> {
    if !path.is_absolute() {
        return Err(invalid("Expected trusted absolute path"));
    }
    Ok(json!(path
        .to_str()
        .ok_or_else(|| invalid("Invalid configuration path"))?))
}

pub struct RegistrationInputs<'a> {
    pub owner: &'a Conversation,
    pub history: &'a [Value],
    pub current: &'a Value,
    pub executor: &'a str,
    pub previous: Option<&'a PreviousContext>,
}

pub struct PreviousContext {
    pub used: u64,
    pub history_count: usize,
    pub fingerprint: String,
    pub config: Value,
}

impl PreviousContext {
    fn reusable(&self, next: &Value) -> bool {
        let old = &self.config;
        self.used <= 9_007_199_254_740_991
            && self.fingerprint.len() == 64
            && self
                .fingerprint
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            && ["model", "protocol", "tools"]
                .iter()
                .all(|k| old[*k] == next[*k])
            && old["conversation"]["context_prompt"] == next["conversation"]["context_prompt"]
            && ["limit_tokens", "compact_threshold_tokens"]
                .iter()
                .all(|k| {
                    crate::native_session::uint64_value(&old["context"][*k])
                        == crate::native_session::uint64_value(&next["context"][*k])
                })
            && next["conversation"]["history"].as_array().is_some_and(|h| {
                self.history_count < h.len()
                    && h[self.history_count..]
                        .iter()
                        .all(|m| m["role"] == "assistant")
            })
    }
}

fn present(v: &Value) -> bool {
    !v.is_null() && v != ""
}

fn project_thinking(messages: &[Value], include: bool) -> Vec<Value> {
    messages
        .iter()
        .filter_map(|m| {
            let mut row = m.clone();
            if include || row["role"] != "assistant" {
                return Some(row);
            }
            if row["response_item"]["type"] == "reasoning" {
                return None;
            }
            let obj = row.as_object_mut()?;
            let mut had = false;
            for key in ["reasoning", "reasoning_content", "reasoning_details"] {
                had |= obj.remove(key).is_some();
            }
            if !had {
                return Some(row);
            }
            let calls = obj
                .get("tool_calls")
                .is_some_and(|v| v.as_array().map_or(!v.is_null(), |a| !a.is_empty()));
            let other = obj.iter().any(|(k, v)| {
                !["role", "content", "tool_calls"].contains(&k.as_str()) && !v.is_null()
            });
            if obj.get("content").is_some_and(present) || calls || other {
                Some(row)
            } else {
                None
            }
        })
        .collect()
}

fn image_tool(v: &Value) -> bool {
    matches!(v.as_str(), Some("view_image" | "ComputerScreenshotWindow"))
}
fn image_part(v: &Value) -> bool {
    match v {
        Value::Array(a) => a.iter().any(image_part),
        Value::Object(m) => {
            matches!(v["type"].as_str(), Some("input_image" | "image_url"))
                || v["kind"] == "image_asset"
                || m.values().any(image_part)
        }
        _ => false,
    }
}
fn image_result(v: &Value) -> bool {
    if let Some(s) = v.as_str() {
        return s.starts_with("data:image/")
            || serde_json::from_str::<Value>(s)
                .is_ok_and(|p| image_part(&p) || image_tool(&p["tool"]));
    }
    image_part(v)
}
fn project_images(history: &mut Vec<Value>, current: &mut Vec<Value>) {
    let mut removed = std::collections::HashSet::new();
    for m in history.iter().chain(current.iter()) {
        if m["role"] == "assistant" {
            if let Some(calls) = m["tool_calls"].as_array() {
                for c in calls {
                    if image_tool(&c["function"]["name"]) {
                        if let Some(id) = c["id"].as_str() {
                            removed.insert(id.to_owned());
                        }
                    }
                }
            }
        } else if m["role"] == "tool" && image_result(&m["content"]) {
            if let Some(id) = m["tool_call_id"].as_str() {
                removed.insert(id.to_owned());
            }
        }
    }
    for messages in [history, current] {
        messages.retain_mut(|m| {
            if m["role"] == "tool" {
                return !image_result(&m["content"])
                    && !m["tool_call_id"]
                        .as_str()
                        .is_some_and(|id| removed.contains(id));
            }
            if m["role"] != "assistant" {
                return true;
            }
            if m["response_item"]["type"] == "image_generation_call" {
                return false;
            }
            if let Some(a) = m["content"].as_array() {
                let filtered: Vec<_> = a.iter().filter(|v| !image_part(v)).cloned().collect();
                if filtered.len() != a.len() {
                    if filtered.is_empty() {
                        if !m["tool_calls"].is_array() {
                            return false;
                        }
                        m.as_object_mut().unwrap().remove("content");
                    } else {
                        m["content"] = json!(filtered);
                    }
                }
            }
            if let Some(calls) = m["tool_calls"].as_array() {
                let filtered: Vec<_> = calls
                    .iter()
                    .filter(|c| {
                        !image_tool(&c["function"]["name"])
                            && !c["id"].as_str().is_some_and(|id| removed.contains(id))
                    })
                    .cloned()
                    .collect();
                if filtered.len() != calls.len() {
                    if filtered.is_empty() {
                        m.as_object_mut().unwrap().remove("tool_calls");
                        return [
                            "content",
                            "reasoning",
                            "reasoning_content",
                            "reasoning_details",
                        ]
                        .iter()
                        .any(|k| present(&m[*k]));
                    }
                    m["tool_calls"] = json!(filtered);
                }
            }
            true
        });
    }
}

#[cfg(test)]
mod current_input_tests {
    use super::*;

    #[test]
    fn guide_is_required_literal_and_invalidates_context_reuse() {
        let base = Path::new(env!("CARGO_MANIFEST_DIR"));
        let root = RootConfig {
            root: base.into(),
            runtime_path: base.join("configs/runtimev2.toml"),
            backend_config_path: base.join("configs/backend.toml"),
            database_root: base.join("unused"),
            catalog_db_path: base.join("unused/catalog.sqlite"),
            protocol_path: base.join("configs/model_protocol.json"),
            native_executable: base.join("unused.exe"),
        };
        let registry = ProtocolRegistry::load(&root.protocol_path).unwrap();
        let mut input = json!({"provider":"openai","profile":{"vendor":"openai","endpoint":"chat_completions"},
            "staticConfig":{
                "model":{"id":"fixture","credential_signature":"test","url":"http://localhost/v1/chat/completions","protocol_id":"mock_chat"},
                "protocol":{}, "conversation":{"compaction_prompt":"summary"},
                "tools":{}, "context":{"limit_tokens":8192,"compact_threshold_tokens":4096},
                "runtime":{"session_timeout_ms":1000}
            }});
        assert!(PreparedModel::from_chat(&input, &registry, &root).is_err());
        for invalid in [json!(null), json!(false), json!(123), json!([]), json!({})] {
            input["staticConfig"]["conversation"]["context_prompt"] = invalid;
            let result = PreparedModel::from_chat(&input, &registry, &root);
            assert!(result.is_err_and(|e| e.r#type == "validation_error" && e.message.contains("context_prompt")));
        }
        for guide in ["", "  Tiếng Việt\n\r\n  ", "C:/literal/guide.md", "https://example.invalid/guide"] {
            input["staticConfig"]["conversation"]["context_prompt"] = json!(guide);
            let model = PreparedModel::from_chat(&input, &registry, &root).unwrap();
            assert_eq!(model.config["conversation"]["context_prompt"], guide);
        }
        let mut original = PreparedModel::from_chat(&input, &registry, &root).unwrap().config;
        original["conversation"]["history"] = json!([{"role":"assistant","content":"prior"}]);
        let previous = PreviousContext { used: 10, history_count: 0, fingerprint: "a".repeat(64), config: original.clone() };
        assert!(previous.reusable(&original));
        original["conversation"]["context_prompt"] = json!("changed");
        assert!(!previous.reusable(&original));
    }

    #[test]
    fn current_request_preserves_text_and_asset_references() {
        assert_eq!(
            session_current_from_input("input-3", "Continue", "model-A", "openai", &[]).unwrap(),
            json!({"provider":"openai","model_id":"model-A","messages":[{"role":"user","content":"Continue"}]})
        );
        let image = ImageAttachment {
            id: "a".repeat(64),
            mime: "image/jpeg".into(),
            size: 200,
        };
        let url = format!("hhasset:{}.jpg", image.id);
        let result = session_current_from_input(
            "input-3",
            "Continue",
            "model-A",
            "openai",
            std::slice::from_ref(&image),
        )
        .unwrap();
        assert_eq!(
            result["messages"][0]["content"],
            json!([
                {"type":"input_text","text":"Continue"},
                {"type":"input_image","image_url":url}
            ])
        );
        let only_image = session_current_from_input(
            "input-3",
            "",
            "model-A",
            "openai",
            std::slice::from_ref(&image),
        )
        .unwrap();
        assert_eq!(
            only_image["messages"][0]["content"],
            json!([
                {"type":"input_image","image_url":url}
            ])
        );
        let invalid = ImageAttachment {
            id: "bad".into(),
            ..image
        };
        assert!(
            session_current_from_input("input-3", "", "model-A", "openai", &[invalid]).is_err()
        );
    }
}
