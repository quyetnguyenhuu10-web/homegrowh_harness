use hh_chat_backend::dependencies::{
    json_wire::WireValue,
    parse_token::{
        TokenChannel::{Content, Reasoning},
        TokenDeltaParser,
    },
    text_transcript::{TextChannel, TextFragment, TextIdentity, TextTranscript},
};
fn json(text: &str) -> WireValue {
    WireValue::parse_js(text).unwrap()
}

#[test]
fn deployed_profiles_and_selector_order() {
    let p = TokenDeltaParser::deployed().unwrap();
    for vendor in ["openai", "deepseek", "nanoGPT"] {
        let result=p.parse(vendor,"chat_completions",&json(r#"{"choices":[{"delta":{"content":" A","reasoning_content":"r","reasoning":"ignored"}},{"delta":{"content":" B","reasoning_content":null,"reasoning":"s"}}]}"#)).unwrap();
        let tuples: Vec<_> = result
            .iter()
            .map(|d| {
                (
                    d.channel,
                    d.text.as_str().unwrap(),
                    d.scope.as_str().unwrap(),
                )
            })
            .collect();
        assert_eq!(
            tuples,
            [
                (Content, " A", "0"),
                (Content, " B", "1"),
                (Reasoning, "r", "0"),
                (Reasoning, "s", "1")
            ]
        );
        let r=p.parse(vendor,"responses",&json(r#"{"type":"response.reasoning_summary_text.delta","delta":" think ","output_index":-3}"#)).unwrap();
        assert_eq!(r[0].scope, "-3");
        assert_eq!(r[0].channel, Reasoning);
    }
    let result=p.parse("mistral","chat_completions",&json(r#"{"choices":[{"delta":{"reasoning":"ignored","reasoning_content":"r","content":"c"}}]}"#)).unwrap();
    assert_eq!(result.len(), 2);
    let result = p
        .parse(
            "cohere",
            "chat_v2",
            &json(r#"{"type":"content-delta","delta":{"message":{"content":{"text":"word"}}}}"#),
        )
        .unwrap();
    assert_eq!(result[0].text, "word");
    let result=p.parse("anthropic","messages",&json(r#"{"type":"content_block_delta","index":7,"delta":{"type":"thinking_delta","thinking":"r"}}"#)).unwrap();
    assert_eq!(result[0].channel, Reasoning);
    assert_eq!(result[0].scope, "7");
    let result=p.parse("gemini","generate_content",&json(r#"{"candidates":[{"content":{"parts":[{"text":"one"},{"thought":true,"text":"why"},{"text":"two"}]}},{"content":{"parts":[{"thought":true,"text":"other"}]}}]}"#)).unwrap();
    let tuples: Vec<_> = result
        .iter()
        .map(|d| {
            (
                d.channel,
                d.text.as_str().unwrap(),
                d.scope.as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        tuples,
        [
            (Content, "one", "0"),
            (Content, "two", "0"),
            (Reasoning, "why", "0"),
            (Reasoning, "other", "1")
        ]
    );
}

#[test]
fn errors_missing_null_no_fallback_and_exact_details() {
    let p = TokenDeltaParser::deployed().unwrap();
    let cases = [
        (
            "OpenAI",
            "chat_completions",
            "{}",
            "Unregistered vendor/endpoint",
            "validation_error",
        ),
        (
            "openai",
            "chat_completions",
            "[]",
            "Expected decoded SSE JSON object",
            "protocol_error",
        ),
        (
            "openai",
            "chat_completions",
            r#"{"choices":{}}"#,
            "Expected array at wildcard",
            "protocol_error",
        ),
        (
            "openai",
            "chat_completions",
            r#"{"choices":[{"delta":{"content":"valid"}},{"delta":{"content":false}}]}"#,
            "Matched text delta must be a string",
            "protocol_error",
        ),
        (
            "openai",
            "responses",
            r#"{"type":"response.output_text.delta","delta":"ok","output_index":1.5}"#,
            "Delta scope must be an integer or string",
            "protocol_error",
        ),
    ];
    for (v, e, payload, message, kind) in cases {
        let err = p.parse(v, e, &json(payload)).unwrap_err();
        assert_eq!(err.message, message);
        assert_eq!(err.kind, kind);
        assert_eq!(err.operation, "parse_delta");
        assert_eq!(err.data.len(), 1);
    }
    for payload in [
        "{}",
        r#"{"choices":null}"#,
        r#"{"choices":[{},{"delta":null},{"delta":{"content":null}},{"delta":{"content":""}}]}"#,
    ] {
        assert!(
            p.parse("openai", "chat_completions", &json(payload))
                .unwrap()
                .is_empty()
        );
    }
}

#[test]
fn compile_invalid_documents_and_condition_shapes() {
    for (doc, message) in [
        ("{}", "Expected token DSL version 1"),
        (r#"{"version":1,"profiles":[]}"#, "No profiles configured"),
        (
            r#"{"version":1,"profiles":[{"vendor":"v","endpoint":"e","selectors":[]}]}"#,
            "Invalid vendor/endpoint profile",
        ),
        (
            r#"{"version":1,"profiles":[{"vendor":"v","endpoint":"e","selectors":[{"channel":"other"}]}]}"#,
            "Invalid channel",
        ),
        (
            r#"{"version":1,"profiles":[{"vendor":"v","endpoint":"e","selectors":[{"channel":"content","group":[],"value":["*"]}]}]}"#,
            "Invalid selector path",
        ),
        (
            r#"{"version":1,"profiles":[{"vendor":"v","endpoint":"e","selectors":[{"channel":"content","group":[],"value":[]}]}]}"#,
            "Empty value path",
        ),
        (
            r#"{"version":1,"profiles":[{"vendor":"v","endpoint":"e","selectors":[{"channel":"content","group":[],"value":["x"],"when":[{"path":[],"exists":true}]}]}]}"#,
            "Empty condition path",
        ),
        (
            r#"{"version":1,"profiles":[{"vendor":"v","endpoint":"e","selectors":[{"channel":"content","group":[],"value":["x"],"when":[{"path":["a"],"exists":true,"equals":0}]}]}]}"#,
            "Condition must specify exactly one predicate",
        ),
    ] {
        let error = match TokenDeltaParser::compile(&json(doc)) {
            Ok(_) => panic!("invalid document accepted"),
            Err(e) => e,
        };
        assert_eq!(error.operation, "compile_rules");
        assert_eq!(error.message, message);
        assert_eq!(error.data.len(), 1);
    }
}

#[test]
fn custom_dsl_own_keys_number_equality_and_utf16() {
    let doc = json(
        r#"{"version":1,"profiles":[{"vendor":"custom","endpoint":"e","selectors":[{"channel":"content","group":["data",0],"value":["\ud800"],"when":[{"path":["gate"],"equals":1.0,"exists":false}],"scope":["scope"]}]}]}"#,
    );
    let p = TokenDeltaParser::compile(&doc).unwrap();
    let payload = json(r#"{"data":[{"\ud800":"\udc00"}],"gate":1,"scope":"\ud801"}"#);
    let result = p.parse("custom", "e", &payload).unwrap();
    assert_eq!(result[0].text.utf16().as_ref(), &[0xdc00]);
    assert_eq!(result[0].scope.utf16().as_ref(), &[0xd801]);
    assert!(
        p.parse(
            "custom",
            "e",
            &json(r#"{"gate":"1","data":[{"\ud800":"x"}]}"#)
        )
        .unwrap()
        .is_empty()
    );
    let equal_objects = json(
        r#"{"version":1,"profiles":[{"vendor":"v","endpoint":"e","selectors":[{"channel":"content","group":[],"value":["text"],"when":[{"path":["x"],"equals":{"a":1}}]}]}]}"#,
    );
    let p = TokenDeltaParser::compile(&equal_objects).unwrap();
    assert!(
        p.parse("v", "e", &json(r#"{"text":"x","x":{"a":1}}"#))
            .unwrap()
            .is_empty()
    );
}

#[test]
fn actual_parser_to_transcript_integration() {
    let p = TokenDeltaParser::deployed().unwrap();
    let mut t = TextTranscript::new(|_: &TextIdentity, channel| Ok(format!("{channel:?}").into()));
    let id = TextIdentity::new("c", "s", "stream");
    for (i, payload) in [
        r#"{"choices":[{"delta":{"content":"Hello ","reasoning_content":"a"}}]}"#,
        r#"{"choices":[{"delta":{"content":"\ud83d"}}]}"#,
        r#"{"choices":[{"delta":{"content":"\ude00","reasoning":"b"}}]}"#,
    ]
    .iter()
    .enumerate()
    {
        let fragments: Vec<_> = p
            .parse("openai", "chat_completions", &json(payload))
            .unwrap()
            .into_iter()
            .map(|d| {
                TextFragment::new(
                    match d.channel {
                        Content => TextChannel::Content,
                        Reasoning => TextChannel::Reasoning,
                    },
                    d.text,
                )
            })
            .collect();
        t.delta(&id, i as f64, i as f64, &fragments).unwrap();
    }
    let rows = t.finish(5.).unwrap();
    assert_eq!(rows[0].content, "Hello 😀");
    assert_eq!(rows[1].content, "ab");
    assert!(rows.iter().all(|r| r.token_stream.is_none()));
}
