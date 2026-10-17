# Terminal stream components

The old TerminalWorkspace/TerminalPanel is removed. The TUI renders only
ChatContainer; it no longer registers terminal-panel Message Hub addresses,
receives panel bytes, or sends panel keyboard input to the Host.

The independent terminal display/request buffer contracts and emulator remain
available as stream components. The native Terminal Runtime subscription and
terminal command tools remain available independently from the TUI panel.

Run the buffer contract tests from `plugins/tui`:

```powershell
bun run test-terminal-stream
```
