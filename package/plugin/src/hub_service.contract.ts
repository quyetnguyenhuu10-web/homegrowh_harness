/** Declaration-only contract extracted from hub_service.ts. Runtime APIs remain in their original owner. */

export type PluginHubRequest = {
  id: string;
  manifest: string;
  method: "load" | "call" | "invoke";
  name?: string;
  args?: unknown[];
  reply_address: string;
};
