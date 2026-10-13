# Terminal TUI (independent from Host/runtime)

Right-side collapsible panel with terminalId tabs and the native
`EmbeddedTerminalRenderable` from OpenTUI 0.6.2 (Ghostty VT parser).
This module **does not execute terminal commands or import Session V2**.
Only the Host owns the runtime connection.

## Run

From `plugins/tui`:

```powershell
bun run test-terminal-panel
bun run demo-terminal-panel
# Show the "Không có terminal" empty state:
bun run demo-terminal-panel --empty
```

The demo is a mock: it draws a terminal and echoes input without opening a
process, accessing ConPTY, or changing workspace files.

## Integration contract

`TerminalRequestBuffer.push()` is independent from `ChatInputBuffer.push()`
and has **no Send request type**:

- `attach(terminalId)`: display only **new PTY bytes** after attachment.
  The Host does not replay old screen contents or output.
- `detach(terminalId)`: stops viewing only; NEVER closes/kills ConPTY.
- `input(terminalId, bytes, source)`: raw keyboard, paste or terminal-generated
  response bytes; **not** TerminalWrite's command/Enter/Ctrl+C semantics.
- `resize(terminalId, columns, rows)`: Host validates owner and dimensions,
  then resizes that same ConPTY.

`TerminalDisplayBuffer` supplies a terminal list and streaming output events
in a separate channel. It stores only terminal metadata, not output bytes.
When switching tabs or collapsing the panel, the native emulator view can be
destroyed and later recreated. The screen starts fresh; the real process
continues running normally and can be controlled through input/resize.

The Host must authorize every request against its trusted conversation owner.
The UI only supplies terminalId; it does not determine permissions or process
lifecycle.

## Dependency isolation

ChatContainer, Host and terminal share the same OpenTUI 0.6.2 renderer.
The **UI contract** remains independent from the Host/Session runtime.

The UI intentionally sets no additional display scrollback cap. OpenTUI's
native emulator may nevertheless have a finite internal scrollback; the Host
may keep a native model-only output buffer, but never replays it to this UI.
No ANSI parsing or spinner filtering is implemented here.
