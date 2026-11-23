import { expect, test } from "bun:test"
import { createRequire } from "node:module"
import { runChatTerminalCommand, ChatTerminalReplyAssembler } from
  "../../../package/chat-workspace/src/backend/terminal_native_owner.public.ts"

const { Decoder, Encoder } = createRequire(
  new URL("../../../package/chat-workspace/package.json", import.meta.url))("cbor-x")
const encoder = new Encoder({ useRecords: false, structuredClone: false, pack: false })
const decoder = new Decoder({ useRecords: false, mapsAsObjects: true })
const owner = {
  conversationId: "chat_42",
  repositoryPath: "D:\\repo-selected",
  conversationDirectory: "D:\\chat-metadata\\chat_42",
  executable: "C:\\harness\\homegrowth_harness.exe",
  runtimePath: "C:\\harness\\configs\\runtimev2.toml",
  network: "none" as const,
  hostLoopback: false,
  delta: { endpoint: "\\\\.\\pipe\\hh-chat-delta-local", address: "desktop.terminal.delta" },
}
const stopped = { stopped: true }
function fixture(result: { ok: boolean; value: unknown; error: unknown } = {
  ok: true, value: stopped, error: null,
}) {
  const sent: { destination: string; address: string; body: Record<string, unknown> }[] = []
  const peers: { endpoint: string; executable: string }[] = []
  let closed = 0
  const connect = async (endpoint: string, executable: string) => {
    peers.push({ endpoint, executable })
    return {
      async register(address: string) { return address },
      async send(destination: string, payload: Uint8Array, address?: string) {
        sent.push({ destination, address: address ?? "", body:
          decoder.decode(payload) as Record<string, unknown> })
        return "native-command-message"
      },
      async receive() {
        const body = sent.at(-1)!.body
        return { kind: "data", status: "delivered", payload: encoder.encode({
          ...result, request_id: body.request_id,
        }) }
      },
      close() { closed++ },
    }
  }
  return { sent, peers, connect, get closed() { return closed } }
}

test("Chat sends native CBOR terminal_shutdown through its local owner daemon with complete policy", async () => {
  const f = fixture()
  const reply = await runChatTerminalCommand({
    ...owner, plan: { operation: "terminal_shutdown" }, connect: f.connect,
  })
  expect(reply).toEqual(stopped)
  expect(f.peers).toEqual([{ endpoint: process.platform === "win32"
    ? "\\\\.\\pipe\\hh-terminal-v2-chat_42"
    : "/tmp/hh-terminal-v2-chat_42.sock", executable: owner.executable }])
  expect(f.sent).toHaveLength(1)
  const frame = f.sent[0]!
  expect(frame.destination).toBe("terminal.chat_42.commands")
  expect(frame.address).toMatch(/^chat\.terminal\.reply\./)
  expect(frame.body).toEqual({
    version: 1, owner_id: owner.conversationId,
    conversation_id: owner.conversationId,
    workspace: owner.repositoryPath, runtime_path: owner.runtimePath,
    conversation_db_path: owner.conversationDirectory,
    terminal_delta_endpoint: owner.delta.endpoint,
    terminal_delta_address: owner.delta.address,
    timeout_ms: 0xffffffff, network: owner.network,
    host_loopback: owner.hostLoopback,
    plan: { operation: "terminal_shutdown" },
    reply_address: frame.address, request_id: expect.any(String),
  })
  expect(f.closed).toBe(1)
})

test("Chat forwards only the approved finish_early plan without rewriting native fields", async () => {
  const f = fixture({ ok: true, value: { action: "finish_early", running: false }, error: null })
  const terminalId = "term-" + "b".repeat(32)
  const plan = { operation: "terminal_command" as const, action: "finish_early" as const,
    terminalId, message: "finished by user" }
  const reply = await runChatTerminalCommand({ ...owner,
    network: "internet_client", hostLoopback: true, plan, connect: f.connect })
  expect(reply).toEqual({ action: "finish_early", running: false })
  expect(f.sent[0]!.body.plan).toEqual(plan)
  expect(f.sent[0]!.body.network).toBe("internet_client")
  expect(f.sent[0]!.body.host_loopback).toBe(true)
  expect(f.closed).toBe(1)
})

test("invalid terminal control plans fail before connecting to a native daemon", async () => {
  const f = fixture()
  for (const plan of [
    { operation: "terminal_run", commands: ["echo no"] },
    { operation: "terminal_shutdown", terminalId: "term-unknown" },
    { operation: "terminal_command", action: "input", terminalId: "term-" + "a".repeat(32) },
    { operation: "terminal_command", action: "finish_early", terminalId: "../escape" },
  ]) {
    await expect(runChatTerminalCommand({ ...owner, plan: plan as never,
      connect: f.connect })).rejects.toMatchObject({ type: "protocol_error" })
  }
  expect(f.peers).toEqual([])
})

test("native six-field terminal failure crosses Chat reply without changing its error", async () => {
  const nativeError = { source: "sessions_v2", operation: "terminal_finish_early",
    type: "state_error", message: "Terminal already closed",
    data: [{ terminalId: "term-" + "c".repeat(32) }], causes: [] }
  const f = fixture({ ok: false, value: null, error: nativeError })
  await expect(runChatTerminalCommand({ ...owner,
    plan: { operation: "terminal_shutdown" }, connect: f.connect })).rejects.toEqual(nativeError)
  expect(f.closed).toBe(1)
})

test("native multipart reply correlates its request id and refuses changed sequence", () => {
  const assembler = new ChatTerminalReplyAssembler("req-original")
  const invalid = encoder.encode({ terminal_reply_chunk: 1, request_id: "req-another",
    index: 0, total_bytes: 8 * 1024 * 1024 + 1, final: false, bytes: new Uint8Array([1]) })
  expect(() => assembler.accept(invalid)).toThrow()
})
