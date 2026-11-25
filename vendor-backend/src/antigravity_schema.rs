//! Pure Cloud Code schema adaptation, matching the extension's schema.ts.
use serde_json::{Value, json};

fn walk(v: &mut Value, f: fn(&mut Value)) {
    f(v);
    match v {
        Value::Object(m) => {
            for x in m.values_mut() {
                walk(x, f);
            }
        }
        Value::Array(a) => {
            for x in a {
                walk(x, f);
            }
        }
        _ => {}
    }
}
fn truth(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        _ => true,
    }
}
fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Object(_) => "[object Object]".into(),
        Value::Array(a) => a
            .iter()
            .map(|v| {
                if v.is_null() {
                    String::new()
                } else {
                    js_string(v)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        _ => v.to_string(),
    }
}
fn const_enum(v: &mut Value) {
    if let Some(m) = v.as_object_mut() {
        if !truth(m.get("enum")) {
            if let Some(c) = m.remove("const") {
                m.insert("enum".into(), json!([c]));
            }
        }
    }
}
fn enums(v: &mut Value) {
    if let Some(m) = v.as_object_mut() {
        if let Some(a) = m.get_mut("enum").and_then(Value::as_array_mut) {
            for x in a {
                *x = Value::String(js_string(x));
            }
            if !truth(m.get("type")) {
                m.insert("type".into(), json!("string"));
            }
        }
    }
}
fn all_of(v: &mut Value) {
    let Some(m) = v.as_object_mut() else { return };
    let Some(a) = m.get("allOf").and_then(Value::as_array).cloned() else {
        return;
    };
    m.remove("allOf");
    let mut properties = serde_json::Map::new();
    let mut required = Vec::new();
    let mut has_properties = false;
    let mut has_required = false;
    for x in a {
        if let Some(p) = x.get("properties").and_then(Value::as_object) {
            has_properties = true;
            properties.extend(p.clone());
        }
        if let Some(r) = x.get("required").and_then(Value::as_array) {
            has_required = true;
            for k in r {
                if !required.contains(k) {
                    required.push(k.clone());
                }
            }
        }
    }
    if has_properties {
        let mut prior = m
            .get("properties")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        prior.extend(properties);
        m.insert("properties".into(), Value::Object(prior));
    }
    if has_required {
        let mut prior = m
            .get("required")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        prior.extend(required);
        m.insert("required".into(), json!(prior));
    }
}
fn prefix(v: &mut Value) {
    let Some(m) = v.as_object_mut() else { return };
    let Some(a) = m
        .get("prefixItems")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
    else {
        return;
    };
    let variants: Vec<_> = a
        .iter()
        .filter(|x| truth(Some(x)) && x.get("type").and_then(Value::as_str) != Some("null"))
        .cloned()
        .collect();
    if !truth(m.get("items")) {
        if variants.len() == 1 {
            m.insert("items".into(), variants[0].clone());
        } else if variants.len() > 1 {
            m.insert("items".into(), json!({"anyOf":variants}));
        }
    }
    m.remove("prefixItems");
}
fn unions(v: &mut Value) {
    let Some(m) = v.as_object_mut() else { return };
    for key in ["anyOf", "oneOf"] {
        let Some(a) = m.get(key).and_then(Value::as_array) else {
            continue;
        };
        let score = |x: &Value| {
            if x.get("type").and_then(Value::as_str) == Some("object") || truth(x.get("properties"))
            {
                3
            } else if x.get("type").and_then(Value::as_str) == Some("array")
                || truth(x.get("items"))
            {
                2
            } else if truth(x.get("type")) && x.get("type").and_then(Value::as_str) != Some("null")
            {
                1
            } else {
                0
            }
        };
        let mut best = None;
        let mut rank = -1;
        for x in a {
            if truth(Some(x))
                && x.get("type").and_then(Value::as_str) != Some("null")
                && score(x) > rank
            {
                rank = score(x);
                best = Some(x.clone());
            }
        }
        if let Some(x) = best {
            m.remove(key);
            if let Value::Object(o) = x {
                m.extend(o);
            }
        }
    }
}
fn type_arrays(v: &mut Value) {
    let Some(m) = v.as_object_mut() else { return };
    let Some(a) = m.get("type").and_then(Value::as_array) else {
        return;
    };
    let a: Vec<_> = a
        .iter()
        .filter(|x| x.as_str() != Some("null"))
        .cloned()
        .collect();
    let has = |s: &str| a.iter().any(|x| x.as_str() == Some(s));
    let t = if a.is_empty() {
        json!("string")
    } else if a.len() == 1 {
        a[0].clone()
    } else if truth(m.get("properties")) && has("object") {
        json!("object")
    } else if m.get("items").is_some_and(|x| truth(x.get("type"))) && has("array") {
        json!("array")
    } else {
        ["string", "number", "integer", "boolean"]
            .into_iter()
            .find(|s| has(s))
            .map(|s| json!(s))
            .unwrap_or_else(|| a[0].clone())
    };
    m.insert("type".into(), t);
}
fn object_types(v: &mut Value) {
    if let Some(m) = v.as_object_mut() {
        if truth(m.get("properties")) && !truth(m.get("type")) {
            m.insert("type".into(), json!("object"));
        }
        for (k, x) in m {
            if k == "properties" && x.is_object() {
                for sub in x.as_object_mut().unwrap().values_mut() {
                    object_types(sub);
                }
            } else {
                object_types(x);
            }
        }
    } else if let Some(a) = v.as_array_mut() {
        for x in a {
            object_types(x);
        }
    }
}
fn array_items(v: &mut Value) {
    let Some(m) = v.as_object_mut() else { return };
    if m.get("type").and_then(Value::as_str) != Some("array") {
        return;
    }
    let items = m.entry("items").or_insert(Value::Null);
    if !items.as_object().is_some_and(|m| !m.is_empty()) {
        *items = json!({"type":"string"});
    } else if !truth(items.get("type")) {
        let t = if truth(items.get("properties")) {
            "object"
        } else if truth(items.get("items")) {
            "array"
        } else {
            "string"
        };
        items["type"] = json!(t);
    }
}
fn unsupported(v: &mut Value) {
    const KEYS: &[&str] = &[
        "minLength",
        "maxLength",
        "exclusiveMinimum",
        "exclusiveMaximum",
        "minItems",
        "maxItems",
        "format",
        "multipleOf",
        "uniqueItems",
        "contains",
        "unevaluatedProperties",
        "unevaluatedItems",
        "contentSchema",
        "prefixItems",
        "additionalItems",
        "default",
        "examples",
        "$schema",
        "$defs",
        "definitions",
        "const",
        "$ref",
        "$comment",
        "deprecated",
        "readOnly",
        "writeOnly",
        "additionalProperties",
        "propertyNames",
        "patternProperties",
        "enumDescriptions",
        "anyOf",
        "oneOf",
        "allOf",
        "not",
        "dependencies",
        "dependentSchemas",
        "dependentRequired",
        "title",
        "optional",
        "~optional",
        "if",
        "then",
        "else",
        "contentMediaType",
        "contentEncoding",
        "cornerRadius",
        "fillColor",
        "fontFamily",
        "fontSize",
        "fontWeight",
        "gap",
        "padding",
        "strokeColor",
        "strokeThickness",
        "textColor",
        "errorMessage",
        "errorMessages",
        "x-errorMessage",
        "x-errorMessages",
        "markdownDescription",
        "x-intellij-html-description",
        "x-taplo-info",
        "x-taplo",
        "doNotSuggest",
        "suggestSortText",
        "minProperties",
        "maxProperties",
    ];
    if let Some(m) = v.as_object_mut() {
        m.retain(|k, _| !k.starts_with("x-") && !KEYS.contains(&k.as_str()));
    }
}
fn required(v: &mut Value) {
    let Some(m) = v.as_object_mut() else { return };
    if let (Some(r), Some(p)) = (
        m.get("required").and_then(Value::as_array),
        m.get("properties").and_then(Value::as_object),
    ) {
        let valid: Vec<_> = r
            .iter()
            .filter(|x| p.contains_key(&js_string(x)))
            .cloned()
            .collect();
        if valid.is_empty() {
            m.remove("required");
        } else {
            m.insert("required".into(), json!(valid));
        }
    }
}
fn placeholders(v: &mut Value) {
    if let Some(m) = v.as_object_mut() {
        if m.is_empty() {
            *v = json!({"type":"object","properties":{"reason":{"type":"string","description":"Brief explanation of why you are calling this tool"}},"required":["reason"]});
            return;
        }
        if m.get("type").and_then(Value::as_str) == Some("object")
            && !m
                .get("properties")
                .and_then(Value::as_object)
                .is_some_and(|p| !p.is_empty())
        {
            m.insert("properties".into(),json!({"reason":{"type":"string","description":"Brief explanation of why you are calling this tool"}}));
            m.insert("required".into(), json!(["reason"]));
        }
        for x in m.values_mut() {
            placeholders(x);
        }
    } else if let Some(a) = v.as_array_mut() {
        for x in a {
            placeholders(x);
        }
    }
}
fn constraints(v: &mut Value) {
    if let Some(m) = v.as_object_mut() {
        for x in m.values_mut() {
            constraints(x);
        }
    } else if let Some(a) = v.as_array_mut() {
        for x in a {
            constraints(x);
        }
    }
    let Some(m) = v.as_object_mut() else { return };
    if m.get("type").and_then(Value::as_str) != Some("object") {
        m.remove("properties");
        m.remove("required");
    }
    if m.get("type").and_then(Value::as_str) != Some("array") {
        m.remove("items");
    } else {
        array_items(v);
    }
}
pub fn clean(schema: &Value) -> Value {
    let mut v = schema.clone();
    for pass in [
        const_enum as fn(&mut Value),
        enums,
        all_of,
        prefix,
        unions,
        type_arrays,
    ] {
        walk(&mut v, pass);
    }
    object_types(&mut v);
    for pass in [array_items as fn(&mut Value), unsupported, required] {
        walk(&mut v, pass);
    }
    placeholders(&mut v);
    constraints(&mut v);
    v
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn nested_constraints_and_unions() {
        let s = json!({"type":"object","properties":{"choice":{"const":12},"tuple":{"type":"array","prefixItems":[{"type":"string","format":"uri"}]},"nested":{"allOf":[{"properties":{"first":{"type":"string"}},"required":["first","missing"]},{"properties":{"second":{"oneOf":[{"type":"null"},{"type":"integer"}]}}}]},"empty":{"type":"array","items":{}}},"required":["choice","missing"]});
        let out = clean(&s);
        assert_eq!(out["required"], json!(["choice"]));
        assert_eq!(
            out["properties"]["choice"],
            json!({"type":"string","enum":["12"]})
        );
        assert_eq!(
            out["properties"]["tuple"]["items"],
            json!({"type":"string"})
        );
        assert_eq!(
            out["properties"]["nested"]["properties"]["second"]["type"],
            "integer"
        );
        assert_eq!(out["properties"]["nested"]["required"], json!(["first"]));
        assert_eq!(out["properties"]["empty"]["items"]["type"], "string");
        assert_eq!(s["properties"]["choice"]["const"], 12);
    }
}
