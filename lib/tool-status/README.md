# Tool status JSON DSL — version 1

**Đã triển khai:** [Execute `statusMessage` — phạm vi Tool Status và SDK renderer](../../docs/EXECUTE_REASON_PRESENTATION_SCOPE.md).
Execute mới bắt buộc có top-level `statusMessage`; lời gọi lịch sử thiếu statusMessage/reason
tiếp tục theo UI cũ. Metadata chỉ phục vụ trình bày; `calls[]`, Session,
Dispatcher và Tool Executor giữ nguyên.

**Location:** `lib/tool-status`, package `@hh/tool-status`. This standalone
SDK has no runtime, peer or local `file:` dependencies. Applications consume its
public ESM/types and `@hh/tool-status/tool_status.json` resource, not its source.
There is one rules owner; do not duplicate the DSL under a Host or renderer.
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
  tool result content. `TerminalRun` projects `nativeCommands[]` with one
  unique `terminalId` per native process; the native command is always
   `commandId=1`, not a second UI identity;
  `TerminalManager` projects the independent `terminalStates[]`. A
  `TerminalInput` receipt uses the `ordinary` lifecycle and `action=input`;
  it acknowledges queued stdin without attaching terminal history. A
  `TerminalRun`/`TerminalWrite` result may bind each
  `terminalId` to the original `callId`, but it **must not**
  mark the bubble completed. Completion requires an ordered-delivery ACK
  after the native final PTY frame with the matching
  `(conversationId,terminalId)`. A failed command creation with no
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

## Independent npm lifecycle

Requires Node 24+ and npm; no Bun, React, Host, Session or native executables.
From `lib/tool-status`:

```powershell
npm ci
npm run typecheck
npm run build
npm test
npm pack --dry-run
npm pack
```

Build only produces ESM, declarations and a byte-identical copy of the source
`tool_status.json` in `dist/`. The tarball includes only `dist/`, package metadata
and README, not source/proofs/dev dependencies. Install the resulting `.tgz`
from an independent consumer with `npm install <tarball-path>`.
`private: true` prevents accidental registry publication. Installation, building
and application distribution are distinct steps; build does not install or
modify consumers.

Public API is unchanged: `createToolStatusParser(document)` exposes `parse`,
`normalize`, `project`, `hasTool`; `stepLifecycle`, `uint64`, `getAt`, `object`
and the existing structural types remain exported. JSON-boundary error capture
is SDK-owned and retains the six HHError fields and nested native metadata.
An already valid six-field error is forwarded by reference. This is not the
application's general normalizer; Host/Plugin Loader continue using their
canonical error contract unchanged.

For local Chat Workspace integration, run `npm run chat:install -- --plan`,
then `npm run chat:install` at repository root. The application installer builds
the SDK, installs its packed copies into the dispatcher/composition/launcher,
then builds the dispatcher against the installed public package. App builds
never rebuild this SDK or import its private source. After changing SDK code
or rules, bump its version, build, and reinstall the packed artifact before
building the app.

## Current verification

From this directory, run:

```powershell
npm run verify
```

`npm test` builds the TypeScript interpreter, validates the DSL, canonical
snapshot/result identities, Execute children, MCP origin, media, structured
errors and terminal lifecycle fixtures. Artifact/boundary tests assert that the
package needs no application dependencies. An isolation test packs a real
local tarball and installs it **offline**, with scripts disabled, in a fixture
outside the checkout. It exercises public ESM, declarations, JSON resource and
lifecycle operations. If temp is redirected inside the repository, this test
fails explicitly; set `HH_TOOL_STATUS_TEST_TMP` to an existing writable external
temp directory when needed. No test silently skips this boundary.

Renderer compatibility is application-owned: the Chat Workspace command
`npm --prefix package/chat-workspace run test:tool-status-contract` checks the
53 renderer names against the installed **public** UI type and all 52 native
DSL tool names (including UI-only Execute metadata). UI-owned `cancel`,
`retry` and `summary` cannot fabricate native calls;
several historical terminal aliases share a renderer. The SDK neither reads
React source nor owns React, storage, scheduling, ACK delivery or process
lifecycle. These tests do not prove durability or Message Hub delivery.

`npm run verify:lean` separately kernel-checks the proofs and executes
runtime/reference differential cases. `npm run verify` runs both npm tests and
Lean; plain `npm test` does not claim Lean verification.

`pending` declares presentation placeholders for result-dependent fields before
a result exists; a pending `success` value is not an execution result. Result
envelopes (including nested `{value,error}` pairs) use the paths and policies
declared in JSON. Terminal history remains a separately bound source.

Kernel theorems cover selector typing, identity and lifecycle conditions.
Differential tests compare the actual deployed JSON in Lean and TypeScript;
they are not a formal refinement proof of arbitrary TypeScript. Lean 4.35.0 is
pinned by `lean-toolchain` and never runs on the hot path.

The deployed DSL's `events.result.image` selector now preserves every matching
`input_image.image_url` in order as `images: [{src}]`. `view_image` projects all
images to its grid; `ComputerScreenshotWindow` still uses the first `imageSrc`.
Both live results and DB restore use the same parser. Image
bytes are never re-read from a filesystem path or fetched again from a URL.
The original multimodal parts remain unchanged in the database. The Lean
reference executes the same media selector and is compared with the runtime.
