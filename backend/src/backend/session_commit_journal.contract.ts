/** Root-owned durable Session receipt contract, separate from Chat projection. */

export type SessionCommitJournal = {
  version: 1;
  owner: string;
  runId: string;
  createdAtMs: number;
  events: unknown[];
  terminalFrames: {
    streamId: string;
    cursor: number;
    frame: {
      conversationId: string;
      terminalId: string;
      bytesBase64: string;
      kind: "output" | "completed";
    };
  }[];
};
