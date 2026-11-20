# TerminalRun PTY=false — early finish with retained output (2026-11-08)

## Purpose and ownership

A user can finish **one native pipe command** while its original `TerminalRun` is still waiting for completion. The native runner stops that command, drains any already-available stdout/stderr, finalizes and **keeps** its per-terminal log, and returns a correlated status. Optional user context is incorporated into the **same original** tool result that Session V2 passes to the model. No model result is forged or replaced by the UI.

The control is deliberately distinct from `TerminalKill` (which removes terminal logs), interactive PTY input/resize and Session cancellation.

## Contracts and route

1. Native `TerminalBroker::finish` starts the command normally and emits `sessions_v2/terminal_started` **before** its 420-second completion wait, with `tool_call_id`, `terminal_id`, `pty:false`, and zero-based `command_index` for native command attribution. Existing Session event references preserve the active Desktop run.
2. Desktop dispatcher binds that event to exactly one active `TerminalRun` snapshot in the same owner, run and tool call. UI receives a *presentation-only* `nativeCommands[index]` preview. This does not constitute a tool result.
3. The SDK displays the intervention only on an in-flight, assigned, `pty=false` command with no original result delivered. The user enters optional text and selects **Kết thúc & trả kết quả**. The request buffer carries `type:'finish_early'`, `terminalId`, `toolCallId`, optional `sendId` and `message`.
4. Chat Workspace resolves the active conversation/Send and sends `DesktopRequest`:
   ```ts
   { method: "terminal_finish_early", conversationId, sendId,
     toolCallId, terminalId, message? }
   ```
   The backend validates active native Session phase and the exact tuple of conversation, Send, tool call, and registered native ID, rejecting a mismatched or already-completed result. The selected UI view alone is never authority.
5. Host sends native terminal runtime plan over the **existing owner-scoped Message Hub**:
   ```json
   {"operation":"terminal_command","action":"finish_early",
    "terminalId":"term-...","message":"optional user text"}
   ```
   The native registry checks ownership, `pty=false`, and message type/size (max 16384 UTF-8 bytes), then `TerminalProcess::finish_early` requests process stop, waits for authoritative `done_` and output drains (bounded native timeout), and retains its logs.
6. Once the native completion signal is delivered, **the already-waiting Session V2 TerminalBroker** obtains the final command status and stdout/stderr, and formats the *original* `TerminalRun` result. `userMessage` is a separate field from stdout/stderr in both structured UI result and `modelText` to distinguish a user instruction from command output.

Successful early finish status is `stopped_by_user` with `exitCode:null`, `userMessage` if supplied, retained `stdout`/`stderr`, `logPath`, `outputTruncated` and no fabricated natural exit code. The UI shows the completion reason and optional note after result arrival.

## Races and restrictions

- Only `pty=false`. PTY commands retain their existing interactive protocol and remain ineligible.
- One native terminal per operation: another command in a batch is not stopped, and the original model result waits for the rest of its batch or its existing deadline.
- A natural completion racing the request is rejected if the native stop did not actually interrupt it; no false claim of manual termination.
- Repeated early-finish calls are idempotent for the native process and keep the first accepted note. SDK disables repeat clicks while pending/after accepted.
- **No historical tool-result rewrite**: if `TerminalRun` already returned a running result at its fixed completion deadline, the button is hidden and the backend rejects this route. The model has already consumed that result. Any later user instruction must use a separate intervention/turn.
- Session Cancel and `TerminalKill` retain their existing meanings. Native process/stream/log lifetime remains owned by the conversation runtime, not the React renderer.
- Native output tails remain bounded as before; the `outputTruncated` flag and retained `logPath` preserve that distinction. Output could be empty if the command had not written anything yet.
- No new provider-level tool API or implicit retry is introduced.

## Source locations

- Native process/registry/broker/projection: `package/sessions_v2/src/tool/terminal/{process.cpp,registry.public.cpp,broker.cpp,result_text.cpp}`.
- Desktop request and validation: `package/desktop_protocol/src/protocol.contract.ts` and `protocol.public.ts`.
- Backend request, tool correlation and UI bridge: `package/chat-workspace/src/backend/host.public.ts`, `package/chat-workspace/internal/event_dispatcher/src/dispatcher.public.ts`, `package/chat-workspace/src/ui/runtime.public.tsx`.
- SDK UI/control contract: `package/chat-ui-react/src/presentation/tools/terminal/render_terminal.tsx`, `tool_group_scroll.tsx`, `chat_container/container.public.tsx` (the `RenderToolRow` lifecycle owner), `types.contract.ts`, localization and CSS.

## Validation

- Native MSVC Release builds of Session V2 + terminal runtime; native `terminal_finish_early` CTest passed multiple repetitions and validates real PSEC stop, stdout/stderr/log retention, idempotency, PTY refusal, sibling-command isolation and modelText.
- Backend dispatcher `terminal_started` focused tests 5/5 PASS, desktop protocol focused tests 3/3 PASS, backend/dispatcher/SDK typecheck PASS.
- SDK React interaction tests 4/4 PASS: the correct request identity/user message, deduplicated clicks, recoverable rejection, native index mapping and no mutation after original tool result.
- Root `npm run verify:quick` 16/16 PASS, 28/28 guardrail regressions; Host Desktop JS bundle builds successfully.

Historical unrelated source-pinned native tool-result projection and dispatcher test fixtures remain non-green; see worker reports. The new feature has not yet been exercised against a live provider through the installed C:\ Desktop binary.
