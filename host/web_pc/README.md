# Harness Web — independent Node Host

This is a **standalone web application**, not a Desktop remote control panel.
Its backend is forked at `package/chat-workspace-web`, with its own build,
HTTP/SSE owner and process. The original `package/chat-workspace`,
`host/desktop` and Session implementations are **not modified** by this Host.

The frontend uses the original `@hh/chat-ui-react` **ConversationSplitLayout,
ConversationNavigation, LazyChatContainer and ChatComposer** and `@hh/chat-client`
Send/Resync SDK. Only one ChatContainer is mounted at a time. Selecting a conversation — Harness, Codex
Gateway or Antigravity — switches that one viewport. **Server-side** lifetime
is independent: it retains multi-Session, session workers/RAM, indexed durable
history, paging, SSE patches, drafts, approvals, attachments and all active
conversation owners.

## Run

Use PowerShell from `D:\homegrowh_harness` with Node.js 24+ and the existing
repo dependencies installed:

```powershell
npm --prefix host/web_pc start -- --port 28998
```

`prestart` builds both the React frontend and the separate Node backend. The
terminal prints a `workspace_ready` JSON line. Open its **`url` value** in your
browser, for example `http://127.0.0.1:28998/<token>/index.html`. The token is
new on each start; do **not** strip it from the URL. Default without `--port`
is a random free localhost port.

Web Mobile is a separate program in `host/web-mobile`, with its own backend
in `package/chat-workspace-mobile` and a separate server port (typically
28999). It does **not** run on this Web PC server's token or HTTP routes.
The two runtimes do not implement cross-process Session synchronization.

To use a particular repository and database storage root:

```powershell
npm --prefix host/web_pc start -- --workspace D:\homegrowh_harness --db-root D:\hhdatabase1 --port 28998
```

By default, the existing `configs/conversation.toml` supplies the DB root.
`--workspace`, `--db-root`, `--runtime`, `--mcp-config` and `--conversation`
change only the **forked server's configuration**, never Desktop's.
Avoid running two independent writers on the same conversation concurrently.

For an explicitly trusted **private LAN** interface, add `--lan-ip` with an
IPv4 address assigned to this PC; the server validates the interface/subnet,
origin, host, remote view IDs and a distinct ephemeral 48-hex bearer. The
`remote_url` appears in the readiness line. **Do not expose plaintext HTTP
on the public Internet or forward this port.**

## Architecture

- `host/web_pc`: responsive desktop/mobile shell, one original chat container,
  original ConversationNavigation, client SDK Send, SSE/Resync, selection,
  history paging, folders, uploads, copy/feedback and approvals.
- `host/web_pc/src/WebPcApp.view_contributions.shared_leaf.ts` is a scoped fork
  of the **original Host `createViewContributionOwner`**. It validates the
  authorized `embedded.js` script, calls `EmbeddedViewContribution.mount`,
  and disposes it exactly once. The embedded UI is an **account/navigation**
  application only; its Web capability selects an existing conversation in
  the primary ChatContainer rather than creating a vendor-owned chat view.
- The original splitter updates `--hh-navigation-visible-width`. One Web-only
  adapter rule reconciles the SDK's older fixed `.left-panel-host` width so
  navigation, ChatContainer and composer move together. The SDK itself is
  unchanged.
- The **original Home rail** reuses its two application slots for
  Codex and Antigravity; Web Host does not append its own rail buttons.
  Each mounts its existing published
  `embedded.js` / `embedded.css`, the original Astryx vendor pill, account
  management, quota details and the vendor conversation navigation canvas.
  These surfaces occupy `applicationView` and never contain a ChatContainer.
  The optional `VendorConversationAPI.web.openInPrimaryChat` capability
  lets each plugin request an authorized conversation selection; the Web Host
  then returns to Home and switches the sole `.hh-chat-pane` ChatContainer.
  Switching Home/vendor pages never creates another Session in the browser.
- `package/chat-workspace-web`: independent fork of the Chat Workspace backend,
  with its own runtime, database service worker, four authoritative row workers,
  original Session/MCP/Hub/terminal dependencies and server-side multi owners.
- `package/chat-workspace-web/src/vendor.owner.ts`: host-owned direct bindings
  to the two **existing Node providers** in `plugins/codex_gateway` and
  `plugins/antigravity`; model registration stays inside the server. There is
  **no plugin manager, extension installation or Desktop extension control**.
- `/api` accepts the original typed `DesktopRequest`/`Result` protocol;
  `/events` delivers original `HostEvent` SSE. Same-origin token-protected
  `image`, `image-upload` and `directory` endpoints are retained.
- Browser-facing, server-owned capabilities are limited to
  `web_vendor_create`, `web_vendor_action`, `web_vendor_open` and
  `web_vendor_conversation`, scoped to the two known vendor IDs and the
  original conversation owner/grant. The bearer-protected Web Host proxies
  only those vendors' allowlisted panel/account/quota resources and serves
  the **already-built** original vendor UI bundle; it does not rebuild,
  hot-replace or install extensions. Direct model registration,
  extension-control and shutdown are forbidden from the browser.

Codex/Antigravity reuse the existing locally installed provider binaries and
stored credentials. No fake model or duplicate inference engine is created.
Account sign-in may be needed through the existing provider credentials;
the browser does not invent a new vendor toolbar or model-selection UI.
Provider availability depends on local credentials
and upstream service access.

## Build and tests

```powershell
npm --prefix host/web_pc run build
npm --prefix host/web_pc run build:server
npm --prefix host/web_pc test
```

The normal UI test checks the original SDK, navigation, Send and simulated
event recovery. The separately activated **real server tests** use an isolated
test DB and a running Web Host:

```powershell
$env:HH_WEB_E2E_URL = 'http://127.0.0.1:28998/<token>/index.html'
$env:HH_WEB_E2E_REPO = 'D:\homegrowh_harness\host\web_pc\.local\e2e-repo'
node --test host/web_pc/tests/live-server.e2e.mjs
node --test host/web_pc/tests/live-browser.e2e.mjs
```

Run the two live tests **sequentially**, with a fresh isolated test DB; they
both create/delete conversations and must not modify the same catalog at
the same time.

The server test covers real bootstrap, Codex/Antigravity conversation creation,
multiple server view identities, resync, paging, repository creation, rename,
deletion, security fencing and SSE. The browser test verifies both original
vendor UIs actually mount (account tab, canvas, native Astryx pill), chat
selection routes back into the single ChatContainer, and switching Home,
Codex, Antigravity does not mount a second chat or Right Panel. It also
drags the SDK splitter and verifies the navigation **and ChatContainer both
resize**, verifies the original Codex/Antigravity icon assets/colors, and
ensures clicking a vendor canvas conversation **unmounts its account/navigation
UI and returns to the original Home ChatContainer**. No vendor chat DOM or
secondary browser chat view is permitted.

These tests do **not** send paid/live model inference requests. They verify
the real application transport and session-owner composition without spending
provider tokens or modifying normal user conversations.
