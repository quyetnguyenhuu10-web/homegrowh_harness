import { createResyncController, type ResyncChangeIdentity } from "../src/index.js"

// This deliberately models an application's own protocol without importing its
// package. The SDK must track IDs without knowing its rows or error envelope.
type NativeError = { source: string; operation: string; type: string; message: string;
  data: unknown[]; causes: NativeError[] }
type ApplicationRow = { id: string; type: "file_changes"; undo: {
  history: { error: NativeError | null }[]
} }
type ApplicationChange =
  | { type: "append"; items: ApplicationRow[] }
  | { type: "update"; id: string; item: ApplicationRow }
  | { type: "batch"; mutations: (
      { type: "append"; items: ApplicationRow[] } | { type: "update"; id: string; item: ApplicationRow }
      | { type: "clear" })[] }
  | { type: "error_banner"; item: { summary: string } }
type ApplicationEvent =
  | { type: "render"; conversationId: string; viewId: string; change: ApplicationChange }
  | { type: "activity"; activity: { conversationId: string; sendId: string; status: "running" | "completed" } }
  | { type: "context_usage"; conversationId: string; usage: { used: number; limit: number } }
  | { type: "status"; conversationId: string; text: string }
  | { type: "catalog"; conversations: { id: string; title: string }[] }
  | { type: "resync_required" }
  | { type: "error"; error: NativeError }
type ApplicationSnapshot = { conversationId: string; viewId: string; atTail: boolean;
  rows: ApplicationRow[]; activities: { conversationId: string; sendId: string }[];
  status: string; conversations: { id: string; title: string }[];
  errorNotices: { id: string; error: NativeError }[] }

declare const next: ApplicationSnapshot
declare const handle: (event: ApplicationEvent) => void
const controller = createResyncController({
  current: () => ({ owner: "a", viewId: "v" }),
  request: async (): Promise<ApplicationSnapshot> => next,
  apply(snapshot, changes) {
    const status: string = snapshot.status
    const notices: NativeError[] = snapshot.errorNotices.map(notice => notice.error)
    const conversations: { id: string; title: string }[] = snapshot.conversations
    const changed: boolean = changes.structural || changes.rows.has("r")
    void [status, notices, conversations, changed]
  },
  receive: handle,
  report: cause => { throw cause },
})
const accept: (event: ApplicationEvent) => void = controller.receive
void accept

// The minimal tracked mutation contract must still require the exact ID or
// items used by the resync lock, rather than allowing arbitrary malformed rows.
// @ts-expect-error An update without the target ID cannot be tracked.
const invalidUpdate: ResyncChangeIdentity = { type: "update", item: { id: "a" } }
// @ts-expect-error An append without rows cannot be tracked.
const invalidAppend: ResyncChangeIdentity = { type: "append" }
void [invalidUpdate, invalidAppend]
