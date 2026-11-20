import type { HHError } from "./error.contract.js";
import type { McpCreate, McpServer, McpCatalog } from "./mcp.types.contract.js";

export type { McpCreate, McpServer, McpCatalog };
export type McpRoute = { endpoint: string; address: string }
export type McpManagerOptions = {
  path: string; endpoint: string; executable: string; hubExecutable?: string; arguments?: string[];
  onCatalog(servers: McpServer[], revision: number): void;
  onError(error: HHError): void;
}
/** Explicit native transport port. Caller-supplied implementations retain the
 * same lifecycle/policy contract; the default starts the native MCP peer.
 */
export type McpPeerOptions = Omit<McpManagerOptions, "path" | "onCatalog"> & {
  onEvent(event: Record<string, unknown>): void
}
export type McpPeer = {
  route: McpRoute;
  request(method: string, input?: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}
export type McpDependencies = { startPeer?(input: McpPeerOptions): Promise<McpPeer> }
export type McpManager = {
  readonly route: McpRoute;
  list(): Promise<McpCatalog>;
  create(server: McpCreate): Promise<McpCatalog>;
  connect(id: string, selected: boolean): Promise<McpCatalog>;
  restore(): Promise<void>;
  close(): Promise<void>;
}
