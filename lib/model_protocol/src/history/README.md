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

A role maps to an ordered array of actions. Each action has emit plus at
most one of:

- when_present: emit once if the path exists in the history message, including
  when the selected value is null.
- each: the selected history array is mapped to zero or more items in order;
  each item becomes the root for evaluating emit. Missing arrays emit nothing,
  but present non-array values are errors.

Actions without either condition emit once. Missing required paths, malformed
rules, unrecognized roles, nonarray history, and ambiguous action options
produce structured errors. The entire configuration for the chosen endpoint
is validated before processing history; a failure returns no partial output.

## Proof boundary

The JSON documents in this directory are copies of the corresponding Lean
experiment fixtures. The C++ conformance test verifies that both copies
match and exercises their behavior; the Lean proofs verify properties of the
abstract JSON interpreter and two-tool-call mappings. Neither constitutes
a formal refinement proof of the C++ implementation against Lean.

Converting history is separate from request-envelope construction and cannot
invent missing original provider state. In particular, Responses reasoning
items, multimodal content, encrypted state, and future protocol variations
need explicit additional rules and verification before claiming compatibility.
