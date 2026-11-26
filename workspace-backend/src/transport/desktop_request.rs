//! Chat's copy of the public Desktop request validator, ported from
//! package/desktop_protocol/src/protocol.public.ts:119-363. This validates
//! shape only; owner operations still enforce authority and current state.
use super::navigation_state::is_text_appearance;
use crate::dependencies::json_wire::{WireText, WireValue as W};
use regex::Regex;
use std::collections::HashSet;
use std::sync::OnceLock;
fn s<'a>(v: &'a W, k: &str) -> Option<&'a str> {
    v.get(k).and_then(W::as_str)
}
fn t<'a>(v: &'a W, k: &str) -> Option<&'a WireText> {
    v.get(k).and_then(W::as_text)
}
fn string(v: &W, k: &str) -> bool {
    t(v, k).is_some()
}
fn nonempty(v: &W, k: &str) -> bool {
    t(v, k).is_some_and(|t| !t.utf16().is_empty())
}
fn unitlen(v: &W, k: &str, max: usize) -> bool {
    t(v, k).is_some_and(|t| t.utf16().len() <= max)
}
fn nonul(v: &W, k: &str) -> bool {
    t(v, k).is_some_and(|t| !t.utf16().contains(&0))
}
fn js_space(u: u16) -> bool {
    matches!(u,9..=13|32|0xa0|0x1680|0x2000..=0x200a|0x2028|0x2029|0x202f|0x205f|0x3000|0xfeff)
}
fn nonblank(v: &W, k: &str) -> bool {
    t(v, k).is_some_and(|t| t.utf16().iter().any(|u| !js_space(*u)))
}
fn utf8len(v: &W, k: &str, max: usize) -> bool {
    t(v, k).is_some_and(|t| String::from_utf16_lossy(&t.utf16()).len() <= max)
}
fn b(v: &W, k: &str) -> bool {
    v.get(k).and_then(W::as_bool).is_some()
}
fn arr(v: &W, k: &str, min: usize, max: usize, check: impl Fn(&W) -> bool) -> bool {
    v.get(k)
        .and_then(W::as_array)
        .is_some_and(|a| a.len() >= min && a.len() <= max && a.iter().all(check))
}
fn opt(v: &W, k: &str, check: impl FnOnce(&W) -> bool) -> bool {
    v.get(k).is_none() || check(v)
}
fn one(v: &W, k: &str, choices: &[&str]) -> bool {
    s(v, k).is_some_and(|s| choices.contains(&s))
}
fn exact_len(v: &W, n: usize) -> bool {
    v.as_object().is_some_and(|o| o.len() == n)
}
fn keys(v: &W, allowed: &[&str]) -> bool {
    v.as_object().is_some_and(|o| {
        o.keys()
            .all(|k| k.as_str().is_some_and(|s| allowed.contains(&s)))
    })
}
fn absent(v: &W, keys: &[&str]) -> bool {
    keys.iter().all(|k| v.get(k).is_none())
}
fn safe(v: &W, k: &str) -> Option<f64> {
    let n = v.get(k)?.as_number()?;
    let n = n.js_number().or_else(|| n.native_number()?.as_f64())?;
    (n.is_finite() && n.abs() <= 9_007_199_254_740_991.0 && n.fract() == 0.0).then_some(n)
}
fn id_chars(s: &str) -> bool {
    s.bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}
fn cid(v: &W, k: &str) -> bool {
    s(v, k).is_some_and(|s| {
        s.len() <= 160 && s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric) && id_chars(s)
    })
}
fn sendid(v: &W, k: &str) -> bool {
    s(v, k).is_some_and(|s| !s.is_empty() && s.len() <= 160 && id_chars(s))
}
fn hex(s: &str) -> bool {
    s.bytes()
        .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}
fn uuid_shape(v: &W, k: &str) -> bool {
    s(v, k).is_some_and(|s| {
        s.len() == 36
            && s.bytes()
                .all(|b| b == b'-' || b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    })
}
fn extension(v: &W, k: &str) -> bool {
    s(v, k).is_some_and(|s| {
        s.len() <= 80
            && s.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
            && s.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    })
}
fn color(v: &W, k: &str) -> bool {
    s(v, k).is_some_and(|s| {
        s.len() == 7 && s.starts_with('#') && s[1..].bytes().all(|b| b.is_ascii_hexdigit())
    })
}
fn confirm(v: &W, k: &str) -> bool {
    s(v, k).is_some_and(|s| {
        !s.is_empty() && s.len() <= 256 && !s.chars().any(|c| matches!(c as u32,0..=31|127..=159))
    })
}
fn selection(v: &W) -> bool {
    nonempty(v, "model_id")
        && opt(v, "reasoning_effort", |v| string(v, "reasoning_effort"))
        && keys(v, &["model_id", "reasoning_effort"])
}
fn fs_mode(v: &W, k: &str) -> bool {
    one(v, k, &super::repository_permission_owner::FILESYSTEM_MODES)
}
fn mcp_create(v: &W) -> bool {
    let Some(server) = v.get("server") else {
        return false;
    };
    if !nonblank(server, "name")
        || !unitlen(server, "name", 120)
        || !string(server, "description")
        || !one(server, "authentication", &["none"])
        || !one(server, "protocolVersion", &["2025-11-25", "2026-07-28"])
    {
        return false;
    }
    let Some(c) = server.get("connection") else {
        return false;
    };
    match s(c, "kind") {
        Some("server_url") => {
            nonblank(c, "url") && absent(c, &["command", "args", "tunnelId", "endpointUrlTemplate"])
        }
        Some("tunnel") => {
            static RE: OnceLock<Regex> = OnceLock::new();
            s(c, "tunnelId").is_some_and(|s| {
                s.len() <= 160
                    && s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
            }) && s(c, "endpointUrlTemplate").is_some_and(|s| {
                RE.get_or_init(|| {
                    Regex::new(r"^https://[^\s?#@]+/[^\{]*\{tunnel_id\}[^{}]*$").unwrap()
                })
                .is_match(s)
                    && s.matches("{tunnel_id}").count() == 1
            }) && absent(c, &["url", "command", "args"])
        }
        Some("stdio") => {
            nonblank(c, "command")
                && nonul(c, "command")
                && absent(c, &["url", "tunnelId", "endpointUrlTemplate"])
                && arr(c, "args", 0, usize::MAX, |v| {
                    v.as_text().is_some_and(|t| !t.utf16().contains(&0))
                })
                && opt(c, "cwd", |c| nonblank(c, "cwd") && nonul(c, "cwd"))
                && opt(c, "env", |c| {
                    c.get("env").and_then(W::as_object).is_some_and(|o| {
                        o.iter().all(|(k, v)| {
                            k.as_str().is_some_and(|s| {
                                !matches!(s, "__proto__" | "constructor" | "prototype")
                                    && s.as_bytes()
                                        .first()
                                        .is_some_and(|b| b.is_ascii_alphabetic() || *b == b'_')
                                    && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                            }) && v.as_text().is_some_and(|t| !t.utf16().contains(&0))
                        })
                    })
                })
        }
        _ => false,
    }
}
fn error_shape(v: &W) -> bool {
    ["source", "operation", "type", "message"]
        .iter()
        .all(|k| string(v, k))
        && v.get("data").and_then(W::as_array).is_some()
        && v.get("causes").and_then(W::as_array).is_some()
}
fn send(v: &W) -> bool {
    let Some(i) = v.get("input") else {
        return false;
    };
    if !one(i, "type", &["send"])
        || !nonempty(i, "id")
        || !nonempty(i, "conversationId")
        || !string(i, "text")
        || !(nonblank(i, "text")
            || arr(i, "images", 1, usize::MAX, |_| true)
            || arr(i, "mcpMentions", 1, usize::MAX, |_| true))
        || !i.get("items").is_some_and(selection)
    {
        return false;
    }
    let mut ids = HashSet::new();
    opt(i, "mcpMentions", |i| {
        arr(i, "mcpMentions", 0, 16, |m| {
            nonblank(m, "serverId")
                && unitlen(m, "serverId", 256)
                && nonblank(m, "name")
                && unitlen(m, "name", 256)
        }) && i
            .get("mcpMentions")
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .all(|m| ids.insert(t(m, "serverId").unwrap().clone()))
    }) && opt(i, "images", |i| {
        arr(i, "images", 0, 10, |m| {
            s(m, "id").is_some_and(|s| s.len() == 64 && hex(s))
                && one(
                    m,
                    "mime",
                    &["image/png", "image/jpeg", "image/webp", "image/gif"],
                )
                && opt(m, "kind", |m| one(m, "kind", &["image"]))
                && safe(m, "size").is_some_and(|n| n > 0.0)
        })
    })
}
pub fn is_request(v: &W) -> bool {
    let Some(method) = s(v, "method") else {
        return false;
    };
    let conversation = || nonempty(v, "conversationId");
    let draft = || conversation() && nonempty(v, "draftId");
    match method {
        "bootstrap" => opt(v, "knownModelCatalogToken", |v| {
            uuid_shape(v, "knownModelCatalogToken")
        }),
        "shutdown"
        | "get_ui_preferences"
        | "models_refresh"
        | "activity_snapshot"
        | "mcp_list"
        | "workspace_access_pending"
        | "extension_deploy_pending"
        | "terminal_unsandboxed_pending" => true,
        "vendor_conversation" => {
            extension(v, "extensionId")
                && match s(v, "action") {
                    Some("authorize" | "title") => cid(v, "conversationId"),
                    Some("repositories") => true,
                    Some("query") => opt(v, "repositoryPath", |v| nonempty(v, "repositoryPath")),
                    Some("create" | "list") => nonempty(v, "repositoryPath"),
                    _ => false,
                }
        }
        "set_ui_preferences" => v.get("preferences").is_some_and(|p| {
            one(p, "locale", &["vi", "en"])
                && b(p, "showTodoList")
                && opt(p, "showThinking", |p| b(p, "showThinking"))
                && opt(p, "textAppearance", |p| {
                    p.get("textAppearance").is_some_and(is_text_appearance)
                })
                && color(p, "userBubbleColor")
                && opt(p, "webKeywordColor", |p| {
                    one(p, "webKeywordColor", &[""]) || color(p, "webKeywordColor")
                })
                && opt(p, "maxRequestRetries", |p| {
                    safe(p, "maxRequestRetries").is_some_and(|n| (0.0..=5.0).contains(&n))
                })
        }),
        "models_reserve" => arr(v, "namespaces", 0, 128, |n| {
            string(n, "extensionId") && arr(n, "prefixes", 0, usize::MAX, |v| v.as_text().is_some())
        }),
        "models_unregister" => extension(v, "extensionId"),
        "models_register" => {
            extension(v, "extensionId")
                && opt(v, "prefixes", |v| {
                    arr(v, "prefixes", 1, 16, |p| {
                        p.as_str()
                            .and_then(|s| s.strip_suffix('/'))
                            .is_some_and(|s| {
                                !s.is_empty()
                                    && s.bytes().all(|b| {
                                        b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'
                                    })
                            })
                    })
                })
                && arr(v, "models", 1, 32, |e| {
                    ["model_id", "name", "active_endpoint", "credential_id"]
                        .iter()
                        .all(|k| string(e, k))
                        && nonempty(e, "provider_id")
                        && nonempty(e, "protocol_id")
                        && one(e, "transport_id", &["http_sse"])
                        && safe(e, "context_limit").is_some()
                        && safe(e, "compact_threshold").is_some()
                        && b(e, "include_thinking_in_history")
                        && opt(e, "transcript", |e| b(e, "transcript"))
                        && arr(e, "reasoning_efforts", 0, usize::MAX, |v| {
                            v.as_text().is_some()
                        })
                        && opt(e, "reasoning_effort", |e| string(e, "reasoning_effort"))
                        && opt(e, "multimodal", |e| {
                            arr(e, "multimodal", 0, usize::MAX, |v| v.as_text().is_some())
                        })
                })
        }
        "workspace_access_decision"
        | "extension_deploy_decision"
        | "terminal_unsandboxed_decision" => {
            conversation() && nonempty(v, "requestId") && b(v, "allow")
        }
        "panel_context" => conversation(),
        "list_directory" => {
            cid(v, "conversationId")
                && nonempty(v, "path")
                && unitlen(v, "path", 32767)
                && nonul(v, "path")
        }
        "mcp_connect" => nonempty(v, "mcpId") && b(v, "connected"),
        "mcp_create" => mcp_create(v),
        "create" => nonempty(v, "repositoryPath")
            && opt(v, "intentId", |v| cid(v, "intentId"))
            && opt(v, "select", |v| b(v, "select")),
        "remember_repository" => nonempty(v, "repositoryPath") && opt(v, "selectNewChat", |v| b(v, "selectNewChat")),
        "tool_dispatch_next" => exact_len(v, 1),
        "tool_dispatch_started" | "tool_dispatch_result" => {
            exact_len(v, 3)
                && uuid_shape(v, "id")
                && v.get("result").is_some_and(|r| {
                    exact_len(r, 2)
                        && ((r.get("value") == Some(&W::Null)
                            && r.get("error").is_some_and(error_shape))
                            || (r.get("error") == Some(&W::Null)
                                && if method == "tool_dispatch_started" {
                                    r.get("value") == Some(&W::Bool(true))
                                } else {
                                    r.get("value").is_some_and(|x| {
                                        ["tool_call", "result_message"]
                                            .iter()
                                            .all(|k| x.get(k).and_then(W::as_object).is_some())
                                    })
                                }))
                })
        }
        "tool_dispatch_event" => {
            exact_len(v, 3)
                && uuid_shape(v, "id")
                && v.get("event").is_some_and(|e| {
                    string(e, "package")
                        && string(e, "type")
                        && one(
                            e,
                            "level",
                            &["trace", "debug", "info", "warning", "error", "critical"],
                        )
                        && arr(e, "references", 0, 128, |r| {
                            string(r, "type") && string(r, "value")
                        })
                        && e.get("data").is_some()
                })
        }
        "rename_conversation" => {
            cid(v, "conversationId")
                && nonblank(v, "title")
                && unitlen(v, "title", 100)
                && nonul(v, "title")
        }
        "delete_conversation" | "get_conversation_database_path" => cid(v, "conversationId"),
        "pause" | "resume" => conversation() && nonempty(v, "sendId"),
        "terminal_finish_early" => {
            cid(v, "conversationId")
                && sendid(v, "sendId")
                && nonempty(v, "toolCallId")
                && unitlen(v, "toolCallId", 256)
                && nonul(v, "toolCallId")
                && s(v, "terminalId")
                    .and_then(|s| s.strip_prefix("term-"))
                    .is_some_and(|s| !s.is_empty() && id_chars(s))
                && opt(v, "message", |v| {
                    unitlen(v, "message", 4096) && nonul(v, "message")
                })
        }
        "cancel"
        | "draft_queue_list"
        | "get_access"
        | "get_filesystem_mode"
        | "get_read_only_folders"
        | "get_host_loopback" => conversation(),
        "undo_files" => conversation() && sendid(v, "sendId"),
        "copy_session_raw" => {
            cid(v, "conversationId")
                && sendid(v, "sendId")
                && opt(v, "cursor", |v| {
                    unitlen(v, "cursor", 512) && nonul(v, "cursor")
                })
        }
        "rate_session" => {
            cid(v, "conversationId")
                && sendid(v, "sendId")
                && (one(v, "rating", &["like", "dislike"]) || v.get("rating") == Some(&W::Null))
        }
        "confirm_draft" => {
            draft()
                && exact_len(v, if v.get("requestId").is_some() { 4 } else { 3 })
                && keys(v, &["method", "conversationId", "draftId", "requestId"])
                && opt(v, "requestId", |v| confirm(v, "requestId"))
        }
        "remove_draft" => draft(),
        "edit_draft" => {
            draft() && nonblank(v, "text") && nonul(v, "text") && utf8len(v, "text", 65536)
        }
        "set_collapsed_repositories" => arr(v, "paths", 0, 512, |p| {
            p.as_text().is_some_and(|p| {
                let n = p.utf16().len();
                n > 0 && n <= 4096
            })
        }),
        "set_access" => conversation() && nonempty(v, "access"),
        "set_permission" => {
            conversation()
                && match s(v, "field") {
                    Some("access") => nonempty(v, "value"),
                    Some("filesystem_mode") => fs_mode(v, "value"),
                    Some("host_loopback") => b(v, "value"),
                    _ => false,
                }
        }
        "set_filesystem_mode" => conversation() && fs_mode(v, "mode"),
        "set_read_only_folders" => {
            conversation()
                && arr(v, "paths", 0, 256, |p| {
                    p.as_text().is_some_and(|p| {
                        let u = p.utf16();
                        !u.contains(&0) && u.iter().any(|u| !js_space(*u))
                    })
                })
        }
        "set_host_loopback" => conversation() && b(v, "enabled"),
        "queue_draft" => v.get("input").is_some_and(|i| {
            nonempty(i, "id")
                && nonempty(i, "conversationId")
                && nonblank(i, "text")
                && absent(i, &["items", "images", "type"])
        }),
        "send" => send(v),
        "composer_snapshot" => {
            conversation() && nonempty(v, "viewId") && v.get("items").is_some_and(selection)
        }
        "open" => {
            conversation() && nonempty(v, "viewId") && opt(v, "secondary", |v| b(v, "secondary"))
        }
        "resync" | "release_view" => conversation() && nonempty(v, "viewId"),
        "page" => {
            conversation()
                && nonempty(v, "viewId")
                && v.get("page").is_some_and(|p| {
                    one(p, "type", &["page"])
                        && safe(p, "requestId").is_some()
                        && one(p, "direction", &["older", "newer"])
                })
        }
        _ => false,
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_ingress_shapes() {
        assert!(!is_request(&W::parse_js(r#"{"method":"extension_open_claim","requestId":"12345678-1234-4234-8234-123456789abc","conversationId":"c1","extensionId":"git"}"#).unwrap()));
        assert!(!is_request(&W::parse_js(r#"{"method":"extension_open_result","requestId":"12345678-1234-4234-8234-123456789abc","conversationId":"c1","extensionId":"git","result":{"value":true,"error":null}}"#).unwrap()));
        for (raw, expected) in [
            (r#"{"method":"bootstrap"}"#, true),
            (r#"{"method":"get_ui_preferences"}"#, true),
            (
                r#"{"method":"bootstrap","knownModelCatalogToken":null}"#,
                false,
            ),
            (
                r#"{"method":"page","conversationId":"c","viewId":"v","page":{"type":"page","requestId":-1,"direction":"older"}}"#,
                true,
            ),
            (
                r#"{"method":"send","input":{"id":"s","conversationId":"c","type":"send","text":"  ","items":{"model_id":"m"}}}"#,
                false,
            ),
            (
                r#"{"method":"send","input":{"id":"s","conversationId":"c","type":"send","text":"hi","items":{"model_id":"m"}}}"#,
                true,
            ),
            (
                r#"{"method":"confirm_draft","conversationId":"c","draftId":"d","requestId":"\ud800"}"#,
                false,
            ),
            (
                r#"{"method":"set_permission","conversationId":"c","field":"host_loopback","value":"true"}"#,
                false,
            ),
            (
                r#"{"method":"terminal_finish_early","conversationId":"c","sendId":"s","toolCallId":"t","terminalId":"term-1"}"#,
                true,
            ),
        ] {
            assert_eq!(is_request(&W::parse_js(raw).unwrap()), expected, "{raw}");
        }
    }
}
