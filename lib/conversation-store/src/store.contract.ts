/** Declaration-only contract extracted from store.ts. Runtime APIs remain in their original owner. */

export type DisplayToolCacheEntry = {
  id: string;
  run_id: string;
  turn_id: string;
  call_id: string;
  snapshot_position: string;
  name: string;
  arguments: unknown;
  result?: unknown;
  terminal_id?: string;
  command_id?: number;
};
