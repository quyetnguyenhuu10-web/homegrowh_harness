import type { SessionEvent } from "./session-runner-local.contract.js";

/** Single-reader FIFO: push always wakes the pending consumer; close drains queued events. */
export class WakeEventBuffer extends Array<SessionEvent> {
  private closed = false
  private wake: (() => void) | null = null

  override push(...events: SessionEvent[]): number {
    const length = super.push(...events)
    const current = this.wake
    this.wake = null
    current?.()
    return length
  }

  close(): void {
    this.closed = true
    const current = this.wake
    this.wake = null
    current?.()
  }

  async next(): Promise<SessionEvent | null> {
    for (;;) {
      const event = this.shift()
      if (event !== undefined) return event
      if (this.closed) return null
      await new Promise<void>((done) => {
        if (this.length > 0 || this.closed) {
          done()
          return
        }
        this.wake = done
      })
    }
  }
}

