# Available tools

Initially only `LoadTool` and `UnloadTool` are declared. Load or unload a group
with `LoadTool({"group":"standard"})` / `UnloadTool({"group":"standard"})`.
The tool result returns status only; definitions change in the next provider request.
The `computer_use` group is separately loadable for native Computer Use V2 operations.

- `standard`: `read`, `write`, `edit_file`, `glob`, `grep`, `web`, `Shell`,
  `view_image` (image-capable models only), `TerminalRun`, `TerminalWrite`,
  `TerminalManager`, `TerminalList`, `TerminalKill`, `todowrite`.

Terminal output is stored in command logs under
`<conversation_db_path>/terminal_logs/<terminalId>/<commandId>.log`.
Every TerminalRun and TerminalWrite returns a logPath immediately. Use the
ordinary `read` tool to inspect output, including output still being appended.
`TerminalManager` takes terminalId only and lists commands, running/completed
status and finish reason from the log headers. `TerminalKill` also deletes
that terminal's log directory. Use `read` for command output.
Each terminal keeps the filesystem and network permissions selected when
`TerminalRun` created it, across all `TerminalWrite` calls and Sends.
Changing access later does NOT update existing terminals. If a command needs
the new permissions, `TerminalKill` the old terminal and create a new one
with `TerminalRun` (read important logs before killing).
- `computer_use`: `ComputerRegisterSession`, `ComputerCancelSession`,
  `ComputerScanWindows`, `ComputerGetWindow`, `ComputerListElements`,
  `ComputerScreenshotWindow`,
  `ComputerMovePoint`, `ComputerLeftClickPoint`, `ComputerRightClickPoint`,
  `ComputerDoubleClickPoint`, `ComputerScrollPoint`, `ComputerTypeTextPoint`,
  `ComputerPressKeyPoint`, `ComputerDragPoint`,
  `ComputerMoveElement`, `ComputerLeftClickElement`, `ComputerRightClickElement`,
  `ComputerDoubleClickElement`, `ComputerScrollElement`, `ComputerTypeTextElement`,
  `ComputerPressKeyElement`, `ComputerDragElement`.
  Register with ComputerRegisterSession({}) before ANY scan, screenshot or action;
  cancel with ComputerCancelSession({}) when done. All other Computer Use tools
  return session_inactive without registration. Every action is a separate tool; never pass an `action` object.
  All interaction tools require `window` and `point` or `element`; Scroll
  adds `delta` (120 per wheel notch; 1200 = 10 notches, -2400 = 20 reverse-direction notches; max absolute 12000), TypeText adds `text`, PressKey adds `virtual_key`,
  Drag adds `to`. `ComputerMove*` is movement only; TypeText clicks once
  to focus before typing. Scan windows first; list elements for UIA refs.
  `ComputerScreenshotWindow` returns a PNG and `cursor` metadata from the
  same capture: `screen` is the physical desktop hotspot; `image` is the
  hotspot relative to the screenshot's full window frame (including the title
  bar); `relative` divides image coordinates by PNG width/height. `inside`
  states whether the hotspot lies within the PNG, and `visible` is the OS
  cursor visibility. Relative coordinates can be outside 0..1 when `inside`
  is false. Screenshot coordinates for `Computer*Point` match `cursor.image`.
