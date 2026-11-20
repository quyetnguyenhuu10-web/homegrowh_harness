/** Declaration-only contract extracted from data_server.ts. Runtime APIs remain in their original owner. */

export type GitPanelServer = {
  url: string;
  close(): Promise<void>;
};
