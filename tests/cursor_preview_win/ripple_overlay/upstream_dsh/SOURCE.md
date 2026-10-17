Original Windows indicator graphics are copied from:

- https://github.com/datuloar/dsh-computer-use-win
- Pinned upstream commit: `328dd24682aa19f9289cb0540e8fc0e8dde5810f`
- Source directory: `backends/csharp/`
- License: MIT (see LICENSE)

Imported original renderer units: `FrameRenderer.cs`, `PanelRenderer.cs`,
`LayeredWindow.cs`, `EdgeGlow.cs`, `Theme.cs`, `PanelForm.cs`, `PanelState.cs`.
The original `Interop.cs` contains OS calls beyond graphics, so this test intentionally
replaces it with `Native.Rendering.cs` containing **only** the required
rendering calls. `GlobalUsings.cs` supplies the imports that the upstream
PowerShell compiler script supplies. `PanelRenderer.cs` changes its product
name from DeepSeek to Homegrowh Harness; visual design stays upstream.

Preview override: `FrameRenderer.cs` sets `CornerDip = 0`, so the screen-edge
glow now meets at four **square** corners. The gradient, colors, four-strip
rendering, and pill UI otherwise remain those of the upstream renderer.

No upstream Computer Use backend, click/typing automation, network service,
or CLI is imported or invoked. `SessionFrameOverlay.cs` is our small adapter.
