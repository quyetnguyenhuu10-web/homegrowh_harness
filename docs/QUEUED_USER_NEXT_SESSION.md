# Queued user text after a Session ends

## TypeScript ownership and behavior

A text intervention that the user has queued but has not manually submitted is
not discarded at Session EOF. After the original Send's native runtime has been
released, its checkpoint/RAM handoff acknowledged and terminal activity emitted,
Chat Workspace promotes the first untouched queued draft to a **normal Send**.
Its existing draft ID becomes the normal user input/Send ID. A fresh native
Session is created by the ordinary Send implementation, not by the intervention
FIFO or UI. Multiple untouched prompts are sent one per Session in FIFO order;
the remaining drafts can still be edited/removed or manually confirmed during
the next active Send.

The policy is composed in `backend/host.public.ts`. It is not implemented in
Electron Host, Chat Client/React SDK or C++. Native Session code is unchanged.
There is no new wire method or event.

### Admission and settings

- `send_request_owner.ts` owns an opaque admission reservation while Public reads
  the saved model/reasoning and current repository network-access choice. Another
  UI Send or Undo cannot start a competing Session during that asynchronous read.
- The normal `send()` consumes exactly that reservation. Its existing lifecycle,
  validation, history/context, row identity, persistence and native-close logic
  remain authoritative.
- Previous images/MCP references and stale permission overrides are not copied.
  Queued text already contains any explicitly serialized MCP references. Missing
  filesystem/loopback/read-only-folder fields resolve from the current locked
  repository document via the ordinary Send permission commit.
- Admission/settings failure restores the untouched draft and tail, reports the
  original error and does not retry. A later user Send adopts the pending drafts.
  Once admitted, errors follow the normal Send lifecycle rather than resending
  the same failed prompt automatically.

### No duplicate intervention delivery

- A draft that has ever entered manual confirmation is excluded, including a
  native rejection that returned it to editable `queued` state. No message is
  injected twice merely because a native command receipt was lost.
- Native intervention proof/ACK semantics are unchanged. Automatic promotion does
  not emit `draft_confirmed` or claim native inclusion from an admission receipt.
- `intervention_queue.ts` owns draft transfer/rollback and rebinds the untouched
  tail to the new Send. `send_request_owner.ts` no longer clears the whole queue
  unconditionally on release; it notifies Public composition at that boundary.

### Lifecycle

- No transition is triggered by HTTP acceptance, tool completion, view/tab close
  or a guessed timeout. An unresolved native close/checkpoint/RAM handoff keeps
  ownership and does not start another Session.
- When an ordinary Send reaches confirmed terminal release (successful, failed,
  or after the current Session is stopped), untouched queued text can become the
  next user Send. This is a new requested prompt, not a retry of the old prompt.
- Application shutdown suppresses promotion. Metadata/admission work is tracked
  in the existing pending-request shutdown barrier; shutdown during RAM admission
  aborts preflight before native can start.
- Queue storage remains RAM-only. This change does not add crash recovery or
  guarantee restoration of pending drafts after the application is killed.

## Regression commands

```sh
bun test package/chat-workspace/tests/queued-next-send.test.ts
bun test package/chat-workspace/tests/queued-next-send-host.test.ts
bun test package/chat-workspace/tests/intervention-queue.test.ts package/chat-workspace/tests/intervention-validation.test.ts package/chat-workspace/tests/send-lifecycle-owner.test.ts package/chat-workspace/tests/send-settlement-order.test.ts package/chat-workspace/tests/model-response-proof.test.ts
```

The first suite composes the real queue/admission/lifecycle primitives with
explicit native/RAM/settings ports and checks FIFO, edits, manual-confirmation
exclusion, reservation fencing, competing Send, shutdown and unresolved cleanup.
The Host integration suite uses the real store and a controlled fake native
Session to check three distinct user turns/Sessions and shutdown without UI.
Filesystem journal errors in that suite are not skipped or converted to success.


## Verification of this change

- Focused queue/validation/request/lifecycle suites: **31 PASS**, 172 assertions.
  Includes real primitive composition for three FIFO Sends, opaque reservation
  fencing, manual-confirmation exclusion, edits, rollback/publication failure and
  no next-Send notification on unresolved close/handoff.
- Chat Workspace and plugin typechecks, desktop build and `verify:quick` PASS
  (16/16 quick checks).
- Full Host integration tests are **not PASS in this sandbox**: session journal
  `link()` returns `EPERM`, preventing confirmed checkpoint/RAM handoff. Production
  correctly does not auto-start from that unresolved state. The test is not
  skipped and the journal/checkpoint barrier is unchanged.
- `verify:semantic` was run: 49/59, still failing on repository-wide existing lint,
  TUI/contract expectations and environment/offline-consumer checks. This is not
  claimed as a global semantic PASS.
- Source audit before/after: 1060 -> 1060, zero new diagnostic identities after
  ignoring shifted lines. Type-aware lint retains the same four preexisting
  CLI/Session Runtime findings. No checker or baseline was edited.

Raw logs and pre-change snapshots: `.verify-audit/queued-auto-send/`.
