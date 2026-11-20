import { expect, test } from "bun:test"
import { deserialize, serialize } from "node:v8"
import type { HubMessage } from "../../../../../lib/message_hub/ts/hub-channel.js"
import {
  applyHostRenderChange, createTuiHubRuntime, parseTuiInit,
  type TuiHubConnection,
} from "../src/chat_container/container.public.js"
import { createChatRenderBuffer } from "../src/chat_container/buffers.public.js"
import type { ChatRenderItem } from "../src/chat_container/types.js"

const messageText = (value: unknown): string | undefined =>
  typeof value === "object" && value !== null && "text" in value && typeof value.text === "string"
    ? value.text : undefined

class FakeHub implements TuiHubConnection {
  constructor(readonly contextLimit?: number) {}
  readonly registrations: string[] = []
  readonly sent: Array<{ address: string; value: unknown; reply?: string }> = []
  readonly inbox = new Map<string, HubMessage[]>()
  readonly waiters = new Map<string, Array<(value: HubMessage) => void>>()
  closed = false
  nextId = 0
  blockFirstSend: Promise<void> | null = null

  async register(address: string) {
    this.registrations.push(address)
    return address
  }
  emit(address: string, value: unknown) {
    this.deliver(address, { kind: "data", payload: serialize(value), address,
      message_id: `in-${++this.nextId}`, status: "" })
  }
  deliver(address: string, packet: HubMessage) {
    const waiter = this.waiters.get(address)?.shift()
    if (waiter) waiter(packet)
    else this.inbox.set(address, [...this.inbox.get(address) ?? [], packet])
  }
  async send(address: string, payload: Uint8Array, reply_address?: string) {
    const value: unknown = deserialize(Buffer.from(payload))
    this.sent.push({ address, value, reply: reply_address })
    if (address === "host.conv-1.ui.ready") {
      // No message can arrive until every address has been registered.
      expect(this.registrations).toHaveLength(6)
      this.emit("tui.conv-1.init", { models: [{ model_id: "model", name: "Model", provider: "openai",
        ...(this.contextLimit === undefined ? {} : { context_limit: this.contextLimit }) }],
        activeModelId: "model", accessOptions: [{ id: "full", description: "Full" }],
        activeAccessId: "full", placeholder: "Viết..." })
    }
    if (address === "host.conv-1.send" && messageText(value) === "slow"
      && this.blockFirstSend) await this.blockFirstSend
    return `out-${++this.nextId}`
  }
  receive(handle: string): Promise<HubMessage> {
    const queued = this.inbox.get(handle)?.shift()
    if (queued) return Promise.resolve(queued)
    return new Promise(resolve => {
      this.waiters.set(handle, [...this.waiters.get(handle) ?? [], resolve])
    })
  }
  close() { this.closed = true }
}

const flush = () => Bun.sleep(20)

test("selected model context is installed before ChatComposer may mount", async () => {
  const hub = new FakeHub(131072)
  const runtime = createTuiHubRuntime(hub, "conv-1")
  await runtime.ready
  expect(runtime.contextUsageBuffer.value()).toEqual({ used: null, limit: 131072 })
  runtime.stop()
})

test("TUI init rejects invalid nested menu descriptors", () => {
  const base = { models: [{ model_id: "m1", name: "Model", provider: "openai" }],
    activeModelId: "m1", accessOptions: [{ id: "full", description: "Full" }] }
  expect(parseTuiInit(base)).toEqual(base)
  expect(() => parseTuiInit({ ...base, models: [{ ...base.models[0], reasoning_efforts: [2] }] })).toThrow()
  expect(() => parseTuiInit({ ...base, models: [{ ...base.models[0], context_limit: "4096" }] })).toThrow()
  expect(() => parseTuiInit({ ...base, accessOptions: [{ id: "full", description: 42 }] })).toThrow()
})

test("TUI render boundary rejects malformed nested rows and pages without mutating the buffer", () => {
  const renderBuffer = createChatRenderBuffer()
  applyHostRenderChange(renderBuffer, { type: "append", items: [
    { id: "valid", type: "reply", content: "hi" },
  ] })
  const snapshot = [...renderBuffer.snapshot()]
  const invalid: unknown[] = [
    { type: "append", items: [{ id: "bad", type: "reply", content: 1 }] },
    { type: "prepend", items: [{ type: "tool", name: "unknown", payload: {} }] },
    { type: "batch", mutations: [{ type: "update", id: "valid", item: { type: "user" } }] },
    { type: "append", items: [], response: { requestId: "1", hasMore: true } },
    { type: "trim_end", count: -1 },
    { type: "error_banner", item: { type: "error_banner", summary: "bad", status: "error" } },
  ]
  for (const frame of invalid) {
    expect(() => applyHostRenderChange(renderBuffer, frame)).toThrow("Invalid render change")
    expect(renderBuffer.snapshot()).toEqual(snapshot)
  }
  applyHostRenderChange(renderBuffer, { type: "batch", mutations: [
    { type: "update", id: "valid", item: { id: "valid", type: "reply", content: "next" } },
  ] })
  expect(renderBuffer.snapshot()).toEqual([{ id: "valid", type: "reply", content: "next" }])
})

test("Image tool rows cross the Hub render boundary as typed metadata", () => {
  const buffer = createChatRenderBuffer()
  const image = { type: "tool", id: "img", name: "view_image", payload: {
    source: "images/sunset.jpg", sourceKind: "path", success: true,
    image: { asset_id: "sha256:abc", mime_type: "image/jpeg", size_bytes: 9821 },
  } } as const satisfies ChatRenderItem
  applyHostRenderChange(buffer, { type: "append", items: [image] })
  expect(buffer.snapshot()).toEqual([image])
  const before = [...buffer.snapshot()]
  for (const payload of [
    { ...image.payload, sourceKind: "window" },
    { ...image.payload, image: { ...image.payload.image, size_bytes: "large" } },
    { ...image.payload, success: "ok" },
  ]) {
    expect(() => applyHostRenderChange(buffer, { type: "append", items: [
      { ...image, payload },
    ] })).toThrow("Invalid render change")
    expect(buffer.snapshot()).toEqual(before)
  }
})

test("TUI owns buffers, registers all addresses before init, and relays transport events", async () => {
  const hub = new FakeHub()
  const tui = createTuiHubRuntime(hub, "conv-1")
  const init = await tui.ready
  expect(init.activeModelId).toBe("model")
  expect(init.placeholder).toBe("Viết...")
  // Bootstrap must seed context from the selected model before ChatComposer
  // validates its context selector on mount (zero is an invalid limit).
  expect(tui.contextUsageBuffer.value()).toEqual({ used: null, limit: 1 })
  expect(hub.registrations).toEqual([
    "tui.conv-1.init", "tui.conv-1.render", "tui.conv-1.activity", "tui.conv-1.context",
    "tui.conv-1.send.reply", "tui.conv-1.page.reply",
  ])
  expect(hub.sent[0]).toMatchObject({ address: "host.conv-1.ui.ready",
    value: { type: "ready", conversationId: "conv-1" } })

  hub.emit("tui.conv-1.render", { type: "append", items: [{ id: "r1", type: "reply", content: "hello" }] })
  hub.emit("tui.conv-1.render", { type: "batch", mutations: [
    { type: "update", id: "r1", item: { id: "r1", type: "reply", content: "updated" } },
  ] })
  hub.emit("tui.conv-1.activity", { value: "Đang suy nghĩ" })
  hub.emit("tui.conv-1.context", { used: 12, limit: 500 })
  await flush()
  expect(tui.renderBuffer.snapshot()).toEqual([{ id: "r1", type: "reply", content: "updated" }])
  expect(tui.activityBuffer.value()).toBe("Đang suy nghĩ")
  expect(tui.contextUsageBuffer.value()).toEqual({ used: 12, limit: 500 })

  const messages: unknown[] = []
  const unsub = tui.renderBuffer.subscribe(change => messages.push(change))
  tui.inputBuffer.push({ type: "send", id: "1", text: "hi", items: { model: "model" } })
  tui.requestBuffer.push({ type: "page", requestId: 1, direction: "older" })
  await flush()
  expect(hub.sent.slice(1).map(msg => msg.address)).toEqual([
    "host.conv-1.send", "host.conv-1.page",
  ])
  expect(hub.sent.slice(1).map(msg => msg.reply)).toEqual([
    "tui.conv-1.send.reply", "tui.conv-1.page.reply",
  ])
  hub.deliver("tui.conv-1.send.reply", { kind: "receipt", address: "tui.conv-1.send.reply",
    message_id: "out-1", status: "unconfirmed", payload: new Uint8Array() })
  await flush()
  expect(messages.some(value => typeof value === "object" && value !== null
    && "type" in value && value.type === "error_banner")).toBe(true)
  unsub()
  tui.stop()
  expect(hub.closed).toBe(true)
})

test("/cancel bypasses the ordered Send queue", async () => {
  const hub = new FakeHub()
  let release!: () => void
  hub.blockFirstSend = new Promise(resolve => { release = resolve })
  const tui = createTuiHubRuntime(hub, "conv-1")
  await tui.ready
  tui.inputBuffer.push({ type: "send", id: "a", text: "slow", items: {} })
  await flush()
  tui.inputBuffer.push({ type: "send", id: "b", text: "queued", items: {} })
  tui.inputBuffer.push({ type: "send", id: "c", text: "/cancel", items: {} })
  await flush()
  expect(hub.sent.filter(msg => msg.address === "host.conv-1.send").map(msg =>
    messageText(msg.value))).toEqual(["slow", "/cancel"])
  release()
  await flush()
  expect(hub.sent.filter(msg => msg.address === "host.conv-1.send").map(msg =>
    messageText(msg.value))).toEqual(["slow", "/cancel", "queued"])
  tui.stop()
})

test("Send appears immediately; Host echoes durable user rows without duplicating them", async () => {
  const hub = new FakeHub()
  const tui = createTuiHubRuntime(hub, "conv-1")
  await tui.ready
  tui.inputBuffer.push({ type: "send", id: "send-10", text: "same text", items: {} })
  tui.inputBuffer.push({ type: "send", id: "send-11", text: "same text", items: {} })
  expect(tui.renderBuffer.snapshot()).toEqual([
    { id: "pending-user-send-10", type: "user", inputId: "send-10", content: "same text" },
    { id: "pending-user-send-11", type: "user", inputId: "send-11", content: "same text" },
  ])
  tui.inputBuffer.push({ type: "send", id: "cancel", text: "/cancel", items: {} })
  expect(tui.renderBuffer.snapshot()).toHaveLength(2)

  hub.emit("tui.conv-1.render", { type: "batch", mutations: [
    { type: "append", items: [
      { id: "db-row-4", type: "user", inputId: "send-11", content: "same text" },
      { id: "db-row-5", type: "user", inputId: "send-10", content: "same text" },
    ] },
  ] })
  await flush()
  expect(tui.renderBuffer.snapshot()).toEqual([
    { id: "db-row-4", type: "user", inputId: "send-11", content: "same text" },
    { id: "db-row-5", type: "user", inputId: "send-10", content: "same text" },
  ])
  hub.emit("tui.conv-1.render", { type: "append", items: [
    { id: "db-row-5", type: "user", inputId: "send-10", content: "same text" },
  ] })
  await flush()
  expect(tui.renderBuffer.snapshot().map(item => item.id)).toEqual([
    "db-row-4", "db-row-5",
  ])
  // A legacy row with identical text but no inputId cannot acknowledge a
  // different pending Send. Only the exact ID is authoritative.
  tui.inputBuffer.push({ type: "send", id: "send-12", text: "same text", items: {} })
  hub.emit("tui.conv-1.render", { type: "append", items: [
    { id: "db-row-6", type: "user", content: "same text" },
  ] })
  await flush()
  expect(tui.renderBuffer.snapshot().map(item => item.id)).toEqual([
    "db-row-4", "db-row-5", "db-row-6", "pending-user-send-12",
  ])
  hub.emit("tui.conv-1.render", { type: "update", id: "db-row-6",
    item: { id: "db-row-6", type: "user", inputId: "send-12", content: "same text" } })
  await flush()
  expect(tui.renderBuffer.snapshot().map(item => item.id)).toEqual([
    "db-row-4", "db-row-5", "db-row-6",
  ])
  tui.stop()
})

test("Terminal ANSI stream updates existing row via TUI diff; stale and repeated appends do not duplicate", async () => {
  const hub = new FakeHub()
  const tui = createTuiHubRuntime(hub, "conv-1")
  await tui.ready
  const row = (ansiBase64: string, completed = false) => ({
    id: "db-row-8", type: "tool" as const, name: "TerminalWrite" as const,
    payload: { action: "write", arguments: { command: "echo hello" },
      result: { terminalId: "t-1", commandId: 1 }, success: true,
      stream: { ansiBase64, completed } },
  })
  const updates: unknown[] = []
  tui.renderBuffer.subscribe(change => updates.push(change))
  hub.emit("tui.conv-1.render", { type: "append", items: [row("SGVsbG8=")] })
  await flush()
  expect(tui.renderBuffer.snapshot()).toEqual([row("SGVsbG8=")])
  updates.length = 0
  hub.emit("tui.conv-1.render", { type: "update", id: "db-row-8", item: row("SGVsbG8gV29ybGQ=") })
  await flush()
  expect(tui.renderBuffer.snapshot()).toEqual([row("SGVsbG8gV29ybGQ=")])
  expect(updates).toMatchObject([{ type: "batch", mutations: [{ type: "update", id: "db-row-8" }] }])
  updates.length = 0
  hub.emit("tui.conv-1.render", { type: "append", items: [row("SGVsbG8gV29ybGQ=")] })
  await flush()
  expect(tui.renderBuffer.snapshot()).toHaveLength(1)
  expect(updates).toHaveLength(0)
  hub.emit("tui.conv-1.render", { type: "update", id: "db-row-8", item: row("SGVsbG8gV29ybGQ=", true) })
  await flush()
  expect(tui.renderBuffer.snapshot()).toEqual([row("SGVsbG8gV29ybGQ=", true)])

  const runRow = (ansiBase64: string) => ({
    ...row(ansiBase64), id: "db-row-9", name: "TerminalRun" as const,
    payload: { ...row(ansiBase64).payload, action: "run", arguments: { command: "pwd" },
      result: { terminalId: "t-2", commandId: 2 } },
  })
  hub.emit("tui.conv-1.render", { type: "append", items: [runRow("Lw==")] })
  hub.emit("tui.conv-1.render", { type: "update", id: "db-row-9", item: runRow("L2hvbWU=") })
  await flush()
  expect(tui.renderBuffer.snapshot()).toEqual([row("SGVsbG8gV29ybGQ=", true), runRow("L2hvbWU=")])
  tui.stop()
})

test("TUI reconciles DB restore and pagination while keeping unmatched optimistic Sends", async () => {
  const buffer = createChatRenderBuffer()
  const events: unknown[] = []
  buffer.subscribe(change => events.push(change))
  applyHostRenderChange(buffer, { type: "batch", mutations: [
    { type: "append", items: [
      { id: "db-row-2", type: "user", content: "older" },
      { id: "db-row-3", type: "reply", content: "answer" },
    ] },
  ] })
  buffer.push({ id: "pending-user-future", type: "user", inputId: "future", content: "another message" })
  applyHostRenderChange(buffer, { type: "batch", mutations: [
    { type: "append", items: [{ id: "db-row-4", type: "user", content: "different" }] },
    { type: "trim_start", count: 1 },
  ] })
  expect(buffer.snapshot().map(row => row.id)).toEqual([
    "db-row-3", "db-row-4", "pending-user-future",
  ])
  applyHostRenderChange(buffer, { type: "batch", direction: "older",
    mutations: [{ type: "prepend", items: [
      { id: "db-row-1", type: "user", content: "first" },
    ] }],
    response: { requestId: 9, hasMore: false },
  })
  expect(buffer.snapshot().map(row => row.id)).toEqual([
    "db-row-1", "db-row-3", "db-row-4", "pending-user-future",
  ])
  expect(events.at(-1)).toMatchObject({
    type: "batch", direction: "older", response: { requestId: 9, hasMore: false },
  })
  applyHostRenderChange(buffer, { type: "append", items: [
    { id: "db-row-5", type: "user", inputId: "future", content: "another message" },
  ] })
  expect(buffer.snapshot().map(row => row.id)).toEqual([
    "db-row-1", "db-row-3", "db-row-4", "db-row-5",
  ])
  applyHostRenderChange(buffer, { type: "batch", mutations: [] })
  expect(buffer.snapshot()).toHaveLength(4)
})
