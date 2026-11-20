/** Declaration-only contract extracted from presentation_contract.ts. Runtime APIs remain in their original owner. */

export type AttachmentAsset = {
  id: string;
  mime: string;
  size: number;
};

export type ImageAttachment = AttachmentAsset & {
  kind?: "image";
};

export type McpMention = {
  serverId: string;
  name: string;
};

export type QueuedUserMessage = {
  id: string;
  text: string;
  conversationId: string;
  type: "intervention";
  status: "queued" | "submitting";
};

export type ConfirmedUserMessage = Pick<QueuedUserMessage, "id" | "text" | "conversationId">;

export type FilesystemMode = "workspace_rw_deny" | "workspace_rw_ask" | "workspace_rw_auto" | "workspace_ro_ask";

export type DisplayError = {
  message: string;
};

export type FileUndoResult = {
  path: string;
  ok: boolean;
  error: DisplayError | null;
  note: string;
  replace_attempted: boolean;
  at: number;
  editIndex?: number;
};

export type FileUndoAttempt = {
  id: string;
  startedAt: number;
  finishedAt?: number;
  status: "running" | "settled" | "completed";
  results: FileUndoResult[];
};

export type FileChange = {
  path: string;
  additions: number;
  deletions: number;
  edits: number;
};

export type FileChangesRow = {
  id: string;
  type: "file_changes";
  conversationId: string;
  sendId: string;
  files: FileChange[];
  additions: number;
  deletions: number;
  undo: {
    status: "idle" | "running" | "settled" | "completed";
    history: FileUndoResult[];
    attempts: FileUndoAttempt[];
    remaining: number;
  };
};

export type ResolveFileIcon = (name: string, isDirectory: boolean, expanded: boolean) => string;
