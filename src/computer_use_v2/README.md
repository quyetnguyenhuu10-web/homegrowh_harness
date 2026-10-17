# Computer Use V2 — unified native interaction

The only **interaction** Public API is:

```cpp
computer_use_v2::computer_use(window, target, action)
```

`window` is a separate required HWND. `target` chooses one **element OR
window-relative physical point**. Choosing a target pins the window, resolves
the element (if applicable) and moves the real cursor **without clicking**.
Only the separate `action` injects mouse/keyboard input. No `InvokePattern`.

## Tool definitions and explicit session lifetime

The Computer Use tool group is in `package/tools/src/tool_groups/computer_use.json`,
registered under `configs/runtimev2.toml`. Session V2 uses a dedicated resident
Computer Use native process **outside PSEC**, not a new GUI process for each tool.

`ComputerRegisterSession({})` starts
`homegrowth_harness.exe -- computer_use_v2 --resident-channel <random-endpoint>` and activates the
session. Every later Computer Use action reuses that same PID across provider
Requests in this Session. Each call opens a new authenticated named-pipe connection;
the IPC worker/client can disconnect without killing the native process or
losing its registration. `ComputerCancelSession({})` disables it and causes
Session to kill the resident process through Job Object after the correlated
result. Closing/cancelling the Session also kills it. Different Sessions do
not share registration state or the resident process.

**Graphical session overlay:** Successful registration starts the same
MIT-licensed edge glow, compact "ESC to stop" pill and click-ripple renderer
used in the 60-second PowerShell preview. CMake deploys it as
executable/computer_use_overlay/RippleOverlay.exe. The glow, click ripple and
an always-visible ring around the **real pointer** are click-through. The
status pill itself is draggable without activating the underlying app;
its position persists when the status is redrawn. The cursor marker does not
fade between tool calls. The overlay
does not have a 60-second timeout or demo pulses, and remains until
Computer Use cancel, Session termination or user ESC. ESC closes the
resident session; losing its owning process closes the overlay. Registration
fails rather than silently enabling computer input without the visual UI.

Production also applies the exact Bibata Modern Ice Extra Large 14-role
Windows cursor set from the PowerShell preview, including animated .ani
busy/work indicators. The set is loaded from
executable/cursors/Bibata-Modern-Ice-Extra-Large-Windows. An exclusive native
CursorShapeScope RAII lease owns it until ComputerCancelSession, ESC, a
registration failure or orderly Session teardown; Windows' configured
scheme is restored before the resident Job Object is killed.

The resident installs the native cursor scheme **once on registration**.
Individual actions no longer install a separate single-shape cursor: the old
per-action RAII destructor reloaded the user's configured scheme via
`SPI_SETCURSORS`, undoing the resident's active cursor roles after every
move/click/drag. With that conflicting lease removed, Windows can select the
normal arrow, I-beam, link hand, resize, wait, and other native roles from the
same themed scheme for the entire registration. Applications that draw their
own cursors or set non-system HCURSOR resources can still override the image;
neither the global scheme nor the indicator ring can suppress those safely.

Windows and third-party apps may reload the global cursor scheme while
Computer Use remains active: SPI_SETCURSORS does not reliably emit
WM_SETTINGCHANGE on every Windows version. The overlay forwards an explicit
setting-change notification when available; the resident reapplies Bibata
under its existing RAII lease. Automatic 15-second reinstallation and the
monochrome-cursor heuristic have been removed, since an application can use
its own monochrome cursor without resetting the system theme. The persistent
ring remains visible even after an unannounced theme change. Silent resets
without a Windows notification will not trigger an automatic theme rewrite;
this avoids racing with other desktop software. Nothing here closes or
re-registers the Computer Use process.

**Windows limitation:** C++ RAII cannot run when the OS forcibly terminates
the resident / Job Object (TerminateProcess, power loss). A cursor changed
with SetSystemCursor remains global in that case until SPI_SETCURSORS reloads
the configured Windows scheme. The native cursor mutex reinitializes that
scheme if a subsequent registration observes an abandoned lease. Run
tests/cursor_preview_win/restore_watchdog.ps1 manually if needed. The
abrupt-owner regression explicitly restores cursors itself before returning.

| Tool | Arguments |
| --- | --- |
| `ComputerRegisterSession` | No arguments; start resident process and activate |
| `ComputerCancelSession` | No arguments; deactivate and terminate resident process |
| `ComputerScanWindows` | `visible_only?: boolean` |
| `ComputerGetWindow` | `window` |
| `ComputerListElements` | `window`, `max_depth?: integer`, `max_elements?: integer` |
| `ComputerScreenshotWindow` | `window` (automatically pins target window before capturing; returns PNG `input_image`) |
| `Computer{Move,LeftClick,RightClick,DoubleClick}{Point,Element}` | `window`, `point` or `element` |
| `ComputerScroll{Point,Element}` | Same + `delta`: signed wheel units, 120 per notch; nonzero and magnitude at most 12000. V2 sends one wheel event per notch (1200 = 10 events, -2400 = 20 opposite-direction events). |
| `ComputerTypeText{Point,Element}` | Same + `text` |
| `ComputerPressKey{Point,Element}` | Same + `virtual_key` |
| `ComputerDrag{Point,Element}` | Same + `to` destination |

To obtain a valid `element`, first call `ComputerListElements` and copy the complete `elements[].reference`
unchanged. An element's transient displayed index is not an identity.
`window` is a decimal HWND string returned by `ComputerScanWindows`.

`ComputerScreenshotWindow` uses the V2 Public screenshot API, which calls
`pin_window(window)` and verifies foreground before capturing. A pin failure
returns the original native error and does **not** proceed to capture.

## Model tool input contract

Example: `ComputerLeftClickPoint`

```json
{
  "window": "12345",
  "point": {"x": 200, "y": 100}
}
```

Example: `ComputerTypeTextElement` takes `window`, the unchanged
`element` reference from `ComputerListElements`, and `text`.
All model tools require `window` and exactly one target kind. Their action
comes from the tool name, **never** an `action` object.
`ComputerMovePoint` and `ComputerMoveElement` only move the mouse.
The internal C++ Public API continues validating/re-resolving HWND, PID,
and UIA runtime identity and does not synthesize success after native failures.

## Executable

```powershell
$exe = 'D:\homegrowh_harness\executable\homegrowth_harness.exe'

# Internal C++ Public API adapter (not exposed as model tool):
& $exe -- computer_use_v2 '12345' '{"point":{"x":200,"y":100}}' '{"type":"left"}'

# Internal legacy direct CLI request:
& $exe -- computer_use_v2 computer_use '{"window":"12345","target":{"point":{"x":200,"y":100}},"action":{"type":"text","text":"hello"}}'

# Dedicated action tool operations:
& $exe -- computer_use_v2 move_point '{"window":"12345","point":{"x":200,"y":100}}'
& $exe -- computer_use_v2 left_click_point '{"window":"12345","point":{"x":200,"y":100}}'
& $exe -- computer_use_v2 type_text_point '{"window":"12345","point":{"x":200,"y":100},"text":"hello"}'

# Read-only commands:
& $exe -- computer_use_v2 scan_windows '{"visible_only":true}'
& $exe -- computer_use_v2 get_window '{"window":"12345"}'
& $exe -- computer_use_v2 list_elements '{"window":"12345","max_depth":8}'
& $exe -- computer_use_v2 screenshot_window '{"window":"12345"}'

# Native Tool Runtime compatibility protocol (standalone):
# & $exe -- computer_use_v2 --toolcall-stdin

# Private Session-owned resident protocol (Session supplies a random endpoint):
# & $exe -- computer_use_v2 --resident-channel <random-endpoint>

# One direct request on stdin / several requests in JSONL:
# & $exe -- computer_use_v2 --request-stdin
# & $exe -- computer_use_v2 --jsonl
```

Direct requests return one JSON `{value,error}` line. Native
`--toolcall-stdin` returns the existing Tool Runtime envelope with
`call_id` and individual `results`; screenshots expose `input_image`
alongside an `input_text` summary, using the normal multimodal result path.

## Tests

```powershell
python src/tests/computer_use_v2_multicall_test.py executable/homegrowth_harness.exe
python src/tests/computer_use_v2_tool_runtime_test.py executable/homegrowth_harness.exe
python src/tests/computer_use_v2_resident_test.py executable/homegrowth_harness.exe
python src/tests/computer_use_v2_overlay_lifecycle_test.py executable/homegrowth_harness.exe Debug/sessions_v2_unrestricted_tool_test.exe
```

Tests of mouse/keyboard actions use invalid HWNDs and verify fail-fast
identity handling rather than injecting input into the user's desktop.
