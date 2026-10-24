/** Standalone MCP domain types. No Desktop UI or plugin protocol dependency. */
export type McpServer = { id: string; name: string; description?: string; connected: boolean }
export type McpCatalog = { revision: number; servers: McpServer[] }
export type McpCreate = { name: string; description: string;
  connection: { kind: "server_url"; url: string }
    | { kind: "tunnel"; tunnelId: string; endpointUrlTemplate: string }
    | { kind: "stdio"; command: string; args: string[]; cwd?: string; env?: Record<string, string> };
  authentication: "none";
  protocolVersion: "2025-11-25" | "2026-07-28" }
export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
