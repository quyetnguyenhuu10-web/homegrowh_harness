# Windows internal Setup (unsigned, x64)

## Installation paths

- The Setup directory dialog still selects the application installation directory.
- Application code and configs stay under that selection (`app/resources/app/configs`).
- Only the native runtime payload (`bin`, including Node and runtime dependencies)
  is deployed separately to `%LOCALAPPDATA%/Homegrowh Harness/runtime/bin` on the
  system drive, on both installation and update.
- Setup generates `runtimev2.toml` in the application's configs directory with
  absolute executable locators pointing at that runtime. No source is moved.
- Existing configs are preserved across updates. Portable builds retain their
  bundled runtime; Setup records its external runtime location explicitly.


## GitHub Releases internal updater

The production Desktop Host checks **only**
`quyetnguyenhuu10-web/homegrowth-harness-release` (not the source repository).
Publish from a build machine after `stage`, `smoke`, and `make-installer` complete:

```powershell
# GitHub CLI must already be authenticated with permission to publish releases.
node scripts/release/publish-update.mjs --version 1.0.0 --dry-run
npm run release:publish -- --version 1.0.0
```

Each release must include **both** the exact
`Homegrowh-Harness-Setup-<version>-win-x64.exe` and its `.exe.sha256` generated
by `make-installer.mjs`. Tags are `v<version>`. The release repository must be
public: the installed app does not ship with a GitHub token. The updater reads
the GitHub Releases API over HTTPS, compares versions (including prereleases),
downloads, verifies the declared asset size and SHA-256, and asks before
installing. The blue circular down-arrow is at the bottom of the Home rail.

Installation uses the **existing NSIS Setup**, in the existing directory,
after closing the Host and its Windows Job. Windows Task Scheduler runs a
per-user, one-shot **Node helper copied outside the installation directory**,
so the app's own runtime can be replaced. It verifies SHA-256 again, runs
`Setup.exe /S /D=<existing install directory>`, and reopens Harness. Logs live
under `%LOCALAPPDATA%\Homegrowh Harness\updates\update.log`. The scheduler
service must be available and permit per-user tasks. Failure to schedule leaves
Harness running with its downloaded installer intact.

Updates are **unsigned, internal only**: HTTPS and SHA-256 detect transport
corruption but cannot prove publisher identity if the release account is
compromised. Keep repository publisher permissions restricted. The user data
directory remains outside the managed installation payload. The existing NSIS
installer does not provide transactional rollback; test updates on a separate
Windows account before distributing widely.

This distribution layer packages the **already built production executables**,
Desktop and extensions. It does not replace CMake, Session, Host or the plugin
protocol. It never builds C++/TypeScript or runs npm on an end-user machine.

Research and rationale: [production installer references](../../docs/INTERNAL_WINDOWS_SETUP.md).

## Build inputs and commands

Run from the repository root in PowerShell, after building the production
native runtime, Desktop, Chat Workspace and shipped extensions:

```powershell
# Explicit paths are important if a build sandbox redirects LOCALAPPDATA.
$env:HH_RELEASE_NATIVE_BIN = 'C:\Users\YOUR_USER\AppData\Local\Programs\Homegrowh Harness\bin'
$env:HH_RELEASE_VC_REDIST = 'C:\Program Files (x86)\Microsoft Visual Studio\2019\Community\VC\Redist\MSVC\14.29.30133\x64\Microsoft.VC142.CRT'
$env:HH_MAKENSIS = 'D:\tools\nsis-3.13\makensis.exe'

npm run release:audit
node --test scripts/release/*.test.mjs
node scripts/release/stage.mjs --plan --name internal-win-x64-example --version 0.2.0-internal.1
node scripts/release/stage.mjs --name internal-win-x64-example --version 0.2.0-internal.1
node scripts/release/smoke.mjs --name internal-win-x64-example
node scripts/release/make-installer.mjs --name internal-win-x64-example
```

Only the build machine needs NSIS and the licensed Visual Studio redistributable
input. Use the x64 CRT matching or newer than the toolset used for the native
build. Never collect arbitrary DLLs from System32. App-local CRT updates are our
responsibility; they are not automatically serviced by the central VC installer.

Overlay is published self-contained with .NET. To **explicitly reuse** an earlier
verified overlay instead of publishing it, set
`HH_RELEASE_PREBUILT_OVERLAY_STAGE` to an existing release stage name. Its overlay
checksum and license are checked. This is reuse, not a fresh overlay compilation.

`stage` fails if its destination or scratch directory already exists. It copies
allowed runtime/app files, materializes package links, trims production modules,
and removes old browser chunks not reachable from current entries. Only the
release copy is pruned. Development diagnostics, screenshots, databases, personal
settings/MCP configuration, private-key files and PDBs must not be distributed.
Terminal uses its packaged offline node-pty/xterm artifacts, not a target-machine
npm install. Runtime JS uses Electron Node and bundled Node; no Bun is shipped.

## Setup behavior

- One offline `.exe` plus a separate `.sha256` integrity file.
- Windows 10/11 x64 target; no elevation requested. Choose a short, writable
  local folder. Setup rejects paths too long for its longest payload entry before
  extraction.
- Welcome → installation directory → optional desktop shortcut → progress →
  Finish with **Launch Homegrowh Harness**.
- Default: `%LOCALAPPDATA%\Programs\Homegrowh Harness Preview`, distinct from the
  CMake developer runtime. Actual payload lives in its managed `app/` subtree.
- Start menu links and a Windows Installed Apps/uninstall entry are created.
- On a fresh profile, Browser, Git View, Open File, OpenAI Codex and Terminal
  are marked installed. The mandatory Chat Workspace is bundled separately.
  Demo/test extensions are not production defaults. Later launches preserve
  extension uninstall choices instead of reinstalling them silently.
- Agent-approved `ExtensionDeploy` uses the included Node/npm and esbuild
  compiler; no global Node, npm or Bun is needed. Writing plugin source in
  installed `resources/app/plugins/<id>` still requires explicit Session
  workspace-write permission, then separate Host deploy approval.- MCP UI/runtime capability is retained, but **no MCP server package, server
  registration or personal token is preconfigured**. Users add their own servers.
- Users configure/sign in to their own model provider; no developer login ships.
- Generated runtime locators are resolved for the target installation. Nonexistent
  developer drive roots are removed and installation/state volumes covered.
  User model/provider/MCP settings are seeded only if absent.
- Config, conversations, UI profile and initial workspace are under
  `%LOCALAPPDATA%\Homegrowh Harness\{config,data,profile,workspace}`.
- Close the app before reinstalling/updating or uninstalling. Same-folder
  reinstalls are supported; there is no automatic updater or transactional
  rollback. Do not change the selected folder for an existing install without
  first uninstalling it. User-edited absolute executable paths may need updating.
- Uninstall requires the managed marker, removes the owned payload and shortcuts,
  and keeps user state plus unrelated files outside `app/`.

**Agent extension deploy smoke (without global npm or Bun):**

```powershell
node scripts/release/extension-deploy-smoke.mjs --name internal-win-x64-example
```

This creates and compiles a temporary TypeScript extension inside the isolated
release stage using the packaged Node/npm/esbuild, then removes the probe.
## Verify the REAL Setup

```powershell
node scripts/release/installer-smoke.mjs build/release-dist/Homegrowh-Harness-Setup-0.2.0-internal.1-win-x64.exe
```

This runs Setup and Uninstall on the current machine, in a unique directory
under `build/release-dist`. It temporarily changes the per-user Preview uninstall key
and Start menu shortcuts, backing up/restoring previous values/files. It checks
unsafe-target rejection, a new nested path with spaces, native launch, installed
Electron boot, preinstalled extensions, empty MCP, reinstall and uninstall.
It leaves a `report.json` in its diagnostic fixture. Pass `--skip-reinstall` to
exercise fresh install/boot/uninstall only. Extraction can take several minutes on
slower storage; leave the wizard running. It is **not a clean VM test**.

## Unsigned release limits

The installer is intentionally unsigned. SmartScreen can warn about an unknown
publisher. Users should verify the source and checksum; enterprise policy or
Smart App Control may block unsigned applications entirely. Never disable Windows
security as part of installation. There is no certificate/signing requirement in
the build, and no promise to bypass operating-system policy.

Validate on a clean Windows machine/account before broad distribution, including
native sandbox tools, provider login and a real MCP connection. Local smoke cannot
prove every OS version or external provider works. Third-party redistribution
terms still apply, including Electron/Chromium, Node, bundled Git, CRT, cursor
assets and the self-contained overlay. This is an internal release, not a public
store submission or an independently audited clean-checkout release.
