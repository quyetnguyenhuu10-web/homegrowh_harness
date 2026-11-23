/** Chat-owned native Terminal Hub wire; Root owns neither inbox nor terminal logs. */
import { randomUUID } from "node:crypto"
import { Decoder, Encoder } from "cbor-x"

type Hub = {
  register(address: string): Promise<string>
  send(address: string, payload: Uint8Array, replyAddress?: string): Promise<string>
  receive(handle: string): Promise<{ kind: string; status: string; payload: Uint8Array }>
  close(): void
}
type Frame = { conversationId: string; terminalId: string; kind: "output" | "completed"; bytesBase64: string }
type Batch = { streamId: string; after: number; through: number; frames: Frame[] }
type Inbox = {
  subscribe(listener: (conversationId: string) => void): () => void
  readBatch(conversationId: string): Promise<Batch>
  ack(conversationId: string, cursor: number): Promise<void>
}
const encoder = new Encoder({ useRecords: false, structuredClone: false, pack: false })
const decoder = new Decoder({ useRecords: false, mapsAsObjects: true })
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const fault = (operation: string, message: string, data: unknown[] = []) => ({
  source: "chat_workspace", operation, type: "protocol_error", message, data, causes: [],
})

/** Serial per-conversation presentation, ACK only after success. A failed lane
 * never ACKs or advances until the physical owner is restarted. */
export function createChatTerminalDeltaPump(input: {
  inbox: Inbox
  present(conversationId: string, batch: Batch): Promise<unknown>
  report(cause: unknown): void
}) {
  const lanes = new Map<string, Promise<void>>()
  const failed = new Map<string, unknown>()
  const observed = new Set<string>()
  let accepting = true
  let closed = false
  let closeTask: Promise<void> | undefined
  const schedule = (conversationId: string): Promise<void> => {
    if (closed) return Promise.reject(fault("terminal_delta", "Terminal inbox is closed"))
    if (failed.has(conversationId)) return Promise.reject(failed.get(conversationId))
    const previous = lanes.get(conversationId) ?? Promise.resolve()
    const current = previous.then(async () => {
      if (closed) throw fault("terminal_delta", "Terminal inbox owner closed before delivery")
      if (failed.has(conversationId)) throw failed.get(conversationId)
      const batch = await input.inbox.readBatch(conversationId)
      if (!Number.isSafeInteger(batch.after) || !Number.isSafeInteger(batch.through)
        || batch.through < batch.after || batch.through - batch.after !== batch.frames.length)
        throw fault("terminal_delta", "Invalid native terminal inbox cursor batch")
      if (!batch.frames.length) return
      if (batch.frames.some(frame => frame.conversationId !== conversationId))
        throw fault("terminal_delta", "Mixed terminal conversation identities")
      if (await input.present(conversationId, batch) !== true)
        throw fault("terminal_delta", "Chat presentation did not accept native terminal frames")
      if (closed) throw fault("terminal_delta", "Terminal inbox closed before ACK")
      await input.inbox.ack(conversationId, batch.through)
    }).catch(cause => {
      if (!failed.has(conversationId)) {
        failed.set(conversationId, cause)
        if (!closed) input.report(cause)
      }
      throw cause
    }).finally(() => {
      if (lanes.get(conversationId) === current) lanes.delete(conversationId)
    })
    lanes.set(conversationId, current)
    return current
  }
  const unsubscribe = input.inbox.subscribe(conversationId => {
    if (accepting && !closed && !failed.has(conversationId)) {
      observed.add(conversationId)
      void schedule(conversationId).catch(() => {})
    }
  })
  return {
    async drain(conversationId: string): Promise<void> {
      if (closed) throw fault("terminal_delta", "Terminal inbox is closed")
      if (failed.has(conversationId)) throw failed.get(conversationId)
      // Native terminal_shutdown flushes DeltaForwarder before replying. The
      // Hub receiver can still be decoding a queued frame when that other Hub
      // replies; join notifications and make two fresh reads after a quiet turn.
      await (lanes.get(conversationId) ?? Promise.resolve())
      await schedule(conversationId)
      await new Promise<void>(done => setTimeout(done, 20))
      await (lanes.get(conversationId) ?? Promise.resolve())
      await schedule(conversationId)
      if (failed.has(conversationId)) throw failed.get(conversationId)
    },
    async close(): Promise<void> {
      if (closeTask) return closeTask
      accepting = false
      unsubscribe()
      // Pending lanes may already be inside presentation. Allow them to
      // complete and ACK before closing their worker/Hub backing inbox.
      closeTask = (async () => {
        try {
          await Promise.allSettled([...lanes.values()])
          const results = await Promise.allSettled([...observed].map(id => this.drain(id)))
          const rejected = results.find(item => item.status === "rejected")
          if (rejected?.status === "rejected") throw rejected.reason
          if (failed.size) throw failed.values().next().value
        } finally { closed = true }
      })()
      return closeTask
    },
  }
}

/** Native reply is either CBOR or native terminal_reply_chunk framing. */
export class ChatTerminalReplyAssembler {
  private chunks: Buffer[] = []
  private nextIndex = 0
  private totalBytes: number | undefined
  private receivedBytes = 0
  constructor(private readonly requestId: string) {}
  accept(payload: Uint8Array): unknown | undefined {
    const frame: unknown = decoder.decode(payload)
    if (!object(frame) || !("terminal_reply_chunk" in frame)) {
      if (this.totalBytes !== undefined)
        throw fault("terminal_command", "Terminal multipart reply interrupted")
      return frame
    }
    const bytes = frame.bytes, index = frame.index, total = frame.total_bytes
    const chunkBytes = 8 * 1024 * 1024, maxBytes = 256 * 1024 * 1024
    if (frame.terminal_reply_chunk !== 1 || frame.request_id !== this.requestId
      || !Number.isSafeInteger(index) || !Number.isSafeInteger(total)
      || typeof frame.final !== "boolean" || !(bytes instanceof Uint8Array)
      || index !== this.nextIndex || (total as number) <= chunkBytes
      || (total as number) > maxBytes || this.totalBytes !== undefined && this.totalBytes !== total
      || !bytes.length || bytes.length > chunkBytes
      || bytes.length > (total as number) - this.receivedBytes)
      throw fault("terminal_command", "Invalid native terminal multipart sequence")
    this.totalBytes = total as number
    this.nextIndex++
    this.receivedBytes += bytes.length
    this.chunks.push(Buffer.from(bytes))
    if (frame.final !== (this.receivedBytes === total))
      throw fault("terminal_command", "Invalid native terminal multipart completion")
    return frame.final ? decoder.decode(Buffer.concat(this.chunks, total as number)) : undefined
  }
}

export type ChatTerminalControlPlan =
  | { operation: "terminal_command"; action: "finish_early"; terminalId: string; message?: string }
  | { operation: "terminal_shutdown" }

export async function runChatTerminalCommand(input: {
  conversationId: string
  repositoryPath: string
  conversationDirectory: string
  executable: string
  runtimePath: string
  network: "none" | "internet_client"
  hostLoopback: boolean
  delta: { endpoint: string; address: string }
  plan: ChatTerminalControlPlan
  connect: (endpoint: string, executable: string) => Promise<Hub>
  timeoutMs?: number
}): Promise<unknown> {
  const id = input.conversationId, plan = input.plan
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(id) || !object(plan)
    || (plan.operation !== "terminal_shutdown"
      && (plan.operation !== "terminal_command" || plan.action !== "finish_early"
        || typeof plan.terminalId !== "string" || !/^term-[A-Za-z0-9_-]+$/.test(plan.terminalId)
        || (plan.message !== undefined && (typeof plan.message !== "string"
          || Buffer.byteLength(plan.message, "utf8") > 16_384))))
    || (plan.operation === "terminal_shutdown" && Object.keys(plan).some(k => k !== "operation"))
    || (plan.operation === "terminal_command" && Object.keys(plan).some(k =>
      !["operation", "action", "terminalId", "message"].includes(k)))
    || !["none", "internet_client"].includes(input.network)
    || typeof input.hostLoopback !== "boolean"
    || !input.delta?.endpoint || !input.delta.address)
    throw fault("terminal_command", "Invalid Chat-owned native terminal control")
  const endpoint = process.platform === "win32"
    ? "\\\\.\\pipe\\hh-terminal-v2-" + id : "/tmp/hh-terminal-v2-" + id + ".sock"
  const hub = await input.connect(endpoint, input.executable)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const address = "chat.terminal.reply." + randomUUID(), requestId = randomUUID()
    const handle = await hub.register(address)
    const assembler = new ChatTerminalReplyAssembler(requestId)
    await hub.send("terminal." + id + ".commands", encoder.encode({
      version: 1, owner_id: id, conversation_id: id,
      workspace: input.repositoryPath, runtime_path: input.runtimePath,
      conversation_db_path: input.conversationDirectory,
      terminal_delta_endpoint: input.delta.endpoint,
      terminal_delta_address: input.delta.address,
      timeout_ms: 0xffffffff, network: input.network, host_loopback: input.hostLoopback,
      plan, reply_address: address, request_id: requestId,
    }), address)
    return await Promise.race([(async () => {
      for (;;) {
        const message = await hub.receive(handle)
        if (message.kind === "receipt") {
          if (message.status !== "accepted" && message.status !== "delivered")
            throw fault("terminal_command", "Native terminal delivery failed", [{ status: message.status }])
          continue
        }
        if (message.kind !== "data") throw fault("terminal_command", "Unexpected native terminal Hub message")
        const reply = assembler.accept(message.payload)
        if (reply === undefined) continue
        if (!object(reply) || reply.request_id !== requestId || typeof reply.ok !== "boolean")
          throw fault("terminal_command", "Uncorrelated native terminal reply")
        if (!reply.ok) {
          const nativeError = reply.error
          if (object(nativeError) && ["source", "operation", "type", "message", "data", "causes"]
            .every(field => Object.hasOwn(nativeError, field))) throw nativeError
          throw fault("terminal_command", "Invalid native terminal error")
        }
        return reply.value
      }
    })(), new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(fault("terminal_command", "Native terminal acknowledgement timed out",
        [{ endpoint }])), input.timeoutMs ?? 30_000)
    })])
  } finally {
    if (timer) clearTimeout(timer)
    hub.close()
  }
}
