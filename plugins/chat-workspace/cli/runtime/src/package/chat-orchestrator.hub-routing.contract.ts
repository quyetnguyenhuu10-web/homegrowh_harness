/** Declaration-only contract extracted from chat-orchestrator.hub-routing.support_public.ts. Runtime APIs remain in their original owner. */

export type ChatHubRouting = {
  activate(): Promise<void>;
  stop(): void;
};
