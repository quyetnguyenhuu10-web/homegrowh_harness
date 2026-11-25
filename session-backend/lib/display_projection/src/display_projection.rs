//! Root-owned copy of the original durable-event display reducer. All prior rows and terminal
//! history are explicit read-only capabilities; no durable completion is inferred.
//! The unused alternate historical projector is intentionally not a second owner.
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireText, WireValue as W},
    retry_parser::{RetryKind, parse_retry_event},
    text_transcript::TextChannel,
    tool_presentation_dispatcher::tool_row_id,
    tool_status_parser::ToolStatusParser,
};
use futures_util::future::BoxFuture;
use indexmap::{IndexMap, IndexSet};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, sync::Arc};

pub type DisplayResult<T> = Result<T, WireHhError>;
fn fault(op: &str, message: impl Into<String>) -> WireHhError {
    HhError::new("desktop", op, "protocol_error", message).into()
}
fn err(message: impl Into<String>) -> WireHhError {
    fault("display_projection", message)
}
fn data_error(op: &str, message: &str, data: W) -> WireHhError {
    let mut e = fault(op, message);
    e.data.push(data);
    e
}
fn st(s: &str) -> W {
    W::String(s.into())
}
fn tx(s: &WireText) -> W {
    W::String(s.clone())
}
fn num(n: u64) -> W {
    serde_json::json!(n).into()
}
fn obj<const N: usize>(p: [(&str, W); N]) -> W {
    W::Object(p.into_iter().map(|(k, v)| (k.into(), v)).collect())
}
fn put(o: &mut W, k: &str, v: W) {
    if let W::Object(m) = o {
        m.insert(k.into(), v);
    }
}
fn text<'a>(v: &'a W, k: &str) -> Option<&'a WireText> {
    v.get(k).and_then(W::as_text)
}
fn string<'a>(v: &'a W, k: &str) -> Option<&'a str> {
    v.get(k).and_then(W::as_str)
}
fn string_nonempty(v: &W, k: &str) -> bool {
    text(v, k).is_some_and(|s| !s.utf16().is_empty())
}
fn number(v: &W) -> Option<f64> {
    let n = v.as_number()?;
    n.js_number()
        .or_else(|| n.native_number().and_then(|n| n.as_f64()))
}
fn safe(v: &W) -> Option<u64> {
    v.as_number()?.safe_u64()
}
fn n(v: &W, k: &str) -> Option<u64> {
    v.get(k).and_then(safe)
}
fn positive(v: &W, k: &str) -> Option<u64> {
    n(v, k).filter(|n| *n > 0)
}
fn nonnull(v: Option<&W>) -> Option<&W> {
    v.filter(|v| !v.is_null())
}
fn stamp(value: Option<&W>) -> DisplayResult<u64> {
    let number = value.and_then(|v| {
        if let Some(s) = v.as_str() {
            let s = s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
            if s.is_empty() {
                return Some(0.0);
            }
            if let Some(d) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
                return u64::from_str_radix(d, 16).ok().map(|n| n as f64);
            }
            if let Some(d) = s.strip_prefix("0b").or_else(|| s.strip_prefix("0B")) {
                return u64::from_str_radix(d, 2).ok().map(|n| n as f64);
            }
            if let Some(d) = s.strip_prefix("0o").or_else(|| s.strip_prefix("0O")) {
                return u64::from_str_radix(d, 8).ok().map(|n| n as f64);
            }
            s.parse::<f64>().ok()
        } else {
            number(v)
        }
    });
    number
        .filter(|n| n.is_finite() && *n >= 0.0 && *n <= 9_007_199_254_740_991.0 && n.fract() == 0.0)
        .map(|n| n as u64)
        .ok_or_else(|| err("Invalid event timestamp"))
}
fn decimal(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}
fn positive_decimal(s: &str) -> bool {
    decimal(s) && !s.starts_with('0')
}
fn position(v: &W) -> DisplayResult<WireText> {
    // The JSONL bridge's positive decimal cursor is explicit native provenance.
    if let Some(s) = v
        .get("row_position")
        .and_then(W::as_text)
        .filter(|s| s.as_str().is_some_and(positive_decimal))
    {
        return Ok(s.clone());
    }
    n(v, "row_position")
        .filter(|n| *n > 0)
        .map(|n| WireText::from(n.to_string()))
        .ok_or_else(|| err("Event has no durable row_position"))
}
pub fn reference<'a>(event: &'a W, name: &str) -> Option<&'a WireText> {
    event
        .get("references")?
        .as_array()?
        .iter()
        .find(|r| string(r, "type") == Some(name))
        .and_then(|r| text(r, "value"))
}
fn concat(parts: &[&WireText], separator: &str) -> WireText {
    let mut out = Vec::new();
    for (i, p) in parts.iter().enumerate() {
        if i != 0 {
            out.extend(separator.encode_utf16());
        }
        out.extend_from_slice(&p.utf16());
    }
    WireText::from_utf16(out)
}
pub fn text_row_id(
    owner: &WireText,
    run: &WireText,
    stream: &WireText,
    channel: TextChannel,
) -> WireText {
    let channel = if channel == TextChannel::Content {
        "content"
    } else {
        "reasoning"
    };
    let json = W::Array(vec![tx(owner), tx(run), tx(stream), st(channel)]).to_json();
    format!("text-{:x}", Sha256::digest(json.as_bytes())).into()
}
pub fn duration_id(owner: &WireText, run: &WireText) -> WireText {
    format!(
        "session-duration:{}",
        W::Array(vec![tx(owner), tx(run)]).to_json()
    )
    .into()
}
fn compound(prefix: &str, owner: &WireText, run: &WireText, last: &WireText) -> WireText {
    concat(&[&WireText::from(prefix), owner, run, last], ":")
}
fn same(a: &W, b: &W) -> bool {
    a.to_json() == b.to_json()
}
fn type_is(row: &W, t: &str) -> bool {
    string(row, "type") == Some(t)
}
fn tool_is(row: &W, t: &str) -> bool {
    type_is(row, "tool") && string(row, "name") == Some(t)
}
fn lifecycle(row: &W) -> Option<&W> {
    row.get("lifecycle")
}
fn payload(row: &W) -> Option<&W> {
    row.get("payload")
}
fn prev_start(row: Option<&W>, fallback: u64) -> u64 {
    row.and_then(lifecycle)
        .and_then(|l| n(l, "startedAtMs"))
        .unwrap_or(fallback)
}
fn make_tool(
    id: &WireText,
    name: &str,
    payload: W,
    status: &str,
    start: u64,
    end: Option<u64>,
) -> W {
    let mut life = obj([("status", st(status)), ("startedAtMs", num(start))]);
    if let Some(end) = end {
        put(&mut life, "finishedAtMs", num(end));
    }
    obj([
        ("id", tx(id)),
        ("type", st("tool")),
        ("name", st(name)),
        ("payload", payload),
        ("lifecycle", life),
    ])
}
fn duration(owner: &WireText, run: &WireText, first: u64, end: u64, start: Option<u64>) -> W {
    let mut row = obj([
        ("id", tx(&duration_id(owner, run))),
        ("type", st("session_duration")),
        ("sendId", tx(run)),
        ("firstAiRowAtMs", num(first)),
        ("sessionEndedAtMs", num(end)),
    ]);
    if let Some(start) = start {
        put(&mut row, "sendStartedAtMs", num(start));
    }
    row
}
pub fn display_payload_types(document: &W) -> DisplayResult<Vec<WireText>> {
    let events = document
        .get("events")
        .and_then(W::as_object)
        .ok_or_else(|| err("Missing tool event selectors"))?;
    let mut types: IndexSet<WireText> = [
        "user_message",
        "content_snapshot",
        "reasoning_snapshot",
        "generated_image",
        "file_changes",
        "file_undo_update",
        "started",
        "summary_snapshot",
        "first_ai_row_started",
        "session_finished",
        "session_failed",
        "summary_started",
        "summary_finished",
        "summary_failed",
        "terminal_exited",
        "cancel_started",
        "cancel_finished",
        "cancel_failed",
        "request_retry_started",
        "request_retry_attempt_failed",
        "request_retry_exhausted",
        "request_retry_failed",
        "request_retry_finished",
        "retry_waiting",
        "retry_display_settled",
    ]
    .into_iter()
    .map(WireText::from)
    .collect();
    for key in ["snapshot", "result"] {
        let m = events
            .get(&WireText::from(key))
            .and_then(|v| v.get("match"));
        let literal = m
            .and_then(|m| text(m, "type"))
            .filter(|t| !t.utf16().is_empty())
            .ok_or_else(|| {
                data_error(
                    "display_projection",
                    "Tool event selector needs a literal type",
                    obj([("key", st(key))]),
                )
            })?;
        types.insert(literal.clone());
        if let Some(a) = m
            .and_then(|m| m.get("additionalTypes"))
            .and_then(W::as_array)
        {
            for v in a
                .iter()
                .filter_map(W::as_text)
                .filter(|v| !v.utf16().is_empty())
            {
                types.insert(v.clone());
            }
        }
    }
    Ok(types.into_iter().collect())
}
pub fn is_display_event(v: &W) -> bool {
    // Exact decimal positions are admitted only as restored bridge cursors.
    position(v).is_ok()
        && v.get("timestamp_ms")
            .is_some_and(|v| v.as_text().is_some() || safe(v).is_some())
}
pub fn is_display_tool(v: &W) -> bool {
    [
        "id",
        "run_id",
        "turn_id",
        "call_id",
        "snapshot_position",
        "name",
    ]
    .iter()
    .all(|k| string_nonempty(v, k))
        && string(v, "snapshot_position").is_some_and(decimal)
        && v.get("arguments").is_some_and(|v| v.as_object().is_some())
        && v.get("terminal_id").is_none_or(|v| v.as_text().is_some())
        && v.get("command_id")
            .is_none_or(|v| safe(v).is_some_and(|n| n > 0))
}
fn valid_image(v: &W) -> bool {
    string(v, "id").is_some_and(|s| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    }) && text(v, "mime").is_some()
        && positive(v, "size").is_some()
}
/// Chat copy of the Desktop public DTO guard used on persisted rows only.
pub fn is_render_item(v: &W) -> bool {
    if !string_nonempty(v, "id") {
        return false;
    }
    match string(v, "type") {
        Some("session_duration") => {
            string_nonempty(v, "sendId")
                && n(v, "firstAiRowAtMs")
                    .zip(n(v, "sessionEndedAtMs"))
                    .is_some_and(|(a, b)| a <= b)
                && v.get("sendStartedAtMs").is_none_or(|x| {
                    safe(x)
                        .zip(n(v, "sessionEndedAtMs"))
                        .is_some_and(|(a, b)| a <= b)
                })
                && v.get("finalized").is_none_or(|v| v.as_bool().is_some())
                && v.get("rating")
                    .is_none_or(|v| v.is_null() || matches!(v.as_str(), Some("like" | "dislike")))
        }
        Some("file_changes") => {
            let Some(undo) = v.get("undo") else {
                return false;
            };
            text(v, "conversationId").is_some()
                && text(v, "sendId").is_some()
                && v.get("files").and_then(W::as_array).is_some_and(|files| {
                    files.iter().all(|f| {
                        text(f, "path").is_some()
                            && ["additions", "deletions", "edits"]
                                .iter()
                                .all(|k| f.get(k).and_then(W::as_number).is_some())
                    })
                })
                && ["additions", "deletions"]
                    .iter()
                    .all(|k| v.get(k).and_then(W::as_number).is_some())
                && matches!(
                    string(undo, "status"),
                    Some("idle" | "running" | "settled" | "completed")
                )
                && undo.get("history").and_then(W::as_array).is_some()
                && undo.get("attempts").is_none_or(|a| {
                    a.as_array().is_some_and(|a| {
                        a.iter().all(|a| {
                            string_nonempty(a, "id")
                                && a.get("startedAt")
                                    .and_then(number)
                                    .is_some_and(f64::is_finite)
                                && matches!(
                                    string(a, "status"),
                                    Some("running" | "settled" | "completed")
                                )
                                && a.get("results").and_then(W::as_array).is_some()
                        })
                    })
                })
        }
        Some("generated_image") => v.get("images").and_then(W::as_array).is_some_and(|a| {
            a.iter().all(valid_image)
                && match v.get("status") {
                    None => !a.is_empty(),
                    Some(s) => match s.as_str() {
                        Some("completed") => !a.is_empty(),
                        Some("running" | "generating" | "failed") => a.is_empty(),
                        _ => false,
                    },
                }
        }),
        Some("tool") => {
            text(v, "name").is_some() && v.get("payload").and_then(W::as_object).is_some()
        }
        Some("user" | "reply" | "thinking") => text(v, "content").is_some(),
        _ => false,
    }
}
pub fn generated_image_row(
    owner: &WireText,
    run: &WireText,
    event: &W,
) -> DisplayResult<Option<W>> {
    if string(event, "source") != Some("chat_workspace")
        || string(event, "type") != Some("generated_image")
    {
        return Ok(None);
    }
    let Some(d) = event.get("data") else {
        return Ok(None);
    };
    let Some(id) = text(d, "output_item_id").filter(|s| !s.utf16().is_empty()) else {
        return Ok(None);
    };
    let Some(images) = d.get("images").and_then(W::as_array) else {
        return Ok(None);
    };
    let status = nonnull(d.get("status")).map_or(Some("completed"), W::as_str);
    let status = status
        .filter(|s| matches!(*s, "running" | "generating" | "completed" | "failed"))
        .ok_or_else(|| err("Generated image event has invalid lifecycle"))?;
    if (status == "completed") == images.is_empty() {
        return Err(err(
            "Generated image lifecycle does not match asset availability",
        ));
    }
    if !images.iter().all(valid_image) {
        return Err(err("Generated image event has invalid asset metadata"));
    }
    Ok(Some(obj([
        ("id", tx(&compound("generated-image", owner, run, id))),
        ("type", st("generated_image")),
        ("status", st(status)),
        ("images", W::Array(images.to_vec())),
    ])))
}
fn result_view(v: &W) -> DisplayResult<W> {
    let Some(success) = v.get("success").and_then(W::as_bool) else {
        return Err(err("Invalid persisted tool ResultView"));
    };
    let Some(message) = text(v, "failureMessage") else {
        return Err(err("Invalid persisted tool ResultView"));
    };
    let Some(value) = v.get("value") else {
        return Err(err("Invalid persisted tool ResultView"));
    };
    let Some(error) = v.get("error") else {
        return Err(err("Invalid persisted tool ResultView"));
    };
    let mut out = obj([
        ("success", W::Bool(success)),
        ("failureMessage", tx(message)),
        ("value", value.clone()),
        ("error", error.clone()),
    ]);
    for k in ["rawContent", "imageSrc"] {
        if let Some(t) = text(v, k) {
            put(&mut out, k, tx(t));
        }
    }
    if let Some(images) = v.get("images") {
        let images = images
            .as_array()
            .ok_or_else(|| err("Invalid persisted tool image sources"))?;
        let images = images
            .iter()
            .map(|i| {
                text(i, "src")
                    .filter(|s| !s.utf16().is_empty())
                    .map(|s| obj([("src", tx(s))]))
                    .ok_or_else(|| err("Invalid persisted tool image sources"))
            })
            .collect::<DisplayResult<Vec<_>>>()?;
        put(&mut out, "images", W::Array(images));
    }
    Ok(out)
}
pub fn cancel_row_id(
    owner: &WireText,
    run: &WireText,
    command: &WireText,
) -> DisplayResult<WireText> {
    if !command.as_str().is_some_and(positive_decimal) {
        return Err(fault(
            "cancel",
            "Cancel command identity must be a positive integer",
        ));
    }
    Ok(compound("cancel", owner, run, command))
}
pub fn pending_cancel_row(
    owner: &WireText,
    run: &WireText,
    command: &WireText,
    start: u64,
) -> DisplayResult<W> {
    Ok(make_tool(
        &cancel_row_id(owner, run, command)?,
        "cancel",
        obj([("status", st("running"))]),
        "running",
        start,
        None,
    ))
}
fn positive_id(v: &W) -> Option<WireText> {
    if let Some(s) = v
        .as_text()
        .filter(|s| s.as_str().is_some_and(positive_decimal))
    {
        Some(s.clone())
    } else {
        safe(v)
            .filter(|v| *v > 0)
            .map(|n| WireText::from(n.to_string()))
    }
}
pub fn cancel_row(
    owner: &WireText,
    run: &WireText,
    event: &W,
    at: u64,
    previous: Option<&W>,
) -> DisplayResult<Option<W>> {
    if string(event, "source") != Some("sessions_v2") {
        return Ok(None);
    }
    let status = match string(event, "type") {
        Some("cancel_started") => "running",
        Some("cancel_finished") => "completed",
        Some("cancel_failed") => "failed",
        _ => return Ok(None),
    };
    let d = event.get("data").ok_or_else(|| {
        fault(
            "cancel",
            "Native Cancel event has no valid command identity",
        )
    })?;
    let command = d.get("command_id").and_then(positive_id).ok_or_else(|| {
        fault(
            "cancel",
            "Native Cancel event has no valid command identity",
        )
    })?;
    let mut payload = obj([("status", st(status))]);
    if status == "failed"
        && let Some(v) = d.get("error")
    {
        put(&mut payload, "error", v.clone());
    }
    Ok(Some(make_tool(
        &cancel_row_id(owner, run, &command)?,
        "cancel",
        payload,
        status,
        prev_start(previous.filter(|p| type_is(p, "tool")), at),
        (status != "running").then_some(at),
    )))
}
pub fn retry_row_id(owner: &WireText, run: &WireText, origin: &WireText) -> WireText {
    compound("retry", owner, run, origin)
}
fn retry_previous(previous: Option<&W>) -> Option<&W> {
    previous.filter(|p| tool_is(p, "retry"))
}
fn retry_status(previous: Option<&W>) -> Option<&str> {
    previous
        .and_then(lifecycle)
        .and_then(|l| string(l, "status"))
}
fn retry_count(previous: Option<&W>) -> u64 {
    previous
        .and_then(payload)
        .and_then(|p| n(p, "attempt"))
        .unwrap_or(0)
}
fn prior_fields(target: &mut W, previous: Option<&W>, fields: &[&str]) {
    if let Some(p) = previous.and_then(payload) {
        for k in fields {
            if let Some(v) = p.get(k).filter(|v| v.as_number().is_some()) {
                put(target, k, v.clone());
            }
        }
    }
}
fn retry_payload(status: &str, attempt: u64, maximum: u64, turn: &WireText) -> W {
    obj([
        ("status", st(status)),
        ("attempt", num(attempt)),
        ("maximum", num(maximum)),
        ("turnId", tx(turn)),
    ])
}
pub fn retry_model_confirmed(event: &W, previous: Option<&W>) -> bool {
    string(event, "source") == Some("sessions_v2")
        && string(event, "type") == Some("model_response_started")
        && event
            .get("data")
            .and_then(|d| positive(d, "turn_id"))
            .is_some_and(|turn| {
                retry_previous(previous).is_some_and(|p| {
                    retry_status(Some(p)) == Some("running")
                        && payload(p).and_then(|p| string(p, "turnId"))
                            == Some(turn.to_string().as_str())
                })
            })
}
pub fn retry_event_row_id(
    owner: &WireText,
    run: &WireText,
    event: &W,
) -> DisplayResult<Option<WireText>> {
    if string(event, "source") == Some("sessions_v2")
        && string(event, "type") == Some("request_retry_attempt_failed")
    {
        if let Some(origin) = event
            .get("data")
            .and_then(|d| d.get("origin_turn_id"))
            .and_then(number)
        {
            return Ok(Some(retry_row_id(
                owner,
                run,
                &WireText::from(ryu_js::Buffer::new().format(origin).to_string()),
            )));
        }
    }
    Ok(parse_retry_event(event)?.map(|r| retry_row_id(owner, run, &r.origin_turn_id.into())))
}
pub fn retry_attempt_failure_row(
    owner: &WireText,
    run: &WireText,
    event: &W,
    at: u64,
    previous: Option<&W>,
) -> DisplayResult<Option<W>> {
    if string(event, "source") != Some("sessions_v2")
        || string(event, "type") != Some("request_retry_attempt_failed")
    {
        return Ok(None);
    }
    let d = event
        .get("data")
        .filter(|v| v.as_object().is_some())
        .ok_or_else(|| fault("retry", "Missing native retry failure data"))?;
    let (Some(turn), Some(origin), Some(attempt), Some(maximum)) = (
        positive(d, "turn_id"),
        positive(d, "origin_turn_id"),
        positive(d, "attempt"),
        positive(d, "maximum"),
    ) else {
        return Err(fault("retry", "Invalid native retry failure proof"));
    };
    if maximum < 2
        || maximum > 100
        || attempt >= maximum
        || !d.get("error").is_some_and(|e| {
            text(e, "message").is_some() && e.get("causes").and_then(W::as_array).is_some()
        })
    {
        return Err(fault("retry", "Invalid native retry failure proof"));
    }
    let prev = retry_previous(previous);
    if matches!(retry_status(prev), Some("completed" | "failed")) || retry_count(prev) > attempt {
        return Ok(None);
    }
    let turn = prev
        .and_then(payload)
        .and_then(|p| text(p, "turnId"))
        .cloned()
        .unwrap_or_else(|| turn.to_string().into());
    let mut p = retry_payload("running", retry_count(prev), maximum, &turn);
    if prev
        .and_then(payload)
        .is_some_and(|p| n(p, "upcomingAttempt").is_some() && n(p, "waitUntilMs").is_some())
    {
        prior_fields(&mut p, prev, &["upcomingAttempt", "waitUntilMs"]);
    }
    put(&mut p, "lastFailedAttempt", num(attempt));
    Ok(Some(make_tool(
        &retry_row_id(owner, run, &origin.to_string().into()),
        "retry",
        p,
        "running",
        prev_start(prev, at),
        None,
    )))
}
pub fn retry_waiting_row(
    owner: &WireText,
    run: &WireText,
    event: &W,
    at: u64,
    previous: Option<&W>,
) -> DisplayResult<Option<W>> {
    if string(event, "source") != Some("chat_workspace")
        || string(event, "type") != Some("retry_waiting")
    {
        return Ok(None);
    }
    let d = event
        .get("data")
        .filter(|v| v.as_object().is_some())
        .ok_or_else(|| fault("retry", "Missing retry_waiting data"))?;
    let (Some(upcoming), Some(maximum), Some(wait), Some(failed), Some(origin)) = (
        positive(d, "upcoming_attempt"),
        positive(d, "maximum"),
        n(d, "wait_until_ms"),
        text(d, "failed_turn_id").filter(|s| s.as_str().is_some_and(positive_decimal)),
        text(d, "origin_turn_id").filter(|s| s.as_str().is_some_and(positive_decimal)),
    ) else {
        return Err(fault("retry", "Invalid retry_waiting event"));
    };
    if upcoming > maximum || maximum > 100 || wait < at {
        return Err(fault("retry", "Invalid retry_waiting event"));
    }
    let prev = retry_previous(previous);
    let count = retry_count(prev);
    if matches!(retry_status(prev), Some("completed" | "failed")) || count >= upcoming {
        return Ok(None);
    }
    let mut p = retry_payload("running", count, maximum, failed);
    put(&mut p, "waitUntilMs", num(wait));
    put(&mut p, "upcomingAttempt", num(upcoming));
    prior_fields(&mut p, prev, &["lastFailedAttempt"]);
    Ok(Some(make_tool(
        &retry_row_id(owner, run, origin),
        "retry",
        p,
        "running",
        prev_start(prev, at),
        None,
    )))
}
pub fn pending_retry_row(
    owner: &WireText,
    run: &WireText,
    upcoming: u64,
    maximum: u64,
    failed: &WireText,
    origin: &WireText,
    previous: Option<&W>,
    wait_ms: Option<u64>,
    at: u64,
) -> DisplayResult<W> {
    let prev = retry_previous(previous);
    let count = retry_count(prev);
    if upcoming == 0 || upcoming > maximum || count >= upcoming {
        return Err(fault("retry", "Invalid pending retry attempt"));
    }
    let mut p = retry_payload("running", count, maximum, failed);
    if let Some(ms) = wait_ms {
        put(
            &mut p,
            "waitUntilMs",
            num(at
                .checked_add(ms)
                .ok_or_else(|| fault("retry", "Invalid retry deadline"))?),
        );
        put(&mut p, "upcomingAttempt", num(upcoming));
    }
    prior_fields(&mut p, prev, &["lastFailedAttempt"]);
    Ok(make_tool(
        &retry_row_id(owner, run, origin),
        "retry",
        p,
        "running",
        prev_start(prev, at),
        None,
    ))
}
pub fn retry_row(
    owner: &WireText,
    run: &WireText,
    event: &W,
    at: u64,
    previous: Option<&W>,
) -> DisplayResult<Option<W>> {
    let Some(r) = parse_retry_event(event)? else {
        return Ok(None);
    };
    let prev = retry_previous(previous);
    if matches!(retry_status(prev), Some("completed" | "failed")) || retry_count(prev) > u64::from(r.attempt) {
        return Ok(None);
    }
    if r.kind == RetryKind::Finished
        && prev.and_then(payload).and_then(|p| string(p, "turnId")) != Some(r.turn_id.as_str())
    {
        return Ok(None);
    }
    if r.kind == RetryKind::Failed && prev.is_none() {
        return Ok(None);
    }
    let status = match r.kind {
        RetryKind::Started => "running",
        RetryKind::Finished => "completed",
        RetryKind::Failed => "failed",
    };
    let mut p = retry_payload(
        status,
        r.attempt.into(),
        r.maximum.into(),
        &r.turn_id.into(),
    );
    if r.kind == RetryKind::Started
        && prev.and_then(payload).is_some_and(|p| {
            n(p, "upcomingAttempt").is_some_and(|n| n > u64::from(r.attempt))
                && n(p, "waitUntilMs").is_some()
        })
    {
        prior_fields(&mut p, prev, &["upcomingAttempt", "waitUntilMs"]);
    }
    prior_fields(&mut p, prev, &["lastFailedAttempt"]);
    Ok(Some(make_tool(
        &retry_row_id(owner, run, &r.origin_turn_id.into()),
        "retry",
        p,
        status,
        prev_start(prev, at),
        (status != "running").then_some(at),
    )))
}
pub fn retry_settled_row(owner: &WireText, run: &WireText, event: &W) -> DisplayResult<Option<W>> {
    if string(event, "source") != Some("chat_workspace")
        || string(event, "type") != Some("retry_display_settled")
    {
        return Ok(None);
    }
    let Some(row) = event
        .get("data")
        .and_then(|d| d.get("row"))
        .filter(|r| is_render_item(r))
    else {
        return Ok(None);
    };
    let prefix = compound("retry", owner, run, &"".into());
    if !tool_is(row, "retry")
        || !text(row, "id").is_some_and(|id| id.utf16().starts_with(&prefix.utf16()))
        || !payload(row)
            .is_some_and(|p| matches!(string(p, "status"), Some("completed" | "failed")))
    {
        return Err(fault("retry", "Invalid retry_display_settled row"));
    }
    Ok(Some(row.clone()))
}
pub fn summary_row(
    owner: &WireText,
    run: &WireText,
    event: &W,
    at: u64,
    previous: Option<&W>,
) -> DisplayResult<Option<W>> {
    let t = string(event, "type");
    let native = string(event, "source") == Some("sessions_v2")
        && matches!(
            t,
            Some("summary_started" | "summary_finished" | "summary_failed")
        );
    let provider = string(event, "source") == Some("provider")
        && matches!(t, Some("started" | "summary_snapshot"));
    let Some(d) = event
        .get("data")
        .filter(|d| string(d, "phase") == Some("summary"))
    else {
        return Ok(None);
    };
    if !native && !provider {
        return Ok(None);
    }
    let stream = reference(event, "stream_id")
        .filter(|v| !v.utf16().is_empty())
        .ok_or_else(|| fault("summary", "Summary event has no native stream_id"))?;
    let id = compound("summary", owner, run, stream);
    // A Native terminal proof may refine a provider snapshot's clock, but
    // neither provider replay nor a delayed Native start can reopen a row.
    if (provider || t == Some("summary_started"))
        && previous.is_some_and(|p| {
            tool_is(p, "summary")
                && lifecycle(p).and_then(|l| string(l, "status")) != Some("running")
        })
    {
        return Ok(None);
    }
    let status = match t {
        Some("summary_failed") => "failed",
        Some("summary_finished" | "summary_snapshot") => "completed",
        _ => "running",
    };
    let native_start = n(d, "started_at_ms").filter(|n| *n <= at);
    let native_duration = n(d, "duration_ms").filter(|n| *n <= at);
    let started = if status == "completed" && native_duration.is_some() {
        at - native_duration.unwrap()
    } else {
        prev_start(
            previous.filter(|p| type_is(p, "tool") && text(p, "id") == Some(&id)),
            native_start.unwrap_or(at),
        )
    };
    Ok(Some(make_tool(
        &id,
        "summary",
        obj([("status", st(status))]),
        status,
        started,
        (status != "running").then_some(at),
    )))
}

#[derive(Debug, Clone, Default)]
pub struct ToolIdentity {
    pub run_id: Option<WireText>,
    pub turn_id: Option<WireText>,
    pub call_id: Option<WireText>,
    pub terminal_id: Option<WireText>,
    pub command_id: Option<u64>,
}
/// Read-only external ownership. Row/tool cache access may be absent for
/// a cold replay; terminal history always comes from the actual Root peer.
pub trait DisplayAccess: Send + Sync {
    fn tool(&self, id: ToolIdentity) -> BoxFuture<'_, DisplayResult<Option<W>>>;
    fn row(&self, id: WireText) -> BoxFuture<'_, DisplayResult<Option<W>>>;
    fn terminal(&self, id: WireText, command_id: u64) -> BoxFuture<'_, DisplayResult<W>>;
}
#[derive(Clone, Debug)]
pub struct DisplayTerminalChange {
    pub terminal_id: WireText,
    pub command_id: u64,
    pub revision: WireText,
}
pub struct DisplayProjection {
    owner: WireText,
    parser: Arc<ToolStatusParser>,
    access: Arc<dyn DisplayAccess>,
    rows: IndexMap<WireText, W>,
    tools: IndexMap<WireText, W>,
    retracted_runs: HashSet<WireText>,
    now: Box<dyn Fn() -> u64 + Send + Sync>,
}
fn tool_matches(tool: &W, id: &ToolIdentity) -> bool {
    if let Some(terminal) = &id.terminal_id {
        if text(tool, "terminal_id") == Some(terminal) && n(tool, "command_id") == id.command_id {
            return true;
        }
        if let Some(value) = tool.get("result").and_then(|r| r.get("value"))
            && let Some(commands) = value.get("commands").and_then(W::as_array)
        {
            return commands.iter().any(|entry| {
                let t = nonnull(entry.get("terminalId"))
                    .or_else(|| nonnull(entry.get("terminal_id")))
                    .or_else(|| value.get("terminalId"))
                    .and_then(W::as_text);
                let c = nonnull(entry.get("commandId"))
                    .or_else(|| nonnull(entry.get("command_id")))
                    .map(safe)
                    .unwrap_or(Some(1));
                t == Some(terminal) && c == id.command_id
            });
        }
        false
    } else {
        text(tool, "run_id") == id.run_id.as_ref()
            && text(tool, "call_id") == id.call_id.as_ref()
            && id
                .turn_id
                .as_ref()
                .is_none_or(|t| text(tool, "turn_id") == Some(t))
    }
}
/// Decode a raw Root snapshot using the same Chat projection identity as a
/// snapshot inside the current range. Root does not construct display rows.
pub fn lookup_tool_snapshot(owner:&WireText, parser:&ToolStatusParser, event:&W, identity:&ToolIdentity) -> DisplayResult<W> {
    let parsed=parser.parse(event)?.filter(|v|string(v,"kind")==Some("snapshot"))
        .ok_or_else(||err("Lookup returned a non-snapshot tool event"))?;
    let run=reference(event,"desktop_run_id").cloned().ok_or_else(||err("Lookup snapshot lacks Send identity"))?;
    let call=text(&parsed,"callId").ok_or_else(||err("Lookup snapshot lacks call identity"))?.clone();
    let turn=text(&parsed,"turnId").ok_or_else(||err("Lookup snapshot lacks turn identity"))?.clone();
    let id=WireText::from(tool_row_id(owner,&run,&turn,&call));
    let tool=obj([
        ("id",tx(&id)),("run_id",tx(&run)),("turn_id",tx(&turn)),("call_id",tx(&call)),
        ("snapshot_position",tx(&position(event)?)),("name",parsed.get("name").ok_or_else(||err("Lookup snapshot lacks name"))?.clone()),
        ("arguments",parsed.get("arguments").ok_or_else(||err("Lookup snapshot lacks arguments"))?.clone()),
    ]);
    if !tool_matches(&tool,identity) { return Err(err("Lookup returned mismatched tool identity")); }
    Ok(tool)
}
fn batch_value<'a>(name: &str, result: Option<&'a W>) -> Option<&'a W> {
    if !matches!(name, "TerminalRun" | "TerminalWrite") {
        return None;
    }
    result?
        .get("value")
        .filter(|v| v.get("batch").and_then(W::as_bool) == Some(true))
}
fn history_valid(v: &W) -> bool {
    text(v, "ansiBase64").is_some() && v.get("completed").and_then(W::as_bool).is_some()
        && match (v.get("startedAtMs"),v.get("finishedAtMs")) {
            (None,None) => true,
            (Some(s),Some(e)) => v.get("completed").and_then(W::as_bool)==Some(true)
                && safe(s).zip(safe(e)).is_some_and(|(s,e)|s<=e),
            _ => false,
        }
}
fn update_native_identity(tool: &mut W, parser: &ToolStatusParser) -> DisplayResult<()> {
    let name = string(tool, "name")
        .ok_or_else(|| err("Invalid persisted tool correlation"))?
        .to_owned();
    let args = tool
        .get("arguments")
        .ok_or_else(|| err("Invalid persisted tool correlation"))?;
    if !parser.has_tool(&name, None)
        || string(&parser.project(&name, args, None, None, None)?, "lifecycle")
            != Some("terminal_command")
    {
        return Ok(());
    }
    let Some(value) = tool
        .get("result")
        .and_then(|r| r.get("value"))
        .filter(|v| v.as_object().is_some())
    else {
        return Ok(());
    };
    let terminal = nonnull(value.get("terminal_id")).or_else(|| nonnull(value.get("terminalId")));
    let cmd = nonnull(value.get("command_id")).or_else(|| nonnull(value.get("commandId")));
    let native = if matches!(name.as_str(), "TerminalRun" | "TerminalWrite")
        && value.get("batch").and_then(W::as_bool) == Some(true)
    {
        let entries = value
            .get("commands")
            .and_then(W::as_array)
            .filter(|a| !a.is_empty())
            .ok_or_else(|| err("Terminal batch lacks native commands"))?;
        entries.iter().find_map(|entry| {
            if entry.as_object().is_none() || string(entry, "status") == Some("failed") {
                return None;
            }
            let id = nonnull(entry.get("terminalId"))
                .or_else(|| nonnull(entry.get("terminal_id")))
                .or(terminal)?
                .as_text()?
                .clone();
            let c = nonnull(entry.get("commandId"))
                .or_else(|| nonnull(entry.get("command_id")))
                .cloned()
                .unwrap_or_else(|| num(1));
            Some((id, c))
        })
    } else if terminal.is_some() || cmd.is_some() {
        let id = terminal
            .and_then(W::as_text)
            .ok_or_else(|| err("Invalid native terminal identity"))?;
        if cmd.is_some_and(|c| safe(c).is_none_or(|n| n == 0)) {
            return Err(err("Invalid native terminal identity"));
        }
        Some((id.clone(), cmd.cloned().unwrap_or_else(||num(1))))
    } else {
        None
    };
    if let Some((id, c)) = native {
        put(tool, "terminal_id", tx(&id));
        put(tool, "command_id", c);
    }
    Ok(())
}
impl DisplayProjection {
    /// Rehydrate only the current event's durable retraction marker. The Root
    /// owner persists these flags in SQLite between bounded reducer instances.
    pub fn restore_retracted(&mut self, run: WireText) {
        self.retracted_runs.insert(run);
    }
    pub fn retracted_runs(&self) -> impl Iterator<Item = &WireText> {
        self.retracted_runs.iter()
    }
    pub fn new(
        owner: WireText,
        parser: Arc<ToolStatusParser>,
        access: Arc<dyn DisplayAccess>,
        now: impl Fn() -> u64 + Send + Sync + 'static,
    ) -> Self {
        Self {
            owner,
            parser,
            access,
            rows: IndexMap::new(),
            tools: IndexMap::new(),
            retracted_runs: HashSet::new(),
            now: Box::new(now),
        }
    }
    async fn current_row(&self, id: &WireText) -> DisplayResult<Option<W>> {
        if let Some(row) = self.rows.get(id) {
            return Ok(Some(row.clone()));
        }
        self.access.row(id.clone()).await
    }
    async fn current_tool(&mut self, identity: ToolIdentity) -> DisplayResult<Option<W>> {
        if let Some(tool) = self
            .tools
            .values()
            .rev()
            .find(|t| tool_matches(t, &identity))
        {
            return Ok(Some(tool.clone()));
        }
        let found = self.access.tool(identity).await?;
        if let Some(tool) = &found {
            if !is_display_tool(tool) {
                return Err(err("Invalid persisted tool correlation"));
            }
            self.tools
                .insert(text(tool, "id").unwrap().clone(), tool.clone());
        }
        Ok(found)
    }
    async fn project_tool(
        &mut self,
        tool: &W,
        timestamp: Option<u64>,
        origin: Option<&W>,
    ) -> DisplayResult<()> {
        let id = text(tool, "id")
            .ok_or_else(|| err("Invalid persisted tool correlation"))?
            .clone();
        let name = string(tool, "name").ok_or_else(|| err("Invalid persisted tool correlation"))?;
        if !self.parser.has_tool(name, origin) {
            return Ok(());
        }
        let previous = self.current_row(&id).await?;
        let result = tool.get("result").map(result_view).transpose()?;
        let batch = batch_value(name, result.as_ref());
        let terminal_id = text(tool, "terminal_id");
        let command = n(tool, "command_id");
        let history = if batch.is_none() {
            if let (Some(id), Some(cmd)) = (terminal_id, command) {
                let h = self.access.terminal(id.clone(), cmd).await?;
                if !history_valid(&h) {
                    return Err(err("Invalid terminal history"));
                }
                Some(h)
            } else {
                None
            }
        } else {
            None
        };
        let args = tool
            .get("arguments")
            .ok_or_else(|| err("Invalid persisted tool correlation"))?;
        let projected =
            self.parser
                .project(name, args, result.as_ref(), history.as_ref(), origin)?;
        let terminal = string(&projected, "lifecycle") == Some("terminal_command");
        let mut payload = projected
            .get("payload")
            .cloned()
            .ok_or_else(|| err("Invalid tool projection payload"))?;
        if let Some(h) = history.as_ref()
            && let (Some(start),Some(end)) = (n(h,"startedAtMs"),n(h,"finishedAtMs"))
            && let Some(mut value) = payload.get("result").filter(|v|v.as_object().is_some()).cloned()
        {
            put(&mut value,"startedAtMs",num(start));
            put(&mut value,"finishedAtMs",num(end));
            put(&mut payload,"result",value);
        }
        let mut batch_completed = false;
        if let Some(batch) = batch {
            let entries = batch
                .get("commands")
                .and_then(W::as_array)
                .filter(|a| !a.is_empty())
                .ok_or_else(|| err("Terminal batch lacks command identities"))?;
            if name == "TerminalRun"
                && payload
                    .get("nativeCommands")
                    .and_then(W::as_array)
                    .is_none_or(|a| a.len() != entries.len())
            {
                return Err(err("TerminalRun DSL lost per-command terminal identities"));
            }
            let mut streams = vec![];
            let mut completed = HashSet::new();
            let mut timings = std::collections::HashMap::new();
            // Actual history calls; no synthetic completed state for an active command.
            for (i, entry) in entries.iter().enumerate() {
                let failure =
                    |msg| data_error("display_projection", msg, obj([("index", num(i as u64))]));
                if entry.as_object().is_none() {
                    return Err(failure("Invalid terminal batch entry"));
                }
                if string(entry, "status") == Some("failed") {
                    continue;
                }
                let id = nonnull(entry.get("terminalId"))
                    .or_else(|| nonnull(entry.get("terminal_id")))
                    .or_else(|| batch.get("terminalId"))
                    .and_then(W::as_text)
                    .filter(|s| s.as_str().is_some_and(|s| s.starts_with("term-")))
                    .ok_or_else(|| failure("Invalid terminal batch command identity"))?;
                let cmd = nonnull(entry.get("commandId"))
                    .or_else(|| nonnull(entry.get("command_id")))
                    .map(|v| safe(v).filter(|n| *n > 0))
                    .unwrap_or(Some(1))
                    .ok_or_else(|| failure("Invalid terminal batch command identity"))?;
                let h = self.access.terminal(id.clone(), cmd).await?;
                if !history_valid(&h) {
                    return Err(failure("Invalid terminal batch history"));
                }
                let done = h.get("completed").and_then(W::as_bool) == Some(true);
                if done {
                    completed.insert(i);
                }
                let mut stream = obj([
                    ("terminalId", tx(id)),
                    ("commandId", num(cmd)),
                    ("index", num(i as u64)),
                    ("ansiBase64", h.get("ansiBase64").unwrap().clone()),
                    ("completed", W::Bool(done)),
                ]);
                if let (Some(start),Some(end))=(n(&h,"startedAtMs"),n(&h,"finishedAtMs")) {
                    timings.insert(i,(start,end));
                    put(&mut stream,"startedAtMs",num(start));
                    put(&mut stream,"finishedAtMs",num(end));
                }
                streams.push(stream);
            }
            batch_completed = completed.len() == streams.len();
            put(&mut payload, "streams", W::Array(streams));
            let prior = previous
                .as_ref()
                .filter(|p| tool_is(p, name))
                .and_then(|p| p.get("payload"))
                .and_then(|p| p.get("result"))
                .and_then(|p| p.get("commands"))
                .and_then(W::as_array)
                .unwrap_or(&[]);
            if let Some(mut value) = payload
                .get("result")
                .filter(|v| v.as_object().is_some())
                .cloned()
            {
                let commands = entries
                    .iter()
                    .enumerate()
                    .map(|(i, e)| {
                        let mut e = e.clone();
                        if e.as_object().is_some() {
                            if let Some(p) = prior
                                .get(i)
                                .filter(|p| p.get("terminalId") == e.get("terminalId")
                                    && p.get("terminal_id") == e.get("terminal_id")
                                    && p.get("commandId") == e.get("commandId")
                                    && p.get("command_id") == e.get("command_id"))
                            {
                                if n(&e,"startedAtMs").is_none() && n(&e,"finishedAtMs").is_none()
                                    && let (Some(start),Some(end))=(n(p,"startedAtMs"),n(p,"finishedAtMs"))
                                    && start<=end {
                                    put(&mut e,"startedAtMs",num(start));
                                    put(&mut e,"finishedAtMs",num(end));
                                }
                            }
                            if let Some(&(start,end)) = timings.get(&i) {
                                put(&mut e,"startedAtMs",num(start));
                                put(&mut e,"finishedAtMs",num(end));
                            }
                            if completed.contains(&i) {
                                let status = match string(&e, "status") {
                                    Some("failed") => "failed",
                                    Some("killed") => "killed",
                                    Some("stopped_by_user") => "stopped_by_user",
                                    _ => "completed",
                                };
                                put(&mut e, "status", st(status));
                                put(&mut e, "running", W::Bool(false));
                            }
                        }
                        e
                    })
                    .collect();
                put(&mut value, "commands", W::Array(commands));
                put(&mut payload, "result", value);
            }
        }
        let completed = result.as_ref().is_some_and(|r| {
            !terminal
                || if batch.is_some() {
                    batch_completed
                } else {
                    history
                        .as_ref()
                        .is_some_and(|h| h.get("completed").and_then(W::as_bool) == Some(true))
                        || r.get("success").and_then(W::as_bool) == Some(false)
                            && terminal_id.is_none()
                }
        });
        if terminal
            && result
                .as_ref()
                .is_some_and(|r| r.get("success").and_then(W::as_bool) == Some(true))
            && terminal_id.is_none()
            && batch.is_none()
        {
            return Err(err("Successful terminal tool has no command identity"));
        }
        let began = previous
            .as_ref()
            .filter(|p| type_is(p, "tool"))
            .and_then(lifecycle)
            .and_then(|l| n(l, "startedAtMs"))
            .or(timestamp)
            .ok_or_else(|| err("Tool projection lacks its start time"))?;
        let finished = completed.then(|| {
            previous
                .as_ref()
                .filter(|p| type_is(p, "tool"))
                .and_then(lifecycle)
                .and_then(|l| n(l, "finishedAtMs"))
                .unwrap_or_else(|| began.max(timestamp.unwrap_or_else(|| (self.now)())))
        });
        let mut row = make_tool(
            &id,
            string(&projected, "renderer").ok_or_else(|| err("Invalid tool renderer"))?,
            payload,
            if completed { "completed" } else { "running" },
            began,
            finished,
        );
        put(&mut row, "callId", tool.get("call_id").unwrap().clone());
        put(&mut row, "sendId", tool.get("run_id").unwrap().clone());
        self.rows.insert(id, row);
        Ok(())
    }
    pub async fn event(&mut self, event: &W) -> DisplayResult<()> {
        let ty = string(event, "type");
        let Some(d) = event.get("data").filter(|v| v.as_object().is_some()) else {
            return if matches!(
                ty,
                Some("tool_snapshot" | "tool_result" | "tool_batch_snapshot" | "tool_batch_result")
            ) {
                Err(err("Tool event lacks data"))
            } else {
                Ok(())
            };
        };
        let run = reference(event, "desktop_run_id")
            .cloned()
            .unwrap_or_else(|| "legacy-history".into());
        let stream = reference(event, "stream_id");
        let at = stamp(event.get("timestamp_ms"))?;
        let source = string(event, "source");
        let mut row = None;
        if run != "legacy-history"
            && !matches!(ty,Some("tool_result"|"retry_waiting"|"retry_display_settled"))
            && let Some(error)=d.get("error")
            && crate::dependencies::error_contract::WireHhError::from_http_json(error.clone()).is_ok()
        {
            let occurrence=if source==Some("root") && ty==Some("send_error") {
                text(d,"occurrenceId").cloned()
            }else{
                event.get("sequence").and_then(|v|v.as_text().cloned().or_else(||safe(v).map(|n|WireText::from(n.to_string()))))
                    .map(|v|concat(&[&"native".into(),&v],":"))
            };
            if let Some(occurrence)=occurrence {
                let id=concat(&[&"error".into(),&self.owner,&run,&occurrence],":");
                self.rows.insert(id.clone(),obj([("type",st("error")),("id",tx(&id)),("sendId",tx(&run)),("error",error.clone())]));
            }
        }
        if ty == Some("user_message")
            && d.get("user_message_failed").and_then(W::as_bool) == Some(true)
            && string(d, "user_message_failure_stage") == Some("before_request")
        {
            if run != "legacy-history" && text(d, "input_id") == Some(&run) {
                self.rows.retain(|_,row| type_is(row,"error") ||
                    (text(row,"sendId")!=Some(&run) && text(row,"inputId")!=Some(&run)));
                self.retracted_runs.insert(run);
            }
            return Ok(());
        }
        if self.retracted_runs.contains(&run) {
            return Ok(());
        }
        if ty == Some("user_message")
            && let Some(content) = text(d, "content")
        {
            let input = match text(d, "input_id") {
                Some(s) => s.clone(),
                None => concat(&[&"db:".into(), &position(event)?], ""),
            };
            let started = n(d, "send_started_at_ms")
                .filter(|n| *n <= at)
                .unwrap_or(at);
            let mut user = obj([
                ("id", tx(&input)),
                ("type", st("user")),
                ("content", tx(content)),
                ("inputId", tx(&input)),
                ("timestampMs", num(started)),
            ]);
            if run != "legacy-history" && input != run {
                put(&mut user, "sendId", tx(&run));
            }
            if let Some(images) = d.get("images").filter(|v| v.as_array().is_some()) {
                put(&mut user, "images", images.clone());
            }
            row = Some(user);
        }
        if source == Some("chat_workspace")
            && ty == Some("first_ai_row_started")
            && run != "legacy-history"
            && text(d, "row_id").is_some()
            && text(d, "row_type").is_some()
        {
            if let Some(mut user) = self.current_row(&run).await?.filter(|v| {
                type_is(v, "user") && text(v, "inputId") == Some(&run) && string_nonempty(v, "id")
            }) {
                put(&mut user, "firstAiRowAtMs", num(at));
                self.rows
                    .insert(text(&user, "id").unwrap().clone(), user.clone());
                if let Some(end) = n(&user, "sessionEndedAtMs").filter(|n| *n >= at) {
                    let start = n(&user, "timestampMs").filter(|n| *n <= end).unwrap_or(at);
                    self.rows.insert(
                        duration_id(&self.owner, &run),
                        duration(&self.owner, &run, at, end, Some(start)),
                    );
                }
            }
            return Ok(());
        }
        if source == Some("sessions_v2")
            && run != "legacy-history"
            && matches!(
                ty,
                Some("session_finished" | "session_failed" | "cancel_finished")
            )
        {
            if let Some(mut user) = self.current_row(&run).await?.filter(|v| type_is(v, "user")) {
                let started = user.get("firstAiRowAtMs").and_then(safe);
                if user.get("firstAiRowAtMs").is_none()
                    && let Some(id) = text(&user, "id").cloned()
                {
                    if nonnull(user.get("sessionEndedAtMs")).is_none() {
                        put(&mut user, "sessionEndedAtMs", num(at));
                    }
                    self.rows.insert(id, user.clone());
                }
                let start = n(&user, "timestampMs").filter(|n| *n <= at);
                if let Some(first) = started.filter(|n| *n <= at).or(start) {
                    row = Some(duration(&self.owner, &run, first, at, start));
                }
            }
        }
        if ty == Some("generated_image") {
            row = generated_image_row(&self.owner, &run, event)?;
        }
        if source == Some("chat_workspace")
            && matches!(ty, Some("file_changes" | "file_undo_update"))
            && let Some(change) = d.get("row").filter(|v| v.as_object().is_some())
        {
            let expected = concat(
                &[
                    &"file-changes".into(),
                    &self.owner,
                    &text(change, "sendId")
                        .cloned()
                        .unwrap_or_else(|| "undefined".into()),
                ],
                ":",
            );
            if !type_is(change, "file_changes")
                || text(change, "conversationId") != Some(&self.owner)
                || text(change, "id") != Some(&expected)
            {
                return Err(err("Invalid file change row identity"));
            }
            row = Some(change.clone());
        }
        if source == Some("provider")
            && let Some(stream) = stream.filter(|s| !s.utf16().is_empty())
            && string(d, "phase") == Some("request")
        {
            let channel = match ty {
                Some("content_snapshot") => Some((TextChannel::Content, "content", "reply")),
                Some("reasoning_snapshot") => {
                    Some((TextChannel::Reasoning, "reasoning", "thinking"))
                }
                _ => None,
            };
            if let Some((ch, field, kind)) = channel
                && let Some(content) = text(d, field)
            {
                row = Some(obj([
                    ("id", tx(&text_row_id(&self.owner, &run, stream, ch))),
                    ("type", st(kind)),
                    ("content", tx(content)),
                    ("streamId", tx(stream)),
                ]));
            }
        }
        if let Some(s) = summary_row(&self.owner, &run, event, at, None)? {
            let previous = self.current_row(text(&s, "id").unwrap()).await?;
            row = summary_row(&self.owner, &run, event, at, previous.as_ref())?;
        }
        if source == Some("sessions_v2")
            && ty == Some("terminal_exited")
            && let (Some(terminal), Some(start), Some(end)) = (
                text(d, "terminalId"),
                n(d, "startedAtMs"),
                n(d, "finishedAtMs"),
            )
            && end >= start
        {
            if let Some(tool) = self
                .current_tool(ToolIdentity {
                    terminal_id: Some(terminal.clone()),
                    command_id: Some(1),
                    ..Default::default()
                })
                .await?
                .filter(|t| string(t, "name") == Some("TerminalRun"))
            {
                self.project_tool(&tool, Some(at), None).await?;
                if let Some(r) = self.rows.get_mut(text(&tool, "id").unwrap())
                    && let Some(mut payload) = r.get("payload").cloned()
                    && let Some(mut result) = payload
                        .get("result")
                        .filter(|v| v.as_object().is_some())
                        .cloned()
                    && let Some(commands) = result.get("commands").and_then(W::as_array)
                {
                    let commands = commands
                        .iter()
                        .map(|c| {
                            let mut c = c.clone();
                            if text(&c, "terminalId") == Some(terminal)
                                && n(&c,"startedAtMs").zip(n(&c,"finishedAtMs")).is_none() {
                                put(&mut c, "startedAtMs", num(start));
                                put(&mut c, "finishedAtMs", num(end));
                            }
                            c
                        })
                        .collect();
                    put(&mut result, "commands", W::Array(commands));
                    put(&mut payload, "result", result);
                    put(r, "payload", payload);
                }
            }
            return Ok(());
        }
        if let Some(parsed) = self.parser.parse(event)? {
            let call = text(&parsed, "callId")
                .ok_or_else(|| err("Invalid parsed tool identity"))?
                .clone();
            let turn = text(&parsed, "turnId").cloned();
            let identity = ToolIdentity {
                run_id: Some(run.clone()),
                call_id: Some(call.clone()),
                turn_id: turn.clone(),
                ..Default::default()
            };
            if string(&parsed, "kind") == Some("snapshot") {
                let turn = turn.ok_or_else(|| err("Invalid parsed tool identity"))?;
                let id = WireText::from(tool_row_id(&self.owner, &run, &turn, &call));
                // The snapshot itself supplies its identity; only result or
                // dependent events need an indexed cross-range lookup.
                if let Some(known) = self.current_tool(identity).await?
                    .filter(|t| text(t, "id") == Some(&id))
                {
                    if known.get("name") != parsed.get("name")
                        || !known
                            .get("arguments")
                            .zip(parsed.get("arguments"))
                            .is_some_and(|(a, b)| same(a, b))
                    {
                        return Err(err("Tool snapshot identity changed its arguments"));
                    }
                    return Ok(());
                }
                let tool = obj([
                    ("id", tx(&id)),
                    ("run_id", tx(&run)),
                    ("turn_id", tx(&turn)),
                    ("call_id", tx(&call)),
                    ("snapshot_position", tx(&position(event)?)),
                    ("name", parsed.get("name").unwrap().clone()),
                    ("arguments", parsed.get("arguments").unwrap().clone()),
                ]);
                self.tools.insert(id, tool.clone());
                self.project_tool(&tool, Some(at), parsed.get("origin"))
                    .await?;
                return Ok(());
            }
            if string(&parsed, "kind") == Some("result") {
                let mut tool = match self.current_tool(identity).await? {
                    Some(t) => t,
                    None => {
                        return Err(data_error(
                            "display_projection",
                            "Tool result has no durable snapshot",
                            obj([
                                ("owner", tx(&self.owner)),
                                ("run_id", tx(&run)),
                                ("call_id", tx(&call)),
                                ("position", tx(&position(event)?)),
                            ]),
                        ));
                    }
                };
                let result = parsed
                    .get("result")
                    .ok_or_else(|| err("Invalid parsed tool result"))?;
                if tool.get("result").is_some_and(|r| !same(r, result)) {
                    return Err(err("Tool result changed for an existing identity"));
                }
                put(&mut tool, "result", result.clone());
                update_native_identity(&mut tool, &self.parser)?;
                self.tools
                    .insert(text(&tool, "id").unwrap().clone(), tool.clone());
                self.project_tool(&tool, Some(at), parsed.get("origin"))
                    .await?;
                return Ok(());
            }
        }
        if let Some(c) = cancel_row(&self.owner, &run, event, at, None)? {
            let prev = self.current_row(text(&c, "id").unwrap()).await?;
            row = cancel_row(&self.owner, &run, event, at, prev.as_ref())?;
        }
        if let Some(id) = retry_event_row_id(&self.owner, &run, event)? {
            let prev = self.current_row(&id).await?;
            let retry = retry_attempt_failure_row(&self.owner, &run, event, at, prev.as_ref())?
                .or(retry_row(&self.owner, &run, event, at, prev.as_ref())?);
            if retry.is_some() {
                row = retry;
            }
        }
        if source == Some("chat_workspace") && ty == Some("retry_waiting") {
            let prev = if let Some(origin) = text(d, "origin_turn_id") {
                self.current_row(&retry_row_id(&self.owner, &run, origin))
                    .await?
            } else {
                None
            };
            if let Some(wait) = retry_waiting_row(&self.owner, &run, event, at, prev.as_ref())? {
                row = Some(wait);
            }
        }
        if let Some(settled) = retry_settled_row(&self.owner, &run, event)? {
            let previous = if let Some(id) = text(&settled, "id") {
                self.current_row(id).await?
            } else { None };
            let prev = retry_previous(previous.as_ref());
            if !matches!(retry_status(prev), Some("completed" | "failed"))
                && retry_count(prev) <= retry_count(Some(&settled)) {
                row = Some(settled);
            }
        }
        if let Some(mut row) = row
            && let Some(id) = text(&row, "id").cloned().filter(|s| !s.utf16().is_empty())
        {
            if !type_is(&row, "file_changes") {
                put(&mut row, "sendId", tx(&run));
            }
            self.rows.insert(id, row);
        }
        Ok(())
    }
    pub async fn terminal(&mut self, change: &DisplayTerminalChange) -> DisplayResult<()> {
        if let Some(tool) = self
            .current_tool(ToolIdentity {
                terminal_id: Some(change.terminal_id.clone()),
                command_id: Some(change.command_id),
                ..Default::default()
            })
            .await?
        {
            self.project_tool(&tool, None, None).await?;
        }
        Ok(())
    }
    pub fn changes(&self) -> W {
        let rows = self
            .rows
            .iter()
            .map(|(id, row)| obj([("id", tx(id)), ("row", row.clone())]))
            .collect();
        let tools = self
            .tools
            .values()
            .map(|tool| {
                let mut tool = tool.clone();
                if let W::Object(m) = &mut tool {
                    m.shift_remove(&WireText::from("row"));
                }
                tool
            })
            .collect();
        obj([("rows", W::Array(rows)), ("tools", W::Array(tools))])
    }
    pub fn rows(&self) -> Vec<W> {
        self.rows.values().cloned().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    fn w(s: &str) -> W {
        W::parse_js(s).unwrap()
    }
    #[derive(Default)]
    struct Access {
        terminal: Mutex<Vec<(WireText, u64)>>,
        histories: Mutex<std::collections::HashMap<(WireText,u64),W>>,
    }
    impl DisplayAccess for Access {
        fn tool(&self, _: ToolIdentity) -> BoxFuture<'_, DisplayResult<Option<W>>> {
            Box::pin(async { Ok(None) })
        }
        fn row(&self, _: WireText) -> BoxFuture<'_, DisplayResult<Option<W>>> {
            Box::pin(async { Ok(None) })
        }
        fn terminal(&self, id: WireText, cmd: u64) -> BoxFuture<'_, DisplayResult<W>> {
            Box::pin(async move {
                self.terminal.lock().unwrap().push((id.clone(), cmd));
                Ok(self.histories.lock().unwrap().get(&(id,cmd)).cloned()
                    .unwrap_or_else(||w(r#"{"ansiBase64":"","completed":false}"#)))
            })
        }
    }
    fn builder() -> DisplayProjection {
        DisplayProjection::new(
            "c".into(),
            Arc::new(ToolStatusParser::canonical().unwrap()),
            Arc::new(Access::default()),
            || 500,
        )
    }
    #[tokio::test]
    async fn terminal_batch_restores_exact_per_command_timing_from_history() {
        let access=Arc::new(Access::default());
        access.histories.lock().unwrap().insert(("term-a".into(),1),
            w(r#"{"ansiBase64":"","completed":true,"startedAtMs":100,"finishedAtMs":119}"#));
        access.histories.lock().unwrap().insert(("term-b".into(),2),
            w(r#"{"ansiBase64":"","completed":true}"#));
        let mut reducer=DisplayProjection::new("c".into(),Arc::new(ToolStatusParser::canonical().unwrap()),access,||500);
        let tool=w(r#"{"id":"row","run_id":"s","turn_id":"1","call_id":"call","snapshot_position":"1","name":"TerminalRun","arguments":{},"result":{"success":true,"failureMessage":"","error":null,"value":{"batch":true,"commands":[{"terminalId":"term-a","commandId":1,"status":"running"},{"terminalId":"term-b","commandId":2,"status":"running"}]}}}"#);
        reducer.project_tool(&tool,Some(10),None).await.unwrap();
        let rows=reducer.rows();
        let commands=rows[0].get("payload").unwrap().get("result").unwrap().get("commands").unwrap().as_array().unwrap();
        assert_eq!(n(&commands[0],"startedAtMs"),Some(100));
        assert_eq!(n(&commands[0],"finishedAtMs"),Some(119));
        assert!(commands[1].get("startedAtMs").is_none());
        assert!(commands[1].get("finishedAtMs").is_none());
        assert_eq!(string(&commands[0],"status"),Some("completed"));
    }
    fn event(src: &str, ty: &str, data: W, at: u64, pos: u64) -> W {
        obj([
            ("source", st(src)),
            ("type", st(ty)),
            ("data", data),
            ("timestamp_ms", num(at)),
            ("row_position", num(pos)),
            (
                "references",
                w(
                    r#"[{"type":"desktop_run_id","value":"s"},{"type":"stream_id","value":"stream"}]"#,
                ),
            ),
        ])
    }
    #[tokio::test]
    async fn duration_reconciles_late_first_ai_marker_without_seal() {
        let mut d = builder();
        d.event(&event(
            "host_desktop",
            "user_message",
            w(r#"{"input_id":"s","content":"hello","send_started_at_ms":5}"#),
            10,
            1,
        ))
        .await
        .unwrap();
        d.event(&event("sessions_v2", "session_finished", w("{}"), 40, 2))
            .await
            .unwrap();
        d.event(&event(
            "chat_workspace",
            "first_ai_row_started",
            w(r#"{"row_id":"r","row_type":"reply"}"#),
            20,
            3,
        ))
        .await
        .unwrap();
        let rows = d.rows();
        assert_eq!(rows.len(), 2);
        assert_eq!(n(&rows[1], "firstAiRowAtMs"), Some(20));
        assert_eq!(n(&rows[1], "sendStartedAtMs"), Some(5));
        assert_eq!(n(&rows[1], "sessionEndedAtMs"), Some(40));
        assert!(rows[1].get("finalized").is_none());
    }
    #[tokio::test]
    async fn retry_waiting_does_not_invent_native_attempt() {
        let mut d = builder();
        d.event(&event("chat_workspace","retry_waiting",w(r#"{"upcoming_attempt":2,"maximum":3,"failed_turn_id":"2","origin_turn_id":"1","wait_until_ms":100}"#),10,1)).await.unwrap();
        let row = d.rows().pop().unwrap();
        assert_eq!(n(payload(&row).unwrap(), "attempt"), Some(0));
        d.event(&event(
            "sessions_v2",
            "request_retry_started",
            w(r#"{"turn_id":2,"origin_turn_id":1,"attempt":1,"maximum":3}"#),
            20,
            2,
        ))
        .await
        .unwrap();
        let row = d.rows().pop().unwrap();
        assert_eq!(n(payload(&row).unwrap(), "attempt"), Some(1));
        assert_eq!(n(payload(&row).unwrap(), "waitUntilMs"), Some(100));
        d.event(&event(
            "sessions_v2",
            "request_retry_finished",
            w(r#"{"turn_id":3,"origin_turn_id":1,"attempt":2,"maximum":3}"#),
            30,
            3,
        ))
        .await
        .unwrap();
        assert_eq!(retry_status(d.rows().first()), Some("running"));
    }
    #[tokio::test]
    async fn provider_snapshots_and_file_identity() {
        let mut d = builder();
        d.event(&event(
            "provider",
            "content_snapshot",
            w(r#"{"phase":"request","content":"a"}"#),
            1,
            1,
        ))
        .await
        .unwrap();
        d.event(&event(
            "provider",
            "content_snapshot",
            w(r#"{"phase":"request","content":"ab"}"#),
            2,
            2,
        ))
        .await
        .unwrap();
        assert_eq!(d.rows().len(), 1);
        assert_eq!(string(&d.rows()[0], "content"), Some("ab"));
        assert!(d.event(&event("chat_workspace","file_changes",w(r#"{"row":{"id":"foreign","type":"file_changes","conversationId":"other","sendId":"s"}}"#),3,3)).await.is_err());
    }
    #[tokio::test]
    async fn summary_cannot_reopen_after_provider_replay() {
        let mut d = builder();
        d.event(&event(
            "sessions_v2",
            "summary_finished",
            w(r#"{"phase":"summary","duration_ms":10}"#),
            30,
            1,
        ))
        .await
        .unwrap();
        d.event(&event(
            "provider",
            "started",
            w(r#"{"phase":"summary"}"#),
            40,
            2,
        ))
        .await
        .unwrap();
        d.event(&event(
            "sessions_v2",
            "summary_started",
            w(r#"{"phase":"summary","started_at_ms":10}"#),
            41,
            3,
        )).await.unwrap();
        d.event(&event("provider", "data", w(r#"{"phase":"summary","raw":"{}"}"#), 42, 4)).await.unwrap();
        assert_eq!(d.rows().len(), 1);
        let row = d.rows().pop().unwrap();
        assert_eq!(n(lifecycle(&row).unwrap(), "startedAtMs"), Some(20));
        assert_eq!(
            string(lifecycle(&row).unwrap(), "status"),
            Some("completed")
        );
    }
}
