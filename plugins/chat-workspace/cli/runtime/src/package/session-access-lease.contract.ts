/** Declaration-only contract extracted from session-access-lease.ts. Runtime APIs remain in their original owner. */

import type { NetworkAccess } from "../lib/access-api.contract.js";

export type NetworkAccessLease = {
  network_access: NetworkAccess;
  close(): Promise<void>;
};

/** Native lock capabilities supplied by the owning process bootstrap. */
export type NetworkLockPort = {
  open(path: string): Promise<{
    read(): Promise<string>
    write(text: string): Promise<void>
    commit(): Promise<void>
    close(): Promise<void>
  }>
  isContention(error: unknown): boolean
}
