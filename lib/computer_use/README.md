# computer_use (Windows / C++20)

Standalone native Windows computer-use capability, modeled after the observable
Windows `@oai/sky` operations in Codex Desktop. This is an independent
implementation, **not the private Codex native helper**. The public API is the
single umbrella header `include/computer_use`, with implementation exclusively
in this directory. **Not connected to Session, plugins, Host, UI or root CMake.**

## Boundary

```text
include/computer_use             public API, Result<T>, six-field Error
src/computer_use.cpp             public boundary, native exception normalization
src/error.h                     internal error helpers
src/windows/windows.cpp          Win32 window enumeration, explicit SendInput
src/windows/capture.cpp          GDI desktop-region capture, 32-bit BMP bytes
src/windows/window_state.cpp     HWND properties, activation, PrintWindow capture
src/windows/launch.cpp           CreateProcessW explicit-path app launch
src/windows/input.cpp            keyboard, mouse, drag and wheel primitives
src/windows/png.cpp              WIC PNG encoder for captured bitmaps
src/windows/dpi.h                scoped thread DPI awareness for physical pixels
src/windows/uia.cpp              UIA discovery, selectors, inspection
src/windows/actions.cpp          UIA patterns, semantic actions and text selection
src/windows/utf.h                UTF-8/UTF-16 conversion
src/windows/uia_internal.h       private COM context
tests/computer_use_test.cpp      self-owned Win32 window/control fixture
tests/launch_fixture.cpp         self-owned short-lived process fixture
tests/launch_test.cpp            launch_app CreateProcessW integration test
```

Only native Windows SDK APIs and nlohmann/json are required; no Node, Python,
WIL, browser debugging or Session configuration. `launch_app` starts only the
requested executable. No ongoing background helper process is created.

## Operations

- `list_windows(visible_only)` enumerates top-level HWND, title, class, PID.
- `list_apps(visible_only)` groups observed top-level windows by PID; it does
  **not** enumerate every background process or resolve installed app catalogs.
- `list_app_windows(pid, visible_only)` filters the same window list by PID.
- `get_window(hwnd)` reads current title, class, PID and visibility.
- `window_bounds(hwnd)` reads absolute window rectangles; `activate_window(hwnd)`
  requests OS foreground activation, returning failure if Windows denies it.
- `launch_app({executable,arguments,working_directory})` launches the exact
  absolute executable using `CreateProcessW` (no shell, no argument interpolation,
  no process termination or waiting). Its PID is returned.
- `inspect(hwnd, max_depth, max_elements)` traverses **control view** breadth-first,
  giving the result depth and a truthful `truncated` flag when limits hide nodes.
- `find(hwnd, selector)` queries UIA subtree with an exact AND of optional
  `automation_id`, `name`, `class_name`, `control_type` properties.
- `read_value(hwnd, selector)` requires exactly one matching element supporting
  UIA ValuePattern. It does **not** infer keystrokes or try TextPattern.
- `read_text(hwnd, selector, max_characters)` reads a bounded UIA TextPattern
  document range explicitly, with no fallback to a different pattern.
- `select_text(hwnd, selector, utf8, case_sensitive)` selects an exact substring
  using UIA TextPattern/FindText/Select; unsupported controls fail, not keystrokes.
- `act(hwnd, selector, action)` requires a **unique** match; supports `invoke`,
  `set_value`, `toggle_on`, `toggle_off`, `select`, `expand`, `collapse`,
  `scroll_into_view`, `focus`. Only `set_value` accepts `action.value`.
- `clickable_point(hwnd, selector)` asks UIA for a point without moving the mouse.
- `perform_secondary_action(hwnd, selector, kind)` explicitly invokes UIA
  focus (`raise`), expand/collapse or directional scroll operations.
- `get_window_state(hwnd, options)` composes an explicit observation: current
  window metadata/bounds, optional UIA control-view tree and optional window BMP.
- `desktop_bounds()` returns virtual-desktop physical-pixel bounds.
- `capture_region(rectangle)` takes a bounded GDI screenshot of a **screen**
  region and returns a complete 32-bit BMP in memory (maximum 16M pixels).
- `capture_window(hwnd)` captures the requested window with Win32 `PrintWindow`.
- `encode_png(capture)` uses Windows Imaging Component to encode the BMP output
  as 24-bit opaque PNG bytes, suitable for transport as `image/png`.
- `scroll(hwnd, selector, horizontal, vertical)` invokes ScrollPattern with
  typed UIA small/large increment/decrement values.
- `click_at(point)` explicitly injects a left mouse click via `SendInput` in
  physical virtual-desktop pixels. **This is never called automatically.**
- `cursor_position()`, `move_mouse`, `mouse_click(point,button,count)`,
  `mouse_drag(start,end)`, `mouse_scroll(point,dx,dy)` are explicit input calls.
- `press_key("CTRL+SHIFT+S")` accepts one supported virtual key and optional
  modifiers. `type_text(utf8)` sends Unicode code units through `SendInput`.

Selection is re-resolved on every operation, so HWND/selector results are not
guaranteed stable when the target UI changes. UIA providers may expose incomplete
trees, return unsupported patterns or hang during cross-process calls. This lib
does not retry, poll, kill processes, circumvent UIPI or guess another strategy.
The calling orchestration layer chooses what to do after an error. `click_at`
reports the count of injected events on a partial failure; input injection does
not provide reliable proof that the target application handled the click.
**There is no automatic fallback from UIA to keyboard or screen coordinates.**
`Capture` is a BMP buffer and `encode_png` is an explicit conversion. Screen
capture records visible desktop pixels. `PrintWindow` can return a blank image
for protected, GPU-rendered or uncooperative windows; a successful GDI call is
not proof that every application rendered meaningful pixels. Drag injection
sends a direct drag gesture and some applications require more input stages.

Coordinates use scoped per-monitor-v2 thread DPI awareness, not global process
DPI modification. `Element.index` represents the position in an individual
inspection, **not a persistent identity or permission to act on a stale index**.
UIA selectors use exact AND matching and return `ambiguous_target` if not unique.

## Security and orchestration boundary

This library owns **no policy** to decide which application may be controlled.
The process calling it must have desktop/session access. It can observe private
window titles/screenshots and invoke destructive GUI actions. An upper layer
must authorize targets, sensitive data exposure, app launching and each action
before calling it. A filesystem sandbox does not authorize GUI control. Use a
trusted, permission-gated process to own desktop automation when Session is
integrated in the future. No caller-specific security policy belongs in this lib.

All text in the public API is UTF-8. Win32 COM automation is initialized MTA
for each operation (do not call from a thread already initialized STA).
For GUI apps, invoke it from a dedicated MTA worker thread and control lifetime
outside this lib. UIA calls can block if target providers are unresponsive;
this version does not enforce deadlines or cross-process isolation. `PrintWindow`
may also synchronously block on a non-responsive target.

Failures return `{ value: null, error: Error }` with the six-field HHError schema
`source/operation/type/message/data[]/causes[]`. HRESULT and Win32 code + API
name/category are preserved in `data`. No hidden fallback or error downgrade.

## Standalone build and test (Windows)

The standalone CMake project requires a `nlohmann_json` 3.12 CMake package or
an existing checkout of its sources. Specify `-Dnlohmann_json_DIR=<installed
package>` when installed, or supply `COMPUTER_USE_NLOHMANN_SOURCE_DIR` pointing
to a local checkout. The existing checkout from this repo's dependency cache can
be reused without any network fetch:

```powershell
cmake -S lib/computer_use -B build/computer_use -DCOMPUTER_USE_BUILD_TESTS=ON -DCOMPUTER_USE_NLOHMANN_SOURCE_DIR=D:/homegrowh_harness/build/dependencies/external/nlohmann_json/src/hh_dep_nlohmann_json
cmake --build build/computer_use --config Release
ctest --test-dir build/computer_use -C Release --output-on-failure
```

Tests create an owned Win32 fixture window and a self-exiting native process,
exercise UIA/Win32/GDI/WIC and verify the error contract. The tests never
send a *valid* mouse/keyboard injection into real user applications. They
require an interactive desktop session with UI Automation available.

Not implemented: browser DOM/CDP, URL/sensitive-site policy, MSAA-only legacy
accessibility, OCR/vision interpretation, stable indexed-element action handles,
UIA cache/events, drag paths with custom intermediate points, background worker
process/IPC transport, per-operation cancellation and deadline controls. The
private Codex implementation and app-level approval protocol are not replicated.
Future backends should remain explicit operations, never hidden recovery in lib.
