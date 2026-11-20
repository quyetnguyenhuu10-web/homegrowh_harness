import { expect, test } from "bun:test"
import { Encoder } from "cbor-x"
import { TerminalReplyAssembler } from "../../../backend/src/backend/terminal_reply_frames.js"
import { error, object } from "@hh/desktop-protocol"

const encoder = new Encoder({ useRecords: false, structuredClone: false, pack: false })
const chunkBytes = 8 * 1024 * 1024
const validation = { error, object }

test("Terminal reply assembler accepts the original small CBOR response", () => {
  const input = { request_id: "small", ok: true, value: { exitCode: 3, output: "hello" }, error: null }
  expect(new TerminalReplyAssembler("small", validation).accept(encoder.encode(input))).toEqual(input)
})

test("Terminal reply assembler reconstructs large CBOR output with no loss", () => {
  const input = { request_id: "big", ok: true, value: { output: "x".repeat(17 * 1024 * 1024), exitCode: 2 }, error: null }
  const encoded = encoder.encode(input)
  const assembler = new TerminalReplyAssembler("big", validation)
  let complete: unknown
  for (let offset = 0, index = 0; offset < encoded.length; ++index) {
    const chunk = encoded.subarray(offset, offset + chunkBytes)
    const last = offset + chunk.length === encoded.length
    complete = assembler.accept(encoder.encode({ terminal_reply_chunk: 1, request_id: "big",
      index, total_bytes: encoded.length, final: last, bytes: chunk }))
    if (!last) expect(complete).toBeUndefined()
    offset += chunk.length
  }
  expect(complete).toEqual(input)
})

test("Terminal reply assembler rejects incorrect request, sequence and truncated final", () => {
  const data = new Uint8Array(chunkBytes)
  const frame = (overrides: Record<string, unknown>) => encoder.encode({
    terminal_reply_chunk: 1, request_id: "expected", index: 0,
    total_bytes: chunkBytes + 3, final: false, bytes: data, ...overrides,
  })
  expect(() => new TerminalReplyAssembler("expected", validation).accept(frame({ request_id: "other" }))).toThrow()
  expect(() => new TerminalReplyAssembler("expected", validation).accept(frame({ index: 1 }))).toThrow()
  const assembler = new TerminalReplyAssembler("expected", validation)
  expect(assembler.accept(frame({}))).toBeUndefined()
  expect(() => assembler.accept(frame({ index: 1, final: true, bytes: new Uint8Array(2) }))).toThrow()
  expect(() => new TerminalReplyAssembler("expected", validation).accept(frame({ total_bytes: 0 }))).toThrow()
})
