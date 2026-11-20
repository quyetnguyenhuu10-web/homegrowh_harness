# TUI plugin boundaries

This plugin is a presentation adapter. It does not own Session's domain state,
perform a parallel agent/tool loop, or reinterpret native tool results. The
Host/Session owns the authoritative data; the TUI owns only short-lived view
state, input composition, and terminal screen attachments.

## Public orchestration

- `src/chat_container/container.public.tsx` is the actual **process entrypoint**. The Host
  launcher uses that file and the module starts the renderer only when executed
  as the main Bun module, so test imports never spawn another UI. It connects
  the TUI Hub client and closes it on teardown. The same concrete Public owner
  renders the ChatContainer, registers Message Hub addresses, and manages
  send/page/terminal requests, receive loops, and UI buffers. There is no
  dependency on a second Public TUI orchestrator.
- `src/chat_container/container.public.tsx` also owns typed tool dispatch; it directly composes the independent tool renderers.
- `src/chat_container/*.public.ts(x)`, `src/menu_model/menu.public.tsx`,
  `src/error_banner/*.public.ts(x)`, `src/status_response/thinking.public.ts`,
  and `src/terminal/*.public.ts(x)` each own their indicated UI operation.

Only Public entrypoints compose separate operations. A leaf renderer/validator
must not call another leaf or a Public orchestrator. All tool renderers are
`src/tools/<group>/render_<group>.tsx`, with independently declared payload
types in `<group>/types.ts` where needed. The old `index.tsx` paths and other
legacy import paths are compatibility exports, not a second implementation.

## Hub boundary

`src/host_cli_hub/validate_*.ts` validates one incoming envelope each;
`apply_render_change.ts` applies a previously validated change. The Public
orchestrator performs validation **before** mutating a buffer. Separate Hub
addresses retain their original identity and lifecycle. Delivery receipts
describe transport delivery, not completion of Session work. `/cancel`
preserves its intentionally unqueued Send path.

## Shared ANSI exception

`src/tools/_shared/{ansi,palette}.shared_leaf.ts` contain stable, generic
ANSI tokenization, SGR styling, and color contrast operations used by **both**
Shell and Terminal presentation. Passing these operations through the tool
dispatcher would force the Public layer into the inner character-by-character
render loops; duplicating their semantics would create divergent ANSI behavior.
These two primitives have no local imports, no workflow decisions, and no
dependency on each other. They are the exceptional shared leaves; other tool
renderer implementations remain independent.

## Regression checks

- `bun x tsc --noEmit -p tsconfig.json`
- `bun test test/architecture-leaf-boundaries.test.ts`
- `bun test test/host-cli-hub.test.ts test/computer-use-v2-hub.test.ts`
- For OpenTUI tests use `bun test --preload @opentui/solid/preload <test-file>`.
  UI tests creating a CLI renderer should be run in separate processes when
  necessary: OpenTUI reserves stdin for each active renderer instance.

The repository-wide requirements still apply: `npm run verify:quick` and
`npm run verify:semantic` at the root. Do not weaken unrelated checks to make
the TUI refactor pass.
