/** Declaration-only contract extracted from display_projection.ts. Runtime APIs remain in their original owner. */

export type DisplayTool = {
  id: string;
  run_id: string;
  turn_id: string;
  call_id: string;
  snapshot_position: string;
  name: string;
  arguments: Record<string, unknown>;
  result?: unknown;
  terminal_id?: string;
  command_id?: number;
  row?: unknown;
};

export type DisplayEvent = {
  row_position?: number | bigint;
  timestamp_ms?: number | bigint | string;
  sequence?: number | bigint | string;
  source?: unknown;
  type?: unknown;
  data?: unknown;
  references?: unknown;
};

export type DisplayTerminalChange = {
  terminal_id: string;
  command_id: number;
  revision: string;
};
