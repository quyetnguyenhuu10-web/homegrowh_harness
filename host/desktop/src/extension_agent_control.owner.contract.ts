/** Declaration-only contract extracted from extension_agent_control.owner.ts. Runtime APIs remain in their original owner. */

export type AgentExtensionCommand = {
  method: "list";
} | {
  method: "deploy";
  extensionId: string;
  install: boolean;
} | {
  method: "open";
  extensionId: string;
  conversationId?: string;
};
