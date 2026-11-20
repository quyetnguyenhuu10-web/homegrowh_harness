/** Declaration-only contract extracted from native_mcp_peer.public.ts. Runtime APIs remain in their original owner. */

export type McpPeer = {
  route: {
    endpoint: string;
    address: string;
  };
  request(method: string, input?: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
};
