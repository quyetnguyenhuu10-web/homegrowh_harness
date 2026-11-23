/** Pure type boundary for Root's Workspace child private JSONL transport. */
export type WorkspaceBackendRpc = {
  readonly bootstrap: unknown
  call(operation: string, payload?: unknown): Promise<unknown>
  onEvent(listener: (name: string, payload: unknown) => void): () => void
  close(): Promise<void>
}
