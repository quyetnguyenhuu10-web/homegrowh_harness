use hh_chat_backend::dependencies::{
    error_contract::{HhError, WireHhError},
    json_wire::WireText,
    text_transcript::{
        TextChannel::{Content, Reasoning},
        TextFragment, TextIdentity, TextStatus, TextTranscript,
    },
};
use std::{cell::Cell, rc::Rc};

fn row_id(
    identity: &TextIdentity,
    channel: hh_chat_backend::dependencies::text_transcript::TextChannel,
) -> Result<WireText, WireHhError> {
    Ok(format!(
        "{}/{}/{}/{channel:?}",
        identity.conversation_id, identity.send_id, identity.stream_id
    )
    .into())
}
fn f(
    channel: hh_chat_backend::dependencies::text_transcript::TextChannel,
    text: &str,
) -> TextFragment {
    TextFragment::new(channel, text)
}

#[test]
fn fragment_order_identity_and_strictly_increasing_sequences() {
    let mut t = TextTranscript::new(row_id);
    let id = TextIdentity::new("conversation", "send", "stream");
    assert_eq!(t.last_sequence(&id).unwrap(), None);
    let rows = t
        .delta(
            &id,
            10.,
            0.,
            &[
                f(Content, "hello "),
                f(Reasoning, " nghĩ"),
                f(Content, "世界"),
            ],
        )
        .unwrap();
    assert_eq!(rows[0].content, "hello ");
    assert_eq!(rows[2].content, "hello 世界");
    assert_eq!(rows[2].token_stream.as_ref().unwrap().frame, 2);
    assert_eq!(rows[1].lifecycle.as_ref().unwrap().started_at_ms, 10);
    assert!(
        t.delta(&id, 11., 0., &[f(Content, "duplicate")])
            .unwrap()
            .is_empty()
    );
    assert!(t.delta(&id, 11., 2., &[]).unwrap().is_empty());
    assert_eq!(t.last_sequence(&id).unwrap(), Some(2));
    assert!(
        t.delta(&id, 11., 1., &[f(Content, "old")])
            .unwrap()
            .is_empty()
    );
    for other in [
        TextIdentity::new("other", "send", "stream"),
        TextIdentity::new("conversation", "other", "stream"),
        TextIdentity::new("conversation", "send", "other"),
    ] {
        assert_eq!(
            t.delta(&other, 12., 0., &[f(Content, "new")]).unwrap()[0].content,
            "new"
        );
    }
    assert_eq!(t.rows().len(), 5);
    assert_eq!(t.rows()[0].content, "hello 世界");
}

#[test]
fn snapshot_preserves_frame_start_and_explicit_finish() {
    let mut t = TextTranscript::new(row_id);
    let id = TextIdentity::new("c", "s", "t");
    t.delta(&id, 20., 1., &[f(Reasoning, "a"), f(Content, "x")])
        .unwrap();
    let snapshot = t.snapshot(&id, 10., Reasoning, "full".into()).unwrap();
    assert_eq!(snapshot.content, "full");
    assert!(snapshot.token_stream.is_none());
    let life = snapshot.lifecycle.unwrap();
    assert_eq!(life.status, TextStatus::Completed);
    assert_eq!(life.started_at_ms, 20);
    assert_eq!(life.finished_at_ms, Some(10));
    assert_eq!(t.last_sequence(&id).unwrap(), Some(1));
    let reopened = t
        .delta(&id, 30., 2., &[f(Reasoning, "!")])
        .unwrap()
        .remove(0);
    assert_eq!(reopened.content, "full!");
    assert_eq!(reopened.token_stream.unwrap().frame, 2);
    assert_eq!(reopened.lifecycle.unwrap().status, TextStatus::Running);
    let finished = t.finish(5.).unwrap();
    assert_eq!(
        finished[0].lifecycle.as_ref().unwrap().finished_at_ms,
        Some(20)
    );
    assert!(finished.iter().all(|r| r.token_stream.is_none()));
    assert_eq!(finished, t.finish(999.).unwrap());
    let later = t
        .delta(&id, 1000., 3., &[f(Content, "y")])
        .unwrap()
        .remove(0);
    assert_eq!(later.content, "xy");
    assert_eq!(later.token_stream.unwrap().frame, 2);
}

#[test]
fn validates_before_mutation_and_propagates_exact_callback_failure() {
    let error: WireHhError = HhError::new(
        "caller",
        "row_id",
        "state_error",
        "actual id resolver failure",
    )
    .into();
    let expected = error.clone();
    let count = Rc::new(Cell::new(0));
    let calls = count.clone();
    let mut t = TextTranscript::new(move |id: &TextIdentity, channel| {
        calls.set(calls.get() + 1);
        if channel == Reasoning {
            Err(error.clone())
        } else {
            row_id(id, channel)
        }
    });
    let id = TextIdentity::new("c", "s", "t");
    let err = t
        .delta(&id, 0., 0., &[f(Content, "first"), f(Reasoning, "second")])
        .unwrap_err();
    assert_eq!(err, expected);
    assert_eq!(count.get(), 2);
    assert!(t.rows().is_empty());
    assert_eq!(t.last_sequence(&id).unwrap(), None);
    t.delta(&id, 0., 0., &[f(Content, "ok")]).unwrap();
    for (time, seq) in [
        (f64::NAN, 0.),
        (-1., 0.),
        (0., -1.),
        (0., 1.5),
        (0., 9_007_199_254_740_992.),
    ] {
        assert!(t.delta(&id, time, seq, &[f(Content, "bad")]).is_err());
    }
    assert!(
        t.delta(&TextIdentity::new("", "s", "t"), 0., 0., &[])
            .is_err()
    );
    assert!(t.finish(-1.).is_err());
    assert_eq!(count.get(), 3);
    assert_eq!(t.rows()[0].content, "ok");
}

#[test]
fn utf16_fragments_preserve_unpaired_units_and_cross_fragment_pairing() {
    let id = TextIdentity::new("c", "s", "t");
    let mut t = TextTranscript::new(row_id);
    let a = TextFragment::new(Content, WireText::from_utf16(vec![0xd83d]));
    let b = TextFragment::new(Content, WireText::from_utf16(vec![0xde00, 0xd800]));
    let row = t.delta(&id, 1., 0., &[a, b]).unwrap().remove(1);
    assert_eq!(row.content.utf16().as_ref(), &[0xd83d, 0xde00, 0xd800]);
    let json = serde_json::to_string(&row).unwrap();
    assert!(json.contains("😀\\ud800"));
    let mut detached = t.rows();
    detached[0].content = "changed".into();
    assert_eq!(t.rows()[0].content, row.content);
}

#[test]
fn caller_row_id_collision_keeps_source_order_and_frame() {
    let mut t = TextTranscript::new(|_: &TextIdentity, _| Ok("shared".into()));
    let id = TextIdentity::new("c", "s", "t");
    t.delta(&id, 7., 1., &[f(Reasoning, "r"), f(Content, "c")])
        .unwrap();
    let row = t
        .delta(&id, 20., 2., &[f(Reasoning, "r2")])
        .unwrap()
        .remove(0);
    assert_eq!(row.content, "rcr2");
    assert_eq!(row.token_stream.unwrap().frame, 3);
    assert_eq!(row.lifecycle.unwrap().started_at_ms, 7);
    assert_eq!(t.rows().len(), 1);
}
