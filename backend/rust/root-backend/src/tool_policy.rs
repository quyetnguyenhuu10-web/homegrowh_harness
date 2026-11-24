//! Native trusted Extension staging only. Conversation tools use the
//! canonical remote executor; Root never constructs their outcomes.
use crate::HHError;
use serde_json::{json, Value};
use std::collections::HashSet;

fn trusted(name: &str) -> bool {
    matches!(
        name,
        "ExtensionDeploy" | "ExtensionList" | "ExtensionOpen" | "SendMessage" | "ListConversations"
    )
}
pub(crate) fn requires_stage(name: &str) -> bool {
    matches!(name, "ExtensionDeploy" | "ExtensionList" | "ExtensionOpen")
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
    {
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
    if requires_stage(name) {
        return Some(result(name, &args));
    }
    if name != "Execute" {
        return None;
    }
    let calls = args["calls"].as_array()?;
    if args.as_object().is_none_or(|m| m.len() != 2)
        || args["statusMessage"]
            .as_str()
            .is_none_or(|s| s.trim().is_empty() || s.contains('\0') || s.chars().count() > 500)
        || calls.is_empty()
        || calls.len() > 64
    {
        return None;
    }
    let mut ids = HashSet::new();
    if !calls.iter().all(|c| {
        c.as_object().is_some_and(|m| m.len() == 3)
            && c["id"]
                .as_str()
                .is_some_and(|id| !id.is_empty() && id.len() <= 128 && ids.insert(id))
            && c["tool"].as_str().is_some_and(trusted)
            && c["data"].is_object()
    }) {
        return None; // Native validates malformed/mixed Execute itself.
    }
    // A mixed external-only batch stages exactly the Extension children;
    // Native dispatches the remaining conversation children itself.
    let staged = calls
        .iter()
        .filter(|c| requires_stage(c["tool"].as_str().unwrap()))
        .map(|c| {
            let mut v = result(c["tool"].as_str().unwrap(), &c["data"]);
            v["id"] = c["id"].clone();
            v
        })
        .collect::<Vec<_>>();
    if staged.is_empty() {
        return None;
    }
    Some(json!({"value":{"results":staged}, "error":null}))
}

// Exact ready-call plan; malformed Execute stays with Native validation.
// Preserve original child ID and position, including intervening Conversation calls.
pub(crate) struct ExtensionCall {
    pub name: String,
    pub arguments: Value,
    pub child: Option<(usize, String)>,
    pub fallback: Value,
}
pub(crate) fn extension_plan(call: &Value) -> Option<Vec<ExtensionCall>> {
    let fallback = external_result(call)?;
    let name = call["function"]["name"].as_str()?;
    let raw = &call["function"]["arguments"];
    let args = if let Some(s) = raw.as_str() {
        serde_json::from_str::<Value>(if s.is_empty() { "{}" } else { s }).unwrap_or(Value::Null)
    } else { raw.clone() };
    if requires_stage(name) {
        return Some(vec![ExtensionCall { name: name.into(), arguments: args, child: None, fallback }]);
    }
    let mut staged = fallback["value"]["results"].as_array()?.iter();
    let mut plan = Vec::new();
    for (index, c) in args["calls"].as_array()?.iter().enumerate() {
        let name = c["tool"].as_str()?;
        if !requires_stage(name) { continue; }
        let mut fallback = staged.next()?.clone();
        let id = c["id"].as_str()?.to_owned();
        fallback.as_object_mut()?.remove("id");
        plan.push(ExtensionCall { name:name.into(), arguments:c["data"].clone(), child:Some((index,id)), fallback });
    }
    Some(plan)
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
        assert!(external_result(&call(
            "SendMessage",
            json!({"conversationId":"a","text":""})
        ))
        .is_none());
        assert!(external_result(&call(
            "TerminalRun",
            json!({"commands":["echo a"],"sandbox":false})
        ))
        .is_none());
        assert!(external_result(&call("RequestWorkspaceAccess", json!({"path":"D:/"}))).is_none());
        assert!(external_result(&call("ListConversations", json!({}))).is_none());
        assert!(external_result(&call("Execute",json!({"statusMessage":"List","calls":[{"id":"a","tool":"ListConversations","data":{}},{"id":"b","tool":"SendMessage","data":{"conversationId":"a","text":"hello"}}]}))).is_none());
        let mixed=external_result(&call("Execute",json!({"statusMessage":"Mixed external","calls":[{"id":"a","tool":"ListConversations","data":{}},{"id":"b","tool":"ExtensionList","data":{}},{"id":"c","tool":"SendMessage","data":{"conversationId":"a","text":"hello"}}]}))).unwrap();
        let results = mixed["value"]["results"].as_array().unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0]["id"], "b");
        assert_eq!(results[0]["error"]["type"], "dependency_error");
    }
}
