//! Pure Chat-local interpreter of the canonical Tool Status DSL.
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireObject, WireText, WireValue},
};

const CANONICAL: &str = include_str!("../assets/tool_status.json");
type R<T> = Result<T, WireHhError>;
type V = WireValue;

fn fail(message: &str) -> WireHhError {
    HhError::new("desktop_tool_status", "parse", "protocol_error", message).into()
}
fn diagnostic(message: &str, value: Option<&V>) -> WireHhError {
    let mut e = fail(message);
    e.data.push(value.cloned().unwrap_or(V::Null));
    e
}
fn string(s: &str) -> V {
    V::String(s.into())
}
fn object<const N: usize>(fields: [(&str, V); N]) -> V {
    V::Object(fields.into_iter().map(|(k, v)| (k.into(), v)).collect())
}
fn obj(v: Option<&V>) -> R<&WireObject> {
    v.and_then(V::as_object)
        .ok_or_else(|| fail("Expected an object"))
}
fn text(v: Option<&V>) -> Option<&str> {
    v.and_then(V::as_str)
}
fn nonempty(v: Option<&V>) -> Option<&WireText> {
    v.and_then(V::as_text).filter(|v| !v.utf16().is_empty())
}
fn number(v: &V) -> Option<f64> {
    let n = v.as_number()?;
    n.js_number().or_else(|| n.native_number()?.as_f64())
}
fn safe_integer(v: &V) -> Option<i64> {
    number(v)
        .filter(|n| n.is_finite() && n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0)
        .map(|n| n as i64)
}
fn truth(v: Option<&V>) -> bool {
    match v {
        None | Some(V::Null) | Some(V::Bool(false)) => false,
        Some(V::String(s)) => !s.utf16().is_empty(),
        Some(v @ V::Number(_)) => number(v).is_some_and(|n| n != 0.0 && !n.is_nan()),
        _ => true,
    }
}
fn decode(raw: &WireText, message: &str) -> R<V> {
    // JSON text can contain isolated UTF-16 surrogates inside a JSON string.
    // Escape only isolated units before feeding the JS-compatible wire parser.
    let encoded: String = char::decode_utf16(raw.utf16().iter().copied())
        .map(|c| match c {
            Ok(c) => c.to_string(),
            Err(e) => format!("\\u{:04x}", e.unpaired_surrogate()),
        })
        .collect();
    V::parse_js(&encoded).map_err(|cause| {
        let mut e = fail(message);
        let mut native: WireHhError = HhError::new(
            "desktop_tool_status",
            "JSON.parse",
            "syntax_error",
            cause.to_string(),
        )
        .into();
        native.data.push(object([
            ("api", string("JSON.parse")),
            ("payload", V::String(raw.clone())),
            ("line", serde_json::json!(cause.line()).into()),
            ("column", serde_json::json!(cause.column()).into()),
        ]));
        e.causes.push(native);
        e
    })
}
fn path(v: Option<&V>) -> R<&[V]> {
    v.and_then(V::as_array)
        .filter(|p| {
            p.iter()
                .all(|s| nonempty(Some(s)).is_some() || safe_integer(s).is_some_and(|n| n >= 0))
        })
        .ok_or_else(|| fail("Invalid static JSON path"))
}
fn key(s: &V) -> WireText {
    match s {
        V::String(t) => t.clone(),
        _ => safe_integer(s).unwrap_or_default().to_string().into(),
    }
}
fn array_index(s: &str) -> Option<usize> {
    let n = s.parse::<usize>().ok()?;
    (n.to_string() == s).then_some(n)
}
fn at(mut v: Option<&V>, p: &[V]) -> Option<V> {
    // Return owned values since array.length is an own property computed here.
    let mut owned = None;
    for step in p {
        if owned.is_some() {
            return None;
        }
        let k = key(step);
        v = match v? {
            V::Object(o) => o.get(&k),
            V::Array(a) => {
                let k = k.as_str()?;
                if k == "length" {
                    owned = Some(serde_json::json!(a.len()).into());
                    None
                } else {
                    a.get(array_index(k)?)
                }
            }
            _ => None,
        };
    }
    owned.or_else(|| v.cloned())
}
fn at_path(v: Option<&V>, p: Option<&V>) -> R<Option<V>> {
    Ok(at(v, path(p)?))
}
fn at_keys(v: &V, keys: &[&str]) -> Option<V> {
    let p: Vec<V> = keys.iter().map(|s| string(s)).collect();
    at(Some(v), &p)
}
pub fn uint64(value: &V) -> R<String> {
    uint64_optional(Some(value))
}
fn uint64_optional(value: Option<&V>) -> R<String> {
    // Root's lossless Native CBOR bridge preserves BigInt as an explicit
    // two-field marker. Decode it only at the typed uint64 boundary.
    let tagged = value.and_then(|v| {
        let fields = v.as_object()?;
        if fields.len() != 2 || v.get("$hh_type")?.as_str()? != "bigint" {
            return None;
        }
        v.get("value")?.as_str()
    });
    if let Some(s) = text(value).or(tagged) {
        if s.is_empty()
            || !s.bytes().all(|b| b.is_ascii_digit())
            || (s.starts_with('0') && s.len() > 1)
        {
            return Err(diagnostic("Invalid uint64 identity", value));
        }
        return s
            .parse::<u64>()
            .map(|n| n.to_string())
            .map_err(|_| diagnostic("uint64 identity out of range", value));
    }
    if let Some(n) = value.and_then(safe_integer) {
        if n < 0 {
            return Err(diagnostic(
                "uint64 identity out of range",
                Some(&string(&n.to_string())),
            ));
        }
        return Ok(n.to_string());
    }
    Err(diagnostic("Invalid uint64 identity", value))
}
const TYPES: &[&str] = &[
    "string",
    "nonempty_string",
    "boolean",
    "integer",
    "nonnegative_integer",
    "positive_integer",
    "uint64",
    "object",
    "object_or_null",
    "array",
    "string_or_integer",
    "string_or_string_array",
    "enum",
    "base64",
];
const SOURCES: &[&str] = &[
    "arguments",
    "value",
    "result",
    "tool_name",
    "item",
    "terminal_history",
    "origin",
];
const TRANSFORMS: &[&str] = &[
    "to_string",
    "ensure_string_array",
    "computer_target_label",
    "computer_action_label",
];
fn base64(s: &str) -> bool {
    let b = s.as_bytes();
    let core = b.iter().take_while(|&&c| c != b'=').count();
    let padding = b.len() - core;
    b.len() % 4 == 0
        && padding <= 2
        && b[..core]
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || matches!(*c, b'+' | b'/'))
        && b[core..].iter().all(|c| *c == b'=')
        && match padding {
            0 => core % 4 == 0,
            1 => core % 4 == 3,
            2 => core % 4 == 2,
            _ => false,
        }
}
fn strict_equal(a: Option<&V>, b: Option<&V>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(V::Null), Some(V::Null)) => true,
        (Some(V::Bool(a)), Some(V::Bool(b))) => a == b,
        (Some(V::String(a)), Some(V::String(b))) => a == b,
        (Some(a @ V::Number(_)), Some(b @ V::Number(_))) => number(a) == number(b),
        _ => false,
    }
}
fn valid(v: Option<&V>, kind: &str, values: Option<&V>) -> R<bool> {
    let Some(v) = v else { return Ok(false) };
    if v.is_null() {
        return Ok(kind == "object_or_null");
    }
    Ok(match kind {
        "string" => v.as_text().is_some(),
        "nonempty_string" => nonempty(Some(v)).is_some(),
        "boolean" => v.as_bool().is_some(),
        "integer" => safe_integer(v).is_some(),
        "nonnegative_integer" => safe_integer(v).is_some_and(|n| n >= 0),
        "positive_integer" => safe_integer(v).is_some_and(|n| n > 0),
        "uint64" => uint64(v).is_ok(),
        "object" | "object_or_null" => v.as_object().is_some(),
        "array" => v.as_array().is_some(),
        "string_or_integer" => v.as_text().is_some() || safe_integer(v).is_some(),
        "string_or_string_array" => {
            v.as_text().is_some()
                || v.as_array()
                    .is_some_and(|a| a.iter().all(|x| x.as_text().is_some()))
        }
        "enum" => values
            .and_then(V::as_array)
            .is_some_and(|a| a.iter().any(|x| strict_equal(Some(x), Some(v)))),
        "base64" => v.as_str().is_some_and(base64),
        _ => return Err(diagnostic("Unknown selector type", Some(&string(kind)))),
    })
}
fn member(v: Option<&V>, choices: &[&str]) -> bool {
    text(v).is_some_and(|s| choices.contains(&s))
}
fn validate_condition(r: Option<&V>) -> R<()> {
    obj(r)?;
    let r = r.unwrap();
    if !member(r.get("from"), SOURCES)
        || r.get("equals").is_some() == r.get("exists").is_some()
        || r.get("exists").is_some_and(|v| v.as_bool() != Some(true))
    {
        return Err(fail("Invalid condition"));
    }
    path(r.get("path"))?;
    Ok(())
}
fn validate_expression(r: Option<&V>, depth: usize) -> R<()> {
    if depth == 0 {
        return Err(fail("Expression nesting exceeds 64"));
    }
    obj(r)?;
    let r = r.unwrap();
    if ["literal", "object", "array", "choose", "from"]
        .iter()
        .filter(|k| r.get(k).is_some())
        .count()
        != 1
    {
        return Err(fail("Expression requires exactly one primary form"));
    }
    if r.get("when").is_some() {
        validate_condition(r.get("when"))?;
        if r.get("otherwise").is_none() {
            return Err(fail("Guard needs otherwise"));
        }
    }
    if let Some(o) = r.get("object") {
        for v in obj(Some(o))?.values() {
            validate_expression(Some(v), depth - 1)?;
        }
    }
    if r.get("array").is_some() {
        validate_expression(r.get("array"), depth - 1)?;
        validate_expression(r.get("item"), depth - 1)?;
    }
    if let Some(c) = r.get("choose") {
        obj(Some(c))?;
        validate_condition(c.get("when"))?;
        validate_expression(c.get("then"), depth - 1)?;
        validate_expression(c.get("else"), depth - 1)?;
    }
    if r.get("from").is_none() {
        return Ok(());
    }
    if !member(r.get("from"), SOURCES)
        || !member(r.get("type"), TYPES)
        || r.get("path").is_some() == r.get("paths").is_some()
    {
        return Err(fail("Invalid selector"));
    }
    if let Some(p) = r.get("path") {
        path(Some(p))?;
    } else {
        let ps = r
            .get("paths")
            .and_then(V::as_array)
            .filter(|a| !a.is_empty())
            .ok_or_else(|| fail("Selector needs paths"))?;
        for p in ps {
            path(Some(p))?;
        }
    }
    if r.get("transform").is_some() && !member(r.get("transform"), TRANSFORMS) {
        return Err(fail("Unknown transform"));
    }
    if r.get("decode").is_some() && text(r.get("decode")) != Some("json_if_string") {
        return Err(fail("Unknown decoder"));
    }
    if truth(r.get("required")) && truth(r.get("optional")) {
        return Err(fail("Contradictory selector flags"));
    }
    if let Some(d) = r.get("default") {
        if !(d.is_null() && truth(r.get("nullable")))
            && !valid(Some(d), text(r.get("type")).unwrap_or(""), r.get("values"))?
        {
            return Err(fail("Default violates selector type"));
        }
    }
    if text(r.get("from")) == Some("terminal_history")
        && r.get("deferred").and_then(V::as_bool) != Some(true)
    {
        return Err(fail("Terminal history must be deferred"));
    }
    Ok(())
}
fn js_text(v: &V) -> WireText {
    match v {
        V::String(t) => t.clone(),
        V::Null => "null".into(),
        V::Bool(b) => {
            if *b {
                "true".into()
            } else {
                "false".into()
            }
        }
        V::Number(_) => {
            if let Some(n) = number(v) {
                if n.is_nan() {
                    "NaN".into()
                } else if n == f64::INFINITY {
                    "Infinity".into()
                } else if n == f64::NEG_INFINITY {
                    "-Infinity".into()
                } else {
                    ryu_js::Buffer::new().format_finite(n).into()
                }
            } else {
                v.to_json().into()
            }
        }
        V::Object(_) => "[object Object]".into(),
        V::Array(a) => {
            let mut out = Vec::new();
            for (i, v) in a.iter().enumerate() {
                if i > 0 {
                    out.push(44);
                }
                if !v.is_null() {
                    out.extend(js_text(v).utf16().iter().copied());
                }
            }
            WireText::from_utf16(out)
        }
    }
}
fn joined(parts: &[WireText]) -> V {
    V::String(WireText::from_utf16(
        parts.iter().flat_map(|p| p.utf16().into_owned()).collect(),
    ))
}
fn transform(value: V, name: Option<&V>, context: &WireObject) -> R<V> {
    Ok(match text(name) {
        None => value,
        Some("to_string") => V::String(js_text(&value)),
        Some("ensure_string_array") => match value {
            V::String(t) => V::Array(if t.utf16().is_empty() {
                vec![]
            } else {
                vec![V::String(t)]
            }),
            v => v,
        },
        Some("computer_action_label") => V::String(
            context
                .get(&WireText::from("tool_name"))
                .map(js_text)
                .unwrap_or_else(|| "undefined".into()),
        ),
        Some("computer_target_label") => {
            obj(Some(&value))?;
            if let Some(element) = value.get("element") {
                if element.as_object().is_some() {
                    V::String(
                        nonempty(element.get("name"))
                            .or_else(|| nonempty(element.get("automation_id")))
                            .cloned()
                            .unwrap_or_else(|| "element".into()),
                    )
                } else {
                    joined(&["element ".into(), js_text(element)])
                }
            } else {
                let point = value
                    .get("point")
                    .filter(|v| v.as_object().is_some())
                    .unwrap_or(&value);
                if let (Some(x), Some(y)) = (point.get("x"), point.get("y")) {
                    joined(&[js_text(x), ", ".into(), js_text(y)])
                } else {
                    V::String(
                        value
                            .get("window")
                            .filter(|v| !v.is_null())
                            .map(js_text)
                            .unwrap_or_else(|| "".into()),
                    )
                }
            }
        }
        Some(name) => return Err(diagnostic("Unknown transform", Some(&string(name)))),
    })
}
fn context_get<'a>(context: &'a WireObject, r: &V) -> Option<&'a V> {
    context.get(r.get("from")?.as_text()?)
}
fn condition(raw: Option<&V>, context: &WireObject) -> R<bool> {
    obj(raw)?;
    let r = raw.unwrap();
    let selected = at_path(context_get(context, r), r.get("path"))?;
    Ok(if let Some(e) = r.get("equals") {
        if let Some(s) = selected.as_ref() {
            // Native values may use decimal lexemes such as 1.0. The
            // source predicate observes JSON.stringify's JS number spelling.
            let selected = decode(&s.to_json().into(), "Invalid condition JSON")?;
            selected.to_json() == e.to_json()
        } else {
            false
        }
    } else {
        selected.is_some()
    })
}
fn evaluate(r: &V, context: &WireObject, depth: usize) -> R<Option<V>> {
    if depth == 0 {
        return Err(fail("Expression nesting exceeds 64"));
    }
    if r.get("when").is_some() && !condition(r.get("when"), context)? {
        return Ok(r.get("otherwise").cloned());
    }
    if let Some(l) = r.get("literal") {
        return Ok(Some(l.clone()));
    }
    if let Some(o) = r.get("object") {
        let mut output = WireObject::new();
        for (k, v) in obj(Some(o))? {
            if let Some(v) = evaluate(v, context, depth - 1)? {
                output.insert(k.clone(), v);
            }
        }
        return Ok(Some(V::Object(output)));
    }
    if let Some(c) = r.get("choose") {
        let branch = if condition(c.get("when"), context)? {
            "then"
        } else {
            "else"
        };
        return evaluate(
            c.get(branch).ok_or_else(|| fail("Expected an object"))?,
            context,
            depth - 1,
        );
    }
    if let Some(a) = r.get("array") {
        let values = evaluate(a, context, depth - 1)?
            .and_then(|v| match v {
                V::Array(a) => Some(a),
                _ => None,
            })
            .ok_or_else(|| fail("Array expression did not select an array"))?;
        let item = r.get("item").ok_or_else(|| fail("Expected an object"))?;
        let mut ctx = context.clone();
        let mut out = Vec::new();
        for v in values {
            ctx.insert("item".into(), v);
            out.push(evaluate(item, &ctx, depth - 1)?.unwrap_or(V::Null));
        }
        return Ok(Some(V::Array(out)));
    }
    if truth(r.get("deferred")) && !context.contains_key(&WireText::from("terminal_history")) {
        return Ok(None);
    }
    let paths = if let Some(p) = r.get("path") {
        vec![p]
    } else {
        r.get("paths")
            .and_then(V::as_array)
            .ok_or_else(|| fail("Selector needs paths"))?
            .iter()
            .collect()
    };
    for p in paths {
        let mut value = at_path(context_get(context, r), Some(p))?;
        if text(r.get("decode")) == Some("json_if_string") {
            if let Some(t) = value.as_ref().and_then(V::as_text) {
                value = Some(decode(t, "Invalid JSON in projected field")?);
            }
        }
        if value.as_ref().is_some_and(V::is_null) && truth(r.get("nullable")) {
            return Ok(value);
        }
        if let Some(v) = value.take() {
            value = Some(if v.is_null() {
                v
            } else {
                transform(v, r.get("transform"), context)?
            });
        }
        if valid(
            value.as_ref(),
            text(r.get("type")).unwrap_or(""),
            r.get("values"),
        )? {
            return Ok(value);
        }
    }
    if let Some(d) = r.get("default") {
        return Ok(Some(d.clone()));
    }
    if truth(r.get("required")) {
        return Err(fail("Missing required typed field"));
    }
    Ok(None)
}
fn has_value_dependency(r: &V) -> bool {
    if member(r.get("from"), &["value", "result", "terminal_history"]) {
        return true;
    }
    r.as_object().is_some_and(|o| {
        o.values().any(|v| match v {
            V::Array(a) => a.iter().any(has_value_dependency),
            _ => has_value_dependency(v),
        })
    })
}
fn result(success: bool, value: V, error: V, message: V) -> V {
    object([
        ("success", V::Bool(success)),
        ("value", value),
        ("error", error),
        ("failureMessage", message),
    ])
}
fn success(v: V) -> V {
    result(true, v, V::Null, string(""))
}
fn failure(v: Option<V>) -> V {
    let error = v.unwrap_or(V::Null);
    let message = error
        .get("message")
        .filter(|v| v.as_text().is_some())
        .cloned()
        .unwrap_or_else(|| string("Tool failed"));
    result(false, V::Null, error, message)
}
fn text_content(content: &V) -> R<&WireText> {
    if let Some(s) = content.as_text() {
        return Ok(s);
    }
    content
        .as_array()
        .and_then(|a| {
            a.iter().find_map(|v| {
                if text(v.get("type")) == Some("input_text") {
                    v.get("text").and_then(V::as_text)
                } else {
                    None
                }
            })
        })
        .ok_or_else(|| fail("Tool result has no input_text content"))
}
fn unwrap(v: V, envelopes: &[V], depth: usize, allow_results: bool) -> R<V> {
    if depth == 0 {
        return Err(fail("Result envelope nesting exceeds 32"));
    }
    if v.is_null() {
        return Ok(success(v));
    }
    for r in envelopes {
        let policy = text(r.get("policy")).unwrap_or("");
        if !allow_results && policy == "any_failure_else_first_nonnull_object_value" {
            continue;
        }
        let when = r.get("when").ok_or_else(|| fail("Expected an object"))?;
        let candidate = if let Some(p) = when.get("path") {
            at_path(Some(&v), Some(p))?
        } else {
            Some(v.clone())
        };
        if !valid(
            candidate.as_ref(),
            text(when.get("type")).unwrap_or(""),
            None,
        )? {
            continue;
        }
        match policy {
            "direct_object_is_success" | "direct_array_is_success" => return Ok(success(v)),
            "text_as_output" => return Ok(success(object([("output", v)]))),
            "value_error_pair" => {
                let Some(selected) = at_path(Some(&v), r.get("value"))? else {
                    continue;
                };
                let error = at_path(Some(&v), r.get("error"))?;
                return if error.as_ref().is_some_and(V::is_null) {
                    unwrap(selected, envelopes, depth - 1, false)
                } else {
                    Ok(failure(error))
                };
            }
            _ => {
                let entries = if policy == "single_record" {
                    vec![v.clone()]
                } else {
                    match at_path(Some(&v), r.get("entries"))? {
                        Some(V::Array(a)) => a,
                        _ => return Err(fail("Malformed result entries")),
                    }
                };
                let ok = path(r.get("success"))?;
                let value = path(r.get("value"))?;
                let error = path(r.get("error"))?;
                if !entries.iter().all(|e| {
                    e.as_object().is_some()
                        && at(Some(e), ok).as_ref().and_then(V::as_bool).is_some()
                }) {
                    return Err(fail("Malformed results envelope"));
                }
                if let Some(e) = entries
                    .iter()
                    .find(|e| at(Some(e), ok).as_ref().and_then(V::as_bool) == Some(false))
                {
                    return Ok(failure(at(Some(e), error)));
                }
                let selected = entries
                    .iter()
                    .filter_map(|e| at(Some(e), value))
                    .find(|v| v.as_object().is_some())
                    .or_else(|| {
                        if r.get("allowArrays").and_then(V::as_bool) == Some(true) {
                            entries
                                .iter()
                                .filter_map(|e| at(Some(e), value))
                                .find(|v| v.as_array().is_some())
                        } else {
                            None
                        }
                    });
                return match selected {
                    None => Ok(success(V::Null)),
                    Some(v) => unwrap(v, envelopes, depth - 1, false),
                };
            }
        }
    }
    Err(fail("No result envelope rule matched"))
}
fn normalize_text(raw: &WireText, envelopes: &[V]) -> R<V> {
    let decoded = decode(raw, "Invalid result JSON").unwrap_or_else(|_| V::String(raw.clone()));
    if decoded.is_null() {
        return Err(fail("Decoded result must be an object or text"));
    }
    unwrap(decoded, envelopes, 32, true)
}
fn with_image(content: Option<&V>, mut result: V, rule: Option<&V>) -> R<V> {
    let Some(rule) = rule else { return Ok(result) };
    if result.get("success").and_then(V::as_bool) != Some(true) {
        return Ok(result);
    }
    let group = path(rule.get("group"))?;
    let Some(V::Array(parts)) = at(content, &group[..group.len() - 1]) else {
        return Ok(result);
    };
    let when = rule
        .get("when_group")
        .ok_or_else(|| fail("Expected an object"))?;
    let mut images = Vec::new();
    for part in parts {
        let actual = at_path(Some(&part), when.get("path"))?;
        if !strict_equal(actual.as_ref(), when.get("equals")) {
            continue;
        }
        let Some(src) = at_path(Some(&part), rule.get("path"))? else {
            continue;
        };
        if src.is_null() || src.as_text().is_some_and(|s| s.utf16().is_empty()) {
            continue;
        }
        if src.as_text().is_none() {
            return Err(fail("Image source must be a string"));
        }
        images.push(object([("src", src)]));
    }
    if let Some(first) = images.first().and_then(|v| v.get("src")).cloned() {
        if let V::Object(o) = &mut result {
            o.insert("imageSrc".into(), first);
            o.insert("images".into(), V::Array(images));
        }
    }
    Ok(result)
}

#[derive(Clone)]
struct ToolRule {
    renderer: V,
    lifecycle: V,
    fields: WireObject,
}
fn compile_tool(name: Option<&WireText>, r: &V, templates: &WireObject) -> R<ToolRule> {
    obj(Some(r))?;
    let renderer = r
        .get("renderer")
        .filter(|v| nonempty(Some(v)).is_some())
        .ok_or_else(|| {
            diagnostic(
                "Invalid tool definition",
                name.map(|t| V::String(t.clone())).as_ref(),
            )
        })?;
    let lifecycle = r
        .get("lifecycle")
        .filter(|v| member(Some(v), &["ordinary", "terminal_command"]))
        .ok_or_else(|| {
            diagnostic(
                "Invalid tool definition",
                name.map(|t| V::String(t.clone())).as_ref(),
            )
        })?;
    if let Some(name) = name {
        if matches!(name.as_str(), Some("TerminalRun" | "TerminalWrite"))
            != (lifecycle.as_str() == Some("terminal_command"))
        {
            return Err(diagnostic(
                "Invalid terminal lifecycle",
                Some(&V::String(name.clone())),
            ));
        }
    }
    let mut fields = WireObject::new();
    if let Some(ext) = r.get("extends") {
        let template = ext
            .as_text()
            .and_then(|t| templates.get(t))
            .ok_or_else(|| fail("Unknown template"))?;
        if truth(Some(ext)) {
            fields.extend(obj(Some(template))?.clone());
        }
    }
    if truth(r.get("fields")) {
        fields.extend(obj(r.get("fields"))?.clone());
    }
    for v in fields.values() {
        validate_expression(Some(v), 64)?;
    }
    Ok(ToolRule {
        renderer: renderer.clone(),
        lifecycle: lifecycle.clone(),
        fields,
    })
}
fn validate_event(rule: &V) -> R<()> {
    let m = rule.get("match");
    obj(m)?;
    let m = m.unwrap();
    if text(m.get("source")) != Some("sessions_v2") || m.get("type").and_then(V::as_text).is_none()
    {
        return Err(fail("Invalid canonical event match"));
    }
    for field in obj(rule.get("identity"))?.values() {
        obj(Some(field))?;
        path(field.get("path"))?;
    }
    let origin = rule.get("origin");
    obj(origin)?;
    let origin = origin.unwrap();
    if text(origin.get("kind")) != Some("mcp") {
        return Err(fail("Unsupported tool origin discriminator"));
    }
    path(origin.get("path"))?;
    Ok(())
}
fn validate_envelopes(r: &V) -> R<()> {
    let envelopes = r
        .get("envelopes")
        .and_then(V::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| fail("Result envelope rules are required"))?;
    for e in envelopes {
        obj(Some(e))?;
        let when = e.get("when");
        obj(when)?;
        let when = when.unwrap();
        if !member(when.get("type"), TYPES) {
            return Err(fail("Unknown envelope predicate"));
        }
        if truth(when.get("path")) {
            path(when.get("path"))?;
        }
        let policy = text(e.get("policy")).unwrap_or("");
        if ![
            "any_failure_else_first_nonnull_object_value",
            "single_record",
            "value_error_pair",
            "direct_object_is_success",
            "direct_array_is_success",
            "text_as_output",
        ]
        .contains(&policy)
        {
            return Err(fail("Unknown envelope policy"));
        }
        if e.get("allowArrays").is_some_and(|v| v.as_bool().is_none()) {
            return Err(fail("allowArrays must be boolean"));
        }
        if policy == "any_failure_else_first_nonnull_object_value" {
            path(e.get("entries"))?;
        }
        if matches!(
            policy,
            "any_failure_else_first_nonnull_object_value" | "single_record" | "value_error_pair"
        ) {
            path(e.get("value"))?;
            path(e.get("error"))?;
        }
        if matches!(
            policy,
            "any_failure_else_first_nonnull_object_value" | "single_record"
        ) {
            path(e.get("success"))?;
        }
    }
    Ok(())
}
fn event_match(rule: &V, e: &V) -> bool {
    let Some(m) = rule.get("match") else {
        return false;
    };
    strict_equal(e.get("source"), m.get("source"))
        && (strict_equal(e.get("type"), m.get("type"))
            || m.get("additionalTypes")
                .and_then(V::as_array)
                .is_some_and(|a| a.iter().any(|v| strict_equal(Some(v), e.get("type")))))
}
fn id(rule: &V, key: &str, e: &V) -> R<Option<V>> {
    at_path(
        Some(e),
        rule.get("identity")
            .and_then(|v| v.get(key))
            .and_then(|v| v.get("path")),
    )
}
fn event_origin(rule: &V, event: &V) -> R<Option<V>> {
    let Some(raw) = at_path(Some(event), rule.get("origin").and_then(|v| v.get("path")))? else {
        return Ok(None);
    };
    let tool = raw
        .get("tool_name")
        .filter(|v| nonempty(Some(v)).is_some())
        .ok_or_else(|| fail("Invalid MCP event origin"))?;
    if text(raw.get("kind")) != Some("mcp") {
        return Err(fail("Invalid MCP event origin"));
    }
    if text(raw.get("role")) == Some("manager") {
        if !member(Some(tool), &["ListMcp", "LoadMcp"])
            || raw.get("server_id").is_some()
            || raw.get("generation").is_some()
        {
            return Err(fail("Invalid MCP manager identity"));
        }
        return Ok(Some(object([
            ("kind", string("mcp")),
            ("role", string("manager")),
            ("tool_name", tool.clone()),
        ])));
    }
    let mut out = WireObject::new();
    out.insert("kind".into(), string("mcp"));
    for k in ["server_id", "server_name", "generation"] {
        let v = raw
            .get(k)
            .filter(|v| nonempty(Some(v)).is_some())
            .ok_or_else(|| fail("Incomplete MCP server identity"))?;
        out.insert(k.into(), v.clone());
    }
    if raw.get("role").is_some() {
        return Err(fail("Incomplete MCP server identity"));
    }
    out.insert("tool_name".into(), tool.clone());
    Ok(Some(V::Object(out)))
}
/// Validated immutable document and merged tool rules; no I/O or runtime state.
pub struct ToolStatusParser {
    tools: indexmap::IndexMap<WireText, ToolRule>,
    dynamic: ToolRule,
    pending: Option<V>,
    batch: V,
    snapshot: V,
    result: V,
}
pub fn create_tool_status_parser(input: &V) -> R<ToolStatusParser> {
    ToolStatusParser::compile(input)
}
impl ToolStatusParser {
    pub fn canonical() -> R<Self> {
        Self::compile(&decode(&CANONICAL.into(), "Invalid DSL JSON")?)
    }
    pub fn compile(input: &V) -> R<Self> {
        // Snapshot through the JS JSON boundary, including its number
        // spelling and object property order, with no caller-owned aliases.
        let d = decode(&input.to_json().into(), "Invalid DSL JSON")?;
        obj(Some(&d))?;
        let i = d.get("input");
        obj(i)?;
        let i = i.unwrap();
        if d.get("version").and_then(number) != Some(1.0)
            || text(i.get("format")) != Some("sessions_v2_eventport")
        {
            return Err(fail("Unsupported tool DSL version or input"));
        }
        let tools = obj(d.get("tools"))?;
        let templates = obj(d.get("templates"))?;
        let events = d.get("events");
        obj(events)?;
        let events = events.unwrap();
        let batch = d.get("executeBatch");
        obj(batch)?;
        let batch = batch.unwrap();
        if text(batch.get("providerTool")) != Some("Execute")
            || text(batch.get("presentation")) != Some("original_tool_renderer")
            || text(batch.get("providerPairing")) != Some("one_parent_call_and_result")
            || batch.get("childEvents").map(V::to_json).as_deref()
                != Some(r#"["tool_batch_snapshot","tool_batch_result"]"#)
        {
            return Err(fail("Unsupported Execute event projection"));
        }
        for k in ["parentCallId", "childId", "parentResultName"] {
            path(batch.get(k))?;
        }
        let dynamic = d.get("dynamicTools").and_then(|v| v.get("mcp"));
        obj(dynamic)?;
        let dynamic = dynamic.unwrap();
        if text(dynamic.get("renderer")) != Some("mcp")
            || text(dynamic.get("lifecycle")) != Some("ordinary")
        {
            return Err(fail("Invalid dynamic MCP renderer"));
        }
        for v in obj(dynamic.get("fields"))?.values() {
            validate_expression(Some(v), 64)?;
        }
        let dynamic = compile_tool(None, dynamic, templates)?;
        let tools = tools
            .iter()
            .map(|(k, v)| Ok((k.clone(), compile_tool(Some(k), v, templates)?)))
            .collect::<R<_>>()?;
        let snapshot = events.get("snapshot");
        obj(snapshot)?;
        let snapshot = snapshot.unwrap();
        let result = events.get("result");
        obj(result)?;
        let result = result.unwrap();
        if let Some(image) = result.get("image") {
            obj(Some(image))?;
            path(image.get("content_path"))?;
            path(image.get("path"))?;
            let group = path(image.get("group"))?;
            let when = image.get("when_group");
            obj(when)?;
            let when = when.unwrap();
            if group.last().and_then(V::as_str) != Some("*")
                || group.iter().filter(|v| v.as_str() == Some("*")).count() != 1
                || text(image.get("type")) != Some("nonempty_string")
                || text(image.get("select")) != Some("all")
            {
                return Err(fail("Invalid image selector"));
            }
            path(when.get("path"))?;
            if when.get("equals").is_none() {
                return Err(fail("Image selector requires a matching media type"));
            }
        }
        if text(i.get("vendor")) != Some("*") || text(i.get("endpoint")) != Some("*") {
            return Err(fail("Provider wire rules belong to native model protocol"));
        }
        validate_event(snapshot)?;
        validate_event(result)?;
        let args = snapshot.get("arguments");
        obj(args)?;
        let args = args.unwrap();
        path(args.get("path"))?;
        let ready = snapshot.get("ready");
        obj(ready)?;
        path(ready.unwrap().get("path"))?;
        if text(args.get("decode")) != Some("json_object_or_object")
            || text(snapshot.get("start")) != Some("ready_and_valid_tool_arguments")
            || text(result.get("require")) != Some("callId_equals_toolCallId")
            || text(result.get("content").and_then(|v| v.get("decode")))
                != Some("json_object_or_text")
        {
            return Err(fail("Unsupported event semantics"));
        }
        validate_envelopes(result)?;
        Ok(Self {
            tools,
            dynamic,
            pending: d.get("pending").cloned(),
            batch: batch.clone(),
            snapshot: snapshot.clone(),
            result: result.clone(),
        })
    }
    pub fn has_tool(&self, name: &str, origin: Option<&V>) -> bool {
        self.tools.contains_key(&WireText::from(name))
            || text(origin.and_then(|v| v.get("kind"))) == Some("mcp")
    }
    pub fn project(
        &self,
        name: &str,
        args: &V,
        result: Option<&V>,
        history: Option<&V>,
        origin: Option<&V>,
    ) -> R<V> {
        self.project_text(&name.into(), args, result, history, origin)
    }
    fn project_text(
        &self,
        name: &WireText,
        args: &V,
        result: Option<&V>,
        history: Option<&V>,
        origin: Option<&V>,
    ) -> R<V> {
        let rule = if origin.is_some_and(|v| truth(Some(v))) {
            &self.dynamic
        } else {
            self.tools
                .get(name)
                .ok_or_else(|| diagnostic("Unknown tool", Some(&V::String(name.clone()))))?
        };
        let mut ctx = WireObject::new();
        ctx.insert("arguments".into(), args.clone());
        ctx.insert(
            "value".into(),
            result
                .and_then(|v| v.get("value"))
                .cloned()
                .unwrap_or(V::Null),
        );
        ctx.insert("result".into(), result.cloned().unwrap_or(V::Null));
        ctx.insert("tool_name".into(), V::String(name.clone()));
        if let Some(h) = history {
            ctx.insert("terminal_history".into(), h.clone());
        }
        ctx.insert("origin".into(), origin.cloned().unwrap_or(V::Null));
        if self.pending.is_some() {
            obj(self.pending.as_ref())?;
        }
        let mut payload = WireObject::new();
        for (k, r) in &rule.fields {
            if !result.is_some_and(|v| truth(Some(v))) && has_value_dependency(r) {
                if let Some(v) = self
                    .pending
                    .as_ref()
                    .and_then(V::as_object)
                    .and_then(|p| p.get(k))
                {
                    payload.insert(k.clone(), v.clone());
                }
                continue;
            }
            if let Some(v) = evaluate(r, &ctx, 64)? {
                payload.insert(k.clone(), v);
            }
        }
        Ok(object([
            ("renderer", rule.renderer.clone()),
            ("lifecycle", rule.lifecycle.clone()),
            ("payload", V::Object(payload)),
        ]))
    }
    fn envelopes(&self) -> &[V] {
        self.result
            .get("envelopes")
            .and_then(V::as_array)
            .expect("compiled envelopes")
    }
    pub fn normalize(&self, content: &V) -> R<V> {
        with_image(
            Some(content),
            normalize_text(text_content(content)?, self.envelopes())?,
            self.result.get("image"),
        )
    }
    pub fn parse(&self, event: &V) -> R<Option<V>> {
        if event.as_object().is_none() {
            return Err(fail("Event must be an object"));
        }
        let source = text(event.get("source"));
        let kind = text(event.get("type"));
        if source == Some("sessions_v2")
            && kind == Some("tool_snapshot")
            && strict_equal(
                at_keys(event, &["data", "tool_call", "function", "name"]).as_ref(),
                self.batch.get("providerTool"),
            )
        {
            let raw = at_keys(event, &["data", "tool_call", "function", "arguments"]);
            let args = if let Some(raw) = raw.as_ref().and_then(V::as_text) {
                match decode(raw, "Invalid JSON arguments") {
                    Ok(a) => Some(a),
                    Err(_) => return Ok(None),
                }
            } else {
                raw
            };
            let status = args
                .as_ref()
                .and_then(|v| {
                    v.get("statusMessage")
                        .filter(|v| v.as_text().is_some())
                        .or_else(|| v.get("reason"))
                })
                .and_then(V::as_text);
            if !status.is_some_and(|s|{let u=s.utf16();u.len()<=500&&!u.contains(&0)&&u.iter().any(|u|!matches!(*u,0x9..=0xd|0x20|0xa0|0x1680|0x2000..=0x200a|0x2028|0x2029|0x202f|0x205f|0x3000|0xfeff))}){return Ok(None);}
        }
        if source == Some("sessions_v2")
            && kind == Some("tool_result")
            && strict_equal(
                at_path(Some(event), self.batch.get("parentResultName"))?.as_ref(),
                self.batch.get("providerTool"),
            )
        {
            return Ok(None);
        }
        if let Some(parent) = at_path(Some(event), self.batch.get("parentCallId"))? {
            let child = at_path(Some(event), self.batch.get("childId"))?;
            let identity = if matches!(kind, Some("tool_snapshot" | "tool_batch_snapshot")) {
                at_keys(event, &["data", "tool_call", "id"])
            } else {
                at_keys(event, &["data", "call_id"])
            };
            let valid = nonempty(Some(&parent)).is_some_and(|p| {
                let mut prefix = p.utf16().into_owned();
                prefix.extend("/child/".encode_utf16());
                identity
                    .as_ref()
                    .and_then(V::as_text)
                    .is_some_and(|s| s.utf16().starts_with(&prefix))
            });
            if !valid || nonempty(child.as_ref()).is_none() {
                return Err(fail("Execute child event has invalid identity"));
            }
        }
        if event_match(&self.snapshot, event) {
            let r = &self.snapshot;
            let ready = at_path(Some(event), r.get("ready").and_then(|v| v.get("path")))?;
            match ready.as_ref().and_then(V::as_bool) {
                Some(false) => return Ok(None),
                Some(true) => {}
                _ => return Err(fail("Snapshot ready flag is missing or invalid")),
            }
            let call = id(r, "callId", event)?;
            let name = id(r, "name", event)?;
            let (Some(call), Some(name)) = (nonempty(call.as_ref()), nonempty(name.as_ref()))
            else {
                return Err(fail("Snapshot identity is missing"));
            };
            let args = at_path(Some(event), r.get("arguments").and_then(|v| v.get("path")))?;
            let args = if let Some(t) = args.as_ref().and_then(V::as_text) {
                Some(decode(t, "Invalid JSON arguments")?)
            } else {
                args
            };
            let args = args
                .filter(|v| v.as_object().is_some())
                .ok_or_else(|| fail("Arguments must be an object"))?;
            let origin = event_origin(r, event)?;
            if self.tools.contains_key(name) || origin.is_some() {
                self.project_text(name, &args, None, None, origin.as_ref())?;
            }
            let mut out = object([
                ("kind", string("snapshot")),
                (
                    "turnId",
                    string(&uint64_optional(id(r, "turnId", event)?.as_ref())?),
                ),
                (
                    "toolIndex",
                    string(&uint64_optional(id(r, "toolIndex", event)?.as_ref())?),
                ),
                ("callId", V::String(call.clone())),
                ("name", V::String(name.clone())),
                ("arguments", args),
                ("ready", V::Bool(true)),
            ]);
            if let (V::Object(o), Some(origin)) = (&mut out, origin) {
                o.insert("origin".into(), origin);
            }
            return Ok(Some(out));
        }
        if event_match(&self.result, event) {
            let r = &self.result;
            let call = id(r, "callId", event)?;
            let echoed = id(r, "toolCallId", event)?;
            if nonempty(call.as_ref()).is_none() || !strict_equal(call.as_ref(), echoed.as_ref()) {
                return Err(fail("Unmatched result identity"));
            }
            let selectors = r
                .get("content")
                .and_then(|v| v.get("selectors"))
                .and_then(V::as_array)
                .ok_or_else(|| fail("Invalid result content selectors"))?;
            let mut content = None;
            for s in selectors {
                obj(Some(s))?;
                if !truth(s.get("group")) {
                    let v = at_path(Some(event), s.get("path"))?;
                    if v.as_ref().and_then(V::as_text).is_some() {
                        content = v;
                        break;
                    }
                } else {
                    let group = path(s.get("group"))?;
                    let star = group
                        .iter()
                        .position(|v| v.as_str() == Some("*"))
                        .unwrap_or(group.len().saturating_sub(1));
                    let Some(V::Array(values)) = at(Some(event), &group[..star]) else {
                        continue;
                    };
                    let when = s.get("when_group");
                    obj(when)?;
                    let when = when.unwrap();
                    for v in values {
                        let matched = at_path(Some(&v), when.get("path"))?;
                        if strict_equal(matched.as_ref(), when.get("equals")) {
                            let candidate = at_path(Some(&v), s.get("path"))?;
                            if candidate.as_ref().and_then(V::as_text).is_some() {
                                content = candidate;
                                break;
                            }
                        }
                    }
                    if content.is_some() {
                        break;
                    }
                }
            }
            let content = content.ok_or_else(|| fail("Tool result has no input_text content"))?;
            let mut normalized = normalize_text(text_content(&content)?, self.envelopes())?;
            let origin = event_origin(r, event)?;
            let image_content = if let Some(i) = r.get("image") {
                at_path(Some(event), i.get("content_path"))?
            } else {
                None
            };
            normalized = with_image(image_content.as_ref(), normalized, r.get("image"))?;
            if origin.is_some() {
                if let V::Object(o) = &mut normalized {
                    o.insert("rawContent".into(), content);
                }
            }
            let mut out = WireObject::new();
            out.insert("kind".into(), string("result"));
            out.insert("callId".into(), call.unwrap());
            if let Some(turn) = at_keys(event, &["data", "turn_id"]) {
                out.insert("turnId".into(), string(&uint64(&turn)?));
            }
            if let Some(origin) = origin {
                out.insert("origin".into(), origin);
            }
            out.insert("result".into(), normalized);
            return Ok(Some(V::Object(out)));
        }
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn wire(s: &str) -> V {
        V::parse_js(s).unwrap()
    }
    #[test]
    fn canonical_project_pending_and_normalized_result() {
        let p = ToolStatusParser::canonical().unwrap();
        assert!(p.has_tool("Shell", None));
        assert!(!p.has_tool("NotATool", None));
        let args = wire(r#"{"command":"echo ok","description":"test"}"#);
        let pending = p.project("shell", &args, None, None, None).unwrap();
        assert_eq!(pending.get("renderer").and_then(V::as_str), Some("shell"));
        assert_eq!(
            pending
                .get("payload")
                .and_then(|v| v.get("success"))
                .and_then(V::as_bool),
            Some(true)
        );
        let result = p
            .normalize(&string(r#"{"ok":true,"value":{"output":"ok"}}"#))
            .unwrap();
        assert_eq!(result.get("success").and_then(V::as_bool), Some(true));
        assert_eq!(
            result
                .get("value")
                .and_then(|v| v.get("output"))
                .and_then(V::as_str),
            Some("ok")
        );
        let failed=p.normalize(&string(r#"{"results":[{"ok":true,"value":{}},{"ok":false,"error":{"message":"original","code":7}}]}"#)).unwrap();
        assert_eq!(
            failed.get("failureMessage").and_then(V::as_str),
            Some("original")
        );
        assert_eq!(
            failed
                .get("error")
                .and_then(|v| v.get("code"))
                .and_then(safe_integer),
            Some(7)
        );
    }
    #[test]
    fn parse_identity_batch_mcp_and_image() {
        let p = ToolStatusParser::canonical().unwrap();
        let snapshot = wire(
            r#"{"source":"sessions_v2","type":"tool_snapshot","data":{"ready":true,"turn_id":"18446744073709551615","tool_index":0,"tool_call":{"id":"c","function":{"name":"Unknown","arguments":"{}"}}}}"#,
        );
        assert_eq!(
            p.parse(&snapshot)
                .unwrap()
                .unwrap()
                .get("turnId")
                .and_then(V::as_str),
            Some("18446744073709551615")
        );
        assert!(uint64(&string("18446744073709551616")).is_err());
        assert!(uint64(&string("01")).is_err());
        let event = wire(
            r#"{"source":"sessions_v2","type":"tool_batch_result","data":{"batch_parent_call_id":"p","batch_child_id":"x","call_id":"p/child/x","origin":{"kind":"mcp","role":"manager","tool_name":"ListMcp"},"result":{"tool_call_id":"p/child/x","content":[{"type":"input_text","text":"{\"value\":{\"results\":[1]},\"error\":null}"},{"type":"input_image","image_url":"a"},{"type":"input_image","image_url":"b"}]}}}"#,
        );
        let result = p.parse(&event).unwrap().unwrap();
        let result = result.get("result").unwrap();
        assert_eq!(result.get("imageSrc").and_then(V::as_str), Some("a"));
        assert_eq!(result.get("images").and_then(V::as_array).unwrap().len(), 2);
        assert!(result.get("rawContent").is_some());
        assert!(result.get("value").and_then(|v| v.get("results")).is_some());
        let parent =
            wire(r#"{"source":"sessions_v2","type":"tool_result","data":{"tool_name":"Execute"}}"#);
        assert!(p.parse(&parent).unwrap().is_none());
    }
    #[test]
    fn compile_rejects_invalid_expression_and_decode_keeps_cause() {
        let mut d = V::parse_js(CANONICAL).unwrap();
        let V::Object(ref mut root) = d else { panic!() };
        let V::Object(tools) = root.get_mut(&WireText::from("tools")).unwrap() else {
            panic!()
        };
        let V::Object(tool) = tools.get_mut(&WireText::from("Shell")).unwrap() else {
            panic!()
        };
        tool.insert(
            "fields".into(),
            wire(r#"{"bad":{"literal":1,"from":"arguments"}}"#),
        );
        assert!(ToolStatusParser::compile(&d).is_err());
        let p = ToolStatusParser::canonical().unwrap();
        let event = wire(
            r#"{"source":"sessions_v2","type":"tool_snapshot","data":{"ready":true,"turn_id":1,"tool_index":0,"tool_call":{"id":"c","function":{"name":"Unknown","arguments":"{"}}}}"#,
        );
        let error = p.parse(&event).unwrap_err();
        assert_eq!(error.message.as_str(), Some("Invalid JSON arguments"));
        assert_eq!(error.causes[0].kind.as_str(), Some("syntax_error"));
        assert_eq!(
            error.causes[0].data[0].get("payload").and_then(V::as_str),
            Some("{")
        );
    }
}
