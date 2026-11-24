use hh_chat_backend::dependencies::{json_wire::WireValue, timeline_window::TimelineWindow};
use serde_json::{Value, json};

fn rows(n: usize) -> Vec<WireValue> {
    (0..n)
        .map(|i| WireValue::parse_js(&format!(r#"{{"id":"r{i}","payload":{i}}}"#)).unwrap())
        .collect()
}
fn ids(w: &TimelineWindow) -> Vec<String> {
    w.ids().iter().map(ToString::to_string).collect()
}
fn wire<T: serde::Serialize>(v: &T) -> Value {
    serde_json::to_value(v).unwrap()
}

#[test]
fn open_and_bounded_older_newer_round_trip() {
    let r = rows(8);
    let mut w = TimelineWindow::new(2., 4., Some(false)).unwrap();
    assert_eq!(
        wire(&w.open(&r)),
        json!({"type":"batch","mutations":[{"type":"clear"},{"type":"append","items":[{"id":"r6","payload":6},{"id":"r7","payload":7}]}]})
    );
    let older = wire(&w.page(&r, "older", 1., false).unwrap());
    assert_eq!(
        older["response"],
        json!({"requestId":1,"hasMore":true,"hasOlder":true,"hasNewer":false})
    );
    assert_eq!(ids(&w), ["r4", "r5", "r6", "r7"]);
    let older = wire(&w.page(&r, "older", 2., false).unwrap());
    assert_eq!(older["mutations"][1], json!({"type":"trim_end","count":2}));
    assert!(!w.at_tail());
    let newer = wire(&w.page(&r, "newer", 3., false).unwrap());
    assert_eq!(
        newer["mutations"][1],
        json!({"type":"trim_start","count":2})
    );
    assert!(w.at_tail());
    assert!(w.has_older());
    assert_eq!(ids(&w), ["r4", "r5", "r6", "r7"]);
}

#[test]
fn detached_window_ignores_live_and_sync() {
    let r = rows(9);
    let mut w = TimelineWindow::new(2., 2., None).unwrap();
    w.open(&r[..8]);
    w.page(&r, "older", 0., false).unwrap();
    let before = ids(&w);
    w.live(&r[8]);
    assert_eq!(wire(&w.sync(&r)), json!({"atTail":false,"rows":[]}));
    assert_eq!(ids(&w), before);
    w.open(&r);
    assert!(w.at_tail());
}

#[test]
fn live_tail_policy_and_front_trim_reopen_history() {
    let r = rows(7);
    let mut w = TimelineWindow::new(2., 4., Some(false)).unwrap();
    w.open(&r[..5]);
    let page = wire(&w.page(&r, "older", 9., true).unwrap());
    assert_eq!(page["response"]["hasNewer"], false);
    w.live(&r[5]);
    assert_eq!(ids(&w), ["r2", "r3", "r4", "r5"]);
    w.set_has_older(false);
    w.sync(&r);
    assert!(w.has_older());
    assert_eq!(ids(&w), ["r3", "r4", "r5", "r6"]);
    w.live(&r[6]);
    assert_eq!(ids(&w).len(), 4);
}

#[test]
fn invalid_requests_do_not_mutate() {
    for (p, m) in [
        (0., 2.),
        (2., 1.),
        (1.5, 4.),
        (1., f64::NAN),
        (1., 9_007_199_254_740_992.),
    ] {
        assert!(TimelineWindow::new(p, m, None).is_err());
    }
    let r = rows(4);
    let mut w = TimelineWindow::new(2., 4., None).unwrap();
    w.open(&r);
    for (d, i) in [
        ("bad", 0.),
        ("older", -1.),
        ("newer", 0.5),
        ("newer", f64::INFINITY),
    ] {
        let e = w.page(&r, d, i, false).unwrap_err();
        assert_eq!(e.operation, "page");
        assert_eq!(e.kind, "validation_error");
        assert_eq!(ids(&w), ["r2", "r3"]);
        assert!(w.at_tail());
    }
}

#[test]
fn missing_empty_duplicate_ids_and_empty_response() {
    let v = WireValue::parse_js(r#"[{},{"id":""},{"id":"a"},{"id":"a"},{"id":"b"}]"#).unwrap();
    let r = v.as_array().unwrap();
    let mut w = TimelineWindow::new(2., 4., Some(false)).unwrap();
    assert_eq!(w.range(r).first, 0);
    w.open(&r[4..]);
    w.page(r, "older", 1., false).unwrap();
    assert_eq!(ids(&w), ["a", "a", "b"]);
    let page = wire(&w.page(r, "older", 2., false).unwrap());
    assert_eq!(page["mutations"][0]["items"], json!([{},{"id":""}]));
    let page = wire(&w.page(&[], "newer", 3., false).unwrap());
    assert_eq!(page["mutations"][0]["items"], json!([]));
    assert_eq!(page["response"]["requestId"], 3);
    assert_eq!(page["response"]["hasMore"], false);
}

#[test]
fn actual_size_limits_and_caller_owned_payloads() {
    let r = rows(500);
    let mut w = TimelineWindow::new(120., 240., Some(false)).unwrap();
    w.open(&r);
    w.page(&r, "older", 1., false).unwrap();
    assert_eq!(w.ids().len(), 240);
    let result = w.sync(&r);
    assert!(std::ptr::eq(&result.rows[0], &r[260]));
    drop(r);
    assert_eq!(w.ids().len(), 240);
}
