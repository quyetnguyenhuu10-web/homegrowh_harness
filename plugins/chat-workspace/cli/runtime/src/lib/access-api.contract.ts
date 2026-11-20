/** Declaration-only contract extracted from access-api.ts. Runtime APIs remain in their original owner. */

export type NetworkAccess = "none" | "internet_client";

export type AccessOption = {
  id: string;
  filesystem_access: "read_only" | "read_write";
  network_access: NetworkAccess;
  description: string;
};

export type AccessApi = {
  listAccess(): Promise<AccessOption[]>;
  defaultAccess(): Promise<AccessOption>;
  setErrorHandler(handler: (error: unknown) => void): void;
};
