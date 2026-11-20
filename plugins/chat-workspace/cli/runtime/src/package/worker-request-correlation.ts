/**
 * Transport-local correlation state. Each run and cancellation has a separate
 * monotonically assigned identity; callbacks and worker I/O stay with Public.
 * This independent operation owns only pending registries and readiness.
 */

import type { SessionRunnerPending } from "./worker-request-correlation.contract.js";
export type { SessionRunnerPending } from "./worker-request-correlation.contract.js";

export class SessionRunnerCorrelation<Run extends SessionRunnerPending> {
  readonly ready: Promise<void>
  private resolveReady!: () => void
  private rejectReady!: (error: unknown) => void
  private readonly runs = new Map<number, Run>()
  private readonly cancellations = new Map<number, SessionRunnerPending>()
  private nextRunId = 1
  private nextCancelId = 1
  private workerFailure: unknown = null

  constructor() {
    this.ready = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve
      this.rejectReady = reject
    })
  }

  readySucceeded(): void { this.resolveReady() }
  readyFailed(error: unknown): void { this.rejectReady(error) }

  addRun(run: Run): number {
    if (this.workerFailure !== null) throw this.workerFailure
    const id = this.nextRunId++
    this.runs.set(id, run)
    return id
  }

  findRun(id: number): Run | undefined { return this.runs.get(id) }

  takeRun(id: number): Run | undefined {
    const run = this.runs.get(id)
    this.runs.delete(id)
    return run
  }

  addCancellation(cancellation: SessionRunnerPending): number {
    if (this.workerFailure !== null) throw this.workerFailure
    const id = this.nextCancelId++
    this.cancellations.set(id, cancellation)
    return id
  }

  takeCancellation(id: number): SessionRunnerPending | undefined {
    const cancellation = this.cancellations.get(id)
    this.cancellations.delete(id)
    return cancellation
  }

  // A transport failure invalidates every outstanding promise. Return the
  // detached callbacks to Public, which owns the decision to reject them.
  failed(error: unknown): { runs: Run[]; cancellations: SessionRunnerPending[] } {
    this.workerFailure = error
    this.rejectReady(error)
    const runs = [...this.runs.values()]
    const cancellations = [...this.cancellations.values()]
    this.runs.clear()
    this.cancellations.clear()
    return { runs, cancellations }
  }
}
