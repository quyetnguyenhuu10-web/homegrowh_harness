# Tool-result projection (JSON DSL)

`model_protocol::tool_results::project(configuration, content)` returns
`Result<std::string>`. `validate(configuration)` checks the complete rule
document independently of any payload. Both operations are pure; no files,
Session state, tool definitions, provider identity or tool execution are read.

The caller supplies a JSON object with `rules` and `remove_fields`, plus an
optional `format`. Without `format`, the original selector behavior is retained:

```json
{
  "rules": [
    {
      "when": [{"path": ["packets", 1, "success"], "equals": true}],
      "text": ["packets", 1, "body", "bytes"]
    }
  ],
  "remove_fields": ["paint"]
}
```

Paths are arrays of field names and nonnegative array indices. An empty path
selects the root. Each rule has exactly `when` (an array of predicates, combined
with AND) and `text` (a path). Each predicate has `path` plus one operator:

- `equals`: compare with an arbitrary JSON value. Missing differs from null.
- `exists`: a boolean; present null counts as existing.
- `type`: `null`, `boolean`, `number`, `string`, `array` or `object`.
- `length`: the exact nonnegative length of a selected array.

The first matching rule must select a string. Its decoded text is returned
unchanged, including CR/LF, Unicode, quotes and literal backslashes. A matched
missing/non-string `text` is a structured failure; subsequent rules are not
attempted. Unknown fields/operators and malformed paths also fail, even if
content is ordinary non-JSON text. Errors retain the six-field Error schema.

With no matching rule, `remove_fields` removes explicitly named keys recursively
from parsed JSON before serialization. If no key was removed, the original
bytes are returned, including whitespace. Non-JSON text is returned unchanged.
An empty rules/removal document explicitly disables projection.

## Concise model text (`format: "concise_text_v1"`, production)

Production `configs/tool_results.json` selects concise text. Ordered `rules`
are evaluated first: when a tool supplies purpose-built `modelText` (read,
write, edit or terminal), the model receives that string with real newlines.
When a result wraps an `Execute` batch, the Session's authoritative
`results[0].value.modelText` (built per child in
`package/sessions_v2/src/model_text/`) is used verbatim. A legacy batch
without that field is projected structurally, with each child id and name
kept as a text heading. This works for one or many children and affects only
the model-facing copy.
Native multimodal child records retain text plus an image attachment marker;
the real `input_image` remains a separate provider content part. MCP child
results simply use the general text fallback; no MCP-only formatter is needed.
Read keeps the path, numbered lines and per-file errors. Terminal retains
the terminal ID needed for follow-up commands, status/exit code, the usable
stdout/stderr, and a log path for reading retained or delayed output; purely
internal command IDs, PTY flags, process PIDs and duplicated output metadata
are omitted. TerminalManager retains commands, status and readable log paths.

When no rule matches, a single-result envelope is unwrapped and only the
meaningful value or error is rendered. Multi-result responses remain ordered,
with numbered sections so failures are not lost. Debugging error messages,
causes and resource paths survive, while tool schemas, transport call IDs,
timestamps, ANSI display copies and generic presentation metadata are dropped.
The fallback remains loss-conscious for unfamiliar tool-specific fields.

Only the model-facing text is reduced. Original native events, UI results,
stored snapshots, and multimodal image parts remain unchanged. Non-JSON model
text is passed through unchanged, making repeat projection stable. Session
uses a configuration snapshot, so new sessions pick up config changes.

## Tagged model text (`format: "tagged_text_v1"`, optional legacy mode)

For JSON payloads, this mode takes precedence over `rules` and recursively
renders **the entire tool result** as text with typed XML-like tags. `rules`
remain available for legacy configurations; `remove_fields` still explicitly
controls any recursive exclusions.

```text
<tool_result format="tagged_text_v1" type="object">
<results type="array">
<item index="0" type="object">
<ok type="boolean">false</ok>
<error type="object">
<message type="string">Permission denied</message>
</error>
<value type="null">null</value>
</item>
</results>
</tool_result>
```

Every object field, array item (with its index), null, number, boolean and
string remains represented. Literal newlines stay readable. XML-significant
characters are escaped, and the carriage return becomes `&#13;` so it is not
silently normalized. A string containing illegal XML controls such as ANSI ESC
uses `encoding="json"` and a JSON-escaped value instead. A non-tag-safe object
key becomes `<field name="...">`; illegal control characters in a key use
`name_json="..."`. Plain non-JSON text is passed through unchanged, making
projection stable when the same model-facing result is visited twice.

**Boundary:** this formatting applies to the string `content` of tool messages.
Native tool events and persisted database rows retain their original JSON.
Existing typed multimodal `input_image` parts stay multimodal to preserve
model vision (flattening image bytes into text would make screenshots unusable).
Tagged results can become longer than concise projection because this mode
prioritizes verbatim metadata representation over token usage.

Session owns the policy and passes the selected JSON as explicit data.
`configs/model_protocol.json` names `tool_results`, resolved relative to that
registry; the native runtime loads it into `request_protocol.tool_result_rules`.
`configs/tool_results.json` describes the current runtime envelope and display
fields. Change that file to change payload names/indices without recompiling
the interpreter. A Session retains its configuration snapshot; newly created
Sessions pick up file changes. Canonical Session `role`/`content` fields remain
part of its message contract, outside this payload interpreter.

The legacy rules unwrap a single successful result with a null error and
textual output, or the direct textual payload. The optional tagged mode instead
retains complete structured contents. Production concise mode prefers the
purpose-built model text, falling back to an actionable subset.

## Verification boundary

`formal_verification/src/experment_1/ToolResultJson.lean` interprets the same
JSON grammar and proves successful extraction selects the configured string,
matched missing text fails, and equal rule observations give equal output.
The fixtures prove direct, runtime-envelope and renamed/index-1 extraction for
arbitrary strings using the Lean kernel, without `sorry` or `native_decide`.
`ToolResultRuleFile.lean` checks the deployed format name and the selector
subset against the kernel-verified fixture. **The Lean extraction proofs do not
prove tagged serialization**; its recursive behavior is checked by C++/JS tests.

`package/sessions/tests/tool_result_projection_test.cpp` checks C++ conformance,
changed names/index, literal escapes, malformed configs, structured errors,
multiple results, restored history and presentation-field configuration.
`session_config_v2_test.cpp` covers the registry-to-Session/request path. These
are conformance tests, not a formal refinement proof of the C++ implementation
or its JSON parser; recursive display-field removal is tested in C++ and is
outside the current Lean extraction proof.
