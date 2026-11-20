/** Declaration-only contract extracted from panel_mcp.public.tsx. Runtime APIs remain in their original owner. */

export type McpConnectionKind = "server_url" | "tunnel" | "stdio";

export type McpAuthentication = "none";

export type McpProtocolVersion = "2025-11-25" | "2026-07-28";

export type McpConnection = {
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

export type McpPanelRequest = {
  type: "create_mcp";
  name: string;
  description: string;
  connection: McpConnection;
  authentication: McpAuthentication;
  protocolVersion: McpProtocolVersion;
} | {
  type: "dismiss_mcp";
};

export type McpPanelRequestBuffer = {
  push(request: McpPanelRequest): void;
};

export type McpPanelProps = {
  requestBuffer: McpPanelRequestBuffer;
};
