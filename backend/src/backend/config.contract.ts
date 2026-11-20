/** Declaration-only contract extracted from config.ts. Runtime APIs remain in their original owner. */

export type DesktopConfig = {
  root: string;
  workspace: string;
  conversationId: string;
  databaseRoot: string;
  runtimePath: string;
  protocolPath: string;
  nativeExecutable: string;
  mcpConfigPath?: string;
  modelRegistrationGrant?: string;
  context(workspace: string): string;
};
