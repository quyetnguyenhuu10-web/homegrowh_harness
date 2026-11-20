/** Package-owned SSE notifications; never part of the Electron Host contract. */
export type ReadonlyFolderEvent =
  | { type: "readonly_folder_changed"; conversationId: string; directories: (string | null)[] }
  | { type: "readonly_folder_selection"; conversationId: string; paths: string[] }
