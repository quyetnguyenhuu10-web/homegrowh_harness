# Windows portable release staging

This is an **opt-in distribution layer**, not a replacement for CMake, Session
V2, the Desktop Host or plugin workers. No C++ or TypeScript core source is
modified by this workflow. Staging **never modifies/deletes** the source
checkout or the installed production runtime.

## Commands (Windows x64)

```powershell
npm run release:audit
npm run release:plan
npm run release:stage
npm run release:smoke
node scripts/release/make-installer.mjs
node scripts/release/make-zip.mjs
```

`release:audit` checks the already-built Electron and installed native/Node
artifacts. `release:plan` is read-only. `release:stage` copies only explicit app
packages, Electron, Bun and the installed native runtime to
`release-dist/win-x64-portable`. If that directory already exists, it **fails**
instead of overwriting anything. `release-dist/` is ignored by Git.
The staging command then trims copied `node_modules` to a production dependency
closure. The original modules are never pruned or changed. The staged app is
intentionally unpacked for relative imports; it is not an optimized ASAR build.

Run `Homegrowh Harness.exe` from the *portable stage*. The distribution-only
`bootstrap.cjs` points Desktop at:

- packaged native/runtime executable and bundled Bun;
- `%LOCALAPPDATA%/Homegrowh Harness/config` for per-user settings and MCP;
- `%LOCALAPPDATA%/Homegrowh Harness/data` for the conversation DB;
- `%LOCALAPPDATA%/Homegrowh Harness/profile` for UI configuration;
- `%LOCALAPPDATA%/Homegrowh Harness/workspace` for initial workspace.

Initial model settings have one OpenAI model entry and no credentials. The user
must configure a working provider. First-launch config files are created only
if absent. Do not ship the developer `configs/settings.toml`, `mcp.toml` or
`conversation.toml`, which contain local paths/settings.

## Important limits

- This is **portable preview staging**, not a signed installer or a confirmed
  public release. Validate on a clean Windows account/VM and run end-to-end
  tests before publishing.
- `make-installer.mjs` wraps the already staged portable tree in a per-user
  NSIS installer. Only the build machine needs `makensis.exe`; it fails without
  changing the stage if NSIS is unavailable. Its uninstaller keeps user data
  in `%LOCALAPPDATA%/Homegrowh Harness`. This setup remains unsigned.
- Setup now has a **Choose Installation Folder** page (editable path and
  Browse button). Default: `%LOCALAPPDATA%/Programs/Homegrowh Harness Preview`,
  separate from the CMake developer runtime. Upgrades remember the previously
  chosen location via the per-user uninstall registry key.
- Files are placed in a managed `app/` directory below the selected folder.
  Uninstall requires an exact installation marker and only removes `app/` plus
  its own shortcut/uninstaller/marker; unrelated files in that folder and all
  `%LOCALAPPDATA%/Homegrowh Harness` conversation/model/MCP state are kept.
  Non-empty foreign `app/` directories, source checkouts, the old developer
  runtime directory and drive roots are rejected.
- The new setup output is `Homegrowh-Harness-Setup-0.1.0-win-x64-select-folder.exe`
  so the prior fixed-path installer is not overwritten.
- The installer uses solid zlib compression to avoid long LZMA build times;
  this can make the Setup file larger but does not change the installed files.
- `make-zip.mjs` produces a portable ZIP plus SHA-256 checksum using Windows
  `tar.exe`, without requiring NSIS. It refuses to overwrite previous files.
- The Electron layout deliberately uses `resources/app` rather than ASAR to
  preserve the Desktop source-relative asset locators without editing core TS.
- Runtime `node_modules` are initially copied as installed and then trimmed to
  declared production/optional/peer dependencies plus known implicit imports.
  This is not yet a separately lockfile-reinstalled or security-audited tree.
- Plugin runtime may still require further distribution path changes;
  `bootstrap.cjs` can be updated independently from the native/TS cores.
- The existing source CMake/CI graph has obsolete package paths. A release
  from a **clean checkout** must pass independently before it is trusted.
- If offline dotnet publish is unavailable, set `HH_RELEASE_PREBUILT_OVERLAY_STAGE`
  to the name of an earlier, verified `release-dist` stage (for example
  `win-x64-release-prep`). Only that stage's manifest-hash-verified,
  self-contained overlay and accompanying license are reused; no fallback
  occurs unless explicitly selected. This is not a fresh overlay build.
- The .NET overlay, Electron, Bun, Node and third-party UI assets require
  their respective redistribution/license audits. A repository-level LICENSE
  file and signing/update strategy must be settled before public release.
- The native runtime uses a Win32 account sandbox. A real clean-account
  filesystem/network and terminal smoke is mandatory; a successful file copy
  is not proof that its sandbox is ready.

## Recommended next step

Once the portable stage boots and its native tests pass on a clean machine,
add a standalone NSIS/electron-builder *packager* whose input is only this
verified staging directory. Do not run CMake/npm install during an end-user
installation.
