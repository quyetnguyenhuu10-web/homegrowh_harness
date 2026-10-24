import { spawn, type ChildProcess } from "node:child_process"

// Host-facing Message Hub client. The C++ Hub owns registry, queues and ACKs;
// these frames are only the documented binary stdio bridge.
export type HubMessage = {
  kind: "data" | "receipt"
  message_id: string
  address: string
  status: string
  payload: Uint8Array
}

type HubFrame = {
  kind: number; operation: number; request_id: bigint; ok: boolean
  address: string; handle: string; reply_address: string; message_id: string
  status: string; payload: Uint8Array; error: unknown
}
type FrameFields = Partial<Pick<HubFrame, "address" | "handle" | "reply_address" | "message_id" | "status" | "payload">>
const MAX_FRAME = 16 * 1024 * 1024
const bytes = (data: Uint8Array): Buffer => {
  const len = Buffer.alloc(4)
  len.writeUInt32LE(data.length)
  return Buffer.concat([len, Buffer.from(data)])
}
const utf8 = (value: string): Buffer => bytes(Buffer.from(value, "utf8"))
function encodeCommand(id: bigint, operation: number, values: FrameFields): Buffer {
  const header = Buffer.alloc(12)
  header.writeUInt8(1, 0)
  header.writeUInt8(1, 1)
  header.writeUInt8(operation, 2)
  header.writeUInt8(1, 3)
  header.writeBigUInt64LE(id, 4)
  const options = Buffer.alloc(12)
  options.writeBigInt64LE(-1n, 0)
  const body = Buffer.concat([header,
    utf8(values.address ?? ""), utf8(values.handle ?? ""),
    utf8(values.reply_address ?? ""), utf8(values.message_id ?? ""),
    utf8(values.status ?? ""), options, bytes(values.payload ?? new Uint8Array()),
    Buffer.from([0])])
  if (body.length > MAX_FRAME) throw new Error("Message Hub frame exceeds 16 MiB")
  return bytes(body)
}

class Decoder {
  position = 0
  constructor(readonly data: Uint8Array) {}
  take(length: number): Buffer {
    if (length > this.data.length - this.position) throw new Error("Message Hub truncated frame")
    const value = Buffer.from(this.data.buffer, this.data.byteOffset + this.position, length)
    this.position += length
    return value
  }
  u8(): number { return this.take(1).readUInt8(0) }
  u32(): number { return this.take(4).readUInt32LE(0) }
  u64(): bigint { return this.take(8).readBigUInt64LE(0) }
  i64(): bigint { return this.take(8).readBigInt64LE(0) }
  bin(): Buffer { return this.take(this.u32()) }
  str(): string { return this.bin().toString("utf8") }
  value(depth = 0): unknown {
    if (depth > 32) throw new Error("Message Hub diagnostic nesting exceeds limit")
    switch (this.u8()) {
      case 0: return null
      case 1: return this.str()
      case 2: { const value = this.i64(); return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString() }
      case 3: return this.u8() !== 0
      case 4: return this.take(8).readDoubleLE(0)
      case 5: return this.bin()
      case 6: { const n = this.u32(); if (n > 4096) throw new Error("Invalid Hub array size")
        return Array.from({ length: n }, () => this.value(depth + 1)) }
      case 7: { const n = this.u32(); if (n > 4096) throw new Error("Invalid Hub object size")
        const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>
        for (let i = 0; i < n; i++) result[this.str()] = this.value(depth + 1)
        return result }
      default: throw new Error("Unknown Message Hub diagnostic tag")
    }
  }
  error(depth = 0): unknown {
    if (depth > 16) throw new Error("Message Hub error nesting exceeds limit")
    const source = this.str(), operation = this.str(), type = this.str(), message = this.str()
    const d = this.u32()
    if (d > 4096) throw new Error("Invalid Message Hub error data count")
    const data: unknown[] = []
    for (let i = 0; i < d; i++) data.push(this.value())
    const c = this.u32()
    if (c > 4096) throw new Error("Invalid Message Hub error cause count")
    const causes: unknown[] = []
    for (let i = 0; i < c; i++) causes.push(this.error(depth + 1))
    return { source, operation, type, message, data, causes }
  }
}
function decodeFrame(payload: Uint8Array): HubFrame {
  const decoder = new Decoder(payload)
  if (decoder.u8() !== 1) throw new Error("Unsupported Message Hub frame version")
  const kind = decoder.u8(), operation = decoder.u8(), ok = decoder.u8() === 1
  const request_id = decoder.u64(), address = decoder.str(), handle = decoder.str()
  const reply_address = decoder.str(), message_id = decoder.str(), status = decoder.str()
  decoder.i64(); decoder.u32()
  const data = decoder.bin(), hasError = decoder.u8()
  const error = hasError === 1 ? decoder.error() : null
  if (hasError > 1 || decoder.position !== payload.length) throw new Error("Invalid Hub frame trailing fields")
  return { kind, operation, ok, request_id, address, handle, reply_address, message_id,
    status, payload: data, error }
}

class HubProcess {
  readonly child: ChildProcess
  readonly ready: Promise<HubFrame>
  private readyResolve!: (frame: HubFrame) => void
  private readyReject!: (error: unknown) => void
  private waiting = new Map<bigint, { resolve(value: HubFrame): void; reject(error: unknown): void }>()
  private nextId = 1n
  private buffer = Buffer.alloc(0)
  private stderr = ""
  private stopped = false
  private disposed = false

  constructor(readonly executable: string, readonly args: string[]) {
    this.child = spawn(executable, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
    this.ready = new Promise((resolve, reject) => { this.readyResolve = resolve; this.readyReject = reject })
    this.child.stderr?.on("data", data => {
      this.stderr = (this.stderr + data.toString()).slice(-16384)
    })
    this.child.stdout?.on("data", (data: Buffer) => {
      try {
        this.buffer = Buffer.concat([this.buffer, data])
        while (this.buffer.length >= 4) {
          const size = this.buffer.readUInt32LE(0)
          if (size === 0 || size > MAX_FRAME) throw new Error("Invalid Message Hub frame length")
          if (this.buffer.length < size + 4) break
          const frame = decodeFrame(this.buffer.subarray(4, size + 4))
          this.buffer = this.buffer.subarray(size + 4)
          if (frame.kind === 5) this.readyResolve(frame)
          else {
            const pending = this.waiting.get(frame.request_id)
            if (!pending) throw new Error("Unknown Message Hub request identity")
            this.waiting.delete(frame.request_id)
            pending.resolve(frame)
          }
        }
      } catch (error) { this.fail(error) }
    })
    this.child.on("error", error => this.fail(error))
    this.child.on("close", (code, signal) => {
      this.fail({ source: "host_hub", operation: "process_exit", type: "dependency_error",
        message: "Message Hub process exited", data: [{ executable, args, code, signal,
          stderr: this.stderr }], causes: [] })
    })
  }
  private fail(error: unknown): void {
    if (this.stopped) return
    this.stopped = true
    this.readyReject(error)
    for (const pending of this.waiting.values()) pending.reject(error)
    this.waiting.clear()
  }
  async command(operation: number, fields: FrameFields = {}): Promise<HubFrame> {
    if (this.stopped) throw new Error("Message Hub transport has closed")
    const id = this.nextId++
    const frame = encodeCommand(id, operation, fields)
    const result = new Promise<HubFrame>((resolve, reject) => { this.waiting.set(id, { resolve, reject }) })
    this.child.stdin?.write(frame, error => { if (error) this.fail(error) })
    const response = await result
    if (!response.ok) throw response.error ?? new Error("Message Hub rejected the command")
    return response
  }
  stop(): void {
    if (this.disposed) return
    this.disposed = true
    this.fail({ source: "host_hub", operation: "close", type: "closed",
      message: "Message Hub client closed", data: [], causes: [] })
    this.child.stdin?.end()
    this.child.kill()
  }
}

/** One Message Hub client process per receiver, permitting independent blocking receive loops. */
export class HubChannel {
  private readonly mailboxes = new Map<string, HubProcess>()
  private readonly addresses = new Map<string, HubProcess>()
  private readonly clients = new Set<HubProcess>()
  private senderRegistered = false
  private closed = false
  private constructor(readonly endpoint: string, readonly executable: string,
    private readonly server: HubProcess | null, private sender: HubProcess) {
    this.clients.add(sender)
  }
  static async own(endpoint: string, executable: string): Promise<HubChannel> {
    const server = new HubProcess(executable, ["--", "message_hub_server", endpoint, "4"])
    try {
      const ready = await server.ready
      if (!ready.ok) throw ready.error
      const channel = await HubChannel.connect(endpoint, executable)
      return new HubChannel(endpoint, executable, server, channel.sender)
    } catch (error) { server.stop(); throw error }
  }
  static async connect(endpoint: string, executable: string): Promise<HubChannel> {
    const sender = new HubProcess(executable, ["--", "message_hub_client", endpoint])
    try {
      const ready = await sender.ready
      if (!ready.ok) throw ready.error
      return new HubChannel(endpoint, executable, null, sender)
    } catch (error) { sender.stop(); throw error }
  }
  async register(address: string): Promise<string> {
    if (this.closed) throw { source: "host_hub", operation: "register", type: "state_error",
      message: "Message Hub channel has closed", data: [{ address }], causes: [] }
    // The initial connection is a full-duplex native client. Its receiver is
    // unused until the first register(), so a second process is unnecessary.
    const useSender = !this.senderRegistered
    if (useSender) this.senderRegistered = true
    const process = useSender ? this.sender
      : new HubProcess(this.executable, ["--", "message_hub_client", this.endpoint])
    if (!useSender) this.clients.add(process)
    try {
      if (!useSender) {
        const ready = await process.ready
        if (!ready.ok) throw ready.error
      }
      if (this.closed) throw { source: "host_hub", operation: "register", type: "state_error",
        message: "Message Hub channel closed during registration", data: [{ address }], causes: [] }
      const registered = await process.command(1, { address })
      if (this.closed) throw { source: "host_hub", operation: "register", type: "state_error",
        message: "Message Hub channel closed during registration", data: [{ address }], causes: [] }
      this.mailboxes.set(registered.handle, process)
      this.addresses.set(address, process)
      return registered.handle
    } catch (error) {
      if (useSender) this.senderRegistered = false
      else { this.clients.delete(process); process.stop() }
      throw error
    }
  }
  /** Release a registered address and its dedicated process when no longer used. */
  async unregister(handle: string): Promise<void> {
    if (this.closed) throw { source: "host_hub", operation: "unregister", type: "state_error",
      message: "Message Hub channel has closed", data: [{ handle }], causes: [] }
    const process = this.mailboxes.get(handle)
    if (!process) throw { source: "host_hub", operation: "unregister", type: "permission_denied",
      message: "Message Hub receive handle is not owned by this channel", data: [{ handle }], causes: [] }
    await process.command(3, { handle })
    this.mailboxes.delete(handle)
    for (const [address, owner] of this.addresses)
      if (owner === process) this.addresses.delete(address)
    if (process === this.sender) {
      // Only promote a fully registered client, never one still starting.
      const next = [...this.addresses.values()].find(client => client !== process)
      if (next) this.sender = next
      else { this.senderRegistered = false; return }
    }
    this.clients.delete(process)
    process.stop()
  }
  async send(address: string, payload: Uint8Array, reply_address?: string): Promise<string> {
    if (this.closed) throw { source: "host_hub", operation: "send", type: "state_error",
      message: "Message Hub channel has closed", data: [{ address }], causes: [] }
    const client = reply_address === undefined ? this.sender : this.addresses.get(reply_address)
    if (!client) throw new Error("Message Hub reply_address is not owned by this channel")
    const sent = await client.command(2, { address, payload, reply_address })
    return sent.message_id
  }
  async receive(handle: string): Promise<HubMessage> {
    const client = this.mailboxes.get(handle)
    if (!client) throw new Error("Message Hub receive handle is not owned by this channel")
    const message = await client.command(5, { handle })
    if (message.kind !== 3 && message.kind !== 4)
      throw new Error("Unexpected Message Hub receive frame type")
    return { kind: message.kind === 3 ? "data" : "receipt",
      address: message.address, message_id: message.message_id,
      status: message.status, payload: message.payload }
  }
  close(): void {
    if (this.closed) return
    this.closed = true
    for (const process of this.clients) process.stop()
    this.clients.clear()
    this.mailboxes.clear()
    this.addresses.clear()
    this.server?.stop()
  }
}
