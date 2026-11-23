/** Declaration-only contract extracted from config.ts. Runtime APIs remain in their original owner. */

export type DesktopConfig = {
  root: string;
  workspace: string;
  conversationId: string;
  databaseRoot: string;
  catalogDbPath: string;
  backendConfigPath: string;
  runtimePath: string;
  protocolPath: string;
  nativeExecutable: string;
  context(workspace: string): string;
};
