/** Declaration-only contract extracted from workspace.public.tsx. Runtime APIs remain in their original owner. */

import type { McpPanelRequest } from "./panel_mcp.contract.js";

export type McpServerItem = Readonly<{
  id: string;
  name: string;
  description?: string;
  connected: boolean;
}>;

export type McpWorkspaceRequest = McpPanelRequest | {
  type: "set_mcp_connection";
  mcpId: string;
  connected: boolean;
};

export type McpWorkspaceProps = {
  /** Host-allocated physical panels. This view contributes content only. */
  hostSlots?: { navigation: string; main: string; overlay: string };
  /** Undefined: caller has not supplied data yet, so show real loading skeletons.
   * []: data has loaded and there are no MCP servers (leave the list blank). */
  servers?: readonly McpServerItem[];
  /** UI-only intent awaiting an authoritative MCP catalog update. */
  pendingConnections?: ReadonlyMap<string, boolean>;
  requestBuffer: {
    push(request: McpWorkspaceRequest): void;
  };
};
