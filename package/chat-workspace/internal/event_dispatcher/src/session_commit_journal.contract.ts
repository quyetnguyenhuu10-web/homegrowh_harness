/** Declaration-only contract extracted from session_commit_journal.ts. Runtime APIs remain in their original owner. */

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
