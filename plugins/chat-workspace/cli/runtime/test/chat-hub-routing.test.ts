import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { serialize } from "node:v8"
import type { ChatInput, ChatPageRequest } from "../src/package/ui-contract.js"
import { HubChannel, type HubMessage } from "@hh/message-hub/channel"
import { createChatHubRouting } from "../src/package/host_chat.hub-routing.support_public.js"
import { normalize_error } from "@hh/error-contract"

class FakeHub {
  readonly registered: string[] = []
  readonly waiting = new Map<string, (message: HubMessage) => void>()
  readonly queues = new Map<string, HubMessage[]>()
  async register(address: string): Promise<string> {
    this.registered.push(address)
    this.queues.set(address, [])
    return address
  }
  receive(handle: string): Promise<HubMessage> {
    const next = this.queues.get(handle)?.shift()
    if (next) return Promise.resolve(next)
    return new Promise(resolveMessage => { this.waiting.set(handle, resolveMessage) })
  }
  deliver(address: string, value: unknown, messageId = randomUUID()) {
    this.raw(address, serialize(value), messageId)
  }
  raw(address: string, payload: Uint8Array, messageId = randomUUID()) {
    const message: HubMessage = { kind: "data", address, message_id: messageId, status: "", payload }
    const receive = this.waiting.get(address)
    if (receive) { this.waiting.delete(address); receive(message) }
    else this.queues.get(address)?.push(message)
  }
}

const input = (id: string, text: string): ChatInput => ({
  type: "send", id, text, items: { model_id: "model" },
})
const page = (id: number, direction: "older" | "newer"): ChatPageRequest => ({
  type: "page", requestId: id, direction,
})
async function until(predicate: () => boolean, duration = 2000) {
  const deadline = Date.now() + duration
  while (Date.now() < deadline) {
    if (predicate()) return
    await Bun.sleep(5)
  }
  throw new Error("Timed out waiting for addressed Hub data")
}

test("Host registers only Send/Page receivers and preserves v8 payloads and per-address order", async () => {
  const hub = new FakeHub()
  const inputs: ChatInput[] = []
  const pages: ChatPageRequest[] = []
  const errors: unknown[] = []
  const routing = createChatHubRouting({
    normalizeError: normalize_error,
    hub: hub as unknown as HubChannel, conversationId: "a",
    onInput: value => inputs.push(value), onPage: value => pages.push(value),
    onError: value => errors.push(value),
  })
  await routing.activate()
  expect(hub.registered).toEqual(["host.a.send", "host.a.page"])
  await routing.activate()
  expect(hub.registered.length).toBe(2)
  hub.deliver("host.a.send", input("first", "hello"))
  hub.deliver("host.a.send", input("second", "hello again"))
  hub.deliver("host.a.page", page(1, "older"))
  hub.deliver("host.a.page", page(2, "newer"))
  await until(() => inputs.length === 2 && pages.length === 2)
  expect(inputs.map(value => value.id)).toEqual(["first", "second"])
  expect(pages.map(value => value.requestId)).toEqual([1, 2])
  expect(errors).toEqual([])
  routing.stop()
})

test("a received /cancel is dispatched immediately despite a pending regular Send", async () => {
  const hub = new FakeHub()
  const handled: string[] = []
  let regularRunDone!: () => void
  const regularRun = new Promise<void>(complete => { regularRunDone = complete })
  let queue = Promise.resolve()
  const routing = createChatHubRouting({
    normalizeError: normalize_error,
    hub: hub as unknown as HubChannel, conversationId: "priority",
    onInput(value) {
      if (value.text.trim() === "/cancel") { handled.push("cancel"); return }
      queue = queue.then(async () => { handled.push("send"); await regularRun; return undefined })
    },
    onPage() {}, onError() {},
  })
  await routing.activate()
  hub.deliver("host.priority.send", input("one", "long task"))
  await until(() => handled.includes("send"))
  hub.deliver("host.priority.send", input("cancel", "/cancel"))
  await until(() => handled.includes("cancel"))
  expect(handled).toEqual(["send", "cancel"])
  regularRunDone()
  await queue
  routing.stop()
})

test("invalid v8 payload reports nested error without poisoning next Send/Page", async () => {
  const hub = new FakeHub()
  const errors: unknown[] = []
  const inputs: ChatInput[] = []
  const pages: ChatPageRequest[] = []
  const routing = createChatHubRouting({
    normalizeError: normalize_error,
    hub: hub as unknown as HubChannel, conversationId: "malformed",
    onInput: value => inputs.push(value), onPage: value => pages.push(value),
    onError: value => errors.push(value),
  })
  await routing.activate()
  hub.raw("host.malformed.send", new Uint8Array([99, 88]))
  await until(() => errors.length === 1)
  hub.deliver("host.malformed.send", input("valid", "hello"))
  hub.deliver("host.malformed.page", { type: "page", requestId: "bad", direction: "newer" })
  await until(() => inputs.length === 1 && errors.length === 2)
  hub.deliver("host.malformed.page", page(8, "newer"))
  await until(() => pages.length === 1)
  expect(inputs[0]?.id).toBe("valid")
  expect(pages[0]?.requestId).toBe(8)
  expect(errors[0]).toMatchObject({ source: "host_cli", operation: "message_hub_dispatch", causes: [{ source: "host_cli" }] })
  routing.stop()
})

const executable = resolve(import.meta.dir, "../../../../../executable/homegrowth_harness.exe")
test.skipIf(process.platform !== "win32" || !existsSync(executable)
  || process.env.HH_RUN_NATIVE_CHAT_HUB !== "1")(
  "separate native Hub clients deliver v8 Send/Page to Host addresses", async () => {
    const endpoint = `\\\\.\\pipe\\hh-host-chat-${randomUUID()}`
    const hub = await HubChannel.own(endpoint, executable)
    const sender = await HubChannel.connect(endpoint, executable)
    const inputs: ChatInput[] = []
    const pages: ChatPageRequest[] = []
    const failures: unknown[] = []
    const routing = createChatHubRouting({
      normalizeError: normalize_error,
      hub, conversationId: "native-route", onInput: value => inputs.push(value),
      onPage: value => pages.push(value), onError: error => failures.push(error),
    })
    try {
      await routing.activate()
      const reply = "tui.native-route.reply"
      await sender.register(reply)
      await sender.send("host.native-route.send", serialize(input("a", "native")), reply)
      await sender.send("host.native-route.page", serialize(page(23, "older")), reply)
      await until(() => inputs.length === 1 && pages.length === 1, 5000)
      expect(inputs[0]?.text).toBe("native")
      expect(pages[0]?.requestId).toBe(23)
      expect(failures).toEqual([])
    } finally {
      routing.stop()
      sender.close()
      hub.close()
    }
  }, 15000,
)
