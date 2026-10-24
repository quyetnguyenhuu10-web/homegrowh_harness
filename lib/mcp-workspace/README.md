# MCP Workspace Library

`lib/mcp-workspace` is an independent MCP **library**, not a Harness plugin.
It has no `plugin.json`, capability registration, Plugin Loader or Plugin Service.
It owns MCP TOML metadata, persisted connection choice, generation-aware state,
catalog revisions, idempotent restore and peer lifecycle. It exposes only the
public root `lib/mcp-workspace/index.ts` (`createMcpManager` and domain types).

The library itself cannot import other `lib/` owners, the Host, or Chat Workspace.
The native MCP peer implementation belongs to `package/chat-workspace/src/native_mcp_peer.public.ts`.
Chat Workspace injects that transport when constructing the manager:

```ts
import { createMcpManager } from "../../../lib/mcp-workspace/index.js"
import { startMcpPeer } from "./native_mcp_peer.public.js"

const manager = await createMcpManager({
  path, endpoint, executable, sandbox,
  onCatalog(servers, revision) { /* publish UI update */ },
  onError(error) { /* propagate the six-field HHError */ },
}, { startPeer: startMcpPeer })
try {
  await manager.restore() // at most one attempt for persisted connected choice
  const catalog = await manager.list()
  // manager.create(...) writes a disconnected entry without connecting
  // manager.connect(id, selected) handles explicit connection intent
} finally {
  await manager.close()
}
```

The library validates public named inputs using `src/validation.schemas.json`
(without any plugin manifest). It preserves an existing structured HHError by
identity, reports explicit dependency/lifecycle failures, and serializes
requests. Chat Workspace owns the native transport, sandbox and Hub route.
There is still **real** inter-process Message Hub traffic to the native MCP
runtime; there is no Plugin Service hop between Chat Workspace and this library.

### Build and verification

```powershell
npm ci --prefix lib/mcp-workspace --ignore-scripts --no-audit
npm --prefix lib/mcp-workspace run typecheck
npm --prefix lib/mcp-workspace run build
npm --prefix lib/mcp-workspace run test:contracts
bun test package/chat-workspace/integration-tests/mcp-runtime.test.ts
bun test package/chat-workspace/integration-tests/mcp-stdio.test.ts
```

The optional native integration tests require a working native Harness build
and sandbox permissions. They live with the caller composition, not under this
library leaf. The 6-field error contract, TOML structure and explicit user
connection choice are unchanged by the promotion to a library.
