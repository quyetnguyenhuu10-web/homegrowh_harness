use hh_chat_backend::dependencies::error_contract::{
    ErrorContext, HhError, MAX_DIAGNOSTIC_DEPTH, MAX_DIAGNOSTIC_NODES, MAX_DIAGNOSTIC_SCALAR_BYTES,
};
use serde_json::{Value, json};
use std::{
    error::Error,
    fmt, fs,
    time::{SystemTime, UNIX_EPOCH},
};

fn context() -> ErrorContext<'static> {
    ErrorContext::new("chat_test", "capture")
}

fn original() -> Value {
    json!({
        "source": "", "operation": "native", "type": "failure", "message": "",
        "data": [null, {"value_type":"bigint", "value":"9007199254740993"},
                 {"$ref":"$", "nested":[{"value_type":"Map","entries":[["key",42]]}]}],
        "causes": [
            {"source":"os","operation":"open","type":"system_error","message":"denied",
             "data":[{"code":5}],"causes":[]},
            {"source":"native","operation":"close","type":"cleanup","message":"close failed",
             "data":[],"causes":[]}
        ]
    })
}

#[test]
fn borrowed_validation_matches_legacy_wire_parser_and_preserves_arbitrary_data() {
    let mut valid = original();
    valid["data"]
        .as_array_mut()
        .unwrap()
        .push(serde_json::from_str("184467440737095516160000000000000000001").unwrap());
    let before = valid.clone();
    assert!(HhError::is_wire(&valid));
    assert!(HhError::validate_wire_bounded(&valid, context()).unwrap());
    let forwarded =
        HhError::normalize_json(&valid, context().with_data(&[json!({"ignored":true})])).unwrap();
    assert_eq!(serde_json::to_value(forwarded).unwrap(), before);
    assert_eq!(valid, before);

    let mut invalid = vec![Value::Null, json!([]), json!({})];
    for field in ["source", "operation", "type", "message", "data", "causes"] {
        let mut missing = valid.clone();
        missing.as_object_mut().unwrap().remove(field);
        invalid.push(missing);
        let mut wrong = valid.clone();
        wrong[field] = json!(false);
        invalid.push(wrong);
    }
    let mut extra = valid.clone();
    extra["extra"] = json!(null);
    invalid.push(extra);
    let mut nested = valid.clone();
    nested["causes"][1]["extra"] = json!(1);
    invalid.push(nested);
    let mut nested = valid.clone();
    nested["causes"][0] = json!(null);
    invalid.push(nested);
    for candidate in invalid {
        assert!(!HhError::is_wire(&candidate), "{candidate}");
        assert!(!HhError::validate_wire_bounded(&candidate, context()).unwrap());
        assert!(HhError::from_wire(candidate).is_err());
    }
}

#[test]
fn json_primitives_and_arrays_preserve_original_values_and_context_order() {
    let data = [json!({"request":"id"}), json!(null)];
    for (value, message) in [
        (json!("failure"), "failure"),
        (json!(null), "Thrown value"),
        (json!(true), "Thrown value"),
        (json!(17), "Thrown value"),
        (
            json!([{"value_type":"undefined"},{"$ref":"$"}]),
            "Thrown value",
        ),
    ] {
        let actual = HhError::normalize_json(&value, context().with_data(&data)).unwrap();
        assert_eq!(actual.source, "chat_test");
        assert_eq!(actual.operation, "capture");
        assert_eq!(actual.kind, "exception");
        assert_eq!(actual.message, message);
        assert_eq!(actual.data, [vec![value], data.to_vec()].concat());
        assert!(actual.causes.is_empty());
    }
}

#[test]
fn json_record_normalization_preserves_facts_and_ordered_causal_context() {
    let native = original();
    let input = json!({
        "name": "SyntaxError", "message": "operation failed", "errno": 5,
        "syscall": "open", "path": "some/path", "code": "EACCES",
        "errors": [17, 18], "__proto__": {"opaque": true},
        "cause": {"message":"inner","cause":native,"other":[true]}
    });
    let data = [json!({"request":"send-1"})];
    let error = HhError::normalize_json(&input, context().with_data(&data)).unwrap();
    assert_eq!(error.kind, "system_error");
    assert_eq!(error.message, "operation failed");
    let mut details = input.clone();
    details.as_object_mut().unwrap().remove("cause");
    assert_eq!(error.data, vec![details, data[0].clone()]);
    assert_eq!(error.causes.len(), 1);
    let inner = &error.causes[0];
    assert_eq!(inner.kind, "exception");
    assert_eq!(inner.message, "inner");
    assert_eq!(
        inner.data,
        vec![json!({"message":"inner","other":[true]}), data[0].clone()]
    );
    assert_eq!(serde_json::to_value(&inner.causes[0]).unwrap(), native);
    for name in ["SyntaxError", "AggregateError"] {
        let value = json!({"name":name,"errors":[1,2],"message":"plain JSON"});
        let normalized = HhError::normalize_json(&value, context()).unwrap();
        assert_eq!(normalized.kind, "exception");
        assert_eq!(normalized.data, vec![value]);
        assert!(normalized.causes.is_empty());
    }
    let invalid = json!({"source":"partial","message":"raw", "causes":[false], "cause":null});
    let result = HhError::normalize_json(&invalid, context()).unwrap();
    assert_eq!(result.kind, "exception");
    assert_eq!(
        result.data[0],
        json!({"source":"partial","message":"raw","causes":[false]})
    );
    assert_eq!(result.causes[0].data, vec![Value::Null]);
}

#[test]
fn actual_os_failure_and_parse_failure_keep_native_diagnostics() {
    let path = std::env::temp_dir().join(format!(
        "hh-chat-error-contract-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir(&path).unwrap();
    let missing = path.join("missing");
    let os = fs::File::open(&missing).unwrap_err();
    fs::remove_dir(&path).unwrap();
    let context_data = [json!({"api":"std::fs::File::open","path":missing})];
    let native = HhError::from_std_error_with_context(
        &os,
        ErrorContext::new("repository", "read").with_data(&context_data),
    )
    .unwrap();
    assert_eq!(native.kind, "system_error");
    assert_eq!(native.message, os.to_string());
    assert!(os.raw_os_error().is_some());
    assert_eq!(native.data[0]["code"], json!(os.raw_os_error()));
    assert_eq!(native.data[0]["kind"], json!(format!("{:?}", os.kind())));
    assert_eq!(native.data[0]["category"], "system");
    assert_eq!(native.data[1], context_data[0]);
    assert!(native.causes.is_empty());

    for (parse, category) in [
        (
            serde_json::from_str::<Value>("{\n  \"x\":").unwrap_err(),
            "eof",
        ),
        (
            serde_json::from_str::<Value>("{\"x\":!}").unwrap_err(),
            "syntax",
        ),
        (serde_json::from_str::<u32>("\"abc\"").unwrap_err(), "data"),
    ] {
        let facts = [json!({"path":"model_active.json"})];
        let captured = HhError::from_std_error_with_context(
            &parse,
            ErrorContext::new("desktop", "parse_model_active").with_data(&facts),
        )
        .unwrap();
        assert_eq!(captured.kind, "protocol_error");
        assert_eq!(captured.message, parse.to_string());
        assert_eq!(
            captured.data[0],
            json!({"api":"serde_json","category":category,
            "line":parse.line(),"column":parse.column()})
        );
        assert_eq!(captured.data[1], facts[0]);
    }
    // The old P01A API has not inherited the new parse classification.
    let parse = serde_json::from_str::<Value>("!").unwrap_err();
    assert_eq!(
        HhError::from_std_error("chat", "parse", &parse).kind,
        "exception"
    );
}

#[derive(Debug)]
struct Wrapped {
    text: &'static str,
    cause: Box<dyn Error>,
}
impl fmt::Display for Wrapped {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.text)
    }
}
impl Error for Wrapped {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        Some(self.cause.as_ref())
    }
}

#[test]
fn native_chain_and_explicit_aggregation_preserve_existing_error_and_cleanup() {
    let original = HhError::from_wire(original()).unwrap();
    let data = [json!({"request":42})];
    let context = context().with_data(&data);
    assert_eq!(
        HhError::from_std_error_with_context(&original, context).unwrap(),
        original
    );
    let wrapped = Wrapped {
        text: "outer failure",
        cause: Box::new(Wrapped {
            text: "middle failure",
            cause: Box::new(original.clone()),
        }),
    };
    let actual = HhError::from_std_error_with_context(&wrapped, context).unwrap();
    assert_eq!(actual.message, "outer failure");
    assert_eq!(actual.data, data);
    assert_eq!(actual.causes[0].message, "middle failure");
    assert_eq!(actual.causes[0].data, data);
    assert_eq!(actual.causes[0].causes, vec![original.clone()]);

    let primary = HhError::new("repo", "write", "system_error", "write failed");
    let cleanup = HhError::new("repo", "rollback", "system_error", "cleanup failed");
    let aggregate = HhError::aggregate(
        "repo",
        "commit",
        "multiple",
        data.to_vec(),
        vec![primary.clone(), cleanup.clone()],
    );
    assert_eq!(aggregate.kind, "aggregate_error");
    assert_eq!(aggregate.causes, vec![primary.clone(), cleanup.clone()]);
    let wrapped = HhError::with_causes(
        "repo",
        "commit",
        "dependency_error",
        "commit failed",
        data.to_vec(),
        vec![primary, cleanup],
    );
    assert_eq!(wrapped.causes, aggregate.causes);
    assert_eq!(wrapped.data, aggregate.data);
    assert!(HhError::is_wire(&serde_json::to_value(wrapped).unwrap()));
}

#[derive(Debug)]
struct Cycle(u8);
impl fmt::Display for Cycle {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "cycle {}", self.0)
    }
}
impl Error for Cycle {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        Some(self)
    }
}

#[test]
fn real_native_cyclic_source_and_excessive_chain_are_finite() {
    let cyclic = Cycle(1);
    let error = HhError::from_std_error_with_context(&cyclic, context()).unwrap();
    assert_eq!(error.message, "cycle 1");
    assert!(error.causes.is_empty());
    assert_eq!(error.data, vec![json!({"field":"source","$ref":"$"})]);

    let mut chain: Box<dyn Error> = Box::new(Cycle(2));
    for _ in 0..MAX_DIAGNOSTIC_DEPTH {
        chain = Box::new(Wrapped {
            text: "layer",
            cause: chain,
        });
    }
    let error = HhError::from_std_error_with_context(chain.as_ref(), context()).unwrap_err();
    assert_limit(&error, "output", "max_depth", MAX_DIAGNOSTIC_DEPTH);
}

fn assert_limit(error: &HhError, stage: &str, name: &str, maximum: usize) {
    assert_eq!(error.kind, "validation_error");
    assert_eq!(error.message, "Error diagnostic limit exceeded");
    assert_eq!(error.data.len(), 1);
    assert_eq!(error.data[0]["stage"], stage);
    assert_eq!(error.data[0]["limit"], name);
    assert_eq!(error.data[0]["maximum"], maximum);
    assert!(error.data[0]["observed"].as_u64().unwrap() > maximum as u64);
    assert!(error.causes.is_empty());
}

#[test]
fn borrowed_limits_distinguish_malformed_input_and_retain_opaque_diagnostics() {
    let mut nested = Value::Null;
    for _ in 0..=MAX_DIAGNOSTIC_DEPTH {
        nested = Value::Array(vec![nested]);
    }
    let mut input = original();
    input["data"] = Value::Array(vec![nested]);
    // Structural HHError validation is not a data interpretation policy.
    assert!(HhError::is_wire(&input));
    assert_limit(
        &HhError::validate_wire_bounded(&input, context()).unwrap_err(),
        "input",
        "max_depth",
        MAX_DIAGNOSTIC_DEPTH,
    );
    assert_limit(
        &HhError::normalize_json(&input, context()).unwrap_err(),
        "input",
        "max_depth",
        MAX_DIAGNOSTIC_DEPTH,
    );
    assert!(HhError::is_wire(&input));
    let wide = Value::Array(vec![Value::Null; MAX_DIAGNOSTIC_NODES]);
    assert_limit(
        &HhError::normalize_json(&wide, context()).unwrap_err(),
        "input",
        "max_nodes",
        MAX_DIAGNOSTIC_NODES,
    );
    assert_eq!(wide.as_array().unwrap().len(), MAX_DIAGNOSTIC_NODES);
    let scalar = Value::String("x".repeat(MAX_DIAGNOSTIC_SCALAR_BYTES + 1));
    assert_limit(
        &HhError::normalize_json(&scalar, context()).unwrap_err(),
        "input",
        "max_scalar_bytes",
        MAX_DIAGNOSTIC_SCALAR_BYTES,
    );
}

#[test]
fn output_limits_account_for_context_amplification_and_wire_depth() {
    let mut nested = json!("leaf");
    for _ in 0..(MAX_DIAGNOSTIC_DEPTH / 2) {
        nested = json!({"cause":nested});
    }
    assert!(!HhError::validate_wire_bounded(&nested, context()).unwrap());
    assert_limit(
        &HhError::normalize_json(&nested, context()).unwrap_err(),
        "output",
        "max_depth",
        MAX_DIAGNOSTIC_DEPTH,
    );

    let mut shallow = json!("leaf");
    for _ in 0..16 {
        shallow = json!({"cause":shallow});
    }
    let context_data = vec![Value::Null; MAX_DIAGNOSTIC_NODES / 8];
    assert_limit(
        &HhError::normalize_json(&shallow, context().with_data(&context_data)).unwrap_err(),
        "output",
        "max_nodes",
        MAX_DIAGNOSTIC_NODES,
    );
    let context_data = [Value::String("x".repeat(MAX_DIAGNOSTIC_SCALAR_BYTES / 8))];
    assert_limit(
        &HhError::normalize_json(&shallow, context().with_data(&context_data)).unwrap_err(),
        "output",
        "max_scalar_bytes",
        MAX_DIAGNOSTIC_SCALAR_BYTES,
    );
    // Context that is never used must not interfere with a valid error.
    let valid = original();
    let ignored = [Value::Array(vec![Value::Null; MAX_DIAGNOSTIC_NODES])];
    assert_eq!(
        serde_json::to_value(
            HhError::normalize_json(&valid, context().with_data(&ignored)).unwrap()
        )
        .unwrap(),
        valid
    );
}

#[test]
fn independent_concurrent_calls_do_not_mix_context_or_diagnostics() {
    std::thread::scope(|scope| {
        for index in 0..16 {
            scope.spawn(move || {
                let data = [json!({"request":index})];
                let value = json!({"message":"failure","cause":{"message":"inner","index":index}});
                let result = HhError::normalize_json(&value, context().with_data(&data)).unwrap();
                assert_eq!(result.data[1], data[0]);
                assert_eq!(result.causes[0].data[0]["index"], index);
                assert_eq!(result.causes[0].data[1], data[0]);
            });
        }
    });
}
