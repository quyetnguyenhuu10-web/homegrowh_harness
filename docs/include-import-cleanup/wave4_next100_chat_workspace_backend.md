# Wave 4 next-100 — Chat Workspace backend owner (worker 9)

## Scope, attribution and frozen comparison

Only `package/chat-workspace/**` and this report were owned. Frozen inputs: `.verify-audit/include-import-only-baseline-20261107-wave4.json` (**323** direct, **26** header/pair, **2** cycles, **247** blockers), `.verify-audit/include-import-strict-baseline-20261107-wave4.json` (**1193** strict). The current final scan: **289 direct**, **26** header/pair, **2** cycles, **242** blockers, **1141** strict. The **exact** frozen narrow `[rule,file,full data]` and full strict `[rule,file,full data]` comparisons both returned **ZERO NEW globally** (including indirect ownership/source findings). Existing audit debt makes the CLI exit nonzero; it does not imply a new diagnostic.

The broad `package/chat-workspace/**` owner in the frozen direct array is **75 → 69** and frozen full strict owner **184 → 176** at the final comparison. **Exactly TWO original direct reductions are attributable to this worker**. Other owner reductions, including concurrent `active_model.ts`, `terminal.ts`, `host.send.support_public.ts` and `ui/runtime.public.tsx`, were already present or arose independently and **are not claimed**. At a later checker summary, owner ranking can show a different count because that ranking groups nested packages differently; the stated 75→69 uses the same exact `file.startsWith('package/chat-workspace/')` prefix in both frozen and current raw diagnostic arrays.

## Accepted group 1 — Extension control owns its runtime boundary validation

`src/backend/extension_control.ts` previously imported the `ExtensionControlRequest` type from `internal/session/src/session.types.ts`. The backend control adapter is the independent trusted Host HTTP bridge. It now accepts a structurally untrusted `unknown` and **validates actual shape** before any HTTP request: a nonempty conversation ID, one of `list` / `deploy` / `open`, a nonempty extension ID for deploy/open and a boolean `install` for deploy. The same canonical `error()` and `normalize_error()` functions remain the six-field HHError authorities. It continues to create only the original three, minimum-field trusted wire packets: list without owner identity, deploy with only extension ID and install, and open with selected conversation ID. This eliminates a compile-time dependency on internal Session implementation/types without inventing a duplicate protocol DTO, role alias, proxy or global type. The Session's existing callback type remains assignable and unchanged; valid requests retain their exact outputs.

Removed **one** original `SOURCE_ROLE_BOUNDARY`: `src/backend/extension_control.ts → internal/session/src/session.types.ts`, specifier `../../internal/session/src/session.types.js`, `import-type`.

## Accepted group 2 — Host Public owns image storage composition

The image policy/reader leaf `src/backend/image_assets.ts` previously called another leaf `src/backend/attachment_store.ts` to resolve content-addressed paths and persist uploaded bytes. The real resource composition now belongs to `src/backend/host.public.ts`: it calls the **same canonical** `storeAttachmentBytes` with the existing MIME/size policy (`imageUploadPolicy`) and supplies the **same canonical** `assetPath` validator to image read/check operations. Image checks, SHA-256 identity validation, size/count limits and native filesystem errors remain unchanged; no second byte writer, path validator, MIME table or error factory was made.

For model-generated images, Host Public injects the single `uploadImage(directory, source)` operation into `createHostSend` in `src/backend/host.send.support_public.ts`. Send retains event/row ordering and image-settlement/cleanup ownership; it does not open its own byte-storage implementation. The `host.public.ts` request adapter uses the same composed upload operation; `createSendRequestOwner` receives the same image-validation callback with its storage path dependency already bound. This is actual Public composition of independent leaves rather than a role rename or an intermediate import barrel.

Removed **one** original `SOURCE_ROLE_BOUNDARY`: `src/backend/image_assets.ts → src/backend/attachment_store.ts`, specifier `./attachment_store.js`, `import`.

The refactored image functions are private backend source, not a published package entrypoint; published `@hh/chat-workspace-composition` package exports (`./libraries`, `./server`) and runtime wire identities were not modified. Existing committed upload, model-generated-image and image-GET paths remain connected to the same storage file and SHA-256 content IDs.

## Validation

| Check | Actual result |
| --- | --- |
| `npm --prefix package/chat-workspace run typecheck` | **PASS**, including `check:source` and full TypeScript compilation |
| `npm --prefix package/chat-workspace/internal/session run typecheck` | **PASS** during contract trial and after its revert for retained current source |
| Focused backend extension/image/errors/file changes/send latency tests | **43 PASS / 0 FAIL** across 5 files |
| `tests/extension_control.test.ts` independently | **2 PASS / 0 FAIL** |
| Actual image byte roundtrip via `storeAttachmentBytes`, `imageUploadPolicy`, `assetPath`, `readImageAsset`, `checkSendImages` | **PASS**, `IMAGE_OWNER_ROUNDTRIP_OK image/png 12`; SHA-256 and byte-equality verified, temporary directory cleaned |
| `node --test scripts/verification/test/chat-workspace-install.test.mjs` | **10 PASS / 0 FAIL**, including source-pinned `host_adapter.ts` constraint |
| `npm run verify:quick` | **17/17 PASS**, guardrail tests **28/28 PASS** |
| `git diff --check` on retained touched backend sources | **PASS** (only Git's existing CRLF normalization warning) |
| Immutable narrow exact full data | **0 NEW globally**, direct **323 → 289** overall |
| Immutable broad strict exact full data | **0 NEW globally**, strict **1193 → 1141** overall |

There is no independent `build` script in `package/chat-workspace/package.json`; `typecheck` compiles its source with `tsc --noEmit` and `check:source`, while the full Desktop build belongs to the root orchestrator. **No stand-alone package build is claimed** and no mapped production Windows executable was overwritten.

### Full suite limitations — not represented as passing

`npm --prefix package/chat-workspace test`: **137 PASS, 16 FAIL, 7 module-load/unhandled errors**, 153 counted test cases across 39 files. Failures are unrelated to these two accepted source boundaries and include the previously relocated/deleted `src/presentation/**` modules still imported by legacy tests (composer, extension popup, rendered tools, text fade, file change UI, terminal render), old Terminal batch `commandId` row expectations, `host-groups` callback signature mismatch (`emit is not a function`), old intervention row shape missing now-present `sendId` / `timestampMs`, pause fixture timeouts, old tool-status UI-owned tool list missing `retry`, and a Node database worker process timeout. No tests/fixtures, policy checkers, SDK exports, user-facing CSS or typography were modified to disguise failures.

## Trials reverted rather than counted

1. Changed `host.history.support_public.ts` to import the canonical public protocol through `@hh/desktop-protocol` directly. Although TypeScript passed, the exact checker created a **new** `support → external Public` source-role finding. Restored the original `../protocol.public.js` import immediately. Retained tests can invoke the Support factory directly with no injected protocol object, so making injection mandatory would break the existing caller contract.
2. Extracted `ExtensionControlRequest` into `internal/session/src/extension_control.contract.ts` and made `session.types.ts` re-export it. The backend `extension_control.ts` then incurred a **new** `leaf → contract` source-role finding despite successful typecheck; fully reverted and deleted the unneeded contract. Accepted instead the runtime validation solution described above, with no Session type or Public protocol duplicate.

All final source includes/imports were checked after these reverts. No invalid trial edit survives, and no frozen baseline/checker was edited.

## Remaining owner findings and safe handoff

The remaining `package/chat-workspace` direct edges include independent error-contract SDK imports, protocol Public facades (`src/protocol.public.ts` is a 122-byte re-export of the authoritative Desktop package), UI adapter and presentation SDK dependencies, Host Public → independent file-undo Public, Host History/Models Support consuming the existing protocol and model/catalog operators, stateful `access.ts`/`catalog.ts` → native lock owner, `display_projection.ts` → `history.ts` shared event projections, canonical Session/event SDK contracts, and `TerminalReplyAssembler` using the existing protocol error validator. Attempting simple redirects from the 122-byte facade to the external Public package was **proven to create a new role finding**; moving a shared protocol error factory into a duplicated local leaf or using a fake indirection would violate the task rules. The other low-level modules have direct source-pinned test entrypoints and live mutable state, so their owner redesign requires coordinated API/test migration and was not asserted safe.

**Individual contribution to the additional-100 Wave 4 goal: exactly two genuine frozen direct findings.** Global total reduction and other concurrent owner improvements are explicitly excluded from this worker's score.
