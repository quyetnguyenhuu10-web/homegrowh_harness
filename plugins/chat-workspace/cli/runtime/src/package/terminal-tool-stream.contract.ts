/** Declaration-only contract extracted from terminal-tool-stream.public.ts. Runtime APIs remain in their original owner. */

export type CommandStreamFrame = {
  terminalId: string;
  commandId: number;
  bytes: Uint8Array;
  completed: boolean;
};
