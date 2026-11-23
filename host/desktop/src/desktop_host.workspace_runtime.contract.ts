/** Declaration-only contract extracted from desktop_host.workspace_runtime.support_public.ts. Runtime APIs remain in their original owner. */

export type WorkspaceEntry = {
  pluginId: string;
  url: string;
  /** Private authenticated LAN link; present only when remote access was explicitly enabled. */
  remoteUrl?: string;
  embeddedScript: string;
  embeddedStyle: string;
};

export type WorkspaceLaunch = {
  url: string;
  entry: WorkspaceEntry;
  close(): Promise<void>;
};

export type DesktopHostWorkspaceRuntimeDependencies = {
  root: string;
  argument: (key: string) => string | undefined;
};
