import { expect, test } from "bun:test"
import { createPageWheelGate, PAGE_WHEEL_IDLE_GAP_MS, PAGE_WHEEL_COMMIT_GUARD_MS } from
  "../../../package/chat-ui-react/src/presentation/chat_container/page_wheel_gate.js"

test("one wheel burst cannot issue another page request after commit", () => {
  const gate = createPageWheelGate()
  expect(gate.wheel(100)).toBe(false) // gesture moved to the physical edge
  gate.request()
  expect(gate.phase()).toBe("loading")
  for (let at = 110; at <= 210; at += 10) {
    expect(gate.wheel(at)).toBe(true)
  }
  gate.settled(215)
  expect(gate.phase()).toBe("settling")
  for (let at = 220; at <= 400; at += 20) {
    expect(gate.wheel(at)).toBe(true)
    expect(gate.phase()).toBe("settling")
  }
  expect(gate.wheel(400 + PAGE_WHEEL_IDLE_GAP_MS - 1)).toBe(true)
  expect(gate.wheel(400 + PAGE_WHEEL_IDLE_GAP_MS - 1 + PAGE_WHEEL_IDLE_GAP_MS)).toBe(false)
  expect(gate.phase()).toBe("ready")
})

test("the in-flight backend request cannot be unlocked by silence or another gesture", () => {
  const gate = createPageWheelGate()
  gate.wheel(100)
  gate.request()
  expect(gate.wheel(100 + 10_000)).toBe(true)
  expect(gate.freshInput()).toBe(false)
  expect(gate.holdsRequests()).toBe(true)
  gate.settled(10_020)
  expect(gate.freshInput()).toBe(true)
  expect(gate.holdsRequests()).toBe(false)
})

test("new scrollbar or keyboard gesture can request after completion", () => {
  const gate = createPageWheelGate()
  gate.request()
  gate.settled(100)
  expect(gate.freshInput()).toBe(true)
  expect(gate.phase()).toBe("ready")
  gate.request()
  gate.settled(500)
  expect(gate.wheel(1000)).toBe(false) // no preceding wheel burst
})

test("a main-thread stall across DOM commit is not a new wheel gesture", () => {
  const gate = createPageWheelGate()
  gate.wheel(100)
  gate.request()
  gate.wheel(130)
  // Browser was busy laying out the new 240-row window and did not deliver
  // another wheel event for 800 ms. This is still the queued old gesture.
  gate.settled(930)
  expect(gate.wheel(950)).toBe(true)
  expect(gate.phase()).toBe("settling")
  expect(gate.wheel(930 + PAGE_WHEEL_COMMIT_GUARD_MS - 1)).toBe(true)
  expect(gate.wheel(930 + PAGE_WHEEL_COMMIT_GUARD_MS + PAGE_WHEEL_IDLE_GAP_MS + 10)).toBe(false)
  expect(gate.phase()).toBe("ready")
})
