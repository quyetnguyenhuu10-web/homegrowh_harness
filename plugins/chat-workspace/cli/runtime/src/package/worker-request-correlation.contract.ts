/** Declaration-only contract extracted from worker-request-correlation.ts. Runtime APIs remain in their original owner. */

export interface SessionRunnerPending {
  resolve(): void;
  reject(error: unknown): void;
}
