import { expect, test } from "bun:test"
import { createTerminalDisplayBuffer, createTerminalRequestBuffer } from "./buffers.js"
import type { TerminalRequest } from "./types.js"

test("TerminalRequestBuffer is separate from chat Send, preserving binary keyboard input", () => {
  const requests: TerminalRequest[] = []
  const buffer = createTerminalRequestBuffer(request => requests.push(request))
  buffer.push({ type: "attach", terminalId: "term-1" })
  buffer.push({ type: "input", terminalId: "term-1", bytes: Uint8Array.of(0x03, 0x0d), source: "input" })
  buffer.push({ type: "resize", terminalId: "term-1", columns: 100, rows: 25 })
  expect(requests.map(request => request.type)).toEqual(["attach", "input", "resize"])
  expect(requests).toContainEqual({
    type: "input", terminalId: "term-1", bytes: Uint8Array.of(3, 13), source: "input",
  })
  expect(requests.every(request => !("text" in request) && request.type !== ("send" as string))).toBe(true)
})

test("DisplayBuffer lists terminal metadata but does not retain output chunks", () => {
  const buffer = createTerminalDisplayBuffer()
  const received: string[] = []
  const unsubscribe = buffer.subscribe(event => received.push(event.type))
  buffer.push({ type: "upsert", terminal: { terminalId: "term-a", status: "running", pid: 91 } })
  buffer.push({ type: "output", terminalId: "term-a", bytes: Uint8Array.of(27, 91, 51, 49, 109) })
  expect(buffer.snapshot()).toHaveLength(1)
  expect(buffer.snapshot()[0]?.pid).toBe(91)
  buffer.push({ type: "upsert", terminal: { terminalId: "term-a", status: "exited", pid: 91 } })
  expect(buffer.snapshot()[0]?.status).toBe("exited")
  buffer.push({ type: "remove", terminalId: "term-a" })
  expect(buffer.snapshot()).toEqual([])
  unsubscribe()
  buffer.push({ type: "replace", terminals: [{ terminalId: "term-b", status: "starting" }] })
  expect(received).toEqual(["upsert", "output", "upsert", "remove"])
  expect(buffer.snapshot().map(term => term.terminalId)).toEqual(["term-b"])
})
