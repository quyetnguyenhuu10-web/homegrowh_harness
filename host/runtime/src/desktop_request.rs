//! Host ingress validation, ported from the neutral Desktop protocol. This is
//! not a Workspace implementation; Workspace independently validates requests.
use serde_json::Value as V;
use std::collections::HashSet;

fn text<'a>(v: &'a V, k: &str) -> Option<&'a str> {
    v.get(k)?.as_str()
}
fn st(v: &V, k: &str) -> bool {
    text(v, k).is_some()
}
fn nonempty(v: &V, k: &str) -> bool {
    text(v, k).is_some_and(|s| !s.is_empty())
}
fn len(s: &str) -> usize {
    s.encode_utf16().count()
}
fn trimmed(s: &str) -> bool {
    !s.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
        .is_empty()
}
fn optional(v: &V, k: &str, test: impl FnOnce(&V) -> bool) -> bool {
    v.get(k).is_none_or(test)
}
fn strings(v: &V) -> bool {
    v.as_array().is_some_and(|a| a.iter().all(V::is_string))
}
fn one(v: &V, k: &str, choices: &[&str]) -> bool {
    text(v, k).is_some_and(|s| choices.contains(&s))
}
fn safe(v: &V) -> bool {
    v.as_f64()
        .is_some_and(|n| n.is_finite() && n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0)
}
fn only(v: &V, keys: &[&str]) -> bool {
    v.as_object()
        .is_some_and(|o| o.keys().all(|k| keys.contains(&k.as_str())))
}
fn size(v: &V, n: usize) -> bool {
    v.as_object().is_some_and(|o| o.len() == n)
}
fn hex(s: &str, n: usize) -> bool {
    s.len() == n
        && s.bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}
fn color(v: &V) -> bool {
    v.as_str().is_some_and(|s| {
        s.len() == 7 && s.starts_with('#') && s[1..].bytes().all(|b| b.is_ascii_hexdigit())
    })
}
fn identifier(s: &str, max: usize, lower: bool, leading: bool) -> bool {
    !s.is_empty()
        && s.len() <= max
        && (!leading || s.as_bytes()[0].is_ascii_alphanumeric())
        && s.bytes().all(|b| {
            if lower {
                b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'
            } else {
                b.is_ascii_alphanumeric() || b == b'-' || b == b'_'
            }
        })
}
fn cid(v: &V, k: &str) -> bool {
    text(v, k).is_some_and(|s| identifier(s, 160, false, true))
}
fn sid(v: &V, k: &str) -> bool {
    text(v, k).is_some_and(|s| identifier(s, 160, false, false))
}
fn extension(v: &V, k: &str) -> bool {
    text(v, k)
        .is_some_and(|s| identifier(s, 80, true, true) && s.as_bytes()[0].is_ascii_lowercase())
}
fn uuid(v: &V, k: &str) -> bool {
    text(v, k).is_some_and(|s| {
        s.len() == 36
            && s.bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f' | b'-'))
    })
}
fn mode(v: &V) -> bool {
    v.as_str().is_some_and(|s| {
        [
            "workspace_rw_deny",
            "workspace_rw_ask",
            "workspace_rw_auto",
            "workspace_ro_ask",
        ]
        .contains(&s)
    })
}
fn row_error(v: &V) -> bool {
    v.is_object()
        && ["source", "operation", "type", "message"]
            .iter()
            .all(|k| st(v, k))
        && v["data"].is_array()
        && v["causes"].is_array()
}
fn model_items(v: &V) -> bool {
    v.is_object()
        && nonempty(v, "model_id")
        && optional(v, "reasoning_effort", V::is_string)
        && only(v, &["model_id", "reasoning_effort"])
}
fn appearance(v: &V) -> bool {
    v.is_object()
        && ["ai", "user", "tool", "repository", "conversation"]
            .iter()
            .all(|k| {
                let e = &v[k];
                e.is_object()
                    && text(e, "fontFamily").is_some_and(|s| {
                        len(s) <= 160
                            && !s.chars().any(|c| {
                                (c as u32) <= 31
                                    || (127..=159).contains(&(c as u32))
                                    || ";{}<>\\()".contains(c)
                            })
                    })
                    && st(e, "color")
                    && (e["color"] == "" || color(&e["color"]))
            })
}
fn confirm_id(v: &V) -> bool {
    v.as_str().is_some_and(|s| {
        !s.is_empty()
            && len(s) <= 256
            && s.len() <= 256
            && !s
                .chars()
                .any(|c| (c as u32) <= 31 || (127..=159).contains(&(c as u32)))
    })
}
fn image(v: &V) -> bool {
    v.is_object()
        && text(v, "id").is_some_and(|s| hex(s, 64))
        && one(
            v,
            "mime",
            &["image/png", "image/jpeg", "image/webp", "image/gif"],
        )
        && optional(v, "kind", |k| k == "image")
        && safe(&v["size"])
        && v["size"].as_f64().unwrap_or(0.0) > 0.0
}
fn mentions(v: &V) -> bool {
    v.as_array().is_some_and(|a| {
        let mut ids = HashSet::new();
        a.len() <= 16
            && a.iter().all(|e| {
                e.is_object()
                    && text(e, "serverId")
                        .is_some_and(|s| trimmed(s) && len(s) <= 256 && ids.insert(s))
                    && text(e, "name").is_some_and(|s| trimmed(s) && len(s) <= 256)
            })
    })
}
fn mcp_server(v: &V) -> bool {
    if !v.is_object()
        || !text(v, "name").is_some_and(|s| trimmed(s) && len(s) <= 120)
        || !st(v, "description")
        || v["authentication"] != "none"
        || !one(v, "protocolVersion", &["2025-11-25", "2026-07-28"])
    {
        return false;
    }
    let c = &v["connection"];
    if !c.is_object() {
        return false;
    }
    let absent = |keys: &[&str]| keys.iter().all(|k| c.get(k).is_none());
    match text(c, "kind") {
        Some("server_url") => {
            text(c, "url").is_some_and(trimmed)
                && absent(&["command", "args", "tunnelId", "endpointUrlTemplate"])
        }
        Some("tunnel") => {
            text(c, "tunnelId").is_some_and(|s| {
                !s.is_empty()
                    && s.len() <= 160
                    && s.as_bytes()[0].is_ascii_alphanumeric()
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
            }) && text(c, "endpointUrlTemplate").is_some_and(|s| {
                regex::Regex::new(r"^https://[^\s?#@]+/[^\{]*\{tunnel_id\}[^{}]*$")
                    .unwrap()
                    .is_match(s)
                    && s.matches("{tunnel_id}").count() == 1
            }) && absent(&["url", "command", "args"])
        }
        Some("stdio") => {
            text(c, "command").is_some_and(|s| trimmed(s) && !s.contains('\0'))
                && absent(&["url", "tunnelId", "endpointUrlTemplate"])
                && c["args"].as_array().is_some_and(|a| {
                    a.iter()
                        .all(|x| x.as_str().is_some_and(|s| !s.contains('\0')))
                })
                && optional(c, "cwd", |x| {
                    x.as_str().is_some_and(|s| trimmed(s) && !s.contains('\0'))
                })
                && optional(c, "env", |x| {
                    x.as_object().is_some_and(|o| {
                        o.iter().all(|(k, v)| {
                            !k.is_empty()
                                && (k.as_bytes()[0].is_ascii_alphabetic() || k.starts_with('_'))
                                && k.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                                && !["__proto__", "constructor", "prototype"].contains(&k.as_str())
                                && v.as_str().is_some_and(|s| !s.contains('\0'))
                        })
                    })
                })
        }
        _ => false,
    }
}
pub fn valid_request(v: &V) -> bool {
    if !v.is_object() {
        return false;
    }
    let conv = || nonempty(v, "conversationId");
    let view = || nonempty(v, "viewId");
    let boolean = |k: &str| v[k].is_boolean();
    let opt_bool = |k: &str| optional(v, k, V::is_boolean);
    match text(v, "method").unwrap_or("") {
        "bootstrap" => {
            v.get("knownModelCatalogToken").is_none() || uuid(v, "knownModelCatalogToken")
        }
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
                && match text(v, "action") {
                    Some("authorize" | "title") => cid(v, "conversationId"),
                    Some("repositories") => true,
                    Some("query") => optional(v, "repositoryPath", |x| {
                        x.as_str().is_some_and(|s| !s.is_empty())
                    }),
                    Some("create" | "list") => nonempty(v, "repositoryPath"),
                    _ => false,
                }
        }
        "set_ui_preferences" => {
            let p = &v["preferences"];
            p.is_object()
                && one(p, "locale", &["vi", "en"])
                && p["showTodoList"].is_boolean()
                && optional(p, "showThinking", V::is_boolean)
                && optional(p, "textAppearance", appearance)
                && color(&p["userBubbleColor"])
                && optional(p, "webKeywordColor", |x| x == "" || color(x))
                && optional(p, "maxRequestRetries", |x| {
                    safe(x) && x.as_f64().is_some_and(|n| (0.0..=5.0).contains(&n))
                })
        }
        "models_reserve" => v["namespaces"].as_array().is_some_and(|a| {
            a.len() <= 128
                && a.iter()
                    .all(|x| x.is_object() && st(x, "extensionId") && strings(&x["prefixes"]))
        }),
        "models_unregister" => extension(v, "extensionId"),
        "models_register" => {
            extension(v, "extensionId")
                && optional(v, "prefixes", |x| {
                    x.as_array().is_some_and(|a| {
                        !a.is_empty()
                            && a.len() <= 16
                            && a.iter().all(|x| {
                                x.as_str().is_some_and(|s| {
                                    s.strip_suffix('/').is_some_and(|s| {
                                        !s.is_empty()
                                            && s.bytes().all(|b| {
                                                b.is_ascii_lowercase()
                                                    || b.is_ascii_digit()
                                                    || b == b'-'
                                            })
                                    })
                                })
                            })
                    })
                })
                && v["models"].as_array().is_some_and(|a| {
                    !a.is_empty()
                        && a.len() <= 32
                        && a.iter().all(|x| {
                            x.is_object()
                                && ["model_id", "name", "active_endpoint", "credential_id"]
                                    .iter()
                                    .all(|k| st(x, k))
                                && nonempty(x, "provider_id")
                                && nonempty(x, "protocol_id")
                                && x["transport_id"] == "http_sse"
                                && safe(&x["context_limit"])
                                && safe(&x["compact_threshold"])
                                && x["include_thinking_in_history"].is_boolean()
                                && optional(x, "transcript", V::is_boolean)
                                && strings(&x["reasoning_efforts"])
                                && optional(x, "reasoning_effort", V::is_string)
                                && optional(x, "multimodal", strings)
                        })
                })
        }
        "workspace_access_decision"
        | "extension_deploy_decision"
        | "terminal_unsandboxed_decision" => conv() && nonempty(v, "requestId") && boolean("allow"),
        "panel_context"
        | "cancel"
        | "draft_queue_list"
        | "get_access"
        | "get_filesystem_mode"
        | "get_read_only_folders"
        | "get_host_loopback" => conv(),
        "list_directory" => {
            cid(v, "conversationId")
                && text(v, "path")
                    .is_some_and(|s| !s.is_empty() && len(s) <= 32767 && !s.contains('\0'))
        }
        "mcp_connect" => nonempty(v, "mcpId") && boolean("connected"),
        "mcp_create" => mcp_server(&v["server"]),
        "create" => {
            nonempty(v, "repositoryPath")
                && optional(v, "intentId", |x| x.as_str().is_some_and(|s| !s.is_empty()))
                && opt_bool("select")
        }
        "remember_repository" => nonempty(v, "repositoryPath") && opt_bool("selectNewChat"),
        "tool_dispatch_next" => size(v, 1),
        "tool_dispatch_started" | "tool_dispatch_result" => {
            let r = &v["result"];
            size(v, 3)
                && uuid(v, "id")
                && size(r, 2)
                && ((r["error"].is_null()
                    && if v["method"] == "tool_dispatch_started" {
                        r["value"] == true
                    } else {
                        r["value"].is_object()
                            && r["value"]["tool_call"].is_object()
                            && r["value"]["result_message"].is_object()
                    })
                    || (r.get("value") == Some(&V::Null) && row_error(&r["error"])))
        }
        "tool_dispatch_event" => {
            let e = &v["event"];
            size(v, 3)
                && uuid(v, "id")
                && e.is_object()
                && st(e, "package")
                && st(e, "type")
                && one(
                    e,
                    "level",
                    &["trace", "debug", "info", "warning", "error", "critical"],
                )
                && e["references"].as_array().is_some_and(|a| {
                    a.len() <= 128
                        && a.iter()
                            .all(|x| x.is_object() && st(x, "type") && st(x, "value"))
                })
                && e.get("data").is_some()
        }
        "rename_conversation" => {
            cid(v, "conversationId")
                && text(v, "title")
                    .is_some_and(|s| trimmed(s) && len(s) <= 100 && !s.contains('\0'))
        }
        "delete_conversation" | "get_conversation_database_path" => cid(v, "conversationId"),
        "pause" | "resume" => conv() && nonempty(v, "sendId"),
        "terminal_finish_early" => {
            cid(v, "conversationId")
                && sid(v, "sendId")
                && text(v, "toolCallId")
                    .is_some_and(|s| !s.is_empty() && len(s) <= 256 && !s.contains('\0'))
                && text(v, "terminalId").is_some_and(|s| {
                    s.strip_prefix("term-")
                        .is_some_and(|s| identifier(s, usize::MAX, false, false))
                })
                && optional(v, "message", |x| {
                    x.as_str()
                        .is_some_and(|s| len(s) <= 4096 && !s.contains('\0'))
                })
        }
        "undo_files" => conv() && sid(v, "sendId"),
        "copy_session_raw" => {
            cid(v, "conversationId")
                && sid(v, "sendId")
                && optional(v, "cursor", |x| {
                    x.as_str()
                        .is_some_and(|s| len(s) <= 512 && !s.contains('\0'))
                })
        }
        "rate_session" => {
            cid(v, "conversationId")
                && sid(v, "sendId")
                && (v.get("rating") == Some(&V::Null) || one(v, "rating", &["like", "dislike"]))
        }
        "confirm_draft" => {
            size(v, if v.get("requestId").is_some() { 4 } else { 3 })
                && only(v, &["method", "conversationId", "draftId", "requestId"])
                && conv()
                && nonempty(v, "draftId")
                && optional(v, "requestId", confirm_id)
        }
        "remove_draft" => conv() && nonempty(v, "draftId"),
        "edit_draft" => {
            conv()
                && nonempty(v, "draftId")
                && text(v, "text")
                    .is_some_and(|s| trimmed(s) && s.len() <= 65536 && !s.contains('\0'))
        }
        "set_collapsed_repositories" => v["paths"].as_array().is_some_and(|a| {
            a.len() <= 512
                && a.iter()
                    .all(|x| x.as_str().is_some_and(|s| !s.is_empty() && len(s) <= 4096))
        }),
        "set_access" => conv() && nonempty(v, "access"),
        "set_permission" => {
            conv()
                && match text(v, "field") {
                    Some("access") => nonempty(v, "value"),
                    Some("filesystem_mode") => mode(&v["value"]),
                    Some("host_loopback") => boolean("value"),
                    _ => false,
                }
        }
        "set_filesystem_mode" => conv() && mode(&v["mode"]),
        "set_host_loopback" => conv() && boolean("enabled"),
        "set_read_only_folders" => {
            conv()
                && v["paths"].as_array().is_some_and(|a| {
                    a.len() <= 256
                        && a.iter()
                            .all(|x| x.as_str().is_some_and(|s| trimmed(s) && !s.contains('\0')))
                })
        }
        "queue_draft" => {
            let i = &v["input"];
            i.is_object()
                && nonempty(i, "id")
                && nonempty(i, "conversationId")
                && text(i, "text").is_some_and(trimmed)
                && ["items", "images", "type"]
                    .iter()
                    .all(|k| i.get(k).is_none())
        }
        "send" => {
            let i = &v["input"];
            i.is_object()
                && i["type"] == "send"
                && nonempty(i, "id")
                && nonempty(i, "conversationId")
                && text(i, "text").is_some_and(|s| {
                    trimmed(s)
                        || i["images"].as_array().is_some_and(|a| !a.is_empty())
                        || i["mcpMentions"].as_array().is_some_and(|a| !a.is_empty())
                })
                && optional(i, "mcpMentions", mentions)
                && optional(i, "images", |x| {
                    x.as_array()
                        .is_some_and(|a| a.len() <= 10 && a.iter().all(image))
                })
                && model_items(&i["items"])
        }
        "composer_snapshot" => conv() && view() && model_items(&v["items"]),
        "open" => conv() && view() && opt_bool("secondary"),
        "resync" | "release_view" => conv() && view(),
        "page" => {
            conv()
                && view()
                && v["page"].is_object()
                && v["page"]["type"] == "page"
                && safe(&v["page"]["requestId"])
                && one(&v["page"], "direction", &["older", "newer"])
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn differential_against_public_typescript_contract() {
        let node = std::env::var_os("HH_TEST_NODE").unwrap_or_else(|| "node".into());
        let path =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("test/desktop-request-cases.mjs");
        let output = std::process::Command::new(node)
            .arg(path)
            .output()
            .expect("Node baseline oracle");
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let cases: Vec<V> = serde_json::from_slice(&output.stdout).unwrap();
        assert!(cases.len() > 1000);
        let mut differences = Vec::new();
        for case in &cases {
            let expected = case["valid"].as_bool().unwrap();
            let actual = valid_request(&case["request"]);
            if expected != actual {
                differences.push(case.clone());
            }
        }
        assert!(
            differences.is_empty(),
            "{} differences / {} cases: {}",
            differences.len(),
            cases.len(),
            serde_json::to_string(&differences).unwrap()
        );
        println!("{} exact TS/Rust request-validation cases", cases.len());
    }
}
