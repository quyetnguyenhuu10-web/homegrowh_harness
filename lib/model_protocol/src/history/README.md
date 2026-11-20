# History conversion (JSON DSL)

This module is an independent part of model_protocol, alongside
context_usage, tools_use, and endpoint_client. It transforms canonical,
already-assembled history messages into the input items expected by an
endpoint. It does **not** read the database, build HTTP requests, choose
providers, execute tools, or depend on Session.

Public API (declared in include/model_protocol):

```cpp
model_protocol::history::convert(config, "responses", history);
model_protocol::history::convert_file("path/to/openai.json", "chat_completions", history);
```

Both return Result<nlohmann::json> with the converted **array** on success.
The caller chooses the configuration file and endpoint; it also owns the
top-level request envelope (e.g., messages vs input). convert_file reloads
the file on each call. The input array and configuration are not mutated.

## Placement

- src/history/convert.cpp: common rule interpreter, with zero provider-specific
  branches or fixed provider paths.
- src/history/openai.json: chat_completions and responses rules.
- src/history/nanoGPT.json: NanoGPT OpenAI-compatible chat_completions and
  responses rules. The canonical text/tool-call subset uses the same rule
  shape as OpenAI; this is a separate, independently selectable config file.
- src/history/deepseek.json: chat_completions rules, preserving optional
  reasoning_content.
- src/history/antigravity.json: Responses rules for the Antigravity extension's
  local Responses gateway. Text and inline images remain canonical Responses
  content; tool call IDs and native thought signatures survive history replay.
- tests/history_conversion_test.cpp: positive and negative C++ conformance
  cases, including a comparison to the Lean-verified rule documents in
  formal_verification/rules/history/.

## JSON grammar

```json
{
  "responses": {
    "rules": {
      "assistant": [
        {
          "when_present": ["content"],
          "emit": {
            "object": {
              "role": {"const": "assistant"},
              "content": {"path": ["content"]}
            }
          }
        },
        {
          "each": ["tool_calls"],
          "emit": {
            "object": {
              "type": {"const": "function_call"},
              "call_id": {"path": ["id"]},
              "name": {"path": ["function", "name"]},
              "arguments": {"path": ["function", "arguments"]}
            }
          }
        }
      ]
    }
  }
}
```

An expression is exactly one of:

- const: emit the literal JSON value.
- path: select a mandatory value by a JSON path (array of string keys and
  nonnegative integer indexes).
- optional_path: omit an output *field* if missing. A present null stays null.
- object: recursively construct fields from expressions.
- map_if_array: evaluate `source` as an expression, pass it through unchanged
  when the result is not an array, or map each array element using ordered
  `cases`. Each case has `when: {path: [...], equals: <JSON value>}` and an
  `emit` expression evaluated against that element. The first matching case
  wins. An optional `otherwise` expression handles unmatched array elements;
  without it, unmatched elements produce a validation error. The vendor chat
  rules use `otherwise: {"path": []}` to preserve already formatted Chat
  Completions content parts and additional part types. Required paths in
  explicitly mapped parts remain required, with no implicit value repair.

For example, `chat_completions.rules.user[0].emit.object.content` in each
vendor history config uses `map_if_array` to convert canonical
`{type:"input_text",text:"..."}` into `{type:"text",text:"..."}` and
`{type:"input_image",image_url:"data:..."}` into
`{type:"image_url",image_url:{url:"data:..."}}`. Image data URLs remain
unchanged. The corresponding Responses rule keeps `{"path":["content"]}`,
so the original canonical array passes through byte-for-byte at the string
level. Ordinary text strings are unchanged on both endpoints.

A role maps to an ordered array of actions. Each action has `emit` and
an optional `when_absent` guard, plus at most one of:

- when_present: emit once if the path exists in the history message, including
  when the selected value is null.
- each: the selected history array is mapped to zero or more items in order;
  each item becomes the root for evaluating emit. Missing arrays emit nothing,
  but present non-array values are errors.
- when_absent: skip the action when its path exists (even if the value is
  explicit null). Works with `when_present` or `each`; never manufactures
  optional provider data. On OpenAI Responses, `response_item` preserves
  original phase, encrypted reasoning and tool call metadata as one opaque
  item. DeepSeek and NanoGPT rules intentionally project only fields they
  support, and omit native-only reasoning when no matching rule exists.

Actions without conditions emit once. Missing required paths, malformed
rules, unrecognized roles, nonarray history, and ambiguous action options
produce structured errors. The entire configuration for the chosen endpoint
is validated before processing history; a failure returns no partial output.

## Proof boundary

The OpenAI, DeepSeek and NanoGPT JSON documents are copies of their corresponding
Lean experiment fixtures. The Antigravity rule file is independent and has C++
conformance tests, but has no matching Lean proof fixture. The C++ conformance
test verifies that the three proof-backed copies match and exercises their
behavior; the Lean proofs verify properties of the abstract JSON interpreter
and two-tool-call mappings. Neither constitutes
a formal refinement proof of the C++ implementation against Lean.

Converting history is separate from request-envelope construction and cannot
invent missing original provider state. OpenAI Responses replays native
reasoning and encrypted state only when these items were actually collected
from the upstream completed response. New multimodal part types and additional
protocol variations still require explicit rules and conformance verification.

## Replaying model-generated images

OpenAI Responses `assistant` rules preserve original provider-native
`response_item`s unchanged. For canonical assistant content arrays containing
images, the rules convert `input_image` parts into top-level
`image_generation_call` items with `id`, `status`, and Base64 `result`.
Responses does not permit `input_image` within assistant output content.
Canonical history and original image assets remain untouched.

The Session materializes `hhasset:` references before the C++ history
conversion. Database-only history projection may retain an `hhasset:` symbol;
that intermediate representation is **not** ready to send to a provider.

The generic DSL supports `array` (array constructor), `choose` (case dispatch),
`after` (substring after a delimiter; its optional `on_missing.preserve_prefix`
can preserve only a configured symbolic reference prefix),
`concat` (string concatenation), `hash64` (64-bit FNV-1a over UTF-8 bytes,
16 lowercase hex characters), `root_path`/`optional_root_path` (the original
message during a per-part `each`) and `when_type` (`array` or `not_array`
selection). The C++ and TypeScript interpreters use the same operators and
provider-specific output schemas live only in JSON rules.

Generated image fallback IDs are locally reconstructed, not server-issued.
The original `response_item` always takes priority when available, preserving
its native ID, phase and opaque reasoning state.
