// Public local facade. Re-export only the owned Public operation and
// declaration-only contracts, preserving the original package-visible names.
export { createMcpManager, mcpError } from "./src/mcp.public.js"
export type { McpRoute, McpManager, McpManagerOptions, McpDependencies, McpPeer, McpPeerOptions } from "./src/api.js"
export type { McpCreate, McpServer, McpCatalog } from "./src/mcp.types.contract.js"
