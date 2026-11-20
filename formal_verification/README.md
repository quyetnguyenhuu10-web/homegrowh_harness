# Experiment 1 — Protocol-independent model engine

This is a **Lean 4 formal model** of a possible declarative request builder and
tool-call interpreter. It does **not** replace the C++ Session parser and does
**not** prove the existing implementation correct.

## Engineering objective: minimal code for maximum provider coverage

**Only two things vary by endpoint:**

1. **Request/history DSL** builds the full request payload from configured
   inputs; history is still stored in the DB and converted before evaluation.
2. **Tool-call parsing DSL** locates, assembles and projects completed tool
   calls into the shared `id/name/arguments` representation.

Providers may encode their **advertised tool definitions differently**. That
does not matter to this experiment: parsing a model's tool call uses only the
response rule. The resulting canonical call goes to the **same existing local
tool runtime**, which retains its own tool registration and validation.
There is no additional provider-specific parameter conversion compiler.

`src/experment_1/VendorDispatch.lean` proves that a new vendor can be enabled
by registering a configuration, without changing the common request builder
or tool-call selector; new registrations preserve prior endpoint selection.
It also proves that equal normalized tool names and arguments produce equal
payloads for the same shared tool runtime.

`tests/experment_1/VendorDispatch.lean` exercises 7 endpoint configurations
from 6 vendors using those same algorithms and tests pure data-only extension.
The engineering goal is to minimize total implementation effort, **not** to
mathematically prove that no smaller DSL could exist. Further DSL primitives
should be justified by real provider formats they enable.

## JSON rules for tool extraction — independent of tool definitions

`src/experment_1/ToolRuleJson.lean` parses an actual JSON rule and extracts
complete tool calls from decoded endpoint responses. It accepts the rule,
response and a caller-owned ID scope; **there is no tool-definition input**.

## Bidirectional protocol history and shared DB schema (2026-10-10)

The two halves of the architecture are:

    completed protocol items -> inbound JSON decoder -> canonical message rows
    canonical message rows -> existing history JSON DSL -> target API history

The canonical subset is a sequence of user messages, assistant messages with
optional text/tool calls, and tool results keyed by call ID. It can be encoded
as one JSON-array field/column if desired. **The current SQLite implementation
stores events and reconstructs this canonical history projection on read**; this
proof does not assert that a physical column already stores that array.

- `src/experment_1/ProtocolHistoryRoundTrip.lean` is a generic interpreter for
  inbound JSON decoding rules (`cases`, `when`, `kind`, `emit`). `decodeHistory`
  produces canonical rows; `transcode` immediately invokes the **existing**
  `HistoryRuleJson.convertHistory` for the target. A missing/ambiguous required
  protocol mapping explicitly fails. Two arbitrary inbound protocols producing
  the same canonical rows necessarily produce identical target history, for
  **every** target history rule (`equal_db_implies_equal_target`).
- `tests/experment_1/ProtocolHistoryRoundTripCases.lean` demonstrates actual
  Chat/Responses JSON rules (including one assistant with two calls and two
  results), tool-only assistant, and optional DeepSeek Chat reasoning.
  `rules/history/inbound.json` is exported from these exact Lean JSON values
  by `InboundRuleFiles.lean`; **it is reference rule data**, not an assertion
  that production C++ already reads these inbound rules.
- `src/experment_1/CanonicalHistoryCodec.lean` independently proves an
  **unconditional typed round trip** for both protocol families, for *every*
  finite supported history and *any* list length of tool calls:

      decode format (encode format history) = some history
      transcode source target (encode source history) =
        some (encode target history)

  The typed subset requires each assistant row to emit a text item (even an
  empty text string) as a boundary, so adjacent assistant messages remain
  distinguishable. It excludes opaque reasoning, multimodal content, and
  native provider output shapes not yet represented by the inbound fixture.
  Theorems here use only standard Lean axioms (`propext`, `Quot.sound`), without
  `sorryAx` or `Lean.ofReduceBool`.

**Proof assurance distinction:** The generic algebra and typed round-trip
theorems are kernel-checked with no `Lean.ofReduceBool`. Concrete JSON witness
theorems use `native_decide` and therefore list `Lean.ofReduceBool` in the axiom
audit; they verify the specified decoded JSON examples, **not** a universal
refinement proof of the JSON interpreter. The real stream assembler, DB event
projection, native Responses content arrays, and C++ behavior need separate
conformance verification before claiming production end-to-end correctness.

## JSON-driven history conversion (added)

### Stateless Responses item replay (2026-10-20)

The JSON history DSL now includes `when_absent`. OpenAI Responses prefers
`assistant.response_item` (the unmodified completed item) and suppresses the
fallback text/function-call projection of the same item. This includes
`phase` and opaque `encrypted_content` without inventing reasoning when
the vendor omitted it. Other configured providers keep their independent
text/tool-call rules; a native-only reasoning row emits zero items for
DeepSeek/NanoGPT rather than an empty assistant.

`HistoryRuleJsonCases.native_responses_item_all` and
`native_responses_items_all` are universal kernel-checked proofs for every
JSON item and every finite list, including order and identity. The optional
reasoning and commentary-phase cases are also checked. These theorems concern
the Lean JSON evaluator, **not** a formal refinement of the native C++ stream
collector or SQLite projection; the latter are covered by independent
conformance/regression tests.

`src/experment_1/HistoryRuleJson.lean` implements a single provider-agnostic
interpreter of *actual JSON* rule values. It reads `rules[role]` and executes
ordered `emit` actions. Expressions use `const`, `path`, `optional_path`, and
`object`; actions can use `when_present` or `each`. Required missing fields
produce an explicit error. The `each` primitive is essential: one assistant
message containing two tool calls becomes two separate `function_call` input
items under OpenAI Responses, rather than one Chat `assistant.tool_calls[]`.

`tests/experment_1/HistoryRuleJsonCases.lean` contains JSON DSL documents for
Chat Completions, Responses, and DeepSeek Chat, evaluated against an identical
canonical conversation containing two calls and both tool results. It checks
the complete output arrays, mandatory-field failure, serialization and JSON
parse round-trip. Lean also proves for **arbitrary strings** that Responses
preserves tool call IDs, names, arguments, call ordering (two calls), user text,
and tool-result IDs and content. `convertHistory_cons` proves successful row
output precedes the rest of the conversation, and
`parsed_spec_same_interpreter` proves that parsing into the same JSON value
does not change the conversion algorithm.

**Boundary:** This establishes the expressiveness of the demonstrated JSON
DSL and the abstract Lean interpreter, **not** correctness of a C++ runtime,
nor compatibility with every provider mode. In particular OpenAI Responses
native reasoning items/opaque encrypted state are not reconstructible from a
plain `reasoning_content` string. DeepSeek thinking mode can require replaying
`reasoning_content` with tool calls. Database history must contain complete
tool-call IDs, names, arguments and matching `tool_call_id` in results.

The exact tested configurations are exported as standalone JSON files under
`rules/history/openai.json` (Chat Completions and Responses),
`rules/history/nanoGPT.json` (Chat Completions and Responses), and
`rules/history/deepseek.json` (Chat Completions and Responses). DeepSeek
Responses deliberately reuses the tested Responses text/function-call rules;
this does not prove support for opaque reasoning state. The test runner verifies their
contents against the Lean fixtures. To regenerate after editing the fixtures,
run `lean --run tests/experment_1/HistoryRuleFiles.lean --write` from
`formal_verification/` after building the dependent Lean modules.

Example rule for an OpenAI Responses-style completed response:

```json
{
  "items": ["output"],
  "where": {"path": ["type"], "equals": "function_call"},
  "id": ["call_id"],
  "name": ["name"],
  "arguments": ["arguments"]
}
```

By changing only the JSON paths and filter, the same interpreter extracts
Chat Completions `choices[0].message.tool_calls`, Anthropic `tool_use` items
within `content[]`, Cohere `message.tool_calls` and Gemini `functionCall`
objects in `candidates[0].content.parts[]`. The filter can match an exact
value (`where.equals`) or field presence (`where.exists: true`). When the
provider has no call ID, `id: null` requires a nonempty caller-owned scope
and produces a deterministic ID using the item position.

The runtime-facing packet uses the shape the repository's existing runtime
already accepts:

```json
{
  "id": "call-id",
  "type": "function",
  "function": {
    "name": "edit_file",
    "arguments": "{\"path\":\"src/a.txt\"}"
  }
}
```

Arguments that were JSON strings are strictly decoded, and existing JSON
objects/arrays are serialized into the same representation. No parameters
are renamed, defaulted or mapped using tool definitions. The runtime remains
responsible for tool registration, schema validation, authorization and
execution; parsing never grants permission or launches a process.

Theorems prove extraction keeps the exact subtree selected by the JSON rule,
rejects missing arguments, invokes the same interpreter for every decoded
rule, and preserves call ID/name/decoded arguments in the runtime packet.
`ToolRuleJsonCases.lean` tests literal JSON rule strings against five
provider-shaped response fixtures, including malformed cases.

The existing **C++ tool_runtime has not been changed** to read these JSON
rules. The Lean model proves feasibility and properties of the proposed
interpreter, not correctness of existing C++ code. A future C++ runtime can
receive the JSON rule as explicit data without depending on `model_protocol`
as a library, preserving the no-cross-library-dependency rule.

## Stronger verification: multiple independent provider families

The same request evaluator is exercised with these separately specified request
layouts, using one canonical input (including the same SQLite-origin history
snapshot):

| Endpoint family | Request layout exercised |
| --- | --- |
| OpenAI Chat Completions | `model`, system first in `messages`, `stream` |
| DeepSeek Chat Completions | compatible `messages` format |
| Mistral Chat Completions | compatible `messages` format |
| Cohere v2 Chat | chat `messages` |
| OpenAI Responses | `instructions` and `input` |
| Anthropic Messages | top-level `system`, `messages`, `max_tokens` |
| Gemini generateContent | `systemInstruction.parts`, `contents[].parts`; assistant role mapped to `model` |

The completed-call projection suite additionally exercises Gemini Interactions
and eight endpoint configurations across six vendors. It explicitly models
Gemini generateContent's lack of a server-issued call ID via a **nonempty
caller-supplied scoped identity**, instead of fabricating a server ID.

The streaming suites exercise seven endpoint configurations:

| Framing family | Protocol examples | Completion boundary |
| --- | --- | --- |
| Per-call events | OpenAI Responses, Anthropic Messages, Cohere v2 Chat | Explicit per-call end |
| Global completion | Gemini Interactions | Interaction completed, applied to known calls |
| Indexed delta batches | OpenAI Chat Completions, DeepSeek Chat, Mistral-compatible Chat | Choice `finish_reason=tool_calls` |

Fixtures include two interleaved tool calls, mixed tool/text events, fragmented
arguments, absent end events, malformed collections, missing keys, wrong paths,
and a mutation attempted after a completed call.

These are **synthetic executable Lean fixtures aligned to documented field
shapes**, not recorded real API traffic and not live integration tests.

Official protocol references (checked October 9, 2026):

- OpenAI Responses streaming:
  https://developers.openai.com/api/reference/resources/responses/streaming-events
- DeepSeek Chat Completions:
  https://api-docs.deepseek.com/api/create-chat-completion/
- Anthropic Messages streaming:
  https://platform.claude.com/docs/en/build-with-claude/streaming
- Anthropic tool argument accumulation:
  https://platform.claude.com/docs/en/docs/agents-and-tools/tool-use/fine-grained-tool-streaming
- Cohere v2 tool streaming:
  https://docs.cohere.com/v2/docs/tool-use-streaming
- Gemini Interactions tool streaming:
  https://ai.google.dev/gemini-api/docs/function-calling/
- Gemini generateContent request and history:
  https://ai.google.dev/gemini-api/docs/generate-content/text-generation
- Mistral function-call outputs:
  https://docs.mistral.ai/studio/conversations/function-calling

## Core principle

For every protocol description expressible by a fixed set of DSL primitives:

1. A request body can be built solely by evaluating a template over explicit
   input data. The engine need not know any provider-specific field name.
2. A completed tool call can be recognized and projected from endpoint-specific
   fields using declarative selectors. The engine need not know the provider.
3. Changing data/rules **within this DSL's expressiveness** does not require
   changing the interpreter. New behaviors outside its primitive set still do.

There are **two distinct jobs** for tool calls:

- **Framing:** Recognize start, argument-fragment, and end events using
  conjunctions of arbitrary field/path/value conditions. Route fragments by
  call key, preserve fragment order, then finish the call.
- **Projection:** Once the call is complete, use paths to extract its original
  id, name and arguments into one canonical representation.

Some protocols deliver several tool deltas inside one indexed array or signal
that *all* calls ended with a global event. Therefore `BatchFraming.lean` and
`GlobalFraming.lean` provide additional generic primitives for these cases.
The event paths and markers remain data supplied by each protocol.

Framing does not approve or execute tools. Authorization, ordering and tool
execution belong to Session; these semantics are outside this experiment.

## Proofs

| Lean module | Principal proven properties |
| --- | --- |
| `Request.lean` | Request field extension is compositional; unresolved required sources fail; appending field definitions preserves assembly meaning; equal sources produce equal results |
| `History.lean` | Arbitrary nested object/array templates, field selection and row mapping; history/current concatenation preserves order; missing history fails rather than silently substituting empty data |
| `ToolCall.lean` | Ready calls have nonempty id/name and pass the declared argument validator; committed calls cannot mutate successfully; **every successful finite explicit-end prefix without an end marker remains uncommitted**; fragment concatenation and event-list batching are associative |
| `ToolProjection.lean` | Completed-call extraction never manufactures a missing argument; extracted arguments equal the exact selected subtree; unrelated object fields do not change a direct selector |
| `Wire.lean` | Ambiguous phase matching is rejected; unrelated events are ignored; fragments routed under another call key cannot mutate the selected call |
| `BatchFraming.lean` | Batch collection selectors reject missing call keys, wrong collection types, and recognize declaratively configured global choice completion |
| `GlobalFraming.lean` | Global completion is detected from configured field predicates; unrelated events remain ignored |
| `ProtocolNeutrality.lean` | **For ANY two rules and input streams that normalize to the same canonical event list, interpreting them yields the same result.** Processing event lists is associative across partitions; arbitrary finite streams with other call keys do not mutate the selected call |
| `VendorDispatch.lean` | Fresh provider registration does not change existing endpoint resolution; tool payload semantics are independent of provider identity |
| `ToolRuleJson.lean` | Decodes actual JSON selection rules; extraction preserves arguments and runtime packets preserve ID, name and decoded argument JSON |
| `HistoryRuleJson.lean` | Executes JSON history projections with one-to-many expansion, ordered emission, explicit missing-field failures and parser-independent interpretation |
| `ProtocolHistoryRoundTrip.lean` | Generic JSON inbound rules normalize completed protocol items to shared history; canonical agreement implies identical target history; decoder errors propagate |
| `CanonicalHistoryCodec.lean` | Kernel-proved two-way round trip and Chat/Responses cross-protocol conversion for every supported finite typed history and arbitrary call-list length |
| `ToolResultJson.lean` | JSON-selected tool-result text, matching-rule soundness, explicit missing-text failure and equivalence under changed field names/indices |

`tests/experment_1/` contains twelve executable Lean suites:
`Examples`, `RequestProviders`, `CompletedProviders`, `StreamProviders`,
`BatchProviders`, `ProtocolEquivalence`, `VendorDispatch`,
`ToolRuleJsonCases`, `HistoryRuleJsonCases`, `UsageFormulaCases` and
`ProtocolHistoryRoundTripCases` and `ToolResultJsonCases`. All use
the *same* interpreter.
The equivalence suite tests two deliberately unrelated JSON wire layouts and
instantiates the universal representation-independence theorem, conditional
on the selectors producing equal canonical event sequences.

## Run

### JSON-selected tool results

`ToolResultJson.lean` adds a reference interpreter for the tool-result rule
grammar: ordered `when` predicates, `text` paths, and configured presentation
field names. `extract_sound` proves any successfully extracted string belongs
to a matching configured rule and equals its selected text. Missing/non-string
text in a matched rule fails. `rule_observation_equivalence` proves renamed
fields or moved indices require no new evaluator when rule observations agree.

`ToolResultJsonCases.lean` kernel-proves direct, runtime-envelope and completely
renamed/index-1 extraction for **arbitrary strings**. The production rule file
`../configs/tool_results.json` is compared against those exact JSON fixtures
by `ToolResultRuleFile.lean`; it is not a separate unverified configuration.
These new theorems use neither `native_decide` nor `sorry`. The C++ interpreter
is covered by owner conformance tests, not a formal refinement proof. The Lean
proof covers extraction, not recursive presentation-field removal or the
external JSON parser/transport. See the tool-results module README.

Requires Lean 4 v4.21.0 (see `lean-toolchain`).

```powershell
cd D:\homegrowh_harness
& .\formal_verification\tests\experment_1\run.ps1
```

Or pass the absolute Lean executable path:

```powershell
& .\formal_verification\tests\experment_1\run.ps1 -LeanExecutable "C:\path\to\lean.exe"
```

Compiled `.olean` files are written to `formal_verification/.build`, which
is ignored by Git. Lean rejects failed proofs and failing `#guard` tests.

## Assumptions and boundaries — what is **not** proven

- DSL configuration files must be supplied by a trusted loader. The history
  conversion tests use Lean's real JSON literals and parse/serialize round-trip;
  they do not prove an external C++ JSON parser or file path resolver correct.
- SQLite history is read as a consistent snapshot and supplied as a JSON-like
  input. Database persistence/transactions are **not** modeled.
- Tool-call framing receives ordered decoded event records. Its call key is
  stable, and callers route each tool independently. These are requirements
  for an integration, **not conclusions** of these proofs.
- The external `validate : String → Bool` must actually decide the right
  argument-completeness/schema property. Lean proves soundness *relative to*
  that predicate, but not the correctness of any C++ JSON parser.
- The streaming `explicitEnd` example commits only when a configured end
  event arrives. If an endpoint supplies no reliable end marker, another
  well-defined completeness rule and corresponding proof will be necessary.
- Framing selectors can reject mismatched events and detect an overlap of
  start/fragment/end predicates; they cannot prove arbitrary real-world
  provider documentation accurately describes the events actually received.
- Some providers emit tool arguments in a start event, use alternative global
  completion event spellings, or have tool-specific content block types. These
  variants require additional declarative rules/primitives and more fixtures
  before full vendor conformance can be claimed.
- Interleaving isolation relies on the provider's routing key being stable
  across the call lifetime. A bad DSL key path can still misroute events.
- Arguments may be an already-decoded JSON object or a string of JSON bytes;
  turning the latter into a validated JSON value is an external obligation.
  The sample Lean validators prove *relative* readiness, not full JSON syntax
  or schema validity.
- No network transport, credentials, cancellation, SSE decoder, content
  compaction, tool authorization, or C++ implementation refinement is proven.

Next integration milestone: connect a production inbound decoder to the current
`lib/model_protocol/src/database/event_projection.json` and complete the
response-item/SSE adapter, including native Responses structured text and
reasoning payloads; compare C++/TypeScript behavior with these Lean reference
rules rather than assuming the proofs already establish implementation equivalence.

## Two stable provider tools: Load and Execute

`UniversalToolDSL.lean` verifies each child of an `Execute.calls` batch.
The trusted router preserves `{"tool":"mcp_alias","data":{...}}` exactly.
The provider sees one `Execute` call/result pair, while native child IDs
are derived from its call ID and batch index. The field selectors are in
`rules/tool_dispatch/universal.json`.

`Load` and `Execute` are the **only provider-visible tools**, both fixed:

```json
Load({"action":"list_mcp"})
Load({"action":"mcp","servers":["connected-server-id"]})
Load({"action":"native","group":"computer_use"})
Execute({"calls":[
  {"id":"one","tool":"ComputerScanWindows","data":{}},
  {"id":"two","tool":"mcp_server_tool","data":{"arbitrary":"original arguments"}}
]})
```

`Load(action=list_mcp)` returns the connected server list directly in its result.
`Load(action=mcp)` returns the selected server aliases and `definitions` containing
their complete normalized schemas, with `function.parameters` equal to the
server's original `inputSchema`. `Load(action=native)` returns the group
and its definitions as readable text with full JSON schema. No log files,
schema paths or dynamically appended provider definitions are needed.
The provider-facing tool definitions never gain dynamic MCP or optional native
tool definitions; the Session-owned execution catalog does.

Kernel-checked Lean theorems prove lossless JSON `data` and call-ID
projection, exact trusted route targeting, unknown-route rejection, arbitrary
MCP schema preservation, independent manager result schemas, and unchanged
provider tool definitions when the modeled catalog grows. Test fixtures cover
complex nested MCP fields, Computer Use, Extension and missing/invalid data.
The child DSL and actual production `Load`/`Execute` definitions are checked by
`UniversalToolRuleFile.lean`, with `UniversalToolAxiomAudit.lean` rejecting
`sorryAx` and `Lean.ofReduceBool`.

Run `tests/experment_1/run-universal.ps1` with Lean 4 v4.21.0.
The formal model does **not** prove the C++ router, permission checks,
extension Host approval or real MCP transport correct; those must be verified
by native integration tests. Model-specific support for non-strict, open JSON
function arguments remains an integration requirement.
