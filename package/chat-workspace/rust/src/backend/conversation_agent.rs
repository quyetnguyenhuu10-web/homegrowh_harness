//! K009 canonical Conversation Tool dispatch. The live Chat owner supplied by
//! ExecutorHooks alone resolves source authorization, repository equivalence,
//! target admission, permissions, model selection and actual delivery receipts.
//! No local registry, retry, polling, or synthetic success.
use super::{
    presentation::SendIdentity,
    session_tool_executor::{ExecutorHooks, ToolRoute},
};
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::WireValue as W,
};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use tokio_util::sync::CancellationToken;
type R<T> = Result<T, WireHhError>;
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AgentRequest {
    List,
    Send {
        id: String,
        target: String,
        text: String,
    },
}
impl AgentRequest {
    pub fn unavailable(&self) -> WireHhError {
        let (op, message) = match self {
            Self::List => ("ListConversations", "Conversation listing is unavailable"),
            Self::Send { .. } => ("SendMessage", "Conversation messaging is unavailable"),
        };
        fault(op, "dependency_error", message)
    }
}
fn fault(op: &str, kind: &str, message: &str) -> WireHhError {
    HhError::new("chat_workspace", op, kind, message).into()
}
fn invalid(op: &str, message: &str) -> WireHhError {
    fault(op, "validation_error", message)
}
fn st(s: &str) -> W {
    W::String(s.into())
}
fn obj<const N: usize>(fields: [(&str, W); N]) -> W {
    W::Object(fields.into_iter().map(|(k, v)| (k.into(), v)).collect())
}
fn error_value(e: &WireHhError) -> W {
    obj([
        ("source", W::String(e.source.clone())),
        ("operation", W::String(e.operation.clone())),
        ("type", W::String(e.kind.clone())),
        ("message", W::String(e.message.clone())),
        ("data", W::Array(e.data.clone())),
        (
            "causes",
            W::Array(e.causes.iter().map(error_value).collect()),
        ),
    ])
}
fn failure(e: &WireHhError) -> W {
    obj([
        ("status", st("error")),
        ("value", W::Null),
        ("error", error_value(e)),
    ])
}
fn check_cancel(cancel: &CancellationToken) -> R<()> {
    if cancel.is_cancelled() {
        Err(fault(
            "tool_executor",
            "state_error",
            "Send closed during conversation tool",
        ))
    } else {
        Ok(())
    }
}
fn blank(text: &str) -> bool {
    // ECMAScript String.trim whitespace, not Rust's Unicode whitespace.
    text.trim_matches(|c|matches!(c,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}')).is_empty()
}
/// Identity is entirely derived from the already correlated packet owner,
/// including Native's canonical Execute child ID. The request ID and model
/// text are deliberately not included. The empty slot is part of K009.
pub fn input_id(identity: &SendIdentity, route: &ToolRoute, target: &str) -> String {
    let tuple = W::Array(vec![
        W::String(identity.conversation_id.clone()),
        W::String(identity.send_id.clone()),
        st(&route.turn_id),
        st(&route.tool_index),
        st(&route.tool_call_id),
        st(""),
        st(target),
    ]);
    format!("tool-send-{:x}", Sha256::digest(tuple.to_json().as_bytes()))
}
enum Command<'a> {
    List,
    Send {
        many: bool,
        targets: Vec<&'a str>,
        text: &'a str,
    },
}
fn validate<'a>(name: &str, args: Option<&'a W>) -> R<Command<'a>> {
    let args = args
        .filter(|a| a.as_object().is_some())
        .ok_or_else(|| invalid(name, &format!("{name} requires JSON object arguments")))?;
    let fields = args.as_object().unwrap();
    match name {
        "ListConversations" => {
            if !fields.is_empty() {
                return Err(invalid(name, "ListConversations accepts no arguments"));
            }
            Ok(Command::List)
        }
        "SendMessage" => {
            // Source tests the typed alternatives, not JS truthiness. An
            // invalid value in the unused alternative is not itself a target.
            let single = args.get("conversationId").and_then(W::as_text);
            let batch = args.get("conversationIds").and_then(W::as_array);
            let text = args.get("text").and_then(W::as_str);
            let text = text.filter(|s| !blank(s) && !s.contains('\0') && s.len() <= 65536);
            if single.is_some() == batch.is_some()
                || fields.keys().any(|k| {
                    !matches!(
                        k.as_str(),
                        Some("conversationId" | "conversationIds" | "text")
                    )
                })
                || text.is_none()
            {
                return Err(invalid(
                    name,
                    "SendMessage requires text and exactly one of conversationId or conversationIds",
                ));
            }
            let invalid_targets = || {
                invalid(
                    name,
                    "SendMessage accepts 1..64 unique nonempty conversation IDs",
                )
            };
            let many = batch.is_some();
            let targets = if let Some(batch) = batch {
                if !(1..=64).contains(&batch.len()) {
                    return Err(invalid_targets());
                }
                batch
                    .iter()
                    .map(|v| v.as_str().ok_or_else(invalid_targets))
                    .collect::<R<Vec<_>>>()?
            } else {
                vec![
                    single
                        .and_then(|v| v.as_str())
                        .ok_or_else(invalid_targets)?,
                ]
            };
            let mut seen = HashSet::new();
            if targets.iter().any(|t| {
                t.is_empty()
                    || t.contains('\0')
                    || t.encode_utf16().count() > 160
                    || !seen.insert(*t)
            }) {
                return Err(invalid_targets());
            }
            Ok(Command::Send {
                many,
                targets,
                text: text.unwrap(),
            })
        }
        _ => Err(invalid(name, "Unsupported conversation tool")),
    }
}
/// Execute only after the resident has validated the exact Native route and
/// admitted the packet to its dedupe/receipt owner. All target callbacks are
/// sequential. Never abandon a side-effecting callback merely because a
/// waiter cancelled: signal its token and let the actual owner resolve it.
pub async fn execute(
    hooks: &dyn ExecutorHooks,
    identity: &SendIdentity,
    route: &ToolRoute,
    name: &str,
    args: Option<&W>,
    cancel: &CancellationToken,
) -> R<W> {
    check_cancel(cancel)?;
    let command = match validate(name, args) {
        Ok(command) => command,
        Err(error) => return Ok(failure(&error)),
    };
    let result = match command {
        Command::List => {
            hooks
                .conversation_tool(
                    identity.clone(),
                    route.clone(),
                    AgentRequest::List,
                    cancel.clone(),
                )
                .await
        }
        Command::Send {
            many,
            targets,
            text,
        } => {
            let mut deliveries = Vec::with_capacity(targets.len());
            for target in targets {
                check_cancel(cancel)?;
                let request = AgentRequest::Send {
                    id: input_id(identity, route, target),
                    target: target.to_owned(),
                    text: text.to_owned(),
                };
                let outcome = hooks
                    .conversation_tool(identity.clone(), route.clone(), request, cancel.clone())
                    .await;
                check_cancel(cancel)?;
                if !many {
                    return Ok(outcome.unwrap_or_else(|e| failure(&e)));
                }
                let (value, error) = match outcome {
                    Ok(v) => (v, W::Null),
                    Err(e) => (W::Null, error_value(&e)),
                };
                deliveries.push(obj([
                    ("conversationId", st(target)),
                    ("value", value),
                    ("error", error),
                ]));
            }
            Ok(obj([("deliveries", W::Array(deliveries))]))
        }
    };
    check_cancel(cancel)?;
    Ok(result.unwrap_or_else(|e| failure(&e)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::future::BoxFuture;
    use std::sync::Mutex;
    #[derive(Default)]
    struct Hooks {
        calls: Mutex<Vec<(SendIdentity, String, AgentRequest)>>,
        cancel_after_first: bool,
    }
    impl ExecutorHooks for Hooks {
        fn report(&self, _: WireHhError) {}
        fn report_progress(
            &self,
            _: SendIdentity,
            _: ToolRoute,
            _: usize,
            _: Vec<W>,
        ) -> BoxFuture<'_, R<()>> {
            Box::pin(async { Ok(()) })
        }
        fn approve_workspace(
            &self,
            _: SendIdentity,
            _: ToolRoute,
            _: String,
            _: Option<String>,
            _: CancellationToken,
        ) -> BoxFuture<'_, R<Option<String>>> {
            Box::pin(async { panic!("unrelated approval") })
        }
        fn approve_terminal(
            &self,
            _: SendIdentity,
            _: ToolRoute,
            _: Vec<W>,
            _: CancellationToken,
        ) -> BoxFuture<'_, R<bool>> {
            Box::pin(async { panic!("unrelated approval") })
        }
        fn conversation_tool(
            &self,
            identity: SendIdentity,
            route: ToolRoute,
            request: AgentRequest,
            cancel: CancellationToken,
        ) -> BoxFuture<'_, R<W>> {
            Box::pin(async move {
                self.calls
                    .lock()
                    .unwrap()
                    .push((identity, route.tool_call_id, request.clone()));
                if self.cancel_after_first {
                    cancel.cancel();
                }
                match request {
                    AgentRequest::List => Ok(obj([
                        ("currentConversationId", st("source")),
                        ("conversations", W::Array(vec![])),
                    ])),
                    AgentRequest::Send { target, .. } if target == "denied" => {
                        let mut error = fault("agent", "permission_denied", "foreign repository");
                        error.data.push(obj([("target", st(&target))]));
                        error.causes.push(fault("owner", "state_error", "rejected"));
                        Err(error)
                    }
                    AgentRequest::Send { id, target, .. } => Ok(obj([
                        ("accepted", W::Bool(true)),
                        ("inputId", st(&id)),
                        ("conversationId", st(&target)),
                        ("delivery", st("send")),
                    ])),
                }
            })
        }
    }
    fn identity() -> SendIdentity {
        SendIdentity::new("source", "send").unwrap()
    }
    fn route() -> ToolRoute {
        ToolRoute {
            request_id: "tool.reply.12.3".into(),
            turn_id: "12".into(),
            tool_index: "3".into(),
            tool_call_id: "batch.child-2".into(),
        }
    }
    #[test]
    fn stable_tuple_matches_actual_source_json_hash() {
        let identity = identity();
        let route = route();
        assert_eq!(
            input_id(&identity, &route, "dest"),
            "tool-send-4a7fbb623d33bedb670c5086e108403e111ab73949efd1fe2e36b7b42b84e433"
        );
        assert_eq!(
            input_id(&identity, &route, "Việt \"x\""),
            "tool-send-749a9ace2dc40fb29ac1f3f25745ad980bb8f3da0be6d337dc2fe07ddb562761"
        );
        let mut changed = route.clone();
        changed.request_id = "tool.reply.99.99".into();
        assert_eq!(
            input_id(&identity, &changed, "dest"),
            input_id(&identity, &route, "dest")
        );
        changed.tool_call_id = "batch.child-3".into();
        assert_ne!(
            input_id(&identity, &changed, "dest"),
            input_id(&identity, &route, "dest")
        );
    }
    #[tokio::test]
    async fn validates_all_targets_before_dispatch_and_preserves_partial_error() {
        let hooks = Hooks::default();
        let identity = identity();
        let route = route();
        let cancel = CancellationToken::new();
        for raw in [
            r#"null"#,
            r#"{"text":"x","conversationIds":["a","a"]}"#,
            r#"{"text":"x","conversationIds":["a",4]}"#,
            r#"{"text":"x","conversationId":"a","conversationIds":["b"]}"#,
            r#"{"text":"\ufeff","conversationId":"a"}"#,
            r#"{"text":"x","conversationId":"a","sender":"forged"}"#,
        ] {
            let args = W::parse_js(raw).unwrap();
            let result = execute(
                &hooks,
                &identity,
                &route,
                "SendMessage",
                Some(&args),
                &cancel,
            )
            .await
            .unwrap();
            assert_eq!(result.get("status").and_then(W::as_str), Some("error"));
            assert!(result.get("value").unwrap().is_null());
        }
        assert!(hooks.calls.lock().unwrap().is_empty());
        let raw =
            W::parse_js(r#"{"text":" original \n","conversationIds":["dest","denied","new"]}"#)
                .unwrap();
        let result = execute(
            &hooks,
            &identity,
            &route,
            "SendMessage",
            Some(&raw),
            &cancel,
        )
        .await
        .unwrap();
        let deliveries = result.get("deliveries").unwrap().as_array().unwrap();
        assert_eq!(deliveries.len(), 3);
        assert_eq!(
            deliveries[0].get("conversationId").unwrap().as_str(),
            Some("dest")
        );
        assert!(deliveries[0].get("error").unwrap().is_null());
        assert!(deliveries[1].get("value").unwrap().is_null());
        assert_eq!(
            deliveries[1]
                .get("error")
                .unwrap()
                .get("causes")
                .unwrap()
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            deliveries[2].get("conversationId").unwrap().as_str(),
            Some("new")
        );
        let calls = hooks.calls.lock().unwrap();
        assert_eq!(calls.len(), 3);
        assert_eq!(
            calls[0],
            (
                identity.clone(),
                route.tool_call_id.clone(),
                AgentRequest::Send {
                    id: input_id(&identity, &route, "dest"),
                    target: "dest".into(),
                    text: " original \n".into()
                }
            )
        );
        assert_eq!(
            calls[2].2,
            AgentRequest::Send {
                id: input_id(&identity, &route, "new"),
                target: "new".into(),
                text: " original \n".into()
            }
        );
    }
    #[tokio::test]
    async fn list_single_error_and_cancel_are_not_fake_success() {
        let hooks = Hooks::default();
        let identity = identity();
        let route = route();
        let cancel = CancellationToken::new();
        let invalid = W::parse_js(r#"{"repository":"other"}"#).unwrap();
        assert!(
            execute(
                &hooks,
                &identity,
                &route,
                "ListConversations",
                Some(&invalid),
                &cancel
            )
            .await
            .unwrap()
            .get("error")
            .is_some()
        );
        let empty = W::parse_js("{}").unwrap();
        assert_eq!(
            execute(
                &hooks,
                &identity,
                &route,
                "ListConversations",
                Some(&empty),
                &cancel
            )
            .await
            .unwrap()
            .get("currentConversationId")
            .unwrap()
            .as_str(),
            Some("source")
        );
        let raw = W::parse_js(r#"{"conversationId":"denied","text":"x"}"#).unwrap();
        let result = execute(
            &hooks,
            &identity,
            &route,
            "SendMessage",
            Some(&raw),
            &cancel,
        )
        .await
        .unwrap();
        assert_eq!(result.get("status").unwrap().as_str(), Some("error"));
        assert_eq!(
            result.get("error").unwrap().get("type").unwrap().as_str(),
            Some("permission_denied")
        );
        let hooks = Hooks {
            cancel_after_first: true,
            ..Default::default()
        };
        let raw = W::parse_js(r#"{"conversationIds":["dest","new"],"text":"x"}"#).unwrap();
        assert!(
            execute(
                &hooks,
                &identity,
                &route,
                "SendMessage",
                Some(&raw),
                &cancel
            )
            .await
            .is_err()
        );
        assert_eq!(hooks.calls.lock().unwrap().len(), 1);
    }
    #[test]
    fn validates_utf8_and_utf16_bounds() {
        let text = "é".repeat(32768);
        let args: W = serde_json::json!({"conversationId":"😀".repeat(80),"text":text}).into();
        assert!(validate("SendMessage", Some(&args)).is_ok());
        let args: W = serde_json::json!({"conversationId":"😀".repeat(81),"text":"x"}).into();
        assert!(validate("SendMessage", Some(&args)).is_err());
        let args: W = serde_json::json!({"conversationId":"a","text":"é".repeat(32769)}).into();
        assert!(validate("SendMessage", Some(&args)).is_err());
    }
}
