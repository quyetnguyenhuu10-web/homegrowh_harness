//! Compiled Chat-owned token DSL. No provider fallback, stream I/O or stateful
//! text accumulation. The packaged rule bytes are the canonical source asset.
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireObject, WireText, WireValue},
};
use serde::Serialize;
use std::collections::HashMap;

pub const TOKEN_DOCUMENT: &str = include_str!("../../assets/token.json");

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TokenChannel {
    Content,
    Reasoning,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TokenDelta {
    pub channel: TokenChannel,
    pub text: WireText,
    pub scope: WireText,
}

enum Step {
    Key(WireText),
    Index(u64),
    Wildcard,
}
type Path = Vec<Step>;
enum Predicate {
    Exists,
    Equals(WireValue),
}
struct Condition {
    path: Path,
    predicate: Predicate,
}
struct Selector {
    channel: TokenChannel,
    group: Path,
    value: Path,
    when: Vec<Condition>,
    when_group: Option<Condition>,
    unless: Option<Condition>,
    scope: Option<Path>,
}

pub struct TokenDeltaParser {
    profiles: HashMap<(WireText, WireText), Vec<Selector>>,
}

fn failure(operation: &str, kind: &str, message: &str, data: WireObject) -> WireHhError {
    let mut e: WireHhError = HhError::new("parse_token", operation, kind, message).into();
    e.data.push(WireValue::Object(data));
    e
}
fn data<const N: usize>(fields: [(&str, WireValue); N]) -> WireObject {
    fields
        .into_iter()
        .map(|(key, value)| (key.into(), value))
        .collect()
}
fn text(value: &str) -> WireValue {
    WireValue::String(value.into())
}
fn compile_error(message: &str, data: WireObject) -> WireHhError {
    failure("compile_rules", "validation_error", message, data)
}
fn number(value: &WireValue) -> Option<f64> {
    let n = value.as_number()?;
    n.js_number().or_else(|| n.source_lexeme().parse().ok())
}
fn safe_integer(value: &WireValue) -> Option<i64> {
    let n = number(value)?;
    (n.is_finite() && n.abs() <= 9_007_199_254_740_991.0 && n.fract() == 0.0).then_some(n as i64)
}
fn nonempty(value: Option<&WireValue>) -> Option<&WireText> {
    value?.as_text().filter(|t| t.as_str() != Some(""))
}
fn path(value: Option<&WireValue>, field: &str, wildcard: bool) -> Result<Path, WireHhError> {
    let err = || compile_error("Invalid selector path", data([("field", text(field))]));
    value
        .and_then(WireValue::as_array)
        .ok_or_else(err)?
        .iter()
        .map(|step| {
            if let Some(key) = step.as_text().filter(|t| t.as_str() != Some("")) {
                if key.as_str() == Some("*") {
                    return if wildcard {
                        Ok(Step::Wildcard)
                    } else {
                        Err(err())
                    };
                }
                return Ok(Step::Key(key.clone()));
            }
            safe_integer(step)
                .filter(|n| *n >= 0)
                .map(|n| Step::Index(n as u64))
                .ok_or_else(err)
        })
        .collect()
}
fn condition(value: &WireValue, field: &str) -> Result<Condition, WireHhError> {
    let details = || data([("field", text(field))]);
    if value.as_object().is_none() {
        return Err(compile_error("Invalid condition", details()));
    }
    let selected = path(value.get("path"), &format!("{field}.path"), false)?;
    if selected.is_empty() {
        return Err(compile_error("Empty condition path", details()));
    }
    let equals = value.get("equals");
    let exists = value.get("exists").and_then(WireValue::as_bool) == Some(true);
    if equals.is_some() == exists {
        return Err(compile_error(
            "Condition must specify exactly one predicate",
            details(),
        ));
    }
    Ok(Condition {
        path: selected,
        predicate: equals.map_or(Predicate::Exists, |v| Predicate::Equals(v.clone())),
    })
}
fn selector(value: &WireValue) -> Result<Selector, WireHhError> {
    let channel = match value.get("channel").and_then(WireValue::as_str) {
        Some("content") => TokenChannel::Content,
        Some("reasoning") => TokenChannel::Reasoning,
        _ => {
            return Err(compile_error(
                "Invalid channel",
                data([("value", value.clone())]),
            ));
        }
    };
    let group = path(value.get("group"), "group", true)?;
    let selected = path(value.get("value"), "value", false)?;
    if selected.is_empty() {
        return Err(compile_error("Empty value path", WireObject::new()));
    }
    let when = match value.get("when") {
        None => vec![],
        Some(v) => v
            .as_array()
            .ok_or_else(|| compile_error("when must be an array", WireObject::new()))?
            .iter()
            .map(|v| condition(v, "when"))
            .collect::<Result<_, _>>()?,
    };
    Ok(Selector {
        channel,
        group,
        value: selected,
        when,
        when_group: value
            .get("when_group")
            .map(|v| condition(v, "when_group"))
            .transpose()?,
        unless: value
            .get("unless")
            .map(|v| condition(v, "unless"))
            .transpose()?,
        scope: value
            .get("scope")
            .map(|v| path(Some(v), "scope", false))
            .transpose()?,
    })
}
fn step<'a>(value: &'a WireValue, step: &Step) -> Option<&'a WireValue> {
    match step {
        Step::Key(key) => value.as_object()?.get(key),
        Step::Index(index) => value.as_array()?.get(usize::try_from(*index).ok()?),
        Step::Wildcard => None,
    }
}
fn read<'a>(value: &'a WireValue, path: &Path) -> Option<&'a WireValue> {
    path.iter().try_fold(value, step)
}
fn strict_eq(a: &WireValue, b: &WireValue) -> bool {
    match (a, b) {
        (WireValue::Null, WireValue::Null) => true,
        (WireValue::Bool(a), WireValue::Bool(b)) => a == b,
        (WireValue::String(a), WireValue::String(b)) => a == b,
        (WireValue::Number(_), WireValue::Number(_)) => {
            number(a).zip(number(b)).is_some_and(|(a, b)| a == b)
        }
        // Separately decoded payload and compiled JSON document cannot share
        // an object/array identity. JS strict equality is not deep equality.
        _ => false,
    }
}
fn matches(rule: &Condition, value: &WireValue) -> bool {
    let selected = read(value, &rule.path);
    match &rule.predicate {
        Predicate::Exists => selected.is_some_and(|v| !v.is_null()),
        Predicate::Equals(expected) => selected.is_some_and(|v| strict_eq(v, expected)),
    }
}
struct Group<'a> {
    value: &'a WireValue,
    index: Option<usize>,
}
fn groups<'a>(input: &'a WireValue, path: &Path) -> Result<Vec<Group<'a>>, WireHhError> {
    let mut result = vec![Group {
        value: input,
        index: None,
    }];
    for part in path {
        let mut next = Vec::new();
        for group in result {
            if matches!(part, Step::Wildcard) {
                let items = group.value.as_array().ok_or_else(|| {
                    failure(
                        "parse_delta",
                        "protocol_error",
                        "Expected array at wildcard",
                        data([("step", text("*"))]),
                    )
                })?;
                next.extend(items.iter().enumerate().map(|(i, value)| Group {
                    value,
                    index: group.index.or(Some(i)),
                }));
            } else if let Some(value) = step(group.value, part).filter(|v| !v.is_null()) {
                next.push(Group {
                    value,
                    index: group.index,
                });
            }
        }
        result = next;
    }
    Ok(result)
}

impl TokenDeltaParser {
    pub fn compile(document: &WireValue) -> Result<Self, WireHhError> {
        let candidates = document
            .get("profiles")
            .and_then(WireValue::as_array)
            .filter(|_| document.get("version").and_then(number) == Some(1.0))
            .ok_or_else(|| compile_error("Expected token DSL version 1", WireObject::new()))?;
        let mut profiles = HashMap::new();
        for candidate in candidates {
            let valid = nonempty(candidate.get("vendor"))
                .zip(nonempty(candidate.get("endpoint")))
                .zip(
                    candidate
                        .get("selectors")
                        .and_then(WireValue::as_array)
                        .filter(|s| !s.is_empty()),
                );
            let Some(((vendor, endpoint), selectors)) = valid else {
                return Err(compile_error(
                    "Invalid vendor/endpoint profile",
                    WireObject::new(),
                ));
            };
            let key = (vendor.clone(), endpoint.clone());
            if profiles.contains_key(&key) {
                return Err(compile_error(
                    "Duplicate vendor/endpoint profile",
                    data([
                        ("vendor", WireValue::String(vendor.clone())),
                        ("endpoint", WireValue::String(endpoint.clone())),
                    ]),
                ));
            }
            profiles.insert(
                key,
                selectors.iter().map(selector).collect::<Result<_, _>>()?,
            );
        }
        if profiles.is_empty() {
            return Err(compile_error("No profiles configured", WireObject::new()));
        }
        Ok(Self { profiles })
    }

    pub fn deployed() -> Result<Self, WireHhError> {
        let doc = WireValue::parse_js(TOKEN_DOCUMENT).map_err(|err| {
            let mut e: WireHhError = HhError::new(
                "parse_token",
                "compile_rules",
                "validation_error",
                "Invalid packaged token DSL JSON",
            )
            .into();
            e.causes
                .push(HhError::from_std_error("parse_token", "decode_document", &err).into());
            e
        })?;
        Self::compile(&doc)
    }

    pub fn parse(
        &self,
        vendor: impl Into<WireText>,
        endpoint: impl Into<WireText>,
        payload: &WireValue,
    ) -> Result<Vec<TokenDelta>, WireHhError> {
        let key = (vendor.into(), endpoint.into());
        let details = || {
            data([
                ("vendor", WireValue::String(key.0.clone())),
                ("endpoint", WireValue::String(key.1.clone())),
            ])
        };
        let profile = self.profiles.get(&key).ok_or_else(|| {
            failure(
                "parse_delta",
                "validation_error",
                "Unregistered vendor/endpoint",
                details(),
            )
        })?;
        if payload.as_object().is_none() {
            return Err(failure(
                "parse_delta",
                "protocol_error",
                "Expected decoded SSE JSON object",
                details(),
            ));
        }
        let mut fragments = Vec::new();
        for rule in profile {
            if !rule.when.iter().all(|c| matches(c, payload)) {
                continue;
            }
            for group in groups(payload, &rule.group)? {
                if rule
                    .when_group
                    .as_ref()
                    .is_some_and(|c| !matches(c, group.value))
                    || rule
                        .unless
                        .as_ref()
                        .is_some_and(|c| matches(c, group.value))
                {
                    continue;
                }
                let Some(value) = read(group.value, &rule.value).filter(|v| !v.is_null()) else {
                    continue;
                };
                let Some(value) = value.as_text() else {
                    let mut fields = details();
                    fields.insert(
                        "channel".into(),
                        text(match rule.channel {
                            TokenChannel::Content => "content",
                            TokenChannel::Reasoning => "reasoning",
                        }),
                    );
                    return Err(failure(
                        "parse_delta",
                        "protocol_error",
                        "Matched text delta must be a string",
                        fields,
                    ));
                };
                if value.as_str() == Some("") {
                    continue;
                }
                let from_payload = rule
                    .scope
                    .as_ref()
                    .and_then(|p| read(payload, p))
                    .filter(|v| !v.is_null());
                let scope = match from_payload {
                    None => group.index.unwrap_or(0).to_string().into(),
                    Some(v) => {
                        if let Some(s) = v.as_text() {
                            s.clone()
                        } else {
                            safe_integer(v)
                                .ok_or_else(|| {
                                    failure(
                                        "parse_delta",
                                        "protocol_error",
                                        "Delta scope must be an integer or string",
                                        details(),
                                    )
                                })?
                                .to_string()
                                .into()
                        }
                    }
                };
                fragments.push(TokenDelta {
                    channel: rule.channel,
                    text: value.clone(),
                    scope,
                });
            }
        }
        Ok(fragments)
    }
}
