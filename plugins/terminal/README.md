# Terminal

Dynamic extension `terminal`: process/Node backend, serial plugin invocation, right.panel, host scope. It declares `tab_mode = "independent"` for **Host tabs**, separately from its internal PowerShell tabs. Host navigation parks the existing view and PTYs; only closing the relevant Host tab disposes its page, and closing the last Host tab tears down the extension. No Host/Session changes. API: get_error, describe, open, close, uninstall, set_repository.

The embedded extension subscribes to the Host's existing `hostViewRegistry.registerBuffer("terminal", ...)` active-repository snapshot and unsubscribes on disposal. Each new PowerShell terminal captures that repository path when created and sends it with its `create` frame. The backend fixes the cwd at PTY spawn; active repository changes never `cd` or restart an existing terminal, even if that terminal belongs to another Host tab. If the Host has not published a snapshot, the backend's explicit `open.repositoryPath` (or later `set_repository` fallback) is used for new shells. Each Host tab owns its own independent set of internal terminal tabs and streaming connections.

## Reference and parity

Ported from `D:\md_ai\src\main\terminal\sessions\terminalSession.ts` and renderer `TerminalOverlay.ts`: node-pty 1.1.0 / Windows ConPTY, PowerShell 7 (`pwsh.exe -NoLogo`), xterm 6.0.0 + FitAddon 0.11.0, 13px Cascadia Mono, lineHeight 1.18, 5000-line scrollback, #101010 theme to match the ChatContainer surface, multiple closable tabs, keyboard tab navigation, resize, ANSI/color/control input, EOF/exit state. The Host owns right-panel geometry rather than md_ai's center-chat bottom-overlay splitter. English-input forcing is not ported (the reference hides this toggle); no global input-language changes are made.

## Ownership and security

This is a **manual user terminal**, not an agent terminal tool. It does not call Session, read conversation DBs or inject tool results. Shells have the desktop user's OS permissions, **not Session PSEC**. Process isolation is not a filesystem security sandbox. Only explicit OS/shell environment keys are inherited; provider tokens/credentials are not copied. PowerShell profiles still follow pwsh's normal behavior.

Each panel owns a 127.0.0.1 HTTP server with a random 256-bit URL prefix. Streaming GET and JSON POST check exact trusted renderer Origin and channel identity, with max 16 clients. Every streaming connection owns exactly one PTY. NDJSON output + ordered POST input works with the Host's existing HTTP-only connect-src CSP; no WebSocket or Host CSP relaxation is needed. Handshake: create → ready → attach. Input max 32 KiB; POST body max 64 KiB; dimensions 1..1000. Input/attach/resize/ACK share one FIFO POST queue, bounded to 256 KiB. Output uses ordered sequence ACK **after** xterm.write's callback, pauses PTY at 256 KiB outstanding and resumes below 64 KiB. Startup buffer is bounded at 1 MiB; transport buffer bounded at 2 MiB; protocol/buffer failure closes the connection and disposes its PTY. No automatic reconnect, retry, or shell replacement.

Closing a tab/disconnecting kills its process tree. Host close/uninstall disposes all owned shells before success. Synchronous process-exit cleanup is also registered. Like the reference node-pty owner, this is **not a native Job Object guarantee**: hard worker crash/TerminateProcess can prevent JS cleanup. No claim is made that arbitrary detached descendants survive/terminate exactly like a Windows Job Object. Do not use this extension as an automated sandbox escape.

## Offline dependencies

`third_party/node-pty` (MIT) 1.1.0 copied from md_ai's installed package, with lib + win32-x64 prebuilds, conpty DLL/worker + LICENSE. `third_party/xterm` (MIT) 6.0.0 and `addon-fit` (MIT) 0.11.0 copied from md_ai. Licenses retained. Runtime requires only files inside this package; no runtime dependency on D:\md_ai. Build uses existing repo Host esbuild. Windows x64 + PowerShell 7 required; no fallback shell.

Build is offline and uses the committed vendored dependencies via explicit esbuild aliases; no npm install, node_modules writes, or network access is needed. Source declares the pinned public package APIs; emitted backend imports remain inside this extension package. Build: `npm --prefix plugins/terminal run build`; tests: `npm --prefix plugins/terminal test`. Publish/hot-install via Host `ExtensionDeploy({extensionId:'terminal',install:true})`, not manual profile/DB edits.
