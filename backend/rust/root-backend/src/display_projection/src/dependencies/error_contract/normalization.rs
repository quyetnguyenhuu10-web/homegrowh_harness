//! Private implementation of the bounded, Chat-local diagnostic operations.
use super::{
    ErrorContext, HhError, MAX_DIAGNOSTIC_DEPTH, MAX_DIAGNOSTIC_NODES, MAX_DIAGNOSTIC_SCALAR_BYTES,
};
use serde_json::{Map, Value, json};
use std::error::Error;

const TEXT_FIELDS: [&str; 4] = ["source", "operation", "type", "message"];

// Structural check uses a stack of iterators, bounded by causal depth rather
// than fan-out. No recursion, copy, data introspection, or mutation.
pub(super) fn is_wire(value: &Value) -> bool {
    let mut stack = vec![std::slice::from_ref(value).iter()];
    while let Some(iter) = stack.last_mut() {
        let Some(value) = iter.next() else {
            stack.pop();
            continue;
        };
        let Some(object) = value.as_object() else {
            return false;
        };
        if object.len() != 6
            || !TEXT_FIELDS
                .iter()
                .all(|key| object.get(*key).is_some_and(Value::is_string))
            || !object.get("data").is_some_and(Value::is_array)
        {
            return false;
        }
        let Some(causes) = object.get("causes").and_then(Value::as_array) else {
            return false;
        };
        if !causes.is_empty() {
            stack.push(causes.iter());
        }
    }
    true
}

#[derive(Debug)]
struct Limit {
    name: &'static str,
    maximum: usize,
    observed: usize,
}

impl Limit {
    fn ensure(name: &'static str, maximum: usize, observed: usize) -> Result<(), Self> {
        if observed > maximum {
            return Err(Self {
                name,
                maximum,
                observed,
            });
        }
        Ok(())
    }

    fn failure(self, context: ErrorContext<'_>, stage: &'static str) -> HhError {
        let mut error = HhError::new(
            context.source,
            context.operation,
            "validation_error",
            "Error diagnostic limit exceeded",
        );
        // Do not clone the rejected input or oversized context into the limit
        // error. Both are borrowed; their owner still has the full originals.
        error.data.push(json!({
            "stage": stage, "limit": self.name,
            "maximum": self.maximum, "observed": self.observed,
        }));
        error
    }
}

#[derive(Default)]
struct Budget {
    nodes: usize,
    scalar_bytes: usize,
}

impl Budget {
    fn charge(&mut self, depth: usize, nodes: usize, scalar_bytes: usize) -> Result<(), Limit> {
        Limit::ensure("max_depth", MAX_DIAGNOSTIC_DEPTH, depth)?;
        let next_nodes = self.nodes.saturating_add(nodes);
        Limit::ensure("max_nodes", MAX_DIAGNOSTIC_NODES, next_nodes)?;
        let next_bytes = self.scalar_bytes.saturating_add(scalar_bytes);
        Limit::ensure("max_scalar_bytes", MAX_DIAGNOSTIC_SCALAR_BYTES, next_bytes)?;
        self.nodes = next_nodes;
        self.scalar_bytes = next_bytes;
        Ok(())
    }

    // Recursive calls are depth-checked before descending. Width is traversed
    // incrementally: no separate queue of all descendants is allocated.
    fn value(&mut self, value: &Value, depth: usize) -> Result<(), Limit> {
        let bytes = match value {
            Value::String(text) => text.len(),
            Value::Number(number) => number.as_str().len(),
            _ => 0,
        };
        self.charge(depth, 1, bytes)?;
        match value {
            Value::Array(items) => {
                for item in items {
                    self.value(item, depth + 1)?;
                }
            }
            Value::Object(object) => {
                for (key, value) in object {
                    self.charge(depth, 0, key.len())?;
                    self.value(value, depth + 1)?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn header(&mut self, error: &HhError, depth: usize) -> Result<(), Limit> {
        self.charge(depth, 1, "sourceoperationtypemessagedatacauses".len())?;
        self.charge(
            depth + 1,
            6,
            error
                .source
                .len()
                .saturating_add(error.operation.len())
                .saturating_add(error.kind.len())
                .saturating_add(error.message.len()),
        )
    }

    fn hh_error(&mut self, error: &HhError, depth: usize) -> Result<(), Limit> {
        self.header(error, depth)?;
        for value in &error.data {
            self.value(value, depth + 2)?;
        }
        for cause in &error.causes {
            self.hh_error(cause, depth + 2)?;
        }
        Ok(())
    }

    fn append_context(
        &mut self,
        error: &mut HhError,
        context: ErrorContext<'_>,
        depth: usize,
    ) -> Result<(), Limit> {
        for value in context.data {
            self.value(value, depth + 2)?;
        }
        // Charge every repeated copy before allocation, including context
        // repeated at each non-HHError causal node.
        error.data.extend_from_slice(context.data);
        Ok(())
    }
}

pub(super) fn validate_wire_bounded(
    value: &Value,
    context: ErrorContext<'_>,
) -> Result<bool, HhError> {
    Budget::default()
        .value(value, 0)
        .map_err(|limit| limit.failure(context, "input"))?;
    Ok(is_wire(value))
}

pub(super) fn normalize_json(value: &Value, context: ErrorContext<'_>) -> Result<HhError, HhError> {
    Budget::default()
        .value(value, 0)
        .map_err(|limit| limit.failure(context, "input"))?;
    normalize_value(value, context, 0, &mut Budget::default())
        .map_err(|limit| limit.failure(context, "output"))
}

fn normalize_value(
    value: &Value,
    context: ErrorContext<'_>,
    depth: usize,
    budget: &mut Budget,
) -> Result<HhError, Limit> {
    if is_wire(value) {
        budget.value(value, depth)?;
        // Structural validation and parsing share the exact six-field shape.
        // Clone only to transfer ownership into the result, never to validate.
        return Ok(HhError::parse_wire(value.clone()).expect("validated HHError wire"));
    }
    let object = value.as_object();
    let message = value
        .as_str()
        .or_else(|| {
            object
                .and_then(|o| o.get("message"))
                .and_then(Value::as_str)
        })
        .unwrap_or("Thrown value");
    // The original neutral normalizer recognizes this actual numeric/string
    // shape on a thrown record. Names alone do not imply SyntaxError or
    // AggregateError; JSON has no JavaScript constructor identity.
    let system = object.is_some_and(|o| {
        o.get("errno").is_some_and(Value::is_number)
            && o.get("syscall").is_some_and(Value::is_string)
    });
    let mut error = HhError::new(
        context.source,
        context.operation,
        if system { "system_error" } else { "exception" },
        message,
    );
    budget.header(&error, depth)?;
    if let Some(object) = object {
        let mut details = Map::new();
        budget.charge(depth + 2, 1, 0)?;
        for (key, item) in object {
            if key == "cause" {
                continue;
            }
            budget.charge(depth + 2, 0, key.len())?;
            budget.value(item, depth + 3)?;
            details.insert(key.clone(), item.clone());
        }
        error.data.push(Value::Object(details));
        if let Some(cause) = object.get("cause") {
            error
                .causes
                .push(normalize_value(cause, context, depth + 2, budget)?);
        }
    } else {
        budget.value(value, depth + 2)?;
        error.data.push(value.clone());
    }
    budget.append_context(&mut error, context, depth)?;
    Ok(error)
}

fn capture(error: &(dyn Error + 'static), context: ErrorContext<'_>) -> HhError {
    if let Some(parse) = error.downcast_ref::<serde_json::Error>() {
        use serde_json::error::Category;
        let (kind, category) = match parse.classify() {
            Category::Io => ("system_error", "io"),
            Category::Syntax => ("protocol_error", "syntax"),
            Category::Data => ("protocol_error", "data"),
            Category::Eof => ("protocol_error", "eof"),
        };
        let mut result = HhError::new(context.source, context.operation, kind, parse.to_string());
        let mut facts = json!({
            "api": "serde_json", "category": category,
            "line": parse.line(), "column": parse.column(),
        });
        if let Some(kind) = parse.io_error_kind() {
            facts["kind"] = json!(format!("{kind:?}"));
        }
        result.data.push(facts);
        result
    } else {
        // Keep the existing OS/standard error capture behavior in one owner.
        HhError::capture(context.source, context.operation, error)
    }
}

pub(super) fn from_std_error_with_context(
    error: &(dyn Error + 'static),
    context: ErrorContext<'_>,
) -> Result<HhError, HhError> {
    capture_chain(error, context, &mut Budget::default(), &mut Vec::new(), 0)
        .map_err(|limit| limit.failure(context, "output"))
}

fn capture_chain<'a>(
    cause: &'a (dyn Error + 'static),
    context: ErrorContext<'_>,
    budget: &mut Budget,
    ancestors: &mut Vec<&'a (dyn Error + 'static)>,
    depth: usize,
) -> Result<HhError, Limit> {
    // Check depth before calling arbitrary Error::source or Display.
    Limit::ensure("max_depth", MAX_DIAGNOSTIC_DEPTH, depth)?;
    if let Some(existing) = cause.downcast_ref::<HhError>() {
        budget.hh_error(existing, depth)?;
        return Ok(existing.clone());
    }
    let mut error = capture(cause, context);
    budget.header(&error, depth)?;
    for value in &error.data {
        budget.value(value, depth + 2)?;
    }
    budget.append_context(&mut error, context, depth)?;
    ancestors.push(cause);
    if let Some(next) = cause.source() {
        if let Some(index) = ancestors
            .iter()
            .position(|previous| std::ptr::eq(*previous, next))
        {
            let marker =
                json!({"field": "source", "$ref": format!("${}", "/source".repeat(index))});
            budget.value(&marker, depth + 2)?;
            error.data.push(marker);
        } else {
            error
                .causes
                .push(capture_chain(next, context, budget, ancestors, depth + 2)?);
        }
    }
    ancestors.pop();
    Ok(error)
}
