/** Declaration-only contract extracted from mcp.types.ts. Runtime APIs remain in their original owner. */

export type McpServer = {
  id: string;
  name: string;
  description?: string;
  connected: boolean;
};

export type McpCatalog = {
  revision: number;
  servers: McpServer[];
};

export type McpCreate = {
  name: string;
  description: string;
  connection: {
    kind: "server_url";
    url: string;
  } | {
    kind: "tunnel";
    tunnelId: string;
    endpointUrlTemplate: string;
  } | {
    kind: "stdio";
    command: string;
    args: string[];
    cwd?: string;
    env?: Record<string, string>;
  };
  authentication: "none";
  protocolVersion: "2025-11-25" | "2026-07-28";
};
