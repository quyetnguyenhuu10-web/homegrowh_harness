# Tool status JSON DSL — version 1

**Location:** `host/desktop/lib/tool_status`. This is the only tool-status
DSL package used by Desktop; do not duplicate it under `host/desktop/src/lib`.
The deployed declarative contract is `tool_status.json`, interpreted by
`src/tool_status.public.ts` and the Lean 4 reference implementation
`Reference.lean`. `Proofs.lean` defines and proves state/identity invariants.
Desktop's `event_dispatcher` composes this package; UI rendering, DB
persistence and Message Hub delivery remain separate responsibilities.

## Input and vendor boundary

`source=sessions_v2, type=tool_snapshot|tool_result` is the **canonical native
EventPort** format from `package/sessions_v2/src/session/streaming_turn.cpp` and
`package/sessions_v2/src/tool/tool_call.cpp`. It already follows the
vendor-specific streaming parser selected by `configs/model_protocol.json`.
Thus `vendor: "*", endpoint: "*"` means *all providers after native
normalization*, **not** arbitrary provider SSE structures. Do not add copies
of these UI rules for DeepSeek/OpenAI/Responses when their canonical inputs
are identical. A new raw wire format first needs normalization in the Session
provider protocol.

## Semantics for the Lean 4 and TypeScript interpreters

- The `events` rules first identify native events and read their immutable
  identities. `snapshot.ready=true` **is not sufficient alone**: require a
  nonempty `callId`, name, decoded arguments object, and valid required
  fields of that tool before emitting **running**. `ready=false` is still a
  draft, not a running UI row. Do not confuse provider `tool_ready` with
  PTY completion.
- A `result` must have the same `data.call_id` and
  `data.result.tool_call_id`. Extract a JSON string from
  `data.result.content`, or the first `input_text` part of a multimodal
  array, never from image bytes. Parse JSON when valid; otherwise treat plain
  text as `value.output`. For `results[]`, **any failed record wins**;
  otherwise take the first non-null object value. The explicit `allowArrays`
  option retains an array when no object value exists (native window scans).
  Missing content or malformed
  identities are errors, not empty-success fallbacks.
- The decoded environment contains `arguments` (a JSON object), `value`
  (object, array or null), `result` (`{success,value,failureMessage,error}`),
  `tool_name` (the canonical function name), `item` (current array element),
  and `terminal_history` (a separate, late-bound Host source).
- Each `tools[name]` selects an exact UI `renderer`, an optional
  `extends` template and tool-specific `fields`. Expressions have **one**
  primary form: `literal`; `from + path` / `paths`; recursive `object`;
  `array + item`; or conditional `choose.when/then/else`. Static path
  segments are JSON keys or nonnegative array indices. `paths` picks the
  first value satisfying the declared type; absent optional fields are
  omitted, absent required/invalid fields fail, `default` is an explicit
  replacement, `nullable` permits null, and `when/otherwise` guards a
  whole expression. Named transforms are finite operations interpreted by the
  runtime and Lean reference, **not arbitrary executable expressions**.
- `terminal_history` is a **deferred source**, never parsed from model-facing
  tool result content. A `TerminalRun`/`TerminalWrite` result may bind
  `terminalId` + `commandId` to the original `callId`, but it **must not**
  mark the bubble completed. Completion requires an ordered-delivery ACK
  after the native final PTY frame with the matching
  `(conversationId,terminalId,commandId)`. A failed command creation with no
  native command has a separate finalization rule.
- `uiOwned` lists presentation-only tools with no Session tool call. Unknown
  function names are **not** silently projected as another renderer.
  Valid unmapped calls (for example LoadTool) remain persisted/correlated but
  have no visual row, and do not block later mapped tools.

The DSL only describes **projection and completion rules**. It does not own
React handles, DB storage, message-hub delivery, the chosen conversation,
or model-context projection. The Host must correlate
`(conversationId, turnId, callId)` to the durable bubble row and later attach
`(conversationId,terminalId,commandId)` for Terminal History. PTY history is
display-only and is not included in model context.

## Current verification

From this directory, run:

```powershell
npm run verify
```

Verification builds the TypeScript parser, checks all **42 UI renderers**
(40 native tool-renderer names plus `cancel` and `summary`, which are
UI-owned), validates selector/result/terminal fixtures, kernel-checks Lean
proofs, and performs runtime/reference differential testing. The JSON contains
43 native tool names because some legacy Terminal actions share one renderer.
These tests do not prove durability or Message Hub delivery.

`pending` declares presentation placeholders for result-dependent fields before
a result exists; a pending `success` value is not an execution result. Result
envelopes (including nested `{value,error}` pairs) use the paths and policies
declared in JSON. Terminal history remains a separately bound source.

Kernel theorems cover selector typing, identity and lifecycle conditions.
Differential tests compare the actual deployed JSON in Lean and TypeScript;
they are not a formal refinement proof of arbitrary TypeScript. Lean 4.35.0 is
pinned by `lean-toolchain` and never runs on the hot path.

Version 0.2 preserves the first matching `input_image.image_url` using the
deployed DSL's `events.result.image` selector. The normalized `imageSrc` is
projected to `ComputerScreenshotWindow.image.src` and `view_image.src`; metadata
stays separate. Both live results and DB restore use the same parser. Image
bytes are never re-read from a filesystem path or fetched again from a URL.
The original multimodal parts remain unchanged in the database. The Lean
reference executes the same media selector and is compared with the runtime.
