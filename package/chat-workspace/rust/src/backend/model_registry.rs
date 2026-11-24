//! Ordered, Chat-owned extension namespaces and volatile model definitions.
//! The Host authorizes commands and the catalog owner serializes mutations.
use crate::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireText, WireValue},
};
use indexmap::IndexMap;
use std::collections::HashSet;

fn failure(operation: &str, message: &str) -> WireHhError {
    HhError::new("desktop", operation, "protocol_error", message).into()
}

fn valid_extension(id: &str) -> bool {
    let mut bytes = id.bytes();
    id.len() <= 80
        && bytes.next().is_some_and(|b| b.is_ascii_lowercase())
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn prefixes(value: &WireValue) -> Option<Vec<String>> {
    let values = value.as_array()?;
    if !(1..=16).contains(&values.len()) {
        return None;
    }
    values
        .iter()
        .map(|value| {
            let prefix = value.as_str()?;
            let body = prefix.strip_suffix('/')?;
            (!body.is_empty()
                && body
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'))
            .then(|| prefix.to_owned())
        })
        .collect()
}

fn overlap(a: &[String], b: &[String]) -> bool {
    a.iter()
        .any(|a| b.iter().any(|b| a.starts_with(b) || b.starts_with(a)))
}

fn nonblank(text: &WireText) -> bool {
    text.utf16().iter().any(|unit| {
        !matches!(*unit,
        0x0009..=0x000d | 0x0020 | 0x00a0 | 0x1680 | 0x2000..=0x200a |
        0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff)
    })
}

fn valid_model_id(id: &str) -> bool {
    let mut bytes = id.bytes();
    id.len() <= 128
        && bytes.next().is_some_and(|b| b.is_ascii_alphanumeric())
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'-'))
}

fn valid_protocol(id: &str) -> bool {
    let mut bytes = id.bytes();
    bytes.next().is_some_and(|b| b.is_ascii_lowercase())
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

fn positive(model: &WireValue, name: &str) -> Option<u64> {
    model.get(name)?.as_number()?.safe_u64().filter(|n| *n > 0)
}

fn valid_definition(model: &WireValue, extension_id: &str) -> bool {
    let Some(id) = model.get("model_id").and_then(WireValue::as_str) else {
        return false;
    };
    let Some(credential) = model.get("credential_id").and_then(WireValue::as_str) else {
        return false;
    };
    let Some(protocol) = model.get("protocol_id").and_then(WireValue::as_str) else {
        return false;
    };
    let Some(efforts) = model.get("reasoning_efforts").and_then(WireValue::as_array) else {
        return false;
    };
    valid_model_id(id)
        && model
            .get("name")
            .and_then(WireValue::as_text)
            .is_some_and(nonblank)
        && credential
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'/' | b'-'))
        && credential.starts_with(&format!("{extension_id}/"))
        && model
            .get("active_endpoint")
            .and_then(WireValue::as_text)
            .is_some()
        && model.get("provider_id").and_then(WireValue::as_str) == Some(extension_id)
        && valid_protocol(protocol)
        && model.get("transport_id").and_then(WireValue::as_str) == Some("http_sse")
        && positive(model, "context_limit")
            .zip(positive(model, "compact_threshold"))
            .is_some_and(|(limit, threshold)| threshold < limit)
        && model
            .get("include_thinking_in_history")
            .and_then(WireValue::as_bool)
            .is_some()
        && model
            .get("transcript")
            .is_none_or(|v| v.as_bool().is_some())
        && efforts.iter().all(|v| {
            v.as_str()
                .is_some_and(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_lowercase()))
        })
        && model
            .get("reasoning_effort")
            .is_none_or(|v| efforts.contains(v))
        && model.get("multimodal").is_none_or(|v| {
            v.as_array().is_some_and(|modes| {
                modes
                    .iter()
                    .all(|mode| matches!(mode.as_str(), Some("image" | "audio" | "video")))
            })
        })
}

fn valid_endpoint(text: &WireText) -> bool {
    // The source URL constructor accepts USVString (unpaired UTF16 units
    // become replacement characters). Keep the actual input in the DTO.
    let value = String::from_utf16_lossy(&text.utf16());
    url::Url::parse(&value).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https")
            && url.username().is_empty()
            && url.password().is_none_or(str::is_empty)
    })
}

/// Owns both ordered maps. An exclusive borrow covers each complete staging
/// and commit operation; callers need no separately synchronized claim map.
#[derive(Default)]
pub struct OwnedModelRegistry {
    claims: IndexMap<String, Vec<String>>,
    owners: IndexMap<String, IndexMap<String, WireValue>>,
}

impl OwnedModelRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    fn claimed_by(&self, model_id: &str) -> Option<&str> {
        self.claims
            .iter()
            .find(|(_, prefixes)| prefixes.iter().any(|p| model_id.starts_with(p)))
            .map(|(id, _)| id.as_str())
    }

    /// Reserve a full snapshot. Same-owner duplicate prefixes are accepted
    /// here, matching the source; conflicts between owners never mutate state.
    pub fn reserve(&mut self, declarations: &WireValue) -> Result<(), WireHhError> {
        let invalid = || failure("models_reserve", "Invalid model namespace declaration");
        let declarations = declarations.as_array().ok_or_else(invalid)?;
        let mut next = IndexMap::<String, Vec<String>>::new();
        for declaration in declarations {
            let id = declaration
                .get("extensionId")
                .and_then(WireValue::as_str)
                .filter(|id| valid_extension(id) && !next.contains_key(*id))
                .ok_or_else(invalid)?;
            let declared = declaration
                .get("prefixes")
                .and_then(prefixes)
                .ok_or_else(invalid)?;
            next.insert(id.to_owned(), declared);
        }
        for (index, a) in next.values().enumerate() {
            if next.values().skip(index + 1).any(|b| overlap(a, b)) {
                return Err(failure(
                    "models_reserve",
                    "Conflicting model namespace ownership",
                ));
            }
        }
        self.claims = next;
        self.owners.clear();
        Ok(())
    }

    /// Commit claim and definitions together only after all definition and
    /// protocol validation succeeds. The synchronous validator owns protocol
    /// authority; its exact structured errors pass through.
    pub fn register(
        &mut self,
        extension_id: &str,
        definitions: &WireValue,
        namespace_prefixes: Option<&WireValue>,
        mut validate_protocol: impl FnMut(&str) -> Result<String, WireHhError>,
    ) -> Result<WireValue, WireHhError> {
        let fail = |message| failure("models_register", message);
        let existing = self.claims.get(extension_id);
        let new_claim = match (existing, namespace_prefixes) {
            (None, Some(value)) => {
                let new = prefixes(value)
                    .filter(|p| {
                        valid_extension(extension_id)
                            && p.iter().collect::<HashSet<_>>().len() == p.len()
                            && !self.claims.values().any(|other| overlap(other, p))
                    })
                    .ok_or_else(|| fail("Conflicting or invalid model namespace ownership"))?;
                Some(new)
            }
            (Some(existing), Some(value)) => {
                let valid = prefixes(value).is_some_and(|p| {
                    p.len() == existing.len() && existing.iter().all(|old| p.contains(old))
                });
                if !valid {
                    return Err(fail(
                        "Extension cannot change an authorized model namespace",
                    ));
                }
                None
            }
            _ => None,
        };
        let allowed = existing
            .or(new_claim.as_ref())
            .ok_or_else(|| fail("Extension has no authorized model namespace"))?;
        let definitions = definitions
            .as_array()
            .filter(|models| (1..=32).contains(&models.len()))
            .ok_or_else(|| fail("Extension has no authorized model namespace"))?;

        let mut staged = IndexMap::<String, WireValue>::new();
        let mut provider_transports = IndexMap::<String, String>::new();
        for model in definitions {
            let invalid = || fail("Invalid owned model definition");
            let id = model
                .get("model_id")
                .and_then(WireValue::as_str)
                .ok_or_else(invalid)?;
            if !allowed.iter().any(|prefix| id.starts_with(prefix))
                || staged.contains_key(id)
                || !valid_definition(model, extension_id)
            {
                return Err(invalid());
            }
            let endpoint = model
                .get("active_endpoint")
                .and_then(WireValue::as_text)
                .ok_or_else(invalid)?;
            if !valid_endpoint(endpoint) {
                return Err(fail("Invalid owned model endpoint"));
            }
            let protocol = model
                .get("protocol_id")
                .and_then(WireValue::as_str)
                .ok_or_else(invalid)?;
            validate_protocol(protocol)?;
            let transport = model
                .get("transport_id")
                .and_then(WireValue::as_str)
                .ok_or_else(invalid)?;
            if provider_transports
                .get(extension_id)
                .is_some_and(|prior| prior != transport)
            {
                return Err(fail("Conflicting extension provider transport"));
            }
            provider_transports.insert(extension_id.to_owned(), transport.to_owned());
            staged.insert(id.to_owned(), model.clone());
        }
        let count = staged.len();
        if let Some(claim) = new_claim {
            self.claims.insert(extension_id.to_owned(), claim);
        }
        self.owners.insert(extension_id.to_owned(), staged);
        Ok(serde_json::json!({"extensionId":extension_id,"models":count}).into())
    }

    /// Remove the definitions, retaining the namespace claim and ordering.
    pub fn unregister(&mut self, extension_id: &str) -> bool {
        self.owners.shift_remove(extension_id).is_some()
    }
    pub fn owns(&self, model_id: &str) -> bool {
        self.claimed_by(model_id).is_some()
    }
    pub fn get(&self, model_id: &str) -> Option<WireValue> {
        self.owners
            .get(self.claimed_by(model_id)?)?
            .get(model_id)
            .cloned()
    }
    pub fn entries(&self) -> Vec<(String, WireValue)> {
        self.owners
            .iter()
            .flat_map(|(id, definitions)| {
                definitions
                    .values()
                    .map(move |model| (id.clone(), model.clone()))
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn wire(text: &str) -> WireValue {
        WireValue::parse_js(text).unwrap()
    }
    fn model(extension: &str, id: &str) -> WireValue {
        json!({"model_id":id, "name":"Model", "credential_id":format!("{extension}/key"),
            "provider_id":extension, "active_endpoint":"https://example.invalid/api",
            "protocol_id":"openai", "transport_id":"http_sse", "context_limit":100,
            "compact_threshold":80, "include_thinking_in_history":true,
            "reasoning_efforts":["low","high"],"reasoning_effort":"high",
            "multimodal":["image"],"extra":{"nested":[1]}})
        .into()
    }
    fn validate(_: &str) -> Result<String, WireHhError> {
        Ok("vendor".into())
    }
    fn list(values: Vec<WireValue>) -> WireValue {
        WireValue::Array(values)
    }
    fn put(model: &mut WireValue, name: &str, value: WireValue) {
        let WireValue::Object(object) = model else {
            panic!("fixture not object")
        };
        object.insert(name.into(), value);
    }

    #[test]
    fn atomic_claim_and_replacement_with_validator_error() {
        let mut registry = OwnedModelRegistry::new();
        let claim = wire(r#"["alpha/"]"#);
        let first = model("alpha", "alpha/a");
        let second = model("alpha", "alpha/b");
        let original = failure("protocol", "unavailable");
        let mut calls = 0;
        let error = registry
            .register(
                "alpha",
                &list(vec![first.clone(), second.clone()]),
                Some(&claim),
                |_| {
                    calls += 1;
                    if calls == 2 {
                        Err(original.clone())
                    } else {
                        Ok("vendor".into())
                    }
                },
            )
            .unwrap_err();
        assert_eq!(error, original);
        assert!(!registry.owns("alpha/a"));
        assert!(registry.entries().is_empty());
        registry
            .register("alpha", &list(vec![first.clone()]), Some(&claim), validate)
            .unwrap();
        let mut invalid = second;
        put(&mut invalid, "compact_threshold", json!(100).into());
        assert!(
            registry
                .register(
                    "alpha",
                    &list(vec![model("alpha", "alpha/new"), invalid]),
                    None,
                    validate
                )
                .is_err()
        );
        assert_eq!(registry.get("alpha/a"), Some(first));
        assert!(registry.get("alpha/new").is_none());
    }

    #[test]
    fn reserve_reset_conflict_order_and_retained_claim() {
        let mut registry = OwnedModelRegistry::new();
        registry.reserve(&wire(r#"[{"extensionId":"a","prefixes":["a/","a/"]},{"extensionId":"b","prefixes":["b/"]}]"#)).unwrap();
        registry
            .register(
                "b",
                &list(vec![model("b", "b/2"), model("b", "b/1")]),
                None,
                validate,
            )
            .unwrap();
        registry
            .register("a", &list(vec![model("a", "a/1")]), None, validate)
            .unwrap();
        let ids = |registry: &OwnedModelRegistry| {
            registry
                .entries()
                .iter()
                .map(|(_, m)| m.get("model_id").unwrap().as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        };
        assert_eq!(ids(&registry), ["b/2", "b/1", "a/1"]);
        assert!(registry.reserve(&wire(r#"[{"extensionId":"a","prefixes":["x/"]},{"extensionId":"b","prefixes":["x/"]}]"#)).is_err());
        assert_eq!(ids(&registry), ["b/2", "b/1", "a/1"]);
        assert!(registry.unregister("b"));
        assert!(!registry.unregister("b"));
        assert!(registry.owns("b/unknown"));
        assert!(registry.get("b/1").is_none());
        registry.reserve(&wire("[]")).unwrap();
        assert!(registry.entries().is_empty());
        assert!(!registry.owns("b/1"));
    }

    #[test]
    fn rejects_invalid_definitions_and_detaches_reads() {
        let mut registry = OwnedModelRegistry::new();
        let claim = wire(r#"["a/"]"#);
        let base = model("a", "a/one");
        for (field, value) in [
            ("name", json!("\u{feff} ")),
            ("credential_id", json!("b/key")),
            (
                "active_endpoint",
                json!("https://user:secret@example.invalid/"),
            ),
            ("provider_id", json!("other")),
            ("protocol_id", json!("Bad")),
            ("transport_id", json!("ws")),
            ("context_limit", json!(9007199254740992u64)),
            ("compact_threshold", json!(100)),
            ("include_thinking_in_history", json!(0)),
            ("transcript", json!(null)),
            ("reasoning_efforts", json!(["HIGH"])),
            ("reasoning_effort", json!(null)),
            ("multimodal", json!(["text"])),
        ] {
            let mut invalid = base.clone();
            put(&mut invalid, field, value.into());
            assert!(
                registry
                    .register("a", &list(vec![invalid]), Some(&claim), validate)
                    .is_err(),
                "{field}"
            );
            assert!(!registry.owns("a/one"));
        }
        registry
            .register("a", &list(vec![base.clone()]), Some(&claim), validate)
            .unwrap();
        let mut detached = registry.get("a/one").unwrap();
        put(&mut detached, "reasoning_efforts", wire("[]"));
        let mut entries = registry.entries();
        put(&mut entries[0].1, "multimodal", wire("[]"));
        assert_eq!(registry.get("a/one"), Some(base));
        assert!(
            registry
                .register("a", &list(vec![]), Some(&wire(r#"["changed/"]"#)), validate)
                .is_err()
        );
    }
}
