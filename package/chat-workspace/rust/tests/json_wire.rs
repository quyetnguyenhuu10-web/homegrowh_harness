use hh_chat_backend::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::{WireText, WireValue},
};
use serde_json::json;

#[test]
fn js_observations_retain_raw_numbers_and_native_values_stay_exact() {
    for (source, observed) in [
        ("9007199254740993", "9007199254740992"),
        ("18446744073709551615", "18446744073709552000"),
        ("-0", "0"),
        ("1e400", "null"),
        ("1e-400", "0"),
        ("1e21", "1e+21"),
        ("1e-6", "0.000001"),
        ("1e-7", "1e-7"),
    ] {
        let v = WireValue::parse_js(source).unwrap();
        assert_eq!(v.as_number().unwrap().source_lexeme(), source);
        assert_eq!(v.to_json(), observed, "{source}");
        assert_eq!(serde_json::to_string(&v).unwrap(), observed);
    }
    let neg = WireValue::parse_js("-0").unwrap();
    assert!(
        neg.as_number()
            .unwrap()
            .js_number()
            .unwrap()
            .is_sign_negative()
    );
    assert!(
        WireValue::parse_js("1e400")
            .unwrap()
            .as_number()
            .unwrap()
            .js_number()
            .unwrap()
            .is_infinite()
    );
    assert_eq!(
        WireValue::parse_js("9007199254740993")
            .unwrap()
            .as_number()
            .unwrap()
            .safe_u64(),
        None
    );
    let native = WireValue::from(json!(u64::MAX));
    assert_eq!(native.to_json(), "18446744073709551615");
    assert_eq!(native.as_number().unwrap().js_number(), None);
    assert_eq!(
        WireValue::parse_js(r#""18446744073709551615""#)
            .unwrap()
            .as_str(),
        Some("18446744073709551615")
    );
}
#[test]
fn utf16_values_and_keys_keep_exact_units_and_order() {
    let v =
        WireValue::parse_js(r#"{"\ud800":"\udc00","�":"\ud83d\ude00","2":2,"1":1,"a":1,"a":2}"#)
            .unwrap();
    let obj = v.as_object().unwrap();
    let lone = obj
        .get(&WireText::from_utf16(vec![0xd800]))
        .unwrap()
        .as_text()
        .unwrap();
    assert_eq!(lone.utf16().as_ref(), &[0xdc00]);
    assert_eq!(lone.as_str(), None);
    assert_eq!(v.get("�").unwrap().as_str(), Some("😀"));
    let expected = r#"{"1":1,"2":2,"\ud800":"\udc00","�":"😀","a":2}"#;
    assert_eq!(v.to_json(), expected);
    assert_eq!(serde_json::to_string(&v).unwrap(), expected);
}
#[test]
fn marker_keys_and_invalid_grammar() {
    let v=WireValue::parse_js(r#"{"$serde_json::private::Number":"18446744073709551615","other":{"$serde_json::private::RawValue":"true"},"n":18446744073709551615}"#).unwrap();
    assert_eq!(
        v.get("$serde_json::private::Number").unwrap(),
        "18446744073709551615"
    );
    assert_eq!(
        v.get("other")
            .unwrap()
            .get("$serde_json::private::RawValue")
            .unwrap(),
        "true"
    );
    assert_eq!(
        v.get("n").unwrap().as_number().unwrap().source_lexeme(),
        "18446744073709551615"
    );
    for bad in [
        "{} trailing",
        "01",
        "1.",
        "1e",
        "+1",
        "[1,]",
        "{\"x\":1,}",
        "\"\\u00gg\"",
        "\"\\q\"",
        "\"x\n\"",
        "truefalse",
        "NaN",
    ] {
        assert!(WireValue::parse_js(bad).is_err(), "{bad}");
    }
    assert!(WireValue::parse_js(&format!("{}0{}", "[".repeat(128), "]".repeat(128))).is_err());
}
#[test]
fn six_field_wire_error_preserves_surrogates_and_observation() {
    let source = r#"{"source":"root","operation":"x","type":"exception","message":"\ud800","data":[{"\udc00":9007199254740993}],"causes":[]}"#;
    let err = WireHhError::from_http_json(WireValue::parse_js(source).unwrap()).unwrap();
    assert_eq!(err.message.utf16().as_ref(), &[0xd800]);
    assert_eq!(
        serde_json::to_string(&err).unwrap(),
        source.replace("9007199254740993", "9007199254740992")
    );
    assert_eq!(
        err.data[0]
            .as_object()
            .unwrap()
            .get(&WireText::from_utf16(vec![0xdc00]))
            .unwrap()
            .as_number()
            .unwrap()
            .source_lexeme(),
        "9007199254740993"
    );
    let mut native = HhError::new("chat", "x", "exception", "native");
    native.data.push(json!(u64::MAX));
    let exact: WireHhError = native.into();
    assert!(
        serde_json::to_string(&exact)
            .unwrap()
            .contains("18446744073709551615")
    );
    assert!(WireHhError::from_http_json(WireValue::parse_js(r#"{"source":"r","operation":"x","type":"e","message":"m","data":[],"causes":[null]}"#).unwrap()).is_err());
}
