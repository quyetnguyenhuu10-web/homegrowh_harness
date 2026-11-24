//! Chat-local Send model preparation. All physical config paths stay local;
//! the external Root receives only the source-defined portable model envelope.
use super::{
    local_config::ChatLocalConfig,
    model_catalog::ModelCatalog,
    presentation::{ProviderProfile, SendIdentity},
    repository_store::RepositoryLink,
    terminal_log_directory::resolve_chat_terminal_directory,
};
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireObject, WireText, WireValue as W},
    mcp_attachment_text::attach_mcp_references,
    session_static_config::{StaticConfigInput, map_static_config_with_registry},
};
use std::path::PathBuf;
type R<T> = Result<T, WireHhError>;
// The complete Chat-owned Guide is included in the Send snapshot. Root
// receives content only, never a filesystem locator.
const GUIDE_TOOL: &str = include_str!("../../assets/GUIDE_TOOL.md");
fn fault(message: &str) -> WireHhError {
    HhError::new(
        "chat_workspace",
        "executor.send",
        "validation_error",
        message,
    )
    .into()
}
fn st(v: &str) -> W {
    W::String(v.into())
}
fn tx(v: &WireText) -> W {
    W::String(v.clone())
}
fn obj<const N: usize>(a: [(&str, W); N]) -> W {
    W::Object(a.into_iter().map(|(k, v)| (k.into(), v)).collect())
}
fn str_field<'a>(v: &'a W, k: &str) -> Option<&'a str> {
    v.get(k).and_then(W::as_str)
}
fn text_field<'a>(v: &'a W, k: &str) -> Option<&'a WireText> {
    v.get(k).and_then(W::as_text)
}
fn put(v: &mut W, k: &str, value: W) {
    if let W::Object(o) = v {
        o.insert(k.into(), value);
    }
}
fn remove(v: &mut W, k: &str) {
    if let W::Object(o) = v {
        o.shift_remove(&WireText::from(k));
    }
}
fn field_mut<'a>(v: &'a mut W, k: &str) -> R<&'a mut W> {
    if let W::Object(o) = v
        && let Some(v) = o.get_mut(&WireText::from(k))
    {
        return Ok(v);
    }
    Err(fault("Session runtime returned an invalid static config"))
}
#[derive(Clone, Debug)]
pub struct PreparedSend {
    pub identity: SendIdentity,
    pub selection: W,
    pub profile: ProviderProfile,
    pub terminal_directory: PathBuf,
    pub root_payload: W,
}
#[derive(Clone, Debug)]
pub struct ModelPreparation {
    selection: W,
    provider: String,
    extension: Option<W>,
}
pub fn request_identity(request: &W) -> R<SendIdentity> {
    if str_field(request, "method") != Some("send") {
        return Err(fault("Expected an original Desktop Send request"));
    }
    let input = request
        .get("input")
        .filter(|v| v.as_object().is_some())
        .ok_or_else(|| fault("Expected an original Desktop Send request"))?;
    let conversation = text_field(input, "conversationId")
        .cloned()
        .ok_or_else(|| fault("Invalid conversationId"))?;
    let send = text_field(input, "id")
        .cloned()
        .ok_or_else(|| fault("Invalid Send identity"))?;
    SendIdentity::new(conversation, send)
}
/// Capture catalog definition and selection under the model owner lock, then
/// release that lock before blocking local config I/O.
pub fn capture_model(
    catalog: &ModelCatalog,
    link: &RepositoryLink,
    request: &W,
) -> R<ModelPreparation> {
    let id = request_identity(request)?;
    if id.conversation_id.as_str() != Some(link.conversation_id.as_str()) {
        return Err(fault("Send has no Chat Workspace repository link"));
    }
    let input = request.get("input").unwrap();
    let items = input.get("items").unwrap_or(&W::Null);
    let mut selection = WireObject::new();
    if let Some(model) = items.get("model_id") {
        selection.insert("model_id".into(), model.clone());
    }
    if let Some(reasoning) = items
        .get("reasoning_effort")
        .filter(|v| v.as_text().is_some())
    {
        selection.insert("reasoning_effort".into(), reasoning.clone());
    }
    let vendor = link
        .chat_vendor_extension_id
        .as_ref()
        .map(|v| WireText::from(v.as_str()));
    let selection = catalog.validate_model(vendor.as_ref(), &W::Object(selection))?;
    let model_id =
        str_field(&selection, "model_id").ok_or_else(|| fault("Invalid selected model"))?;
    let models = catalog.models_for(vendor.as_ref());
    let mut matching = models
        .iter()
        .filter(|v| str_field(v, "model_id") == Some(model_id));
    let model = matching
        .next()
        .ok_or_else(|| fault("Chat model catalog has no unique selected provider"))?;
    let provider = str_field(model, "provider")
        .filter(|_| matching.next().is_none())
        .ok_or_else(|| fault("Chat model catalog has no unique selected provider"))?
        .to_owned();
    let extension = catalog.owned_get(model_id);
    if catalog.owns(model_id) && extension.is_none() {
        return Err(fault("Selected extension model is no longer registered"));
    }
    Ok(ModelPreparation {
        selection,
        provider,
        extension,
    })
}
fn portable_model(
    mut static_config: W,
    selection: &W,
    provider: &str,
    protocols: &W,
) -> R<(W, ProviderProfile)> {
    let model = static_config
        .get("model")
        .ok_or_else(|| fault("Session runtime returned an invalid static config"))?;
    let selected = str_field(selection, "model_id");
    if selected.is_none()
        || str_field(model, "id") != selected
        || ["protocol", "tools", "conversation", "context", "runtime"]
            .iter()
            .any(|k| static_config.get(k).and_then(W::as_object).is_none())
    {
        return Err(fault("Session runtime returned an invalid static config"));
    }
    let protocol_id = str_field(model, "protocol_id")
        .ok_or_else(|| fault("Session runtime returned an invalid static config"))?;
    let protocol = protocols
        .get("protocols")
        .and_then(|p| p.get(protocol_id))
        .ok_or_else(|| fault("Selected model has no matching protocol profile"))?;
    let vendor = str_field(protocol, "transport_provider")
        .filter(|v| *v == provider)
        .ok_or_else(|| fault("Selected model has no matching protocol profile"))?;
    let endpoint = protocol
        .get("request")
        .and_then(|r| str_field(r, "endpoint"))
        .ok_or_else(|| fault("Selected model has no matching protocol profile"))?;
    let profile = ProviderProfile {
        vendor: vendor.into(),
        endpoint: endpoint.into(),
    };
    remove(field_mut(&mut static_config, "protocol")?, "registry_path");
    remove(field_mut(&mut static_config, "runtime")?, "runtime_path");
    // Preserve the canonical default's historical preparation (Root previously
    // trimmed its embedded asset). Root now receives the exact prepared string.
    put(field_mut(&mut static_config, "conversation")?, "context_prompt", st(GUIDE_TOOL.trim()));
    let model = field_mut(&mut static_config, "model")?;
    remove(model, "reasoning_effort");
    if let Some(effort) = selection.get("reasoning_effort") {
        put(model, "reasoning_effort", effort.clone());
    }
    let prepared = obj([
        ("staticConfig", static_config),
        ("provider", st(provider)),
        (
            "profile",
            obj([
                ("vendor", tx(&profile.vendor)),
                ("endpoint", tx(&profile.endpoint)),
            ]),
        ),
    ]);
    Ok((prepared, profile))
}
/// Performs actual filesystem config mapping. Caller executes this on the
/// blocking owner, then prepares Native executor before sending the Root request.
pub fn prepare_model(
    config: &ChatLocalConfig,
    link: &RepositoryLink,
    request: &W,
    mut captured: ModelPreparation,
) -> R<PreparedSend> {
    let identity = request_identity(request)?;
    let id = identity
        .conversation_id
        .as_str()
        .ok_or_else(|| fault("Invalid conversationId"))?;
    let terminal_directory = resolve_chat_terminal_directory(&config.workspace_root, id, link)?;
    let model_id = str_field(&captured.selection, "model_id")
        .ok_or_else(|| fault("Invalid selected model"))?;
    if let Some(ext) = &mut captured.extension {
        put(
            ext,
            "compaction_prompt_path",
            st(&config.app_root.join("COMPACTION.md").to_string_lossy()),
        );
    }
    let ext = captured
        .extension
        .as_ref()
        .map(|v| serde_json::from_str::<serde_json::Value>(&v.to_json()))
        .transpose()
        .map_err(|e| {
            WireHhError::from(HhError::from_std_error(
                "chat_workspace",
                "executor.send",
                &e,
            ))
        })?;
    let runtime = config
        .runtime_path
        .to_str()
        .ok_or_else(|| fault("Invalid local runtime path"))?;
    let workspace = link
        .repository_path
        .to_str()
        .ok_or_else(|| fault("Invalid local repository path"))?;
    let mapped = map_static_config_with_registry(
        StaticConfigInput {
            workspace_path: workspace,
            runtime_config_path: runtime,
            model_id,
            model_override: ext.as_ref(),
        },
        &config.protocol_path,
    )
    .map_err(WireHhError::from)?;
    let (model, profile) = portable_model(
        mapped.into(),
        &captured.selection,
        &captured.provider,
        &config.protocols,
    )?;
    let input = request.get("input").unwrap();
    let text = text_field(input, "text").ok_or_else(|| fault("Expected original Send text"))?;
    let mentions = match input.get("mcpMentions") {
        None => vec![],
        Some(v) => v
            .as_array()
            .ok_or_else(|| fault("Invalid MCP mentions"))?
            .iter()
            .map(|m| {
                Ok((
                    text_field(m, "name")
                        .cloned()
                        .ok_or_else(|| fault("Invalid MCP mention name"))?,
                    text_field(m, "serverId")
                        .cloned()
                        .ok_or_else(|| fault("Invalid MCP mention server ID"))?,
                ))
            })
            .collect::<R<Vec<_>>>()?,
    };
    let mut wire = obj([
        ("conversationId", tx(&identity.conversation_id)),
        ("sendId", tx(&identity.send_id)),
        ("text", tx(&attach_mcp_references(text, &mentions))),
    ]);
    if let Some(images) = input.get("images") {
        put(&mut wire, "images", images.clone());
    }
    let root_payload = obj([("request", wire), ("model", model)]);
    Ok(PreparedSend {
        identity,
        selection: captured.selection,
        profile,
        terminal_directory,
        root_payload,
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    fn w(v: &str) -> W {
        W::parse_js(v).unwrap()
    }
    #[test]
    fn portable_config_strips_only_source_paths_and_sets_selected_effort() {
        let mapped = w(
            r#"{"model":{"id":"m","protocol_id":"p","reasoning_effort":"low"},"protocol":{"registry_path":"local","include_thinking_in_history":true},"runtime":{"runtime_path":"local","session_timeout_ms":1},"tools":{},"conversation":{},"context":{}}"#,
        );
        let protocols = w(
            r#"{"protocols":{"p":{"transport_provider":"openai","request":{"endpoint":"responses"}}}}"#,
        );
        let selection = w(r#"{"model_id":"m","reasoning_effort":"high"}"#);
        let (portable, profile) = portable_model(mapped, &selection, "openai", &protocols).unwrap();
        let s = portable.get("staticConfig").unwrap();
        assert!(s.get("runtime").unwrap().get("runtime_path").is_none());
        assert!(s.get("protocol").unwrap().get("registry_path").is_none());
        assert_eq!(
            str_field(s.get("conversation").unwrap(), "context_prompt"),
            Some(GUIDE_TOOL.trim())
        );
        assert!(!GUIDE_TOOL.is_empty());
        assert_eq!(
            str_field(s.get("model").unwrap(), "reasoning_effort"),
            Some("high")
        );
        assert_eq!(profile.endpoint, "responses");
    }
}
