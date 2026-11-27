/** Declaration-only contract extracted from server.ts. Runtime APIs remain in their original owner. */

export type FilePanelServer = {
  url: string;
  repositoryChanged(): void;
  close(): Promise<void>;
};
