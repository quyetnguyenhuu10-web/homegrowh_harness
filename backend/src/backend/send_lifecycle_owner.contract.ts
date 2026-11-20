/** Per-Send cleanup port. No Session implementation, plugin handle or UI
 * dependency can enter this declaration-only lifecycle contract. */
export type SendLifecyclePort<Error> = {
  conversationId: string
  sendId: string
  normalize(cause: unknown, operation: "send" | "close_runtime" | "handoff"): Error
  runtimeId(): number | bigint | undefined
  closeRuntime(runtimeId: number | bigint): Promise<void>
  closing(): void
  execute(): Promise<void>
  handoff(failed: boolean): Promise<void>
  cancelledBeforeNative(cause: unknown): boolean
  report(cause: unknown): void
  activity(status: "completed" | "failed"): void
  unresolved(): void
  finalize(): void
}
