# Chat Workspace Web — independent backend fork

This package is a source fork of `package/chat-workspace/src` and its bundled
local library helpers, adapted to run as an independent **Node 24+** Web Host.
There are no upstream mutations or runtime dependencies on `host/desktop`.
The fork keeps the original history, RAM, Send/Session, multi-view and database
owners, and composes only two built-in vendor providers, Codex Gateway and
Antigravity. It does not expose extension installation or Desktop Host control.
The Web Host runs the two prebuilt providers' existing account/quota panel
servers and proxies their allowlisted panel routes under the Web Host bearer
URL. Their original embedded UI, canvas and vendor pill render in the single
main workspace rather than in Desktop's Right Panel. No hot build or reload
pipeline is present.

Build with `node package/chat-workspace-web/scripts/build.mjs` from the repo
root. The dedicated `host/web_pc/scripts/start-server.mjs` launcher sets the
internal registration grant and configuration, and starts `dist/main.mjs`.
The browser communicates with this server via original HTTP/SSE contracts.

For launch instructions and E2E tests, see `host/web_pc/README.md`.
