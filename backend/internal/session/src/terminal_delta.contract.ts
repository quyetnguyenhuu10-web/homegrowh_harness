/** Declaration-only contract extracted from terminal_delta.public.ts. Runtime APIs remain in their original owner. */

export type TerminalDeltaHub = {
  endpoint: string;
  register(address: string): Promise<string>;
  receive(handle: string): Promise<{
    kind: string;
    payload: Uint8Array;
  }>;
  close(): void;
};

export type TerminalDeltaFrame = {
  conversationId: string;
  terminalId: string;
  kind: "output" | "completed";
  bytesBase64: string;
};

export type TerminalDeltaBatch = {
  streamId: string;
  after: number;
  through: number;
  frames: TerminalDeltaFrame[];
};
