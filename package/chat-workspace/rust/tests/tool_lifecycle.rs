use hh_chat_backend::dependencies::tool_lifecycle::*;
fn identity() -> LifecycleIdentity {
    LifecycleIdentity {
        conversation_id: "c".into(),
        turn_id: "t".into(),
        call_id: "x".into(),
    }
}
fn native(owner: &str, id: &str) -> NativeCommand {
    NativeCommand {
        conversation_id: owner.into(),
        terminal_id: id.into(),
    }
}
fn row(kind: LifecycleKind) -> LifecycleRow {
    LifecycleRow {
        identity: identity(),
        kind,
        phase: LifecyclePhase::Pending,
        native: None,
        delivered: vec![],
    }
}

#[test]
fn terminal_requires_actual_matching_delivery_and_accepts_early_receipts() {
    let mut r = row(LifecycleKind::TerminalCommand);
    r = step_lifecycle(
        r,
        LifecycleEvent::Snapshot {
            identity: identity(),
            ready: true,
            valid: true,
        },
    );
    assert_eq!(r.phase, LifecyclePhase::Running);
    let n = native("c", "term");
    r = step_lifecycle(r, LifecycleEvent::Output { native: n.clone() });
    r = step_lifecycle(
        r,
        LifecycleEvent::Delivered {
            native: native("other", "term"),
        },
    );
    r = step_lifecycle(
        r,
        LifecycleEvent::Result {
            identity: identity(),
            native: Some(n.clone()),
        },
    );
    assert_eq!(r.phase, LifecyclePhase::Running);
    r = step_lifecycle(r, LifecycleEvent::Delivered { native: n.clone() });
    assert_eq!(r.phase, LifecyclePhase::Completed);
    let early = step_lifecycle(
        row(LifecycleKind::TerminalCommand),
        LifecycleEvent::Delivered { native: n.clone() },
    );
    assert_eq!(
        step_lifecycle(
            early,
            LifecycleEvent::Result {
                identity: identity(),
                native: Some(n)
            }
        )
        .phase,
        LifecyclePhase::Completed
    );
}

#[test]
fn rejects_wrong_owner_and_completed_is_absorbing() {
    let mut r = row(LifecycleKind::TerminalCommand);
    let mut other = identity();
    other.call_id = "wrong".into();
    assert_eq!(
        step_lifecycle(
            r.clone(),
            LifecycleEvent::CreationFailed { identity: other }
        ),
        r
    );
    let foreign = native("other", "term");
    r = step_lifecycle(
        r,
        LifecycleEvent::Delivered {
            native: foreign.clone(),
        },
    );
    r = step_lifecycle(
        r,
        LifecycleEvent::Result {
            identity: identity(),
            native: Some(foreign),
        },
    );
    assert_eq!(r.phase, LifecyclePhase::Pending);
    r = step_lifecycle(
        r,
        LifecycleEvent::CreationFailed {
            identity: identity(),
        },
    );
    assert_eq!(r.phase, LifecyclePhase::Completed);
    assert_eq!(
        step_lifecycle(
            r.clone(),
            LifecycleEvent::Delivered {
                native: native("c", "term")
            }
        ),
        r
    );
}

#[test]
fn ordinary_result_and_snapshot_validation() {
    let r = row(LifecycleKind::Ordinary);
    for (ready, valid) in [(false, true), (true, false), (false, false)] {
        assert_eq!(
            step_lifecycle(
                r.clone(),
                LifecycleEvent::Snapshot {
                    identity: identity(),
                    ready,
                    valid
                }
            ),
            r
        );
    }
    let result = step_lifecycle(
        r,
        LifecycleEvent::Result {
            identity: identity(),
            native: None,
        },
    );
    assert_eq!(result.phase, LifecyclePhase::Completed);
    assert_eq!(
        serde_json::to_value(result).unwrap(),
        serde_json::json!({
            "conversationId":"c","turnId":"t","callId":"x","kind":"ordinary","phase":"completed","native":null,"delivered":[]
        })
    );
}
