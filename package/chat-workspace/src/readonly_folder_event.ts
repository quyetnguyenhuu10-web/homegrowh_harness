/** Legacy declaration-only SSE contract for the UI; backend code moved to
 * backend/src/readonly_folder_event.ts. No duplicated runtime implementation. */
export type ReadonlyFolderEvent =
  | { type: "readonly_folder_changed"; conversationId: string; directories: (string | null)[] }
  | { type: "readonly_folder_selection"; conversationId: string; paths: string[] }
