# Available tools

Always available: `RequestWorkspaceAccess`, `LoadTool`, `ListMcp`, `LoadMcp`,
`ExtensionDeploy`, `ExtensionList`, `ExtensionOpen`.
Create or edit files under `plugins/<id>/`, then call
`ExtensionDeploy({"extensionId":"id","install":true})` for user-approved
build, publication and installation/hot refresh. Use `install:false` to
publish only. `ExtensionList({})` lists entries; `ExtensionOpen({"extensionId":"id"})`
opens an installed panel. Both `embedded` and `process` extensions are valid.
Before creating, editing or deploying a plugin/extension, load `standard` if
needed and use `read` to open `D:/homegrowh_harness/skill/add_plugin/SKILL.md`
(or `<Harness repo root>/skill/add_plugin/SKILL.md` on another install).
Follow that skill for embedding, lifecycle, model registration and deployment.
Request access to another workspace with `RequestWorkspaceAccess({"path":"D:/OtherWorkspace"})`;
approval affects only tools executed afterward. Never presume consent.
Load a group with `LoadTool({"group":"standard"})`.
Repeated calls keep an already loaded group active.
The tool result returns status only; definitions change in the next provider request.
The `computer_use` group is separately loadable for native Computer Use V2 operations.

- `standard`: `read`, `write`, `edit_file`, `web`,
  `view_image` (image-capable models only), `TerminalRun`, `TerminalInput`,
  `TerminalManager`, `TerminalList`, `TerminalKill`, `todowrite`.

Terminal output is stored in command logs under
`<conversation_db_path>/terminal_logs/<terminalId>/<commandId>.log`.
TerminalRun ALWAYS takes `commands`, an array of 1–32 independent commands.
Without `terminalId` it creates a terminal; with `terminalId` it reuses that
conversation-owned terminal's shell, workdir, PTY and security policy.
Do not use `command`, `stopBefore`, `rows` or `columns`: these parameters
are not supported. Each command has its own native commandId, process,
command log and completion signal; new commands never interrupt existing ones.
`yield_time_ms` (0–300000) is a single wall-clock completion budget for the
whole PTY batch, never multiplied by command count, default 0 for immediate
results. A one-command call still uses `commands: ["..."]`.
When pty=false, the entire batch has one fixed 300000ms completion deadline.
Commands still running after the deadline keep running. Read each command's
`logPath` to inspect later output without changing native commandId routing.
Use the
ordinary `read` tool to inspect output, including output still being appended.
`TerminalInput({"terminalId":"...","commandId":1,"text":"Y\n"})` sends exact
UTF-8 bytes to ONE running PTY command; it only acknowledges queuing input,
not that the command consumed it. Pipe and completed commands reject input.
`TerminalManager` accepts `terminalId`, `terminalIds` or no ID for all;
it uses trusted native state (not log headers) and shows command IDs, statuses
and log paths. `TerminalKill` also deletes
that terminal's log directory. Use `read` for command output.
Each terminal keeps the filesystem and network permissions selected when
`TerminalRun` created it, across later `TerminalRun` calls and Sends.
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
  Register first and cancel at the end. Every action is a separate tool,
  requiring `window` plus `point` or `element`; no freeform `action`.
  Screenshot cursor coordinates are relative to the captured window frame.
