# Tool-result projection (JSON DSL)

`model_protocol::tool_results::project(configuration, content)` returns
`Result<std::string>`. `validate(configuration)` checks the complete rule
document independently of any payload. Both operations are pure; no files,
Session state, tool definitions, provider identity or tool execution are read.

The caller supplies a JSON object with exactly `rules` and `remove_fields`:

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

Session owns the policy and passes the selected JSON as explicit data.
`configs/model_protocol.json` names `tool_results`, resolved relative to that
registry; the native runtime loads it into `request_protocol.tool_result_rules`.
`configs/tool_results.json` describes the current runtime envelope and display
fields. Change that file to change payload names/indices without recompiling
the interpreter. A Session retains its configuration snapshot; newly created
Sessions pick up file changes. Canonical Session `role`/`content` fields remain
part of its message contract, outside this payload interpreter.

The production rules unwrap a single successful result with a null error and
textual output, or the direct textual payload. Multiple/failed/unknown results
retain their JSON structure. Original emitted events and DB records are not
mutated; only Session's model-context copy is projected.

## Verification boundary

`formal_verification/src/experment_1/ToolResultJson.lean` interprets the same
JSON grammar and proves successful extraction selects the configured string,
matched missing text fails, and equal rule observations give equal output.
The fixtures prove direct, runtime-envelope and renamed/index-1 extraction for
arbitrary strings using the Lean kernel, without `sorry` or `native_decide`.
`ToolResultRuleFile.lean` checks the actual production JSON equals that fixture.

`package/sessions/tests/tool_result_projection_test.cpp` checks C++ conformance,
changed names/index, literal escapes, malformed configs, structured errors,
multiple results, restored history and presentation-field configuration.
`session_config_v2_test.cpp` covers the registry-to-Session/request path. These
are conformance tests, not a formal refinement proof of the C++ implementation
or its JSON parser; recursive display-field removal is tested in C++ and is
outside the current Lean extraction proof.
