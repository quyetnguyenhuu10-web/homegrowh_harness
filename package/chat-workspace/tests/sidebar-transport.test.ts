import { error, object } from "@hh/desktop-protocol"
import { normalize_error, is_hh_error } from "@hh/error-contract"
const testTransportProtocol = { error, object, isError: is_hh_error, normalizeError: normalize_error }
import { expect, test } from "bun:test"
import { createDesktopTransport } from "../src/ui/transport.js"
import type { HostEvent } from "../src/protocol.public.js"

test("viewports share one event stream; closing one subscriber does not disconnect the others", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "EventSource")
  const sources: FakeSource[] = []
  class FakeSource {
    static CLOSED = 2
    readyState = 1
    onmessage?: (event: { data: string }) => void
    onopen?: () => void
    close() { this.readyState = 2 }
    constructor() { sources.push(this) }
  }
  Object.defineProperty(globalThis, "EventSource", { configurable: true, value: FakeSource })
  try {
    const transport = createDesktopTransport("http://fixture.invalid/token/", testTransportProtocol)
    const first: HostEvent[] = [], second: HostEvent[] = []
    const stopFirst = transport.subscribe(event => first.push(event))
    const stopSecond = transport.subscribe(event => second.push(event))
    expect(sources).toHaveLength(1)
    const emit = () => sources[0]!.onmessage!({ data: JSON.stringify({ type: "status", conversationId: "b", text: "Running" }) })
    emit()
    expect(first).toHaveLength(1); expect(second).toHaveLength(1)
    stopSecond()
    expect(sources[0]!.readyState).toBe(1)
    emit()
    expect(first).toHaveLength(2); expect(second).toHaveLength(1)
    stopFirst()
    expect(sources[0]!.readyState).toBe(FakeSource.CLOSED)
  } finally {
    if (previous) Object.defineProperty(globalThis, "EventSource", previous)
    else Reflect.deleteProperty(globalThis, "EventSource")
  }
})
