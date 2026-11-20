/** Declaration-only contract extracted from mcp_store.ts. Runtime APIs remain in their original owner. */

export type McpDocument = Record<string, unknown> & {
  mcpServers: Record<string, Record<string, unknown>>;
};
