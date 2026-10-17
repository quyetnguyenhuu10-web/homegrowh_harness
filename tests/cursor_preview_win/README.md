# 60-second Windows cursor preview (standalone)

The same WinForms edge glow, status pill and click ripple now ship with
Computer Use V2. Its resident session starts them on registration and keeps
them visible until cancel, ESC or Session shutdown, rather than using the
test's 60-second duration. Both preview and production now apply the Bibata
Extra Large .cur/.ani scheme while active; the native resident uses a
CursorShapeScope RAII lease and restores it on normal shutdown.

Run from a normal interactive **PowerShell 7** Windows session:

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\tests\cursor_preview_win\preview_60s.ps1
```

This previews **Bibata Modern Ice v2.0.7 Extra Large (48x48, white cursor with black outline)** from the [original GitHub project](https://github.com/ful1e5/Bibata_Cursor/releases/tag/v2.0.7). The official archive is downloaded if necessary; only the `.cur` and `.ani` files needed for Windows cursor roles are extracted to an `assets` subdirectory. Original Bibata license: GPL-3.0.

It also builds and runs a small native WinForms **three-ring ripple effect**, following the staggered rings/opacity-decay approach of [Cursor-Overlay](https://github.com/james-armendariz/Cursor-Overlay) (MIT license). The C# test implementation is independent and does not bundle Electron or copy the original JS. Left mouse clicks yield cyan rings, right clicks amber, middle clicks violet. During the preview a demo ripple occurs at the cursor hotspot every four seconds, so you can see it without clicking. Rings are anchored at the **actual pointer hotspot** from `WH_MOUSE_LL`, not the center of the mouse icon. No keyboard or mouse control/injection is performed.

**Ready-made overlay UI:** Uses the MIT-licensed `FrameRenderer`, `EdgeGlow`, `PanelRenderer`, `PanelForm`, `Theme`, `LayeredWindow`, `PanelState` from [datuloar/dsh-computer-use-win](https://github.com/datuloar/dsh-computer-use-win) (pinned attribution in `ripple_overlay/upstream_dsh/SOURCE.md`). The original renderer supplies a four-strip soft edge glow and a compact dark `Esc to stop` status pill; **there is no fullscreen blue wash**. The glow, ripple and persistent ring around the real pointer are click-through; the pill itself now accepts drag-and-drop without activating an app. Physical `Esc` exits the test and signals PowerShell to restore the cursor scheme early. This preview does not integrate upstream agent/input tools or Computer Use.

The **status pill stays rendered by the upstream `PanelRenderer` unchanged in layout and styling**. Only its hit-test and window movement were added. The glow border alone is configured with `CornerDip = 0` to remove the original rounded screen corners; its colors and fade remain unchanged.

Original author screenshots are kept in `references/upstream-indicator.png` and `references/upstream-screen.png` for direct visual comparison (MIT license in `ripple_overlay/upstream_dsh/LICENSE`). The previous test's full-screen blue panel has been retired.

Requires **PowerShell 7 and .NET 10 SDK**. `dotnet build` compiles the local test before any system cursor changes, and the script checks that the overlay's hooks and upstream status frame are ready. The windows terminate automatically. Diagnostics are saved to `ripple-preview.last.log`.

The script changes only the currently loaded system pointers via `LoadCursorFromFileW` and `SetSystemCursor`. It **does not** edit the registry, install a permanent cursor scheme, or connect to Computer Use. `SPI_SETCURSORS` restores the user's existing configured scheme after 60 seconds. The separate hidden watchdog also restores the scheme if the parent script unexpectedly exits. Manual emergency restore:

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\tests\cursor_preview_win\restore_watchdog.ps1 -DelaySeconds 1
```

For a quick check before a full preview, pass `-DurationSeconds 3`.

To regression-test the same early cancel + restore path *without injecting a real keyboard event*, use `-DurationSeconds 10 -SimulateEscAfterSeconds 2`. The regular 60-second command still waits for physical `Esc` or its timer.
