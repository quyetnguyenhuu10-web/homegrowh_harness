# Data-driven provider usage: paths + formulas

The same C++ interpreter in `formula.cpp` evaluates `openai.json`,
`nanoGPT.json` and `deepseek.json`. No provider names, usage keys, or
arithmetic formulas are hardcoded in the interpreter.

## Contract

The caller explicitly selects a configuration file, endpoint key (for example
`chat_completions` or `responses`), and the **completed provider response
containing usage**:

```cpp
auto result = model_protocol::context_usage::evaluate_file(
    config_file_path, endpoint_name, provider_response);
```

Each endpoint has these properties:

- `usage_path`: an array of keys / nonnegative array indexes locating usage
  data inside the response, for example `["usage"]`.
- `fields`: canonical names mapped to ordered alternative paths relative
  to that usage object, for example `"prompt_cache": [["cache_read_input_tokens"],
  ["prompt_tokens_details", "cached_tokens"]]`. The **first present**
  non-null value is used. Other fields may be absent.
- `calculations`: names mapped to expression trees. `context` is mandatory
  and must resolve to a nonnegative integer. Calculated names must not
  overwrite an extracted field.

Supported expression nodes:

```json
{"ref": "prompt"}
{"const": 0}
{"add": [{"ref": "prompt"}, {"ref": "completion"}]}
{"subtract": [{"ref": "prompt"}, {"const": 1}]}
{"coalesce": [{"ref": "prompt"}, {"const": 0}]}
```

Expressions can nest. `coalesce` takes the first expression whose referenced
data is available; **0 is available, not missing**. A missing ref value
propagates absence through arithmetic. An unknown reference, wrong type,
arithmetic underflow/overflow, invalid operator or excessive nesting is an
explicit structured error — never a silent fallback. Arithmetic operates on
unsigned 64-bit integer token counts. No type coercion from strings or
floating-point numbers occurs.

The returned JSON object contains present canonical fields and evaluated
calculations, e.g. `{"prompt":100,"prompt_cache":80,"completion":20,
"context":120}`. Missing optional fields are **omitted**, not replaced with
zero; missing required `context` fails. `total`, when supplied, is preserved
as reported rather than treated as a replacement for the configured context
formula.

## Why it matters

- OpenAI Chat uses `prompt_tokens` and `completion_tokens`; Responses uses
  `input_tokens` and `output_tokens`. Its cached prompt tokens are already
  included in the input total, so do **not** add them again.
- DeepSeek reports cache hit/miss as a breakdown of prompt tokens. The
  configuration uses `coalesce` to prefer `hit + miss + completion` where the
  breakdown is available, otherwise `prompt + completion`.
- NanoGPT may use different cache/reasoning field spellings; alternative
  paths are declared in the JSON.

Changing any path, precedence of alternative paths or arithmetic expression
requires editing **only this JSON file**. `evaluate_file` reads the chosen
document on each call and contains no provider switch.

The standalone C++ test in `tests/context_usage_formula_test.cpp` verifies
the three on-disk files, six endpoint mappings, malformed inputs, cache
semantics, overflow, and a mutation of an on-disk rule between calls to the
**same executable**. `formal_verification/src/experment_1/UsageFormula.lean`
proves semantic noninterference for provider-independent expressions under
equal resolved inputs and data-only extension of a vendor registry. It does
not prove that the C++ code implements the Lean specification at the binary
level; runtime tests provide separate implementation evidence.

The current `package/sessions` hardcoded usage dispatch remains unchanged.
This module establishes a reusable generic public API; routing Session
through it would be a separate integration step.
