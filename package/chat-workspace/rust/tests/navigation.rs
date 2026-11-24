use hh_chat_backend::{
    backend::{
        navigation_catalog::compose_chat_navigation_catalog,
        navigation_state::{NavigationState, is_text_appearance, select_chat_initial_conversation},
        vendor_conversation_query::{
            query_vendor_conversations, query_vendor_conversations_for_platform,
        },
    },
    dependencies::json_wire::{WireText, WireValue},
};
use std::{
    fs,
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
};
fn v(s: &str) -> WireValue {
    WireValue::parse_js(s).unwrap()
}

struct Temp(PathBuf);
impl Temp {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let path = std::env::temp_dir().join(format!(
            "hh-nav-{}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn independent_membership_and_creation_intent_survive_restart() {
    let temp=Temp::new();
    let repo=temp.0.join("repository");
    let other=temp.0.join("other");
    let mut state=NavigationState::open(&temp.0).unwrap();
    state.remember_repository(&repo).unwrap();
    state.select_new_chat(&repo).unwrap();
    assert_eq!(state.repository_paths().as_array().unwrap().len(),1);
    assert_eq!(state.reserve_creation("first",&repo).unwrap(),None);
    drop(state);
    let mut state=NavigationState::open(&temp.0).unwrap();
    assert!(state.reserve_creation("first",&repo).is_err(),"pending create cannot be replayed blindly");
    state.confirm_creation("first","real-conversation").unwrap();
    drop(state);
    let mut state=NavigationState::open(&temp.0).unwrap();
    assert_eq!(state.reserve_creation("first",&repo).unwrap().as_deref(),Some("real-conversation"));
    assert!(state.reserve_creation("first",&other).is_err());
    assert_eq!(state.repository_paths().as_array().unwrap().len(),1);
}

#[test]
fn catalog_intersection_order_privacy_and_all_row_validation() {
    let flats = v(
        r#"[{"id":"b","title":"  B  ","directory":"private","databaseFile":"db"},{"id":"missing","title":"M"},{"id":"\ud800","title":"\udc00"},{"id":"a","title":"A"}]"#,
    );
    let links = v(
        r#"[{"conversationId":"a","repositoryPath":"a","repositoryFile":"secret"},{"conversationId":"b","repositoryPath":"b","chat_vendor":{"extension_id":"vendor","secret":5}},{"conversationId":"other","repositoryPath":"other"},{"conversationId":"\ud800","repositoryPath":"\udc00"}]"#,
    );
    let original = flats.clone();
    let catalog = compose_chat_navigation_catalog(&flats, &links).unwrap();
    assert_eq!(
        catalog.to_json(),
        r#"[{"id":"b","title":"  B  ","repositoryPath":"b","chat_vendor":{"extension_id":"vendor"}},{"id":"\ud800","title":"\udc00","repositoryPath":"\udc00"},{"id":"a","title":"A","repositoryPath":"a"}]"#
    );
    assert_eq!(flats, original);
    for input in [
        r#"[{"id":"x","title":"\ufeff\u2000"}]"#,
        r#"[{"id":"x","title":"X"},{"id":"x","title":"Y"}]"#,
        r#"[null]"#,
        "null",
    ] {
        assert!(
            compose_chat_navigation_catalog(&v(input), &links).is_err(),
            "{input}"
        );
    }
    for input in [
        r#"[{"conversationId":"x","repositoryPath":"x","chat_vendor":null}]"#,
        r#"[{"conversationId":"x","repositoryPath":"x","chat_vendor":[]}]"#,
        r#"[{"conversationId":"x","repositoryPath":"x"},{"conversationId":"x","repositoryPath":"y"}]"#,
        r#"[{"conversationId":"x","repositoryPath":""}]"#,
    ] {
        assert!(
            compose_chat_navigation_catalog(&flats, &v(input)).is_err(),
            "{input}"
        );
    }
    assert_eq!(
        compose_chat_navigation_catalog(&v(r#"[{"id":"x","title":"\u0085"}]"#), &v("[]"))
            .unwrap()
            .to_json(),
        "[]"
    );
}

#[test]
fn vendor_query_retains_fields_and_platform_semantics() {
    let rows = v(
        r#"[{"id":"a","repositoryPath":"D:\\Repo\\","chat_vendor":{"extension_id":"vendor"},"extra":"\ud800"},{"id":"b","repositoryPath":"d:/repo","chat_vendor":{"extension_id":"vendor"}},{"id":"b","repositoryPath":"d:/repo","chat_vendor":{"extension_id":"vendor"}},{"id":"c","repositoryPath":"D:/Repo","chat_vendor":{"extension_id":"other"}},{"id":"d","repositoryPath":"D:/Repo"}]"#,
    );
    let rows = rows.as_array().unwrap();
    let input = v(r#"{"extensionId":"vendor","repositoryPath":"d:/repo///"}"#);
    let windows = query_vendor_conversations_for_platform(rows, &input, true).unwrap();
    assert_eq!(windows.as_array().unwrap(), &rows[..3]);
    let posix = query_vendor_conversations_for_platform(rows, &input, false).unwrap();
    assert_eq!(posix.as_array().unwrap(), &rows[1..3]);
    assert_eq!(
        query_vendor_conversations(rows, &v(r#"{"extensionId":"vendor"}"#))
            .unwrap()
            .as_array()
            .unwrap(),
        &rows[..3]
    );
    for invalid in [
        r#"{"extensionId":"Vendor"}"#,
        r#"{"extensionId":"v","repositoryPath":"\ufeff"}"#,
        r#"{"extensionId":"v","repositoryPath":null}"#,
        r#"{"extensionId":"-v"}"#,
    ] {
        let input = v(invalid);
        let error = query_vendor_conversations(rows, &input).unwrap_err();
        assert_eq!(error.source, "conversation_list");
        assert_eq!(error.operation, "query_vendor_conversations");
        assert_eq!(error.data, vec![input]);
        assert!(error.causes.is_empty());
    }
}

#[test]
fn startup_selection_uses_recent_then_repo_then_first() {
    let links = v(
        r#"[{"conversationId":"first","repositoryPath":"a"},{"conversationId":"last","repositoryPath":"b"}]"#,
    );
    let links = links.as_array().unwrap();
    let pick = |requested: &str, repo: &str, recent: &str| {
        select_chat_initial_conversation(
            links,
            &WireText::from(requested),
            Some(&WireText::from(repo)),
            Some(&WireText::from(recent)),
        )
    };
    assert_eq!(pick("auto", "a", "last"), Some("last".into()));
    assert_eq!(pick("auto", "b", "missing"), Some("last".into()));
    assert_eq!(pick("auto", "B", "missing"), Some("first".into()));
    assert_eq!(pick("first", "b", "last"), Some("first".into()));
    assert_eq!(pick("new", "a", "last"), None);
    assert_eq!(pick("missing", "a", "last"), None);
}

#[test]
fn preferences_validate_utf16_and_keep_nested_spelling() {
    let temp = Temp::new();
    let mut state = NavigationState::open(&temp.0).unwrap();
    assert_eq!(
        state.preferences().unwrap().to_json(),
        r##"{"locale":"vi","showTodoList":true,"showThinking":true,"userBubbleColor":"#212225","maxRequestRetries":0}"##
    );
    assert!(!temp.0.join("chat-navigation.json").exists());
    let appearance = r##"{"ai":{"fontFamily":"  A  ","color":"#aabbcc","extra":1},"user":{"fontFamily":"\ud800","color":""},"tool":{"fontFamily":"","color":""},"repository":{"fontFamily":"R","color":""},"conversation":{"fontFamily":"C","color":""},"extra":"\udc00"}"##;
    assert!(is_text_appearance(&v(appearance)));
    for bad in [
        "x;y", "x(y)", "x{y}", "x<y>", "x\\u007f", "x\\u009f", "x\\u0000",
    ] {
        assert!(
            !is_text_appearance(&v(&appearance.replace("  A  ", bad))),
            "{bad}"
        );
    }
    assert!(is_text_appearance(&v(
        &appearance.replace("  A  ", &"😀".repeat(80))
    )));
    assert!(!is_text_appearance(&v(
        &appearance.replace("  A  ", &"😀".repeat(81))
    )));
    let prefs = v(&format!(
        r##"{{"locale":"en","showTodoList":false,"userBubbleColor":"#aabbcc","webKeywordColor":"#123abc","maxRequestRetries":5,"textAppearance":{appearance},"unknown":true}}"##
    ));
    let result = state.set_preferences(Some(&prefs)).unwrap();
    assert_eq!(result.get("userBubbleColor").unwrap(), "#AABBCC");
    assert_eq!(result.get("webKeywordColor").unwrap(), "#123ABC");
    assert_eq!(result.get("showThinking").unwrap().as_bool(), Some(true));
    assert_eq!(
        result.get("textAppearance").unwrap().to_json(),
        v(appearance).to_json()
    );
    assert!(result.get("unknown").is_none());
    for invalid in [
        r##"{"locale":"en","showTodoList":false,"userBubbleColor":"#123456","maxRequestRetries":6}"##,
        r##"{"locale":"en","showTodoList":false,"userBubbleColor":"#123456","maxRequestRetries":1.5}"##,
        r##"{"locale":"en","showTodoList":false,"userBubbleColor":"#123456","showThinking":null}"##,
        "null",
    ] {
        assert!(state.set_preferences(Some(&v(invalid))).is_err());
        assert_eq!(state.preferences().unwrap().to_json(), result.to_json());
    }
    drop(state);
    assert_eq!(
        NavigationState::open(&temp.0)
            .unwrap()
            .preferences()
            .unwrap()
            .to_json(),
        result.to_json()
    );
}

#[test]
fn persistence_reopen_canonical_state_and_validation() {
    let temp = Temp::new();
    let mut state = NavigationState::open(&temp.0).unwrap();
    state.set_recent(&v(r#""first""#)).unwrap();
    state
        .set_collapsed(&v(r#"["a","b","a","\ud800"]"#))
        .unwrap();
    state.set_recent(&v(r#""last""#)).unwrap();
    state.drain();
    let expected = r#"{"collapsedRepositories":["a","b","\ud800"],"recentConversationId":"last"}"#;
    assert_eq!(state.snapshot().to_json(), expected);
    for invalid in [r#"[null]"#, r#"["\u0000"]"#, r#"[""]"#] {
        assert!(state.set_collapsed(&v(invalid)).is_err());
    }
    assert!(state.set_recent(&v(r#""../other""#)).is_err());
    assert!(
        state
            .set_collapsed(&WireValue::Array(vec![WireValue::String(
                "😀".repeat(2049).into()
            )]))
            .is_err()
    );
    assert_eq!(state.snapshot().to_json(), expected);
    drop(state);
    let mut state = NavigationState::open(&temp.0).unwrap();
    assert_eq!(state.snapshot().to_json(), expected);
    assert_eq!(fs::read_dir(&temp.0).unwrap().count(), 1);
    state.set_recent(&WireValue::Null).unwrap();
    drop(state);
    assert_eq!(
        NavigationState::open(&temp.0).unwrap().snapshot().to_json(),
        r#"{"collapsedRepositories":["a","b","\ud800"]}"#
    );
    for bad in [
        "{",
        r#"{"collapsedRepositories":null}"#,
        r#"{"collapsedRepositories":[],"recentConversationId":null}"#,
    ] {
        fs::write(temp.0.join("chat-navigation.json"), bad).unwrap();
        assert!(NavigationState::open(&temp.0).is_err(), "{bad}");
    }
}

#[test]
fn actual_rename_failure_retains_ram_and_next_operation_can_commit() {
    let temp = Temp::new();
    let mut state = NavigationState::open(&temp.0).unwrap();
    let final_path = temp.0.join("chat-navigation.json");
    fs::create_dir(&final_path).unwrap();
    let err = state.set_recent(&v(r#""pending""#)).unwrap_err();
    assert_eq!(err.kind, "system_error");
    assert_eq!(err.operation, "navigation_rename");
    assert!(err.data[0].get("code").is_some_and(|v| !v.is_null()));
    assert!(err.data[1].get("destination").is_some());
    assert_eq!(
        state.snapshot().to_json(),
        r#"{"collapsedRepositories":[],"recentConversationId":"pending"}"#
    );
    assert!(
        temp.0
            .join(format!("chat-navigation.json.{}.tmp", std::process::id()))
            .is_file()
    );
    state.drain();
    fs::remove_dir(&final_path).unwrap();
    state.set_collapsed(&v(r#"["repo"]"#)).unwrap();
    drop(state);
    assert_eq!(
        NavigationState::open(&temp.0).unwrap().snapshot().to_json(),
        r#"{"collapsedRepositories":["repo"],"recentConversationId":"pending"}"#
    );
}
