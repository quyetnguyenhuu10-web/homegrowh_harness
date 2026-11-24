use hh_chat_backend::dependencies::{
    json_wire::WireValue,
    retry_parser::{RetryEvent, RetryField, RetryFields, RetryInput, RetryKind, parse_retry_event},
};
use serde_json::json;

fn parse(raw: &str) -> Option<RetryEvent> {
    parse_retry_event(&WireValue::parse_js(raw).unwrap()).unwrap()
}
fn event(kind: &str, id: &str, origin: &str, attempt: &str, maximum: &str) -> WireValue {
    WireValue::parse_js(&format!(
        r#"{{"source":"sessions_v2","type":"{kind}","data":{{"turn_id":{id},"origin_turn_id":{origin},"attempt":{attempt},"maximum":{maximum},"previous_turn_id":0}}}}"#
    )).unwrap()
}

#[test]
fn four_kinds_and_exact_output() {
    for (kind, expected) in [
        ("request_retry_started", RetryKind::Started),
        ("request_retry_finished", RetryKind::Finished),
        ("request_retry_failed", RetryKind::Failed),
        ("request_retry_exhausted", RetryKind::Failed),
    ] {
        let result = parse_retry_event(&event(kind, "8", "7", "1", "2"))
            .unwrap()
            .unwrap();
        assert_eq!(result.kind, expected);
        assert_eq!(result.turn_id, "8");
        assert_eq!(result.origin_turn_id, "7");
        assert_eq!(result.attempt, 1);
        assert_eq!(result.maximum, 2);
        assert_eq!(
            serde_json::to_value(&result).unwrap(),
            json!({
                "kind":match expected {RetryKind::Started=>"started",RetryKind::Finished=>"finished",RetryKind::Failed=>"failed"},
                "turnId":"8","originTurnId":"7","attempt":1,"maximum":2
            })
        );
    }
}

#[test]
fn unrelated_shapes_are_not_errors_or_retry_events() {
    for input in [
        "null",
        "true",
        "1",
        "[]",
        "{}",
        r#"{"source":"other","type":"request_retry_started","data":{}}"#,
        r#"{"source":"sessions_v2","type":"request_retry_started","data":[]}"#,
        r#"{"source":"sessions_v2","type":"request_retry_started","data":null}"#,
        r#"{"source":"sessions_v2","type":"request_retry_waiting","data":{}}"#,
        r#"{"source":"sessions_v2","type":"request_retry_attempt_failed","data":{}}"#,
        r#"{"source":"sessions_v2","type":"tool_snapshot","data":{}}"#,
    ] {
        assert_eq!(parse(input), None, "{input}");
    }
}

#[test]
fn json_numbers_and_invalid_identity_precedence() {
    let result = parse_retry_event(&event(
        "request_retry_started",
        "9007199254740991",
        "1.0",
        "1e0",
        "100",
    ))
    .unwrap()
    .unwrap();
    assert_eq!(result.turn_id, "9007199254740991");
    assert_eq!(result.origin_turn_id, "1");
    assert_eq!(result.maximum, 100);
    for bad in [
        "0",
        "-0",
        "-1",
        "1.5",
        "9007199254740992",
        "9007199254740993",
        "1e400",
        "null",
        "true",
        "[]",
        "{}",
        r#""8""#,
        r#""\ud800""#,
    ] {
        let input = event("request_retry_started", bad, "7", "0", "101");
        let error = parse_retry_event(&input).unwrap_err();
        assert_eq!(
            error.message,
            "Retry native event requires turn_id and origin_turn_id"
        );
        assert_eq!(error.kind, "protocol_error");
        assert_eq!(error.data.len(), 2);
        assert_eq!(error.data[0].get("field").unwrap(), "turn_id");
        assert_eq!(
            error.data[0].get("value").unwrap(),
            input.get("data").unwrap().get("turn_id").unwrap()
        );
        assert!(error.causes.is_empty());
    }
    let error = parse_retry_event(&event("request_retry_started", "8", "0", "1", "2")).unwrap_err();
    assert_eq!(
        error.message,
        "Retry native event requires turn_id and origin_turn_id"
    );
}

#[test]
fn count_bounds_and_numeric_type() {
    for (a, m) in [
        ("0", "1"),
        ("2", "1"),
        ("1", "101"),
        ("-1", "2"),
        ("1.1", "2"),
        ("1", "2.1"),
        ("1", "9007199254740992"),
        (r#""1""#, "2"),
        ("true", "2"),
        ("1", "null"),
        ("1e400", "2"),
    ] {
        let error = parse_retry_event(&event("request_retry_started", "8", "7", a, m)).unwrap_err();
        assert_eq!(
            error.message,
            "Retry native event has invalid attempt/maximum"
        );
        assert_eq!(error.data[0].get("field").unwrap(), "attempt");
        assert_eq!(error.data[1].get("field").unwrap(), "maximum");
    }
    assert_eq!(
        parse_retry_event(&event("request_retry_finished", "8", "7", "100", "100"))
            .unwrap()
            .unwrap()
            .attempt,
        100
    );
}

#[test]
fn native_unsigned_is_explicit_and_not_a_count() {
    let fields = RetryFields {
        turn_id: RetryField::NativeUnsigned(u64::MAX),
        origin_turn_id: RetryField::Number(7.0),
        attempt: RetryField::Number(1.0),
        maximum: RetryField::Number(2.0),
    };
    let input = |data| RetryInput::Native {
        source: Some("sessions_v2"),
        event_type: Some("request_retry_started"),
        data: Some(data),
    };
    let parsed = parse_retry_event(input(fields)).unwrap().unwrap();
    assert_eq!(parsed.turn_id, u64::MAX.to_string());
    let err = parse_retry_event(input(RetryFields {
        attempt: RetryField::NativeUnsigned(1),
        ..fields
    }))
    .unwrap_err();
    assert_eq!(
        err.message,
        "Retry native event has invalid attempt/maximum"
    );
    assert_eq!(err.data[0].get("category").unwrap(), "native_unsigned");
    let err = parse_retry_event(input(RetryFields {
        turn_id: RetryField::NativeUnsigned(0),
        ..fields
    }))
    .unwrap_err();
    assert_eq!(
        err.message,
        "Retry native event requires turn_id and origin_turn_id"
    );
    let err = parse_retry_event(input(RetryFields {
        turn_id: RetryField::Number(f64::NAN),
        ..fields
    }))
    .unwrap_err();
    assert_eq!(
        err.message,
        "Retry native event requires turn_id and origin_turn_id"
    );
    assert_eq!(
        err.data[0]
            .get("value")
            .unwrap()
            .get("binary64_bits")
            .unwrap()
            .as_str()
            .unwrap(),
        format!("{:016x}", f64::NAN.to_bits())
    );
    let native_json = WireValue::from(
        json!({"source":"sessions_v2","type":"request_retry_started","data":{"turn_id":u64::MAX,"origin_turn_id":7,"attempt":1,"maximum":2}}),
    );
    assert!(
        parse_retry_event(&native_json).is_err(),
        "exact native JSON numbers are not implicitly BigInt"
    );
}

#[test]
fn no_state_or_cross_thread_context() {
    let value = std::sync::Arc::new(event("request_retry_started", "42", "7", "1", "3"));
    let workers: Vec<_> = (0..8)
        .map(|_| {
            let value = value.clone();
            std::thread::spawn(move || {
                for _ in 0..100 {
                    let parsed = parse_retry_event(value.as_ref()).unwrap().unwrap();
                    assert_eq!(parsed.turn_id, "42");
                    assert_eq!(parsed.attempt, 1);
                }
            })
        })
        .collect();
    for worker in workers {
        worker.join().unwrap();
    }
}
