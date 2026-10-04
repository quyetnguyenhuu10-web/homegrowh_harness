import type { RuntimeEvent } from "./types.js"

export class EventPersistenceQueue {
  #queue: RuntimeEvent[] = []
  #draining: Promise<void> | null = null
  #failure: unknown = null
  #timer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly writeBatch: (events: RuntimeEvent[]) => Promise<void>,
    private readonly batchSize = 64,
    private readonly flushDelayMs = 8,
  ) {}

  enqueue(event: RuntimeEvent) {
    if (this.#failure !== null) return
    this.#queue.push(event)
    if (this.#queue.length >= this.batchSize) this.#startDrain()
    else if (this.#timer === null && this.#draining === null) {
      this.#timer = setTimeout(() => {
        this.#timer = null
        this.#startDrain()
      }, this.flushDelayMs)
    }
  }

  #startDrain() {
    if (this.#draining !== null || this.#queue.length === 0) return
    if (this.#timer !== null) {
      clearTimeout(this.#timer)
      this.#timer = null
    }
    const draining = this.#drain()
    void draining.catch(() => {})
    this.#draining = draining
  }

  async #drain() {
    try {
      while (this.#queue.length > 0) {
        const batch = this.#queue.splice(0, this.batchSize)
        await this.writeBatch(batch)
      }
    } catch (error) {
      this.#failure = error
      throw error
    } finally {
      this.#draining = null
      if (this.#failure === null && this.#queue.length > 0) this.#startDrain()
    }
  }

  async flush() {
    if (this.#timer !== null) {
      clearTimeout(this.#timer)
      this.#timer = null
    }
    this.#startDrain()
    while (this.#draining !== null) {
      await this.#draining
    }
    if (this.#failure !== null) throw this.#failure
  }
}
