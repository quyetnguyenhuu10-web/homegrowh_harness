# Source boundary remediation batches

## Batch 1 — declaration contracts in headless SDKs

Scope: `package/chat-presentation-core`, `package/composer-selection-core`,
`package/chat-client`. The source checker and its rules are unchanged in this batch.
No allowlist, baseline, suppression, runtime wrapper or Shared Leaf relabeling.

### Changes and ownership

- Presentation Core and Composer Selection Core: `CoreError` now lives in a
  declaration-only `src/error.types.ts`. Root facades export the type from that
  contract, not from the runtime `error.ts` leaf. The leaf imports the type only;
  its validation-error constructor body and six-field envelope are unchanged.
- Chat Client: `ResyncChanges` and `SendDispatch` now belong to the existing
  declaration-only `types.ts` port contract. `state.public.ts` no longer imports
  a type from another runtime Public implementation (`resync.public.ts`).
- Root type exports now explicitly use `export type`, including `export type *`
  for `types.ts`. `send.public.ts` and `resync.public.ts` retain type re-exports
  for compatibility. Public package names, runtime exports, signatures, wire
  fields, storage keys, scheduling, timestamps and native lifecycle are unchanged.

No runtime function body was modified. No dependency, installed package, package
version or build artifact was changed. Normal release/build/reinstall remains a
separate caller operation, not part of this source-only remediation.

### Source verification

| Scope | Before | After |
| --- | ---: | ---: |
| Entire repository | 3,873 | 3,855 |
| Chat Presentation Core | 1 | 0 |
| Composer Selection Core | 1 | 0 |
| Chat Client | 3 | 1 |

18 findings removed, 0 new findings in a full-graph comparison by rule/file/message/
evidence (line movement is not treated as a new finding). Four are direct selected
source/role issues; the rest are dependent witness paths through SDK facades.
This is not a claim that 18 runtime bugs were found/fixed, nor that the whole repo
passes. `check:source` correctly still exits 1 for the remaining repository findings.

The remaining Chat Client finding is `index.ts -> mcp_references.ts` (root facade
exposes a private leaf). It requires a separate public-operation ownership design,
not a type move or simply changing the file suffix. Host protocol/support and C++
source migrations remain outside this batch.

No-emit TypeScript checks PASS for all three SDKs. Source lint: 23 files, zero
warnings/errors. No application tests, SDK tests, tarball consumers, builds,
artifact verification, deployment or restart were performed.

```powershell
npm run typecheck --prefix package/chat-presentation-core
npm run typecheck --prefix package/composer-selection-core
npm run typecheck --prefix package/chat-client
npm run check:source -- --max-diagnostics 0
```

The last command is expected to remain red until other source groups are migrated.

## Batch 2 — C++ MCP runtime support headers

Scope: `package/mcp_runtime/src` and the package's authored CMake source list.
The live source snapshot at the start of this batch contained 3,856 findings;
counts are measured afresh, not assumed from an older report.

### Changes and ownership

- Added `run.connection.support_public.h` and `run.rpc.support_public.h`, each
  containing only its own support declarations and consuming the state contract.
- Each support `.cpp` now includes its own header, not `run.public.h`.
- `run.public.cpp` explicitly includes both owned support headers and the state
  representation. Support-to-support orchestration was not introduced.
- Split the former mixed private header: state/resource definitions moved unchanged
  to `run_state.shared_leaf.h`; support declarations moved to their corresponding
  support headers; the obsolete `run.public.h` was removed.
- Shared Leaf is used only for the existing common non-copyable resource/type
  representation, not renamed workflow. Source comments record why merging groups,
  sequencing an operation or private copies cannot replace that shared identity.
  No support function declaration or body is hidden in the shared header.
- CMake lists the headers; the three compiled `.cpp` units, native link dependencies
  and C++ standard remain unchanged.

### Verification and honest remaining findings

| Scope | Live before | After |
| --- | ---: | ---: |
| Entire repository | 3,856 | 3,844 |
| MCP runtime owner | 21 | 9 |

Net decrease: 12 findings. Comparison records 15 removed diagnostic records and
3 records relocated with the unchanged `mcp_client::Connection` member into the
state header. These three are NOT claimed as fixed or suppressed. No new findings
were introduced outside the selected owner. Checker hashes are unchanged; no rule,
allowlist, baseline or suppression was edited.

Source-only assertions verify:

- Namespace/function bodies of `run.public.cpp`, connection support and RPC support
  match the pre-edit snapshot byte-for-byte after the include section.
- The aliases/Server/State definitions are preserved byte-for-byte when relocated.
- Each support has and includes its own header; neither support header includes
  another support/Public header; the shared state contains no support prototypes.
- Header-pair, own-header, support-owner, Shared Leaf justification and dependency
  cycle findings are absent in this selected owner after the refactor.
- `git diff --check` passes.

No compilation, native/runtime tests, artifact inspection, deployment or restart
was performed. Source preservation is not a claim of compiler/runtime verification.

Nine findings remain: two records concern the real direct support call to the
independent `mcp_client::parse_server_config` Public operation. Seven concern
conservative class/type/method bindings, including a plain `Connection` field and
`message_hub::Client::connect`, whose public declarations have been inspected in
source. Those require a parser/binding review rather than changing valid source
to satisfy a mistaken private-implementation association. No callbacks/wrappers
were added to obscure the remaining dependencies.

Run `npm run check:source` to inspect current results; whole-repository PASS is not
claimed. Package details: `package/mcp_runtime/README.md`.

## Batch 3 — C++ class declaration recognition and Shared Leaf review

Date: 2026-11-04. Initial full source-only audit: **3,705 diagnostics** over
1,573 authored source files. This snapshot is separate from older documented
3,873/3,855/3,844 runs; do not combine those counts as one continuous trend.

### Analyzer correction (not a source-code violation fix)

The conservative C++ lexer in `scripts/architecture/source_cpp.mjs` had treated
ordinary class-scope member/friend declarations as function invocations. For
example, `friend Session register_session(SessionConfig&&);` in the public
contract was being connected to its out-of-line implementation, making valid
contract declarations look like implementation dependencies. The false edge
then caused many secondary `INDIRECT_SOURCE_BOUNDARY` diagnostics.

Member declarations are now recognized without adding their class method names
to the free-function symbol table; actual free `friend` declarations still
provide their declaration identity. Destructor definitions are not modeled as
free-function implementations. Calls inside default member initializers remain
visible to the checker. The existing role/owner/indirection checks and all
their fail-closed rules are unchanged: no baseline, allowlist or suppressions.

An intermediate full audit after the initial class-prototype correction was
**3,705 → 3,256** (net 449 fewer reports). Further parser refinement and
concurrent source-owner remediation were subsequently performed, so later
whole-repository reductions must **not** all be attributed to parser changes.
The self-check contains successful member/friend/constructor/destructor probes
and a negative inline member-initializer dependency case; **55 probes PASS**.

### Additional scoped corrections

- `lib/session-runtime-v2/src/error.shared_leaf.ts` and
  `uint64.shared_leaf.ts` now document the actual stateless shared invariant,
  why independent callers need it, and why moving it into one leaf or Public
  sequencing would change the boundary. These comments require human review;
  merely having markers does not prove that the Shared Leaf design is right.
- `scripts/architecture/type_contract_codemod.mjs` no longer shadows its
  helper named `replacement` with a local variable. This is a lexical rename,
  not a transformation behavior change.

`npm run verify:quick` subsequently passed **17/17** existing profile checks;
`npm run lint:ts:syntax` reported zero findings; and
`npm --prefix lib/session-runtime-v2 run typecheck` passed. Strict source-only
audit still fails, by design, until genuine boundary debt is resolved. These
checks do not substitute for native compilation, semantic integration tests or
manual architecture review.

## Batch 4 — Tools SDK public ownership and shared primitives

Scope: `package/tools/**`, with no checker edits or baseline/exemption change.

### Changes

- `src/index.ts` and `src/registry/index.ts` are explicit export facades;
  their prior assembly/orchestration responsibilities now have named Public
  entry files (`tools.public.ts` and `registry/registry.public.ts`).
- The Computer Use result adapter is exposed through its Public owner instead
  of exporting an unlabeled private implementation.
- Tool result/error/binary and executable-tool shared contracts have explicit
  ownership, with type-only contracts kept separate from runtime dependencies.
- The image-asset limit primitive and the affected tool-domain imports have
  been adjusted to avoid unauthorized leaf-to-leaf dependencies. This does not
  establish that *all* per-tool orchestration boundaries are correct.

### Measured result

| Scope | Before | After |
| --- | ---: | ---: |
| Tools owner strict source findings | 221 | 115 |

Net reduction of **106** owner findings. The remaining 115 are 104
`SOURCE_ROLE_BOUNDARY` and 11 `FACADE_HAS_IMPLEMENTATION`, primarily legacy
per-tool index and implementation composition that needs a separately reviewed
Public/leaf redesign. Treating a file rename as sufficient without changing
responsibility would be inappropriate.

`npm --prefix package/tools run typecheck` and scoped Oxlint (72 source files,
zero warnings/errors) passed. Nine targeted functional suites passed:
process runtime, shell, executable tools, read/write files, refactor contracts,
view image, Computer Use result, and model text. The full Tools test command
still fails on an existing expectation mismatch: `tests/public_api.ts` expects
`TerminalWrite`, while the already-existing public API exports `TerminalInput`.
The remediation did not silently change either public runtime behavior or the
test's expectation to hide that mismatch.

## Batch 5 — Sandbox C++ public contract and error boundaries

Scope: `lib/sandbox/**` and one stale link in root `CONTRACT.md`. The strict
checker/rules were not changed for this C++ source refactor.

### Changes

- Error/Result declarations moved to the public declaration-only
  `include/sandbox_error_contract.h`, instead of public headers reaching into
  `src/error` implementation details. The error object remains the same six-field
  causal envelope.
- Genuine schema/error construction shared by independent native leaves lives
  in `error.shared_leaf.h` with specific justification and alternatives.
  The redundant Windows error wrapper was removed and native failure sites
  call the same underlying error constructor directly.
- Public registry/permission contract declarations now reside in the public
  include surface; private registry and apply-access headers no longer leak
  into that umbrella. Same-owner Public entries own process/access operations
  explicitly; CMake's source list was aligned.
- `apply_access` invokes the validated independent native permission leaf
  instead of nesting a registry Public operation inside another Public API.
- Updated the corresponding root contract reference to the new public header.

### Measured result and validation

| Scope | Before | After |
| --- | ---: | ---: |
| Sandbox owner strict source findings | 553 | 227 |

Net decrease: **326**. Remaining categories: 192 role-boundary violations,
14 dependency cycles, 11 header/implementation pair findings, 8 implementation
files needing an own header, 2 unresolved generated-header references.

`cmake --build build --target sandbox --config Debug --parallel 4` passed;
all three targeted sandbox C++ test targets compiled and
`ctest --test-dir build -C Debug -R '^sandbox_(error_schema|registry|process)$' --output-on-failure`
passed 3/3. `git diff --check -- lib/sandbox` passed. The two unresolved
`configs/registry_config.h` checker findings refer to a generated header
present for the native build but not proven by source-only analysis. This
does not make the remaining architectural debt or a full native/regression
test suite PASS.

## Batch 6 — continuation: process ownership, model-text dispatch, MCP composition

Date: 2026-11-04. Baseline for this continuation:
`.verify-audit/source-followup-baseline-20261104.json`, **2,417** strict source
diagnostics over 1,574 production source files. Audit is source-only and still
exits 1 until all remaining violations are resolved.

### Ownership changes (real source boundaries, not checker exceptions)

- **Sandbox (`lib/sandbox`)**: the platform Windows/Linux process-run workflow
  previously living in leaf-role `process.cpp` units now belongs to the
  platform-specific `process.windows.support_public` and
  `process.linux.support_public` operations, called by the owning Public entry.
  Orchestration for launch, process pipes, job/resources, cancellation and
  cleanup therefore no longer pretends to be an independent leaf. Public API
  and six-field error semantics are retained. Linux private state now uses a
  declaration-only public type surface rather than importing the platform
  runner; the Windows process HANDLE local is distinguished from the public
  `process` operation for readable ownership.
- **Native Session V2 (`package/sessions_v2`)**: 36 `render_<tool>` C++ units
  did nothing but return `format_result(result)`. Giving those wrappers
  36 new leaf headers would meet a superficial file-pair rule while preserving
  pointless indirection, so those wrappers were removed. Public `for_tool`
  directly invokes the independent `format_result.h/.cpp` leaf for its generic
  fallback. Actual specialized MCP and ToolCatalog operations retain their own
  pairs. Three Extension wrappers formerly called another leaf; their JSON
  projection/fallback sequence now belongs directly to the Public dispatch.
  The existing exception/causal error primitive has a reviewed Shared Leaf
  justification, not a new exception to dependency rules. Model text output
  branches and published contracts were not deliberately changed.
- **Chat Workspace (`package/chat-workspace`)**: runtime MCP imports route
  through the declared `@hh/mcp-workspace` public package entry instead of a
  cross-owner source file. Host Public owns SDK retry/image handle construction
  and injects narrow ports into Send support, which no longer needs a manager
  object for MCP routing. Missing direct package dependencies (`cbor-x`,
  `smol-toml`, local `@hh/mcp-workspace`) are declared and locked. Send's
  presentation-core handle contracts are imported as types through the public
  `@hh/chat-presentation-core` package entry.

### Audited owner deltas

| Scope | Before | After | Net reduction |
| --- | ---: | ---: | ---: |
| Whole repo | 2,417 | 2,279 | 138 |
| Sandbox | 227 | 171 | 56 |
| Session V2 | 262 | 213 | 49 |
| Chat Workspace package | 314 | 281 | 33 |

The whole-repository reduction equals the three scoped owner reductions.
No source-gate exemption, suppressions, baselines, role-rule changes or test
expectation changes were used. The remaining errors include genuine source
role/owner coupling and conservative lexical binding limitations; their counts
must not be confused with a proven number of runtime defects.

### Verification and deliberately unresolved contract conflict

- Sandbox Debug target compiled; **7/7** sandbox C++ tests passed on Windows.
  Linux platform implementation was not built on this Windows host.
- Session V2 Debug `sessions_v2.lib` compiled after the final source and CMake
  list were refreshed. The focused `sessions_v2_model_text` and
  `sessions_v2_extension_external_result` tests both passed.
- The third focused C++ test, `sessions_v2_tool_result_projection`, still fails
  the check "Named modelText renderer did not preserve native plain text".
  It expects `mcp_example` to return plain authoritative `modelText`, while the
  other `sessions_v2_model_text` suite explicitly requires XML MCP rendering.
  The dedicated MCP branch already existed before this batch; neither
  production MCP semantics nor either conflicting test assertion was silently
  rewritten to force a pass. These contracts need explicit reconciliation.
- Chat Workspace typecheck and its scoped lint passed. **27/27** targeted
  lifecycle, retry, session-config, model-proof and library-registry tests
  passed. Its full test suite has unrelated failures in the existing heavily
  modified working tree and is not claimed PASS.
- Root `npm run verify:quick`: **17/17** groups passed after correcting Send's
  presentation-core type import to the public entry. Source-checker in-memory
  negative/positive probes: **55 PASS**. Scoped `git diff --check` passed.

The root strict source-only audit **still fails with 2,279 diagnostics**.
The before/after JSON snapshots under `.verify-audit` record raw findings and
are separate from compilation/runtime test results.

## Batch 7 — continuation: native ACL ownership and MCP model text

Date: 2026-11-04. Follow-up baseline:
`.verify-audit/source-third-baseline-20261104.json`: **2,279** source-only
diagnostics. The strict source gate is still required to fail while violations
remain. No checker, suppression or gate expectation was changed in this batch.

### Real boundary repair: Sandbox Windows filesystem ACL

The Windows access path previously scattered one ACL operation across
`acl_object`, `acl_policy`, `dacl`, `filesystem_apply`, `filesystem_release`,
tree and lock leaves. One public `registry()`/`apply_access()` pair also
delegated through redundant Public and platform entry layers. Now each native
ACL object operation is owned by `src/windows/access/acl.cpp` and its own header;
the named lock/capability/tree/grant/rollback/release workflow is owned by
`registry.windows.support_public.cpp`, with the one public registry owner
performing OS dispatch. There is no substitution of different permission,
rollback or error handling behavior. The six-field HHError/Result contracts
and public call signatures were retained.

| Owner | Before | After | Reduction |
| --- | ---: | ---: | ---: |
| `lib/sandbox` | 171 | 91 | 80 |

Sandbox Debug `sandbox.lib` and all seven corresponding Windows test targets
built; `ctest --test-dir build -C Debug -R '^sandbox_' --output-on-failure`
passed **7/7**; `git diff --check -- lib/sandbox` passed. Linux runtime still
needs Linux CI verification. The owner retains 68 role-boundary diagnostics,
10 header-pair findings, 6 cycles, 5 own-header requirements and 2 unresolved
generated config-header references. Source gate remains red.

### MCP authoritative text vs XML fallback

The provider-facing MCP renderer now checks canonical native `modelText`
in an envelope or a child result (including partial error data) **before**
using the XML fallback. This preserves native model-facing text byte-for-byte
when supplied by the native tool source; structured MCP content without
`modelText` still gets the dedicated XML renderer. Additional C++ regression
cases verify direct and nested authoritative native text.

The focused `sessions_v2_model_text`, `sessions_v2_tool_groups`,
`sessions_v2_tool_group_session` and
`sessions_v2_extension_external_result` tests pass. The pre-existing
`sessions_v2_tool_result_projection` assertion still expects a plain
concatenation from a structured MCP `content` array, while
`sessions_v2_model_text` expects XML for such structured MCP fallback. Both
tests' existing assertions remain intact; do **not** add a rule based on
the arbitrary MCP alias name merely to obtain PASS.

### Session context declaration ownership

The old `src/context/context.h` was a declaration-only umbrella replicating
four narrow operation headers and had no matching implementation owner. It
was removed in favor of directly including each operation's declaration,
including the dedicated `should_compact.contract.h`. This exposes a genuine
additional leaf-to-leaf dependency in strict analysis instead of hiding it
behind a barrel: the Sessions V2 owner diagnostic count is **214**, versus
213 at the beginning of this batch. A temporary attempt to label the
many-owner `StreamingTurn` as `support_public` was explicitly **reverted**
when `SUPPORT_PUBLIC_OWNER` proved it has no unique Public owner. Changing
the suffix without changing ownership would be a false fix. Session's
request/tool orchestration remains a future structural refactor.

### Plugin CLI investigation and final batch result

The separate `plugins/chat-workspace/**` investigation found that replacing
existing local imports with `@hh/error-contract` and other cross-owner package
entries made the conservative source-only audit resolve additional references
to declaration-only or excluded published artifacts. The experiment was
**completely reverted** rather than accepting 40 additional findings or
weakening the resolver. Its owner remains at **227 → 227** findings, with no
net retained source refactor. The CLI runtime's own `bun run typecheck` passed,
and 19 scoped error/context/orchestration tests passed; the full CLI test suite
was not certified. Existing dirty package/bun-lock changes outside this
experiment were preserved.

Final stable comparison for this batch:

| Source scope | Batch baseline | Final | Change |
| --- | ---: | ---: | ---: |
| Entire repository | 2,279 | 2,200 | −79 |
| `lib/sandbox` | 171 | 91 | −80 |
| `package/sessions_v2` | 213 | 214 | +1 |
| `plugins/chat-workspace` | 227 | 227 | 0 |

The +1 in Sessions V2 comes from exposing previously hidden leaf dependencies
when removing the context umbrella; it is not suppressed or excluded. Session
V2's MCP native-text behavior has new regression coverage, but the contradictory
plain-text vs XML fallback assertion still causes one focused test to FAIL.
Root `npm run verify:quick` passed **17/17**; checker in-memory probes passed
**55**; scoped `git diff --check` passed. Strict source gate remains **FAIL**
with 2,200 findings. The exact source snapshots are stored under
`.verify-audit/source-third-{baseline,final}-20261104.json`.

## Batch 8 — explicit ownership for Windows file editing, SDK send and Session text

Date: 2026-11-05. Strict source-only baseline:
`.verify-audit/source-fourth-baseline-20261105.json`: **2,200** findings on
1,526 source files. The report records real production source-boundary changes;
it does not relax source roles, checker probes or the gate.

### Windows filesystem edit transaction

The source streamer, temporary replacement writer and final `ReplaceFileW`
commit are stages of **one atomic edit operation**, not independent leaves.
The original Windows implementation bodies were consolidated under
`lib/filesystems/src/platform/windows/fsystem/edit/edit.windows.support_public.cpp`
with its owned header, and the public OS dispatcher now resides in
`lib/filesystems/src/fsystem/edit/edit.public.cpp`. The edit watcher,
cancellation gates, temporary file cleanup, native error codes and RAII
remain in their original order; no public signatures or six-field errors
changed. The obsolete detail leaf pairs with cross-includes were removed.

Strict owner findings: **164 → 109 (−55)**. The Windows filesystems Debug
library and `file_edit`, `watch_file`, `chunk_matcher_stress` targets built;
their scoped CTest runs passed **3/3**. Linux edit implementation was kept
untouched because it was not compiled on this Windows host.

### Chat Workspace SDK: host-injected recovery and lifecycle ports

`package/chat-workspace/src/backend/history_recovery.ts` now accepts the
owning Host's canonical Conversation Store projection and error guard instead
of reaching into another runtime's private implementation. SDK send lifecycle
and request-owner functions take explicit `closeRuntime`/`normalize`/`isError`
ports from `host.public.ts`; Session runtime and map cleanup remain owned by
that Host. The native error's nested causes remain intact. This preserves the
provider send behavior and the public SDK contract while removing cross-owner
implementation references.

Strict SDK findings: **281 → 271 (−10)**. SDK typecheck and scoped lint
passed; history-recovery, send-lifecycle and send-latency tests passed
**18/18**. The full SDK suite did **not** pass: 135 passing tests,
16 failures and 7 module-load errors, including pre-existing fixtures
still importing migrated `src/presentation/**` files. Those failures must
not be mistaken for a full regression-free certification.

### Session V2: leaf separation and lifecycle ownership

The terminal model-facing ANSI stripper now belongs to the terminal result
formatter, not to the independent incremental command-log filter; raw UI/DB
and live terminal bytes are not changed. The Session Public declaration phase
composes a single `checked_add` (overflow still fails fast) with an independent
pure `should_compact(total_usage, threshold)` leaf, avoiding a previous second
computation and leaf-to-leaf call. Native terminal Base64 encoding and CBOR
reply framing moved from header-only runtime implementations into their own
`.cpp` units; the terminal reply test explicitly links the Session library.

Session lifecycle failure emission was separated from provider Request-turn
parsing into `session/session_failure.cpp` and declared by its Session-owned
header, removing the provider `turn.h` dependency on SessionFailure. The
native `event_port` failure payload and its noexcept handling were retained.

Strict Session V2 findings: **214 → 203 (−11)**. A rebuilt set of eight focused
native tests passed **8/8**: request payload, model text, Execute batch Session,
retry, tool-group context, terminal run, terminal reply frames and terminal
text filter. An earlier four-test terminal-only run also passed **4/4**;
the separate `sessions_v2_tool_result_projection` test still contains the
previously documented contradictory requirement for plain MCP text versus
XML fallback and remains an open blocker. No checker or assertion was changed
to force that test green.

### Batch 8 audit summary

| Scope | Before | After | Net |
| --- | ---: | ---: | ---: |
| Entire repository | 2,200 | **2,124** | **−76** |
| `lib/filesystems` | 164 | 109 | −55 |
| `package/chat-workspace` | 281 | 271 | −10 |
| `package/sessions_v2` | 214 | 203 | −11 |

Final JSON snapshots:
`.verify-audit/source-fourth-{baseline,final}-20261105.json`. The strict
source gate is intentionally still **FAIL** because 2,124 findings remain.
`source_boundary_selfcheck.mjs` passed all **55** in-memory probes; scoped
`git diff --check` passed. Remaining dominant findings are 1,280
`SOURCE_ROLE_BOUNDARY` and 244 `INDIRECT_SOURCE_BOUNDARY`.

## Batch 9 — six-agent indexed, behavior-preserving remediation

Date: 2026-11-05. Prime created the independently reviewable directory
[`docs/source-boundary-batch-20261105/`](source-boundary-batch-20261105/INDEX.md):
one `INDEX.md`, six detailed `agentN.md` file/rule inventories, six
`results_agent_N.md` reports, `BACKLOG.md` (50 unassigned source owners),
and the combined [`BATCH_RESULT.md`](source-boundary-batch-20261105/BATCH_RESULT.md).
The fixed baseline was 2,124 strict source diagnostics across 1,521 files,
stored in `.verify-audit/source-fifth-baseline-20261105.json`.

The user explicitly constrained the batch to **unchanged behavior and no
Linux source changes**. Scope ownership was disjoint between workers and prime.
The batch indexed 635 baseline findings across six owners and deliberately
left another 1,489 unassigned. Failed/unproven operations were recorded as
`BLOCKED_RISK` instead of renamed or suppressed.

| Source owner | Before | After | Improvement | Reviewed disposition |
| --- | ---: | ---: | ---: | --- |
| `lib/secrets` | 70 | 50 | 20 | Windows credential dispatcher moved byte-for-byte to Public owner; Windows contract include narrowed, API/security behavior unchanged |
| `package/chat-ui-react` | 142 | 141 | 1 | Pure selection-port type contract broke a cycle, no runtime/hook/JSX change |
| `package/tools` | 115 | 115 | 0 | Executable entry and Public API compatibility prevent safe local relabel/refactor |
| `lib/message_hub` | 63 | 63 | 0 | Windows-vs-Linux symbol pairs and protocol/wire state not changed |
| `plugins/chatgpt-web` | 87 | 84 | 3 | Declare existing AJV/TOML runtime dependencies in manifest and lockfile |
| `plugins/codex_gateway` | 158 | 156 | 2 | Declare existing TOML runtime dependency, no gateway/cache/socket logic changed |
| **Entire repo** | **2,124** | **2,098** | **26** | 1,522 source files; strict gate still FAIL |

**Independent review caught and corrected an integration regression.** The first
type-only `ComposerSelectionPort` specialization no longer explicitly declared
`searchModels` in its source file; the root presentation composer verification
test requires that stable public capability. Prime restored an explicit method
on the interface without runtime implementation changes. Root composer
verification then passed **4/4**, React typecheck passed, and root
`npm run verify:quick` subsequently passed **17/17**.

Scoped validations: Windows Secrets native build and **2/2** tests PASS;
Message Hub Windows library/server/client build and **5/5** tests PASS;
React SDK typecheck/build and **4/4** package/consumer tests PASS; Tools
typecheck/build and **9/9** targeted tests PASS (older public API test still
fails `TerminalWrite` versus `TerminalInput`); ChatGPT Web typecheck/build
and **73/73** targeted tests PASS (full suite: 251 PASS/1 existing capability-map
FAIL); Codex Gateway typecheck and 158 PASS/1 SKIP. Source checker in-memory
selfcheck **55 PASS** and scoped diff-check PASS.

No source under `*/linux/*` or Linux-specific test was edited; Secrets retains
22 Linux findings after the common Public-ownership change, Message Hub 14.
The source gate remains **FAIL with 2,098 findings**. Do not equate baseline
diagnostic count with proven behavior defects. All refactor candidates that
risked native credential wipes, tool executable location, Message Hub
overlapped IO/ACK, active tunnel auth/cookies, Codex generated `.mjs` loader
or SDK public exports were left intact and documented in per-agent results.
Final strict snapshot: `.verify-audit/source-fifth-final-20261105.json`;
root quick log: `.verify-audit/verify-quick-fifth-final-20261105.log`.

## Batch 10 — five-owner bulk safe remediation (Batch 6 coordination)

Date: 2026-11-05. Responding to the requirement to **fix safe source-boundary groups in bulk while retaining difficult or feature-changing cases**, prime assigned five disjoint owners with complete per-file diagnostic indices and separate results in [`docs/source-boundary-batch-6/`](source-boundary-batch-6/INDEX.md). Linux-specific source and tests were skipped, not removed from the audit.

| Owner | Strict before | Strict after | Net |
| --- | ---: | ---: | ---: |
| `package/tools` | 115 | 79 | −36 |
| `package/sessions_v2` | 203 | 188 | −15 |
| `package/chat-workspace` | 271 | 254 | −17 |
| `plugins/chat-workspace` | 227 | 161 | −66 |
| `lib/filesystems` | 109 | 99 | −10 |
| **Entire repo** | **2,098** | **1,954** | **−144** |

Tools preserved the existing `tool_host.js` process entry while moving actual child-tool orchestration into one Public owner and eight direct support operations, preserving request, result, model-text and native command behavior. Session V2 separated tool event publication and terminal ID generation into correctly owned operations, removed a redundant history declaration barrel, and moved Execute/ToolInvoke validation from header implementations to compiled units. Chat Workspace SDK inverted multiple type and runtime dependencies by injecting existing Host-owned ports. Plugin CLI/TUI established pure model/render contracts and shared stateless JSON/six-field-error helpers. Windows Filesystems eliminated a redundant watcher forwarding layer without touching the IOCP loop or atomic edit operation.

The review **reverted** changes found unsafe or structurally invalid: a Tools adapter/Public split that added indirect Public-to-Public dependencies; a Chat Workspace UI factory requiring a new argument and breaking Desktop/plugin consumers; plugin Composer code relocation that removed `composer_validation.ts`/`composer_choices.ts` and broke root guardrails; and a plugin error-contract alias experiment that regressed source identity. After compatibility restoration, the root composer guardrail passed **4/4** and `verify:quick` passed **17/17**.

Targeted validations are documented per agent and in [`BATCH_RESULT.md`](source-boundary-batch-6/BATCH_RESULT.md): Tools 9/9, Session V2 completed MSVC Debug/CTest groups, Chat Workspace SDK target suites, Plugin CLI 127 PASS / 11 SKIP and TUI 12 targeted PASS, and Filesystems Windows 3/3 CTest. The source checker selfcheck passed **55** probes; scoped diff checks passed. Existing unrelated/contradictory full-suite expectations remain reported separately rather than forced green.

The strict source gate **still fails with 1,954 findings**, now over 1,529 files. Snapshot: `.verify-audit/source-sixth-final-20261105.json`, baseline `.verify-audit/source-sixth-baseline-20261105.json`. Detailed risk and Linux exclusions are in [`BLOCKED_RISK.md`](source-boundary-batch-6/BLOCKED_RISK.md). Neither gate, checker, baseline nor suppression rules were changed.

## Batch 11 — safe React/Plugin SDK and renderer ownership (Batch 7 coordination)

Date: 2026-11-05. The user requested continuing remaining changes proven not to alter features. Prime indexed four independent source owners and supervised tested refactors, with no changes to Linux-specific code, source checker, gate, exclusions or baseline. Detailed index, evidence and blocked cases: [`docs/source-boundary-batch-7/`](source-boundary-batch-7/INDEX.md).

| Source owner | Strict before | Strict after | Net |
| --- | ---: | ---: | ---: |
| `package/chat-ui-react` | 141 | 106 | −35 |
| `package/plugin` | 79 | 63 | −16 |
| `plugins/github` | 43 | 40 | −3 |
| `plugins/open-file` | 27 | 15 | −12 |
| `plugins/chat-workspace` (indirect via React Public SDK, no source edit) | 161 | 158 | −3 |
| **Entire repo** | **1,954** | **1,885** | **−69** |

React UI SDK consolidated the unchanged SVG icon nodes/renderer into a stateless shared leaf, preserved hook semantics through shared copy feedback, retained typography and sweep math, and routed identical published values through their existing owning Public operations. Its entire installed/packed package test suite **8/8 PASS** and original SVG SSR markup/hash matched. Plugin SDK consolidated unchanged six-field error construction, Result success/failure and strict AJV schema parsing into independently owned shared primitives, with **49/49 PASS** and runtime export identity checks **5/5 PASS**. No package export path or loader behavior was changed.

Git View moved its actual React GitPanel orchestration to a Public owner with an unchanged original-path export shim; Git panel RPC real-switch integration PASS. Full Git tests were **43 PASS / 4 FAIL** due old foreign CSS path and Desktop source expectations. A separate Desktop Git browser test's loading/ready assertion failed **identically** in an A/B test that restored the pre-refactor GitPanel body to the original source path, proving it was not introduced by this ownership move. Open File moved browser tab/client orchestration to its real Public owner and lazily loaded FileView to directly owned support, preserving original source/compiled runtime entry paths; **20/20 package tests**, browser DOM panel integration and build/typecheck all PASS.

The **3 cross-owner indirect findings** removed from Chat Workspace plugin came from repairing React SDK Public re-export ownership; no Chat Workspace plugin source file was edited. Root `npm run verify:quick` **17/17 PASS**, source checker selfcheck **55 PASS**, scoped `git diff --check` **PASS**. Dirty/untracked earlier work was preserved rather than reset; newly extracted source content and identical export references were reviewed with source/hash/consumer tests.

Strict source gate still **FAIL with 1,885 findings** across 1,540 source files, compared with 1,954 across 1,529 at start. Immutable baseline `.verify-audit/source-seventh-baseline-20261105.json`, final `.verify-audit/source-seventh-final-20261105.json`, final quick log `.verify-audit/verify-quick-seventh-final-20261105.log`. Unproven public manifest identity, dynamic Loader, native Git watcher, Open File filesystem/Markdown security and Linux-specific code remain listed in [`BLOCKED_RISK.md`](source-boundary-batch-7/BLOCKED_RISK.md), not suppressed or changed.

## Batch 12 — six-owner safe boundary remediation (Batch 8 coordination)

Date: 2026-11-05. Continued from Batch 7 with a strict baseline of **1,885 diagnostics over 1,540 files**, indexed source-by-source and owned by six disjoint workers/scopes. Four independent waves covered ChatGPT Web, Chat Workspace SDK, Windows Tool Runtime, Host Desktop, EventPort and Chat Workspace plugin CLI/TUI. The completed [Batch 8 index](source-boundary-batch-8/INDEX.md), [aggregate review](source-boundary-batch-8/BATCH_RESULT.md), [blocked risks](source-boundary-batch-8/BLOCKED_RISK.md) and individual `results_agent_1.md` through `results_agent_6.md` preserve the exact code/test/reverted evidence.

| Source owner | Strict before | Strict final | Net |
| --- | ---: | ---: | ---: |
| `plugins/chatgpt-web` | 84 | 64 | −20 |
| `package/chat-workspace` | 254 | 248 | −6 |
| `package/tool_runtime` | 34 | 32 | −2 |
| `host/desktop` | 92 | 86 | −6 |
| `lib/event_port` | 25 | 11 | −14 |
| `plugins/chat-workspace` | 158 | 149 | −9 |
| **Entire repo** | **1,885** | **1,828** | **−57** |

Behavior-preserving refactors retained: stateless ChatGPT Web config/tool-text/ID primitives and Public CLI owners with original executable paths; Chat Workspace SDK transcript/image identity and event-buffer ownership and composer type adapter; Tool Runtime compiled operations with matching direct headers; Desktop declaration-only language/Overview/tabs ports and identical SVG factory; EventPort registration Public lifecycle and one shared six-field error primitive; Chat Workspace CLI shared runtime-install path locator, direct TUI search Public export and DB API contract. Original API exports/function identity, Session/native close, DB/cache/history/provider text, plugin/CLI launchers, terminal protocol, UI lifecycle, IPC, and Win32 error semantics preserved.

**Reverted or corrected:** A Tool Runtime Windows transport header experiment added new dependencies and was reverted; an SDK Host Send type contract removal broke the composer guardrail and was reverted; a full Desktop ExtensionCatalog type extraction worsened strict edges and was reverted; an EventPort public error schema relocation failed native leaf-isolation despite passing CTest and was reverted; a plugin CLI unused TypeScript import was removed after root lint caught it. No gate/checker/manifest/baseline/test relaxation. Linux-specific implementations and tests untouched.

Verification: root `npm run verify:quick` **17/17 PASS** (final log `.verify-audit/verify-quick-eighth-final-20261105.log`), source checker selfcheck **55 PASS**, scoped diff check **PASS**, EventPort leaf-isolation **2/2 PASS**; Tool Runtime CTest **4/4 PASS**, EventPort CTest **2/2 PASS**; Desktop JS build, SDK/CLI typechecks and focused owner tests PASS. Broader suite failures in historical Git/renderer/terminal fixtures and ChatGPT Web's stale models.register manifest expectation remain documented and were not masked.

Strict source gate remains **FAIL with 1,828 diagnostics over 1,552 files**. Immutable baseline `.verify-audit/source-eighth-baseline-20261105.json`; final `.verify-audit/source-eighth-final-20261105.json`. The remaining risky areas are recorded with exact paths in [Batch 8 BLOCKED_RISK.md](source-boundary-batch-8/BLOCKED_RISK.md), rather than changed without sufficient functional proof.

## Batch 13 — eight-owner source ownership and contract remediation (Batch 9 coordination)

Date: 2026-11-05. User requested bulk autonomous agent work with each source owner independently reviewing, testing, and reverting risky experiments rather than escalating tiny individual fixes. Three coordinated waves plus two prime-owned addenda covered eight disjoint modules. [Batch 9 index](source-boundary-batch-9/INDEX.md), [complete results](source-boundary-batch-9/BATCH_RESULT.md), [blocked risk register](source-boundary-batch-9/BLOCKED_RISK.md), eight agent file indexes and eight `results_agent_N.md` reports preserve paths/tests/reversions.

| Source owner | Strict baseline | Final | Net |
| --- | ---: | ---: | ---: |
| `package/chat-ui-react` | 106 | 61 | −45 |
| `lib/message_hub` | 63 | 60 | −3 |
| `lib/conversation-store` | 35 | 13 | −22 |
| `plugins/codex_gateway` | 156 | 156 | 0 |
| `package/sessions_v2` | 188 | 186 | −2 |
| `package/tools` | 79 | 36 | −43 |
| `lib/computer_use_v2` | 34 | 31 | −3 |
| `package/chat-workspace` | 248 | 245 | −3 |
| **Whole repository** | **1,828** | **1,707** | **−121** |

Verified: Chat UI SDK four independent locale/scroll/Streamdown/composer ownership groups, package/published consumer tests **11/11 PASS**; Message Hub frame data/errors/Windows transport-handle RAII three independent source ownership groups with MSVC Debug build and **5/5 CTests PASS**; Conversation Store Public API/SQLite/history support plus shared JSON object predicate, full **94/94 PASS**; Tool SDK nine tool namespace operation owners with unchanged ESM façades, **9/9 targeted tool tests and ESM identity checks PASS**; Computer Use V2 narrow six-field Error/Result contract with MSVC Debug target build **PASS**; Session V2 provider-facing ModelText projection and stateless image predicate with MSVC Debug build and focused **5/5 CTest PASS**; Chat Workspace SDK two model registry/catalog cache owner ports, final **60/60 targeted tests, typecheck/lint and composer 4/4 PASS**. Codex Gateway retained unchanged generated runtime entrypoints while hardening build-source provenance and identical browser bundle; full suite **159 PASS / 1 SKIP** with 156 strict findings intentionally unchanged.

Corrective review: Windows transport symbol/header trial was reverted due ambiguous source and architecture risk; Session V2 compaction contract (+1 finding) and compiled EventPort adapter (+3 findings and compile error) were reverted; Tool SDK `edit_file/index.ts` and `todowrite/index.ts` original source contracts were restored after the process-runtime guardrail failed; the first Chat Workspace model registry and cache extraction introduced forbidden leaf→Public/foreign contract edges and was corrected through typed local ports and Public-injected protocol helpers. Final SDK semantic source-edge diff shows **zero newly introduced forbidden edges**. Existing full-suite mismatches in TerminalWrite/TerminalInput tool fixture, Session MCP model-text projection, and extension model/React SSR fixtures were documented, not patched to force PASS. No Linux-specific implementation/test changed; neither checker nor gate/baseline/suppression rules modified.

Final verification: root `npm run verify:quick` **17/17 PASS**, source checker in-memory selfchecks **55 PASS**, scoped `git diff --check` **PASS**, eight source owner reductions sum exactly to **121**. The source gate still **FAILS with 1,707 findings across 1,574 source files** (additional legitimate owned support/contract files were introduced). Baseline `.verify-audit/source-ninth-baseline-20261105.json`, final `.verify-audit/source-ninth-final-20261105.json`, quick log `.verify-audit/verify-quick-ninth-final-20261105.log`. Risky generated `.mjs`/`.mts` source identity, native Session/terminal/cache state, GUI interactive and cross-platform Linux source remain explicitly **BLOCKED_RISK**, not suppressed.


## Sandbox Windows process launch continuation

See [the scoped ownership and verification report](SANDBOX_WINDOWS_PROCESS_BOUNDARY.md).
Fresh baseline: 1,637 repository / 91 sandbox diagnostics; final: 1,612 / 66
(net decrease 25, outside-owner diagnostics unchanged). Root quick 17/17 and
source regressions 2/2 PASS; all eight native test targets compile. Native CTest
is 4 PASS / 4 FAIL; all four failures reproduce with the pre-existing Debug
library. The report preserves the A/B limitations, native blockers, resource
ownership review and exact logs. No checker, public contract, enforcement
policy or Linux-specific code changed. Strict source gate remains FAIL.


## Secrets validation and erasure continuation

See [the scoped Secrets report](SECRETS_BOUNDARY_REMEDIATION.md). Fresh baseline:
1,612 repository / 50 Secrets diagnostics; final: **1,577 / 15** (net decrease
**35**, outside-owner diagnostics unchanged). Windows generic validation is
sequenced by Public before storage; error and wipe primitives have independent
justified ownership, with original Linux includes retained as explicit debt.
New negative Public/backend regression became PASS; targeted CTest is **15 PASS /
1 FAIL**, including all 14 deterministic fake-Linux scenarios. The native
CredWriteW code-5 failure reproduces with the pre-existing Debug library. Root
quick **17/17 PASS**, checker selfcheck **55 PASS**, scoped format/diff checks
PASS. No public contract, checker, Linux-specific source or original test changed;
no production credential helper was deployed. Full native credential-store success
and the separate CLI protocol suite remain unverified here.


## Filesystems edit transaction and matcher continuation

See [the scoped Filesystems report](FILESYSTEMS_EDIT_BOUNDARY_REMEDIATION.md).
Fresh baseline: 1,547 repository / 68 Filesystems findings; isolated intermediate:
**1,541 / 62** (net decrease **6**, outside-owner diagnostics unchanged there).
The later snapshot is **1,536 / 62** after five concurrent outside-owner removals,
which are not attributed to this C++ batch. The Windows edit
transaction directly owns its private watcher RAII lifecycle, and the streaming
matcher is an independent compiled leaf. Watcher/transaction bodies and native
IOCP implementation are preserved; no new Shared Leaf or injected callback port.
Native owner tests **3/3 PASS**, new boundary regressions **2/2 PASS**, root quick
**17/17 PASS**, selfcheck **55 PASS**. Both fork benchmark targets compile/link
but were not run. Public contracts, Linux-specific source, old tests and checker
are unchanged; the source gate remains FAIL for the documented remaining debt.


## File-role/include-import gate cleanup with no-new acceptance

See [the detailed no-new-findings report](FILE_ROLE_GATE_CLEANUP.md). The requested
file-role/include-import gate has **886 baseline / 871 latest findings**, with
**15 removed occurrences and 0 added**, using multiset comparison that ignores
only source-location movement. Seven type-only imports were fixed through the
new declaration-only @hh/desktop-protocol/types public entry; the other eight
net removals are concurrent outside-owner work and are not claimed here. A
fixed-inventory in-memory counterfactual independently reports **7 strict
findings removed / 0 added by this change**. Scanner/profile hashes, runtime
protocol/declaration source, consumer manifest/lock and runtime ASTs are preserved.
Producer/consumer typechecks and new tests **2/2 PASS**; targeted tests **70/70
PASS**; quick **17/17 PASS**. Full owner suite and semantic profile remain red
(**135 PASS / 16 FAIL**, **51/60 semantic checks passed**), documented rather
than suppressed. The requested gate remains FAIL while remaining debt is cleaned.
