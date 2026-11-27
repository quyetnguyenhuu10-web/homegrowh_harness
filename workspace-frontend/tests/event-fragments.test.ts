import { expect, test } from "bun:test"
import { error, object } from "@hh/desktop-protocol"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { createDesktopTransport } from "../src/ui/transport.js"

const protocol = { error, object, isError: is_hh_error, normalizeError: normalize_error }
const PART = 256 * 1024
const id = "a".repeat(32)

function wire(value: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(value))
  const total = Math.ceil(bytes.length / PART)
  return Array.from({ length: total }, (_, index) => ({
    type: "hh_event_fragment", id, index, total, bytes: bytes.length,
    data: Buffer.from(bytes.subarray(index * PART, Math.min((index + 1) * PART, bytes.length)))
      .toString("base64"),
  }))
}

function mockSource() {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "EventSource")
  const sources: Source[] = []
  class Source {
    static CLOSED = 2
    readyState = 1
    onmessage?: (event: { data: string }) => void
    onopen?: () => void
    onerror?: () => void
    constructor() { sources.push(this) }
    close() { this.readyState = 2 }
    send(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) }) }
  }
  Object.defineProperty(globalThis, "EventSource", { configurable: true, value: Source })
  return { sources, restore() {
    if (previous) Object.defineProperty(globalThis, "EventSource", previous)
    else Reflect.deleteProperty(globalThis, "EventSource")
  } }
}

test("transient SSE interruption invalidates activity immediately and requests catch-up on reconnect", () => {
  const source = mockSource()
  try {
    const events: Array<{ type: string }> = []
    const stop = createDesktopTransport("http://127.0.0.1:1234/token/", protocol)
      .subscribe(event => events.push(event))
    source.sources[0]!.onopen?.()
    source.sources[0]!.readyState = 0
    source.sources[0]!.onerror?.()
    source.sources[0]!.onerror?.()
    expect(events.map(event => event.type)).toEqual(["error"])
    source.sources[0]!.onopen?.()
    expect(events.map(event => event.type)).toEqual(["error", "resync_required"])
    stop()
  } finally { source.restore() }
})

test("large initial render is applied exactly once after all committed SSE fragments", () => {
  const source = mockSource()
  try {
    const events: unknown[] = []
    const stop = createDesktopTransport("http://127.0.0.1:1234/token/", protocol)
      .subscribe(event => events.push(event))
    const original = { type: "render", conversationId: "c", viewId: "v", change: {
      type: "batch", mutations: [{ type: "clear" }, { type: "append",
        items: [{ id: "row-1", text: "Xin chào 🪴".repeat(220_000) },
          { id: "row-2", text: "Đúng thứ tự" }] }],
    } }
    const frames = wire(original)
    expect(frames.length).toBeGreaterThan(3)
    for (const frame of frames.slice(0, -1)) source.sources[0]!.send(frame)
    expect(events).toEqual([])
    source.sources[0]!.send(frames.at(-1))
    expect(events).toEqual([original])
    source.sources[0]!.send({ type: "status", conversationId: "c", text: "ok" })
    expect(events).toHaveLength(2)
    stop()
  } finally { source.restore() }
})

test("lost/repeated fragment never publishes a partial render and requests resync", () => {
  const source = mockSource()
  try {
    const events: Array<{ type: string }> = []
    const stop = createDesktopTransport("http://127.0.0.1:1235/token/", protocol)
      .subscribe(event => events.push(event))
    const frames = wire({ type: "render", conversationId: "c", viewId: "v", change: {
      type: "batch", mutations: [{ type: "append", items: [
        { id: "r", text: "x".repeat(1_000_000) },
      ] }],
    } })
    source.sources[0]!.send(frames[0])
    source.sources[0]!.send(frames[0])
    expect(events.map(e => e.type)).toEqual(["error", "resync_required"])
    // A sequence beginning in the middle cannot be accepted as a page.
    source.sources[0]!.send(frames[1])
    expect(events.map(e => e.type)).toEqual([
      "error", "resync_required", "error", "resync_required",
    ])
    stop()
  } finally { source.restore() }
})
