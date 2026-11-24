//! Read-only database event registry and canonical event projections.
//!
//! This module follows conversation-store's protocol_projection.shared_leaf.ts,
//! persistence.ts and message_body.ts. A registry is an explicit file input;
//! it never chooses a provider or guesses missing event selectors.

use crate::error::{HHError, JsonNumber, JsonValue};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

pub const LOGICAL_ACTIONS: [&str; 12] = [
    "user",
    "request_start",
    "declare_request",
    "complete_request",
    "content",
    "reasoning",
    "tool_call",
    "tool_result",
    "generated_image",
    "summary",
    "summary_finished",
    "compaction_session_current",
];

const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PathSegment {
    Key(String),
    Index(usize),
}

pub type SelectorPath = Vec<PathSegment>;

#[derive(Clone, Debug)]
enum Condition {
    Equals(Value),
    NonemptyArray,
}

#[derive(Clone, Debug)]
struct Predicate {
    path: SelectorPath,
    condition: Condition,
}

#[derive(Clone, Debug)]
pub struct EventRule {
    matchers: Vec<Predicate>,
    content: Option<Vec<SelectorPath>>,
    provider: Option<Vec<SelectorPath>>,
    model_id: Option<Vec<SelectorPath>>,
    value: Option<Vec<SelectorPath>>,
    index: Option<Vec<SelectorPath>>,
    turn_id: Option<Vec<SelectorPath>>,
    outputs: Option<Vec<String>>,
}

#[derive(Clone, Debug)]
enum StreamRule {
    Items {
        items: SelectorPath,
        delta: SelectorPath,
        fields: Vec<String>,
    },
    EventType {
        event_type: SelectorPath,
        values: Vec<String>,
    },
}

#[derive(Clone, Debug)]
struct NativeSnapshot {
    action: String,
    matchers: Vec<Predicate>,
    parts: Option<SelectorPath>,
    part_type: Option<String>,
    part_text: Option<SelectorPath>,
    id: Option<SelectorPath>,
    name: Option<SelectorPath>,
    arguments: Option<SelectorPath>,
    index: Option<SelectorPath>,
}

#[derive(Clone, Debug)]
struct NativeResponseCase {
    matchers: Vec<Predicate>,
    value: SelectorPath,
}

#[derive(Clone, Debug)]
struct NativeResponse {
    matchers: Vec<Predicate>,
    json: SelectorPath,
    authoritative_output: SelectorPath,
    cases: Vec<NativeResponseCase>,
}

#[derive(Clone, Debug)]
pub struct ProtocolRules {
    pub events: BTreeMap<String, EventRule>,
    stream_deltas: Vec<StreamRule>,
    native_snapshots: Vec<NativeSnapshot>,
    native_response: Option<NativeResponse>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ProjectedEvent {
    pub action: String,
    pub value: Option<Value>,
    pub index: Option<Value>,
    pub turn_id: Option<Value>,
    pub content: Option<Value>,
    pub provider: Option<Value>,
    pub model_id: Option<Value>,
    pub outputs: Option<Vec<String>>,
}

impl ProjectedEvent {
    /// JSON property names follow the TS CanonicalEvent wire representation.
    fn into_canonical(self, origin: &str, message: Option<Value>) -> Value {
        let mut fields = Map::new();
        fields.insert("action".into(), json!(self.action));
        for (name, value) in [
            ("value", self.value),
            ("index", self.index),
            ("turnId", self.turn_id),
            ("content", self.content),
            ("provider", self.provider),
            ("modelId", self.model_id),
        ] {
            if let Some(value) = value {
                fields.insert(name.into(), value);
            }
        }
        if let Some(outputs) = self.outputs {
            fields.insert("outputs".into(), json!(outputs));
        }
        fields.insert("version".into(), json!(1));
        fields.insert("origin".into(), json!(origin));
        if let Some(message) = message {
            fields.insert("message".into(), message);
        }
        Value::Object(fields)
    }
}

fn error_value(value: &Value) -> JsonValue {
    match value {
        Value::Null => JsonValue::Null,
        Value::Bool(value) => JsonValue::Bool(*value),
        Value::Number(value) => JsonValue::Number(
            JsonNumber::parse(&value.to_string()).expect("serde_json emits valid JSON numbers"),
        ),
        Value::String(value) => JsonValue::String(value.clone()),
        Value::Array(values) => JsonValue::Array(values.iter().map(error_value).collect()),
        Value::Object(fields) => JsonValue::Object(
            fields
                .iter()
                .map(|(key, value)| (key.clone(), error_value(value)))
                .collect(),
        ),
    }
}

fn config_error(message: &str, data: Value) -> HHError {
    let mut error = HHError::new("database", "read_protocol", "configuration_error", message);
    error.data.push(error_value(&data));
    error
}

fn validation_error(operation: &str, message: &str, data: Value) -> HHError {
    let mut error = HHError::new("database", operation, "validation_error", message);
    error.data.push(error_value(&data));
    error
}

fn event_error(message: &str, event: &Value) -> HHError {
    validation_error("persist_event", message, json!({ "event": event }))
}

fn object(value: Option<&Value>) -> Option<&Map<String, Value>> {
    value.and_then(Value::as_object)
}

fn required_object<'a>(
    value: Option<&'a Value>,
    message: &str,
    context: Value,
) -> Result<&'a Map<String, Value>, HHError> {
    object(value).ok_or_else(|| config_error(message, context))
}

fn required_string(
    value: Option<&Value>,
    message: &str,
    context: Value,
) -> Result<String, HHError> {
    value
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| config_error(message, context))
}

fn safe_nonnegative_integer(value: &Value) -> Option<u64> {
    let number = value.as_number()?;
    if let Some(value) = number.as_u64() {
        return (value <= MAX_SAFE_INTEGER).then_some(value);
    }
    let value = number.as_f64()?;
    (value.is_finite() && value >= 0.0 && value.fract() == 0.0 && value <= MAX_SAFE_INTEGER as f64)
        .then_some(value as u64)
}

/// Conversation-store serializes JS bigint through its exact two-field marker.
/// Numeric JSON accepts only JS-safe integers, while tagged bigint covers u64.
fn runtime_uint64(value: &Value) -> Option<u64> {
    if let Some(number) = safe_nonnegative_integer(value) {
        return Some(number);
    }
    let marker = value.as_object()?;
    if marker.len() != 2 || marker.get("$hh_type")?.as_str()? != "bigint" {
        return None;
    }
    let decimal = marker.get("value")?.as_str()?;
    if decimal.is_empty()
        || (decimal != "0" && decimal.starts_with('0'))
        || !decimal.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    decimal.parse::<u64>().ok()
}

fn selector_path(value: Option<&Value>, field: &str) -> Result<SelectorPath, HHError> {
    let Some(segments) = value.and_then(Value::as_array).filter(|v| !v.is_empty()) else {
        return Err(config_error(
            "Invalid protocol selector path",
            json!({
                "field": field, "path": value
            }),
        ));
    };
    segments
        .iter()
        .map(|segment| {
            if let Some(name) = segment.as_str().filter(|s| !s.is_empty()) {
                Ok(PathSegment::Key(name.to_owned()))
            } else if let Some(index) = safe_nonnegative_integer(segment) {
                usize::try_from(index).map(PathSegment::Index).map_err(|_| {
                    config_error(
                        "Invalid protocol selector path segment",
                        json!({
                            "field": field, "segment": segment
                        }),
                    )
                })
            } else {
                Err(config_error(
                    "Invalid protocol selector path segment",
                    json!({
                        "field": field, "segment": segment
                    }),
                ))
            }
        })
        .collect()
}

fn alternatives(value: &Value, field: &str) -> Result<Vec<SelectorPath>, HHError> {
    let Some(items) = value.as_array().filter(|items| !items.is_empty()) else {
        return Err(config_error(
            "Selector requires at least one path",
            json!({"field": field}),
        ));
    };
    items
        .iter()
        .enumerate()
        .map(|(i, path)| selector_path(Some(path), &format!("{field}[{i}]")))
        .collect()
}

fn string_list(value: Option<&Value>, field: &str) -> Result<Vec<String>, HHError> {
    let Some(items) = value.and_then(Value::as_array).filter(|v| !v.is_empty()) else {
        return Err(config_error(
            "Invalid protocol string list",
            json!({"field": field}),
        ));
    };
    items
        .iter()
        .map(|item| {
            item.as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .ok_or_else(|| {
                    config_error(
                        "Invalid protocol string list item",
                        json!({"field": field, "item": item}),
                    )
                })
        })
        .collect()
}

fn predicates(
    value: Option<&Value>,
    field: &str,
    allow_nonempty: bool,
) -> Result<Vec<Predicate>, HHError> {
    let Some(items) = value.and_then(Value::as_array).filter(|v| !v.is_empty()) else {
        return Err(config_error(
            "Invalid database event match predicates",
            json!({"field": field}),
        ));
    };
    items
        .iter()
        .enumerate()
        .map(|(i, item)| {
            let Some(entry) = item.as_object() else {
                return Err(config_error(
                    "Invalid database event match predicate",
                    json!({"field": field, "index": i}),
                ));
            };
            let equals = entry.contains_key("equals");
            let nonempty = entry.contains_key("nonempty_array");
            let invalid = if allow_nonempty {
                equals == nonempty
                    || entry
                        .keys()
                        .any(|key| key != "path" && key != "equals" && key != "nonempty_array")
                    || (nonempty && entry.get("nonempty_array") != Some(&Value::Bool(true)))
            } else {
                !equals || nonempty
            };
            if invalid {
                return Err(config_error(
                    "Invalid database event match predicate",
                    json!({"field": field, "index": i}),
                ));
            }
            let path = selector_path(entry.get("path"), &format!("{field}[{i}].path"))?;
            Ok(Predicate {
                path,
                condition: if equals {
                    Condition::Equals(entry["equals"].clone())
                } else {
                    Condition::NonemptyArray
                },
            })
        })
        .collect()
}

fn read_json_file(path: &Path) -> Result<Value, HHError> {
    let contents = fs::read_to_string(path).map_err(|cause| {
        let mut error = config_error(
            "Cannot read database protocol JSON",
            json!({
                "path": path.display().to_string(), "cause": cause.to_string()
            }),
        );
        let mut original =
            HHError::new("filesystem", "read_file", "system_error", cause.to_string());
        original.data.push(error_value(
            &json!({"path": path.display().to_string(), "kind": format!("{:?}", cause.kind())}),
        ));
        error.causes.push(original);
        error
    })?;
    serde_json::from_str(&contents).map_err(|cause| {
        config_error(
            "Cannot read database protocol JSON",
            json!({"path": path.display().to_string(), "cause": cause.to_string()}),
        )
    })
}

/// Load an explicit absolute registry path and its relative database_events DSL.
/// The registry and rule documents are read once; no hidden mutable cache exists.
pub fn load_database_projection(registry_path: &Path) -> Result<ProtocolRules, HHError> {
    if !registry_path.is_absolute() {
        return Err(config_error(
            "Protocol registry path must be absolute",
            json!({
                "path": registry_path.display().to_string()
            }),
        ));
    }
    let registry = read_json_file(registry_path)?;
    let registry = required_object(
        Some(&registry),
        "Protocol document must be an object",
        json!({"path": registry_path.display().to_string()}),
    )?;
    let relative = required_string(
        registry.get("database_events"),
        "Protocol registry must declare database_events",
        json!({"registryPath": registry_path.display().to_string()}),
    )?;
    let rule_path: PathBuf = registry_path
        .parent()
        .expect("absolute path has parent")
        .join(relative);
    let rule_document = read_json_file(&rule_path)?;
    let rule = required_object(
        Some(&rule_document),
        "Database event rules must be an object",
        json!({"rulePath": rule_path.display().to_string()}),
    )?;
    if rule.get("version") != Some(&json!(1)) {
        return Err(config_error(
            "Unsupported database event protocol version",
            json!({
                "rulePath": rule_path.display().to_string(), "version": rule.get("version")
            }),
        ));
    }
    let event_docs = required_object(
        rule.get("events"),
        "Database event rules must be an object",
        json!({"rulePath": rule_path.display().to_string()}),
    )?;
    let mut events = BTreeMap::new();
    for action in LOGICAL_ACTIONS {
        let entry = required_object(
            event_docs.get(action),
            "Database event rule has no match predicates",
            json!({"action": action}),
        )?;
        let matchers = predicates(entry.get("match"), &format!("{action}.match"), true)?;
        let get = |key: &str| -> Result<Option<Vec<SelectorPath>>, HHError> {
            entry
                .get(key)
                .map(|v| alternatives(v, &format!("{action}.{key}")))
                .transpose()
        };
        let outputs = entry
            .get("outputs")
            .map(|v| string_list(Some(v), &format!("{action}.outputs")))
            .transpose()?;
        events.insert(
            action.to_owned(),
            EventRule {
                matchers,
                content: get("content")?,
                provider: get("provider")?,
                model_id: get("model_id")?,
                value: get("value")?,
                index: get("index")?,
                turn_id: get("turn_id")?,
                outputs,
            },
        );
    }
    let Some(streams) = rule.get("stream_deltas").and_then(Value::as_array) else {
        return Err(config_error(
            "Database protocol requires stream_deltas",
            json!({
                "rulePath": rule_path.display().to_string()
            }),
        ));
    };
    let stream_deltas = streams
        .iter()
        .enumerate()
        .map(|(i, raw)| {
            let entry =
                required_object(Some(raw), "Invalid stream delta rule", json!({"index": i}))?;
            if entry.contains_key("items") {
                Ok(StreamRule::Items {
                    items: selector_path(entry.get("items"), &format!("stream_deltas[{i}].items"))?,
                    delta: selector_path(entry.get("delta"), &format!("stream_deltas[{i}].delta"))?,
                    fields: string_list(
                        entry.get("fields"),
                        &format!("stream_deltas[{i}].fields"),
                    )?,
                })
            } else {
                Ok(StreamRule::EventType {
                    event_type: selector_path(
                        entry.get("event_type"),
                        &format!("stream_deltas[{i}].event_type"),
                    )?,
                    values: string_list(
                        entry.get("values"),
                        &format!("stream_deltas[{i}].values"),
                    )?,
                })
            }
        })
        .collect::<Result<Vec<_>, HHError>>()?;

    let mut native_snapshots = Vec::new();
    if let Some(raw) = rule.get("native_snapshots") {
        let source = required_object(
            Some(raw),
            "native_snapshots.cases must be an array",
            json!({"rulePath": rule_path.display().to_string()}),
        )?;
        let cases = source
            .get("cases")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                config_error(
                    "native_snapshots.cases must be an array",
                    json!({"rulePath": rule_path.display().to_string()}),
                )
            })?;
        for (i, candidate) in cases.iter().enumerate() {
            let entry = required_object(
                Some(candidate),
                "Invalid native snapshot rule",
                json!({"index": i}),
            )?;
            let action = entry.get("action").and_then(Value::as_str).unwrap_or("");
            if !["content", "reasoning", "tool_call"].contains(&action) {
                return Err(config_error(
                    "Invalid native snapshot rule",
                    json!({"index": i}),
                ));
            }
            let matchers = predicates(
                entry.get("match"),
                &format!("native_snapshots.cases[{i}].match"),
                false,
            )?;
            let optional = |field: &str| -> Result<Option<SelectorPath>, HHError> {
                entry
                    .get(field)
                    .map(|raw| {
                        selector_path(Some(raw), &format!("native_snapshots.cases[{i}].{field}"))
                    })
                    .transpose()
            };
            let snapshot = NativeSnapshot {
                action: action.to_owned(),
                matchers,
                parts: optional("parts")?,
                part_text: optional("part_text")?,
                id: optional("id")?,
                name: optional("name")?,
                arguments: optional("arguments")?,
                index: optional("index")?,
                part_type: entry
                    .get("part_type")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            };
            if snapshot.action == "tool_call" {
                if snapshot.id.is_none() || snapshot.name.is_none() || snapshot.arguments.is_none()
                {
                    return Err(config_error(
                        "Native snapshot rule lacks required selectors",
                        json!({"index": i}),
                    ));
                }
            } else if snapshot.parts.is_none()
                || snapshot.part_text.is_none()
                || snapshot.part_type.as_deref().is_none_or(str::is_empty)
            {
                return Err(config_error(
                    "Native snapshot rule lacks required selectors",
                    json!({"index": i}),
                ));
            }
            if entry.contains_key("part_type")
                && snapshot.part_type.as_deref().is_none_or(str::is_empty)
            {
                return Err(config_error(
                    "Invalid native part_type",
                    json!({"index": i}),
                ));
            }
            native_snapshots.push(snapshot);
        }
    }

    let native_response = if let Some(raw) = rule.get("native_response") {
        let source = required_object(
            Some(raw),
            "Invalid native_response protocol",
            json!({"rulePath": rule_path.display().to_string()}),
        )?;
        let matchers = predicates(source.get("match"), "native_response.match", false)?;
        let json = selector_path(source.get("json"), "native_response.json")?;
        let authoritative_output = selector_path(
            source.get("authoritative_output"),
            "native_response.authoritative_output",
        )?;
        let cases = source
            .get("cases")
            .and_then(Value::as_array)
            .filter(|v| !v.is_empty())
            .ok_or_else(|| {
                config_error(
                    "Invalid native_response protocol",
                    json!({
                        "rulePath": rule_path.display().to_string()
                    }),
                )
            })?;
        if cases.len() != 1 {
            return Err(config_error(
                "Native response must declare exactly one completion rule",
                json!({"rulePath": rule_path.display().to_string()}),
            ));
        }
        let mut selected = Vec::new();
        for (i, candidate) in cases.iter().enumerate() {
            let item = required_object(
                Some(candidate),
                "Invalid native response action",
                json!({"index": i}),
            )?;
            if item.get("action").and_then(Value::as_str) != Some("response_output") {
                return Err(config_error(
                    "Invalid native response action",
                    json!({"index": i}),
                ));
            }
            selected.push(NativeResponseCase {
                matchers: predicates(
                    item.get("match"),
                    &format!("native_response.cases[{i}].match"),
                    false,
                )?,
                value: selector_path(
                    item.get("value"),
                    &format!("native_response.cases[{i}].value"),
                )?,
            });
        }
        Some(NativeResponse {
            matchers,
            json,
            authoritative_output,
            cases: selected,
        })
    } else {
        None
    };

    Ok(ProtocolRules {
        events,
        stream_deltas,
        native_snapshots,
        native_response,
    })
}

/// A missing selector is distinct from a JSON null. Numeric segments access arrays only.
pub fn path_value<'a>(value: &'a Value, path: &[PathSegment]) -> Option<&'a Value> {
    let mut current = value;
    for segment in path {
        current = match segment {
            PathSegment::Key(key) => current.as_object()?.get(key)?,
            PathSegment::Index(index) => current.as_array()?.get(*index)?,
        };
    }
    Some(current)
}

fn first_present(event: &Value, alternatives: &Option<Vec<SelectorPath>>) -> Option<Value> {
    alternatives.as_ref()?.iter().find_map(|path| {
        path_value(event, path)
            .filter(|value| !value.is_null())
            .cloned()
    })
}

fn json_strict_equal(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(a), Value::Number(b)) => {
            a == b || matches!((a.as_f64(), b.as_f64()), (Some(a), Some(b)) if a == b)
        }
        (Value::Array(_), _) | (Value::Object(_), _) => false,
        _ => left == right,
    }
}

fn matches_predicates(value: &Value, matchers: &[Predicate]) -> bool {
    matchers.iter().all(|predicate| {
        let selected = path_value(value, &predicate.path);
        match &predicate.condition {
            Condition::Equals(expected) => selected.is_some_and(|v| json_strict_equal(v, expected)),
            Condition::NonemptyArray => selected
                .and_then(Value::as_array)
                .is_some_and(|items| !items.is_empty()),
        }
    })
}

/// Recognized action is unique; overlapping selector matches are a registry fault.
pub fn project_event(
    event: &Value,
    rules: &ProtocolRules,
) -> Result<Option<ProjectedEvent>, HHError> {
    let mut matched: Option<ProjectedEvent> = None;
    for action in LOGICAL_ACTIONS {
        let Some(rule) = rules.events.get(action) else {
            return Err(config_error(
                "Database event rule is missing",
                json!({"action": action}),
            ));
        };
        if !matches_predicates(event, &rule.matchers) {
            continue;
        }
        if let Some(first) = matched {
            return Err(config_error(
                "Ambiguous database event projection",
                json!({
                    "source": event.get("source"), "type": event.get("type"),
                    "first": first.action, "second": action
                }),
            ));
        }
        matched = Some(ProjectedEvent {
            action: action.to_owned(),
            value: first_present(event, &rule.value),
            index: first_present(event, &rule.index),
            turn_id: first_present(event, &rule.turn_id),
            content: first_present(event, &rule.content),
            provider: first_present(event, &rule.provider),
            model_id: first_present(event, &rule.model_id),
            outputs: rule.outputs.clone(),
        });
    }
    Ok(matched)
}

fn is_stream_fragment(payload: &Value, rules: &[StreamRule]) -> bool {
    rules.iter().any(|rule| match rule {
        StreamRule::EventType { event_type, values } => path_value(payload, event_type)
            .and_then(Value::as_str)
            .is_some_and(|value| values.iter().any(|entry| entry == value)),
        StreamRule::Items {
            items,
            delta,
            fields,
        } => path_value(payload, items)
            .and_then(Value::as_array)
            .is_some_and(|items| {
                items.iter().any(|item| {
                    path_value(item, delta)
                        .and_then(Value::as_object)
                        .is_some_and(|delta| {
                            fields
                                .iter()
                                .any(|field| delta.get(field).is_some_and(|v| !v.is_null()))
                        })
                })
            }),
    })
}

/// Malformed raw JSON is retained for diagnostics, exactly as in persistence.ts.
pub fn is_streaming_delta(event: &Value, rules: &ProtocolRules) -> bool {
    if event.get("source").and_then(Value::as_str) != Some("provider")
        || event.get("type").and_then(Value::as_str) != Some("data")
    {
        return false;
    }
    let raw = event
        .get("data")
        .and_then(Value::as_object)
        .and_then(|data| data.get("raw"));
    match raw {
        Some(Value::String(text)) if text == "[DONE]" => false,
        Some(Value::String(text)) => serde_json::from_str::<Value>(text)
            .ok()
            .is_some_and(|payload| is_stream_fragment(&payload, &rules.stream_deltas)),
        Some(payload) => is_stream_fragment(payload, &rules.stream_deltas),
        None => false,
    }
}

/// Validate a runtime event envelope before a persistence or canonicalization boundary.
/// Integer counters accept the complete wire u64 range via tagged BigInt, while
/// ordinary JSON numbers are limited to JavaScript's safe integer range.
pub fn validate_runtime_event(event: &Value) -> Result<(), HHError> {
    let valid = event.as_object().is_some_and(|obj| {
        ["kind", "source", "type"].iter().all(|key| {
            obj.get(*key)
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty())
        }) && ["sequence", "timestamp_ms"]
            .iter()
            .all(|key| obj.get(*key).and_then(runtime_uint64).is_some())
            && obj.get("level").and_then(Value::as_i64).is_some()
            && obj.contains_key("data")
            && obj
                .get("references")
                .and_then(Value::as_array)
                .is_some_and(|refs| {
                    refs.iter().all(|reference| {
                        reference.as_object().is_some_and(|entry| {
                            entry.get("type").and_then(Value::as_str).is_some()
                                && entry.get("value").and_then(Value::as_str).is_some()
                        })
                    })
                })
    });
    if valid {
        Ok(())
    } else {
        Err(event_error("Invalid runtime event envelope", event))
    }
}

/// A stream delta cannot be persisted as a final snapshot. Snapshot validation
/// is determined by selector rules, not a provider-specific event-name guess.
pub fn require_durable_event(event: &Value, rules: &ProtocolRules) -> Result<(), HHError> {
    validate_runtime_event(event)?;
    if is_streaming_delta(event, rules) {
        return Err(validation_error(
            "persist_event",
            "Streaming content requires a snapshot",
            json!({
                "type": event.get("type"), "sequence": event.get("sequence")
            }),
        ));
    }
    let snapshot_like = ["reasoning", "content", "summary", "tool_call"]
        .iter()
        .any(|action| {
            let Some(rule) = rules.events.get(*action) else {
                return false;
            };
            let lookup = |key: &str| {
                rule.matchers.iter().find_map(|predicate| {
                    if predicate.path.as_slice() != [PathSegment::Key(key.to_owned())] {
                        return None;
                    }
                    if let Condition::Equals(value) = &predicate.condition {
                        Some(value)
                    } else {
                        None
                    }
                })
            };
            // Mirror persistence.ts exactly: a missing source predicate is undefined,
            // not an implicit wildcard for events such as tool_snapshot.
            lookup("type") == event.get("type") && lookup("source") == event.get("source")
        });
    if !snapshot_like {
        return Ok(());
    }
    let projected = project_event(event, rules)?;
    let valid = projected.as_ref().is_some_and(|projected| {
        if projected.action == "tool_call" {
            projected.value.as_ref().is_some_and(Value::is_object)
                && projected.index.as_ref().and_then(runtime_uint64).is_some()
        } else {
            projected.value.as_ref().is_some_and(Value::is_string)
                && event
                    .get("references")
                    .and_then(Value::as_array)
                    .is_some_and(|references| {
                        references.iter().any(|reference| {
                            reference.get("type").and_then(Value::as_str) == Some("stream_id")
                        })
                    })
        }
    });
    if valid {
        Ok(())
    } else {
        Err(event_error("Invalid cumulative snapshot", event))
    }
}

fn native_response_fragment(
    event: &Value,
    rules: &ProtocolRules,
) -> Result<Option<Value>, HHError> {
    let Some(spec) = &rules.native_response else {
        return Ok(None);
    };
    if !matches_predicates(event, &spec.matchers) {
        return Ok(None);
    }
    let Some(raw) = path_value(event, &spec.json).and_then(Value::as_str) else {
        return Ok(None);
    };
    let Ok(payload) = serde_json::from_str::<Value>(raw) else {
        return Ok(None);
    };
    let mut selected = None;
    for candidate in &spec.cases {
        if !matches_predicates(&payload, &candidate.matchers) {
            continue;
        }
        if selected.is_some() {
            return Err(validation_error(
                "canonicalize_event",
                "Ambiguous native response event projection",
                json!({}),
            ));
        }
        selected = Some(candidate);
    }
    let Some(candidate) = selected else {
        return Ok(None);
    };
    let Some(terminal) = path_value(&payload, &candidate.value).and_then(Value::as_array) else {
        return Ok(None);
    };
    let value = match path_value(event, &spec.authoritative_output) {
        None => Value::Array(terminal.clone()),
        Some(authoritative) => {
            let valid = authoritative.as_array().is_some_and(|entries| {
                entries.iter().all(|entry| {
                    entry
                        .as_object()
                        .is_some_and(|obj| obj.get("type").is_some_and(Value::is_string))
                })
            });
            if !valid {
                return Err(validation_error(
                    "canonicalize_event",
                    "Invalid native response output snapshot",
                    json!({"type": event.get("type")}),
                ));
            }
            authoritative.clone()
        }
    };
    Ok(Some(
        json!({"version": 1, "origin": "native", "action": "response_output", "value": value}),
    ))
}

fn completed_native_item(event: &Value, rules: &ProtocolRules) -> Result<Option<Value>, HHError> {
    if event.get("source").and_then(Value::as_str) != Some("provider")
        || event.get("type").and_then(Value::as_str) != Some("protocol_snapshot")
    {
        return Ok(None);
    }
    let payload = event
        .get("data")
        .ok_or_else(|| event_error("Completed protocol snapshot must be a JSON object", event))?;
    if !payload.is_object() {
        return Err(event_error(
            "Completed protocol snapshot must be a JSON object",
            event,
        ));
    }
    let mut selected = None;
    for candidate in &rules.native_snapshots {
        if !matches_predicates(payload, &candidate.matchers) {
            continue;
        }
        if selected.is_some() {
            return Err(validation_error(
                "canonicalize_event",
                "Ambiguous completed native protocol snapshot rules",
                json!({}),
            ));
        }
        selected = Some(candidate);
    }
    let Some(rule) = selected else {
        return Ok(None);
    };
    let index = rule
        .index
        .as_ref()
        .and_then(|path| path_value(payload, path));
    if index.is_some_and(|value| safe_nonnegative_integer(value).is_none()) {
        return Err(validation_error(
            "canonicalize_event",
            "Completed native snapshot index must be a nonnegative integer",
            json!({
                "index": index
            }),
        ));
    }
    if rule.action == "tool_call" {
        let selected =
            |path: &Option<SelectorPath>| path.as_ref().and_then(|p| path_value(payload, p));
        let id = selected(&rule.id)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let name = selected(&rule.name)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let arguments = selected(&rule.arguments).and_then(Value::as_str);
        let (Some(id), Some(name), Some(arguments)) = (id, name, arguments) else {
            return Err(validation_error(
                "canonicalize_event",
                "Completed native function call is missing required fields",
                json!({}),
            ));
        };
        let call = json!({"id": id, "type": "function", "function": {"name": name, "arguments": arguments}});
        let mut result = Map::new();
        result.insert("version".into(), json!(1));
        result.insert("origin".into(), json!("native"));
        result.insert("action".into(), json!("tool_call"));
        result.insert("value".into(), call.clone());
        if let Some(index) = index {
            result.insert("index".into(), index.clone());
        }
        result.insert(
            "message".into(),
            json!({"role": "assistant", "tool_calls": [call]}),
        );
        return Ok(Some(Value::Object(result)));
    }
    let Some(parts) = rule
        .parts
        .as_ref()
        .and_then(|path| path_value(payload, path))
        .and_then(Value::as_array)
    else {
        return Ok(None);
    };
    let mut value = String::new();
    for part in parts {
        let Some(item) = part.as_object() else {
            return Ok(None);
        };
        if item.get("type").and_then(Value::as_str) != rule.part_type.as_deref() {
            return Ok(None);
        }
        let Some(text) = rule
            .part_text
            .as_ref()
            .and_then(|path| path_value(part, path))
            .and_then(Value::as_str)
        else {
            return Ok(None);
        };
        value.push_str(text);
    }
    if rule.action == "reasoning" {
        if value.is_empty() {
            return Ok(None);
        }
        Ok(Some(json!({
            "version": 1, "origin": "native", "action": "reasoning", "value": value,
            "outputs": ["reasoning", "reasoning_content"],
            "message": {"role": "assistant", "reasoning": value, "reasoning_content": value}
        })))
    } else {
        Ok(Some(json!({
            "version": 1, "origin": "native", "action": "content", "value": value,
            "outputs": ["content"], "message": {"role": "assistant", "content": value}
        })))
    }
}

/// One canonical fragment per event; unknown event types are not history.
pub fn canonicalize_event(event: &Value, rules: &ProtocolRules) -> Result<Option<Value>, HHError> {
    validate_runtime_event(event)?;
    if let Some(native) = native_response_fragment(event, rules)? {
        return Ok(Some(native));
    }
    if event.get("source").and_then(Value::as_str) == Some("provider")
        && event.get("type").and_then(Value::as_str) == Some("protocol_snapshot")
    {
        return completed_native_item(event, rules);
    }
    let Some(projected) = project_event(event, rules)? else {
        return Ok(None);
    };
    let message = match (
        projected.action.as_str(),
        projected.value.as_ref(),
        projected.content.as_ref(),
    ) {
        ("user", _, Some(Value::String(text))) => Some(json!({"role": "user", "content": text})),
        ("content", Some(Value::String(text)), _) => {
            Some(json!({"role": "assistant", "content": text}))
        }
        ("reasoning", Some(Value::String(text)), _) => Some(json!({
            "role": "assistant", "reasoning": text, "reasoning_content": text
        })),
        ("tool_call", Some(Value::Object(_)), _) => Some(json!({
            "role": "assistant", "tool_calls": [projected.value.clone().expect("matched value")]
        })),
        ("tool_result", Some(Value::Object(value)), _) => Some(Value::Object(value.clone())),
        _ => None,
    };
    Ok(Some(projected.into_canonical("session", message)))
}

pub fn is_canonical_event(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    if obj.get("version") != Some(&json!(1)) {
        return false;
    }
    let action = obj.get("action").and_then(Value::as_str);
    let origin = obj.get("origin").and_then(Value::as_str);
    if !matches!(origin, Some("native" | "session")) {
        return false;
    }
    if !(action.is_some_and(|a| LOGICAL_ACTIONS.contains(&a))
        || (action == Some("response_output")
            && origin == Some("native")
            && obj.get("value").is_some_and(Value::is_array)))
    {
        return false;
    }
    if obj.get("message").is_some_and(|v| !v.is_object()) {
        return false;
    }
    if obj.get("outputs").is_some_and(|v| {
        v.as_array()
            .is_none_or(|values| values.iter().any(|value| !value.is_string()))
    }) {
        return false;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn registry() -> ProtocolRules {
        load_database_projection(
            &Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../configs/model_protocol.json"),
        )
        .expect("checked-in database DSL should load")
    }

    fn event(source: &str, kind: &str, data: Value) -> Value {
        json!({
            "kind": "event", "sequence": 2, "timestamp_ms": 101, "source": source,
            "level": 2, "type": kind, "references": [], "data": data
        })
    }

    #[test]
    fn checked_in_registry_has_all_twelve_distinct_actions() {
        let rules = registry();
        assert_eq!(rules.events.len(), 12);
        for action in LOGICAL_ACTIONS {
            assert!(rules.events.contains_key(action));
        }
        assert_eq!(rules.stream_deltas.len(), 2);
        assert_eq!(rules.native_snapshots.len(), 3);
        assert!(rules.native_response.is_some());
    }

    #[test]
    fn all_logical_kinds_project_using_registry_selectors() {
        let rules = registry();
        let events = [
            (
                "user",
                event(
                    "database",
                    "user_message",
                    json!({"content": "hi", "provider": "p", "model_id": "m"}),
                ),
            ),
            (
                "request_start",
                event("provider", "request_start", json!({})),
            ),
            (
                "declare_request",
                event(
                    "session_runtime",
                    "command_finished",
                    json!({"command": "declare_request"}),
                ),
            ),
            (
                "complete_request",
                event(
                    "session_runtime",
                    "command_finished",
                    json!({"command": "complete_request"}),
                ),
            ),
            (
                "content",
                event(
                    "provider",
                    "content_snapshot",
                    json!({"phase": "request", "content": "hi"}),
                ),
            ),
            (
                "reasoning",
                event(
                    "provider",
                    "reasoning_snapshot",
                    json!({"phase": "request", "reasoning_content": "think"}),
                ),
            ),
            (
                "tool_call",
                event(
                    "session_runtime",
                    "tool_snapshot",
                    json!({"tool_call": {"id":"a"}, "tool_index": 0, "turn_id": 1}),
                ),
            ),
            (
                "tool_result",
                event(
                    "session_runtime",
                    "tool_result",
                    json!({"result": {"role": "tool"}}),
                ),
            ),
            (
                "generated_image",
                event(
                    "chat_workspace",
                    "generated_image",
                    json!({"images": [{"id":"abc"}]}),
                ),
            ),
            (
                "summary",
                event(
                    "provider",
                    "summary_snapshot",
                    json!({"phase": "summary", "content":"summary"}),
                ),
            ),
            (
                "summary_finished",
                event("provider", "finished", json!({"phase": "summary"})),
            ),
            (
                "compaction_session_current",
                event(
                    "sessions_v2",
                    "compaction_session_current",
                    json!({
                        "version":1,"phase":"compaction","special":true,"messages":[]
                    }),
                ),
            ),
        ];
        for (expected, raw) in events {
            let projected = project_event(&raw, &rules).unwrap().unwrap();
            assert_eq!(projected.action, expected);
            assert_eq!(
                canonicalize_event(&raw, &rules).unwrap().unwrap()["action"],
                expected
            );
        }
        assert_eq!(
            project_event(&event("x", "unknown", json!({})), &rules).unwrap(),
            None
        );
    }

    #[test]
    fn streaming_fragments_and_durable_snapshot_checks() {
        let rules = registry();
        for raw in [
            json!({"choices": [{"delta": {"content": "p"}}]}).to_string(),
            json!({"type": "response.function_call_arguments.delta"}).to_string(),
            json!({"type": "response.output_item.done"}).to_string(),
        ] {
            let item = event("provider", "data", json!({"raw": raw}));
            assert!(is_streaming_delta(&item, &rules));
            assert_eq!(
                require_durable_event(&item, &rules).unwrap_err().message,
                "Streaming content requires a snapshot"
            );
        }
        for raw in ["[DONE]", "{bad", "{}"] {
            assert!(!is_streaming_delta(
                &event("provider", "data", json!({"raw": raw})),
                &rules
            ));
        }
        let mut snap = event(
            "provider",
            "content_snapshot",
            json!({"phase": "request", "content": "complete"}),
        );
        assert!(require_durable_event(&snap, &rules).is_err());
        snap["references"] = json!([{"type": "stream_id", "value": "s1"}]);
        require_durable_event(&snap, &rules).unwrap();
        // The source-free `tool_call` selector does not satisfy TS's
        // snapshotLike `source === event.source` check. Native completed tool
        // snapshots validate index independently during canonicalization.
    }

    #[test]
    fn native_response_authority_and_invalid_authority() {
        let rules = registry();
        let payload = json!({"type": "response.completed", "response": {
            "status": "completed", "output": [{"type": "message", "id": "terminal"}]
        }});
        let mut raw = event(
            "provider",
            "data",
            json!({"phase": "request", "raw": payload.to_string()}),
        );
        assert_eq!(
            canonicalize_event(&raw, &rules).unwrap().unwrap()["value"][0]["id"],
            "terminal"
        );
        raw["data"]["native_output"] = json!([{"type": "message", "id": "reconciled"}]);
        let canonical = canonicalize_event(&raw, &rules).unwrap().unwrap();
        assert_eq!(canonical["origin"], "native");
        assert_eq!(canonical["value"][0]["id"], "reconciled");
        raw["data"]["native_output"] = json!([{"bad": true}]);
        assert!(canonicalize_event(&raw, &rules).is_err());
        raw["data"]["native_output"] = Value::Null;
        assert!(canonicalize_event(&raw, &rules).is_err());
    }

    #[test]
    fn completed_native_content_reasoning_tool_call_and_unsupported_part() {
        let rules = registry();
        let cases = [
            (
                json!({"type":"response.output_item.done", "item": {"type":"message", "role":"assistant",
                "content":[{"type":"output_text", "text":"Hello "},{"type":"output_text", "text":"world"}]}}),
                "content",
                "Hello world",
            ),
            (
                json!({"type":"response.output_item.done", "item": {"type":"reasoning",
                "summary":[{"type":"summary_text","text":"why"}]}}),
                "reasoning",
                "why",
            ),
        ];
        for (data, action, text) in cases {
            let projected =
                canonicalize_event(&event("provider", "protocol_snapshot", data), &rules)
                    .unwrap()
                    .unwrap();
            assert_eq!(projected["origin"], "native");
            assert_eq!(projected["action"], action);
            assert_eq!(projected["value"], text);
        }
        let call = event(
            "provider",
            "protocol_snapshot",
            json!({
                "type":"response.output_item.done", "output_index": 3,
                "item":{"type":"function_call", "call_id":"c1", "name":"run", "arguments":"{}"}
            }),
        );
        let projected = canonicalize_event(&call, &rules).unwrap().unwrap();
        assert_eq!(projected["action"], "tool_call");
        assert_eq!(projected["index"], 3);
        let output_bytes = projected.to_string();
        assert!(output_bytes.starts_with(
            "{\"version\":1,\"origin\":\"native\",\"action\":\"tool_call\",\"value\":"
        ));
        assert!(
            output_bytes.find("\"index\":3").unwrap() < output_bytes.find("\"message\":").unwrap()
        );
        assert_eq!(
            projected["message"]["tool_calls"][0]["function"]["name"],
            "run"
        );
        let unsupported = event(
            "provider",
            "protocol_snapshot",
            json!({
                "type":"response.output_item.done", "item":{"type":"message", "role":"assistant",
                    "content":[{"type":"input_image","image_url":"x"}]}
            }),
        );
        assert_eq!(canonicalize_event(&unsupported, &rules).unwrap(), None);
    }

    #[test]
    fn session_canonical_json_key_order_matches_typescript_spread() {
        let rules = registry();
        let user = event(
            "database",
            "user_message",
            json!({
                "content": "hello", "provider": "openai", "model_id": "sample"
            }),
        );
        let result = canonicalize_event(&user, &rules).unwrap().unwrap();
        assert_eq!(result.to_string(),
            "{\"action\":\"user\",\"content\":\"hello\",\"provider\":\"openai\",\"modelId\":\"sample\",\"version\":1,\"origin\":\"session\",\"message\":{\"role\":\"user\",\"content\":\"hello\"}}");
    }

    #[test]
    fn ambiguous_projection_and_bad_envelope_fail_closed() {
        let mut rules = registry();
        let user_matchers = rules.events["user"].matchers.clone();
        rules.events.get_mut("request_start").unwrap().matchers = user_matchers;
        let raw = event("database", "user_message", json!({"content": "hi"}));
        let failure = project_event(&raw, &rules).unwrap_err();
        assert_eq!(failure.r#type, "configuration_error");
        assert_eq!(failure.data.len(), 1);
        assert!(failure
            .to_json()
            .contains("Ambiguous database event projection"));
        let bad =
            json!({"source": "provider", "type": "content_snapshot", "data": {"content":"hi"}});
        assert_eq!(
            validate_runtime_event(&bad).unwrap_err().r#type,
            "validation_error"
        );
        assert!(canonicalize_event(&bad, &registry()).is_err());
        assert!(!is_canonical_event(
            &json!({"version": 1,"origin":"session","action":"response_output","value":[]})
        ));
    }

    #[test]
    fn relative_registry_and_invalid_selector_are_rejected() {
        assert_eq!(
            load_database_projection(Path::new("registry.json"))
                .unwrap_err()
                .message,
            "Protocol registry path must be absolute"
        );
        assert!(selector_path(Some(&json!(["valid", -1])), "path").is_err());
        assert!(selector_path(Some(&json!([])), "path").is_err());
        assert!(selector_path(Some(&json!(["ok", 9007199254740992_u64])), "path").is_err());
        assert_eq!(
            selector_path(Some(&json!(["ok", 0])), "path").unwrap(),
            vec![PathSegment::Key("ok".into()), PathSegment::Index(0)]
        );
    }

    #[test]
    fn runtime_uint64_tagged_bigints_and_unsafe_number_boundaries() {
        let mut raw = event("sessions_v2", "request_start", json!({}));
        raw["sequence"] = json!({"$hh_type": "bigint", "value": "18446744073709551615"});
        raw["timestamp_ms"] = json!({"$hh_type": "bigint", "value": "9007199254740993"});
        validate_runtime_event(&raw).unwrap();
        raw["sequence"] = json!(9007199254740992_u64);
        assert!(validate_runtime_event(&raw).is_err());
        raw["sequence"] = json!({"$hh_type": "bigint", "value": "18446744073709551616"});
        assert!(validate_runtime_event(&raw).is_err());
        raw["sequence"] = json!({"$hh_type": "bigint", "value": "00"});
        assert!(validate_runtime_event(&raw).is_err());
        raw["sequence"] = json!(1);
        raw["level"] = json!(1.5);
        assert!(validate_runtime_event(&raw).is_err());
    }
}
