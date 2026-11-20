import { expect, test } from "bun:test"
import { createDesktopTransport } from "../../../package/chat-workspace/src/ui/transport.js"
import { error, object } from "@hh/desktop-protocol"
import { is_hh_error, normalize_error } from "@hh/error-contract"
const testTransportProtocol = { error, object, isError: is_hh_error, normalizeError: normalize_error }
import { createDesktopUiState } from "../../../package/chat-workspace/src/ui/state.js"
import type { ImageAttachment } from "../../../package/chat-workspace/src/protocol.public.js"

const image = (letter: string): ImageAttachment => ({ id: letter.repeat(64), mime: "image/png", size: 3 })

async function withUploadBrowser(run: (xhr: FakeXHR[], previews: FakeImage[]) => Promise<void>) {
  const requests: FakeXHR[] = [], previews: FakeImage[] = []
  const originals = ["XMLHttpRequest", "Image"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  class XHR extends FakeXHR { constructor() { super(); requests.push(this) } }
  class Preview extends FakeImage { constructor() { super(); previews.push(this) } }
  Object.defineProperty(globalThis, "XMLHttpRequest", { configurable: true, value: XHR })
  Object.defineProperty(globalThis, "Image", { configurable: true, value: Preview })
  try { await run(requests, previews) }
  finally {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
}
class FakeXHR {
  url = ""
  responseText = ""
  upload = { onprogress: (_event: { loaded: number; total: number; lengthComputable: boolean }) => {} }
  onload = () => {}
  open(_method: string, url: string) { this.url = url }
  setRequestHeader(_name: string, _value: string) {}
  send(_file: File) {}
  respond(value: ImageAttachment) { this.responseText = JSON.stringify({ value, error: null }); this.onload() }
  respondError(failure: unknown) {
    this.responseText = JSON.stringify({ value: null, error: failure })
    this.onload()
  }
}
class FakeImage {
  src = ""
  finish!: () => void
  fail!: (cause: Error) => void
  decode() { return new Promise<void>((resolve, reject) => { this.finish = resolve; this.fail = reject }) }
}
const tick = async () => { await Promise.resolve(); await Promise.resolve() }

test("100% uploaded and Host metadata are not ready until the exact bubble URL decodes", async () => {
  await withUploadBrowser(async (requests, previews) => {
    const bridge = createDesktopTransport("http://127.0.0.1:44004/session/", testTransportProtocol)
    const progress: number[] = []
    let ready = false
    const task = bridge.uploadImage!("owner / a", new File(["png"], "one.png"), loaded => progress.push(loaded))
    void task.then(() => { ready = true; return ready })
    requests[0].upload.onprogress({ loaded: 3, total: 3, lengthComputable: true })
    await tick()
    expect(progress).toEqual([3])
    expect(ready).toBe(false)
    expect(previews).toHaveLength(0)
    requests[0].respond(image("a"))
    await tick()
    expect(previews).toHaveLength(1)
    expect(previews[0].src).toBe(bridge.imageUrl!("owner / a", image("a").id))
    expect(ready).toBe(false)
    previews[0].finish()
    expect(await task).toEqual(image("a"))
    expect(ready).toBe(true)
  })
})

test("ten-image Send publishes a complete bubble only after every display decode, retaining order", async () => {
  await withUploadBrowser(async (requests, previews) => {
    const bridge = createDesktopTransport("http://127.0.0.1:44004/session/", testTransportProtocol)
    const ui = createDesktopUiState(), view = ui.open("owner", "view")
    const expected = Array.from({ length: 10 }, (_, i) => image(String(i)))
    const tasks = expected.map((_, i) => bridge.uploadImage!("owner", new File(["png"], `${i}.png`), () => {}))
    const sending = Promise.all(tasks).then(images => ui.optimistic("owner", { id: "send", text: "All images", images }))
    requests.forEach((request, i) => request.respond(expected[i]))
    await tick()
    for (let i = 9; i > 0; i--) previews[i].finish()
    await tick()
    expect(view.buffer.snapshot()).toHaveLength(0)
    previews[0].finish()
    await sending
    expect(view.buffer.snapshot()).toHaveLength(1)
    expect(view.buffer.snapshot()[0]).toMatchObject({ type: "user", content: "All images", images: expected })
  })
})

test("display decode failure rejects readiness with a structured error, never a successful attachment", async () => {
  await withUploadBrowser(async (requests, previews) => {
    const bridge = createDesktopTransport("http://127.0.0.1:44004/session/", testTransportProtocol)
    const result = bridge.uploadImage!("owner", new File(["bad"], "bad.png"), () => {}).then(
      () => null, cause => cause)
    requests[0].respond(image("a"))
    await tick()
    previews[0].fail(new Error("Image cannot be decoded"))
    expect(await result).toMatchObject({ source: "desktop", operation: "image_preview", type: "protocol_error",
      message: expect.stringContaining("Không thể tải đầy đủ ảnh"),
      data: [{ url: bridge.imageUrl!("owner", image("a").id) }],
      causes: [{ source: "desktop", operation: "image_decode", message: "Image cannot be decoded" }] })
  })
})

test("image upload rejects with the unchanged Host error envelope and its causes", async () => {
  await withUploadBrowser(async (requests, previews) => {
    const upstream = {
      source: "account_sandbox", operation: "write", type: "permission_denied",
      message: "Access to the path is denied", data: [{ path: "C:\\outside" }], causes: [],
    }
    const host = {
      source: "desktop", operation: "image_upload", type: "dependency_error",
      message: "Host image upload failed", data: [], causes: [upstream],
    }
    const result = createDesktopTransport("http://127.0.0.1:44004/session/", testTransportProtocol)
      .uploadImage!("owner", new File(["image"], "image.png"), () => {})
      .then(() => null, cause => cause)
    requests[0]!.respondError(host)
    expect(await result).toEqual(host)
    expect(previews).toHaveLength(0)
  })
})

test("optimistic images appear synchronously, copy attachment metadata and retract only their own row", () => {
  const ui = createDesktopUiState(), view = ui.open("owner", "view")
  const attachments = [image("a"), image("b")]
  const retract = ui.optimistic("owner", { id: "send", text: "two", images: attachments })
  expect(view.buffer.snapshot()[0]).toMatchObject({ id: "send", images: attachments })
  attachments[0].size = 100
  const row = view.buffer.snapshot()[0]
  expect(row.type === "user" && row.images?.[0].size).toBe(3)
  view.buffer.push({ id: "other", type: "reply", content: "Keep me" })
  retract(); retract()
  expect(view.buffer.snapshot().map(item => item.id)).toEqual(["other"])
})

test("rejection after navigation cannot remove another conversation's identically named Send", () => {
  const ui = createDesktopUiState(), first = ui.open("a", "view-a")
  const retract = ui.optimistic("a", { id: "send", text: "a", images: [image("a")] })
  const second = ui.open("b", "view-b")
  ui.optimistic("b", { id: "send", text: "b", images: [image("b")] })
  retract()
  expect(first.buffer).toBe(second.buffer)
  expect(first.buffer.snapshot()).toHaveLength(1)
  expect(second.buffer.snapshot()[0]).toMatchObject({ content: "b", images: [image("b")] })
})

for (const kind of ["append", "prepend", "update", "batch"] as const) {
  test(`authoritative ${kind} echo prevents a late HTTP failure from retracting the user bubble`, () => {
    const ui = createDesktopUiState(), view = ui.open("owner", "view")
    const retract = ui.optimistic("owner", { id: "send", text: "image", images: [image("a")] })
    const row = view.buffer.snapshot()[0]
    const change = kind === "batch" ? { type: "batch" as const, mutations: [{ type: "append" as const, items: [row] }] }
      : kind === "update" ? { type: "update" as const, id: "send", item: row }
      : { type: kind, items: [row] }
    ui.receive({ type: "render", conversationId: "owner", viewId: "view", change })
    retract()
    expect(view.buffer.snapshot()).toHaveLength(1)
    expect(view.buffer.snapshot()[0]).toBe(row)
  })
}
