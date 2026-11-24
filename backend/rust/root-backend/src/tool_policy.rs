//! Standalone split Root supplies no Host management/consent callbacks.
//! Preserve paired errors for trusted external tools, and never grant
//! workspace or unsandboxed terminal access in the absence of approval.
use crate::HHError;
use serde_json::{json, Value};
use std::collections::HashSet;

fn trusted(name: &str) -> bool {
    matches!(
        name,
        "ExtensionDeploy" | "ExtensionList" | "ExtensionOpen" | "SendMessage" | "ListConversations"
    )
}
fn invalid(name: &str, message: &str) -> HHError {
    HHError::new("desktop_session", name, "validation_error", message)
}
fn external_error(name: &str, args: &Value) -> HHError {
    let Some(args) = args.as_object() else {
        return invalid(name, "Extension tool requires JSON arguments");
    };
    let id_valid = |id: &Value| {
        id.as_str().is_some_and(|s| {
            s.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
                && s.len() <= 64
                && s.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
    };
    match name {
        "ListConversations" => {
            if !args.is_empty() {
                return invalid(name, "ListConversations accepts no arguments");
            }
            HHError::new(
                "desktop_session",
                name,
                "dependency_error",
                "Conversation listing is unavailable",
            )
        }
        "SendMessage" => {
            let one = args.get("conversationId").and_then(Value::as_str);
            let many = args.get("conversationIds").and_then(Value::as_array);
            if one.is_some() == many.is_some()
                || args
                    .keys()
                    .any(|k| !matches!(k.as_str(), "conversationId" | "conversationIds" | "text"))
                || args
                    .get("text")
                    .and_then(Value::as_str)
                    .is_none_or(|s| s.trim().is_empty() || s.contains('\0') || s.len() > 65536)
            {
                return invalid(name,"SendMessage requires text and exactly one of conversationId or conversationIds");
            }
            let mut targets = HashSet::new();
            let valid_target =
                |s: &str| !s.is_empty() && !s.contains('\0') && s.encode_utf16().count() <= 160;
            if one.is_some_and(|s| !valid_target(s))
                || many.is_some_and(|a| {
                    a.is_empty()
                        || a.len() > 64
                        || a.iter().any(|v| {
                            v.as_str()
                                .is_none_or(|s| !valid_target(s) || !targets.insert(s.to_owned()))
                        })
                })
            {
                return invalid(
                    name,
                    "SendMessage accepts 1..64 unique nonempty conversation IDs",
                );
            }
            HHError::new(
                "desktop_session",
                name,
                "dependency_error",
                "Conversation messaging is unavailable",
            )
        }
        _ => {
            if args.keys().any(|k| match name {
                "ExtensionDeploy" => !matches!(k.as_str(), "extensionId" | "install"),
                "ExtensionOpen" => k != "extensionId",
                _ => true,
            }) {
                return invalid(name, "Unexpected extension tool argument");
            }
            if name != "ExtensionList" && !args.get("extensionId").is_some_and(id_valid) {
                return invalid(name, "Invalid extension identifier");
            }
            if name == "ExtensionDeploy" && !args.get("install").is_some_and(Value::is_boolean) {
                return invalid(name, "ExtensionDeploy requires install: boolean");
            }
            HHError::new(
                "desktop_session",
                name,
                "dependency_error",
                "Desktop extension control is not available",
            )
        }
    }
}
fn result(name: &str, args: &Value) -> Value {
    json!({"value":null,"error":serde_json::from_str::<Value>(&external_error(name,args).to_json()).unwrap()})
}
/// Only a real ready provider call can receive this staging packet. The
/// lifecycle verifies coordinates again before Native opcode 17.
pub(crate) fn external_result(call: &Value) -> Option<Value> {
    let name = call["function"]["name"].as_str()?;
    let args = &call["function"]["arguments"];
    let args = if let Some(s) = args.as_str() {
        serde_json::from_str::<Value>(if s.is_empty() { "{}" } else { s }).unwrap_or(Value::Null)
    } else {
        args.clone()
    };
    if trusted(name) {
        return Some(result(name, &args));
    }
    if name != "Execute" {
        return None;
    }
    let calls = args["calls"].as_array()?;
    if calls.is_empty() || calls.len() > 64 {
        return None;
    }
    let mut ids = HashSet::new();
    if !calls.iter().all(|c| {
        c.as_object().is_some_and(|m| m.len() == 3)
            && c["id"]
                .as_str()
                .is_some_and(|id| !id.is_empty() && ids.insert(id))
            && c["tool"].as_str().is_some_and(trusted)
            && c["data"].is_object()
    }) {
        return None; // Native validates malformed/mixed Execute itself.
    }
    Some(json!({"value":{"results":calls.iter().map(|c|{
        let mut v=result(c["tool"].as_str().unwrap(),&c["data"]);v["id"]=c["id"].clone();v
    }).collect::<Vec<_>>()}, "error":null}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn no_host_callbacks_never_produce_grants() {
        let call = |name: &str, args: Value| json!({"id":"x","function":{"name":name,"arguments":args.to_string()}});
        assert_eq!(
            external_result(&call(
                "ExtensionDeploy",
                json!({"extensionId":"a","install":true})
            ))
            .unwrap()["error"]["type"],
            "dependency_error"
        );
        assert_eq!(
            external_result(&call(
                "SendMessage",
                json!({"conversationId":"a","text":""})
            ))
            .unwrap()["error"]["type"],
            "validation_error"
        );
        assert!(external_result(&call(
            "TerminalRun",
            json!({"commands":["echo a"],"sandbox":false})
        ))
        .is_none());
        assert!(external_result(&call("RequestWorkspaceAccess", json!({"path":"D:/"}))).is_none());
        let batch=external_result(&call("Execute",json!({"statusMessage":"List","calls":[{"id":"a","tool":"ListConversations","data":{}}]}))).unwrap();
        assert_eq!(
            batch["value"]["results"][0]["error"]["type"],
            "dependency_error"
        );
    }
}
