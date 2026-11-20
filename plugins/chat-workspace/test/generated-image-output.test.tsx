import { is_hh_error } from "@hh/error-contract"
import { selectionCore } from '../../../package/chat-workspace/src/ui/presentation.js'
import { expect, test } from "bun:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createGeneratedImageProjector, generatedImageRow } from "../../../backend/src/backend/generated_image_output.js"
import { uploadImage, imagePath } from "../../../backend/src/backend/image_assets.js"
import { createSendOutcome } from "../../../backend/src/backend/send_outcome.js"
import { createDisplayProjection, displayPayloadTypes } from "../../../backend/src/backend/display_projection.js"
import { ChatContainer } from "./support/composed_chat_container.js"
import { createChatRenderBuffer } from "../../../package/chat-workspace/src/ui/presentation.js"
import { isRenderItem } from "../../../package/desktop_protocol/src/protocol.public.js"
import { createDesktopUiState } from "../../../package/chat-workspace/src/ui/state.js"
import { durableSessionEvent } from "../../../package/chat-workspace/internal/event_dispatcher/src/dispatcher.public.js"
import document from "@hh/tool-status/tool_status.json"

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64")
const provider = (images: unknown) => ({ source: "provider", type: "output_images", data: { phase: "request", images } })
const imageResult = { id: "ig_test", encoding: "base64", data: png.toString("base64") }
const projectGeneratedImages = createGeneratedImageProjector(document)

test("generic output_images is consumed without parsing any provider SSE or function name", () => {
  const normalized = provider([imageResult, imageResult])
  const images = projectGeneratedImages(normalized)
  expect(images).toHaveLength(2)
  expect(images[0]!.key).toBe("ig_test")
  expect(images[0]!.bytes.equals(png)).toBe(true)
  expect(durableSessionEvent(normalized)).toBe(false)
  expect(projectGeneratedImages({ source: "provider", type: "data", data: {
    phase: "request", raw: JSON.stringify({ type: "response.completed", response: {
      output: [{ type: "image_generation_call", result: png.toString("base64") }],
    } }),
  } })).toEqual([])
  expect(() => projectGeneratedImages(provider([{ ...imageResult, data: "not-base64!" }]))).toThrow(/Invalid or oversized/)
  expect(() => projectGeneratedImages(provider([{ encoding: "unknown", data: "YQ==" }]))).toThrow(/Invalid or oversized/)
  expect(projectGeneratedImages({ source: "chat_workspace", type: "user_message", data: {
    phase: "request", images: [imageResult],
  } })).toEqual([])
  expect(() => projectGeneratedImages(provider({ not: "an array" }))).toThrow(/images array/)
  expect(() => projectGeneratedImages(provider([{ ...imageResult, data: "YR==" }]))).toThrow(/invalid or oversized image bytes/)
})

test("TypeScript generated-image selector is driven by JSON DSL, not provider-specific branches", () => {
  const configured = structuredClone(document)
  configured.events.generatedImage.match.type = "alternate_output"
  configured.events.generatedImage.images.path = ["data", "artifacts"]
  configured.events.generatedImage.payload.path = ["octets"]
  const parser = createGeneratedImageProjector(configured)
  expect(parser(provider([imageResult]))).toEqual([])
  expect(parser({ source: "provider", type: "alternate_output", data: { phase: "request",
    artifacts: [{ id: "alternate-1", encoding: "base64", octets: png.toString("base64") }],
  } }).map(image => image.key)).toEqual(["alternate-1"])
  configured.events.generatedImage.payload.path = []
  expect(() => createGeneratedImageProjector(configured)).toThrow(/Invalid generated image DSL selector/)
})

test("generated image is saved as a private binary asset and rendered as a downloadable UI row", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-image-output-"))
  try {
    const [item] = projectGeneratedImages(provider([imageResult]))
    const image = await uploadImage(directory, (async function* () { yield item!.bytes })())
    expect((await readFile(imagePath(directory, image))).equals(png)).toBe(true)
    const event = { source: "chat_workspace", type: "generated_image", data: {
      output_item_id: item!.key, images: [image],
    } }
    const row = generatedImageRow("conversation", "send", event)
    expect(row?.id).toBe("generated-image:conversation:send:ig_test")
    expect(isRenderItem(row)).toBe(true)
    expect(displayPayloadTypes(document)).toContain("generated_image")
    const html = renderToStaticMarkup(createElement(ChatContainer, { selectionCore,
      renderBuffer: createChatRenderBuffer([row!]), conversationId: "conversation",
      inputBuffer: { push() {} }, imageUrl: id => `http://127.0.0.1/assets/${id}`,
    }))
    expect(html).toContain("generated-image-gallery")
    expect(html).toContain(`http://127.0.0.1/assets/${image.id}`)
    expect(html).toContain("download=")
    expect(html).not.toContain(png.toString("base64"))

    const outcome = createSendOutcome("conversation", "send", is_hh_error)
    for (const type of ["request_start", "request_finished", "session_finished"])
      outcome.observe({ kind: "event", sequence: 1, timestamp_ms: 1, source: "sessions_v2", level: 1,
        type, data: {}, references: [] })
    expect(() => outcome.verify([row!])).not.toThrow()

    // History rehydration uses only metadata, never provider Base64.
    const stored = new Map<string, typeof row>()
    const projector = createDisplayProjection("conversation", document, {
      tool: async () => null, row: async id => stored.get(id) ?? null,
      terminal: async () => ({ ansiBase64: "", completed: true }),
    })
    await projector.event({ ...event, row_position: 1, timestamp_ms: 10, references: [
      { type: "desktop_run_id", value: "send" },
    ] })
    expect(projector.changes().rows[0]?.row).toEqual({ ...row, sendId: "send" })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("generated image rows cross the desktop UI boundary on append, update, batch and resync", () => {
  const ui = createDesktopUiState()
  const view = ui.open("conversation", "view")
  const asset = { id: "a".repeat(64), mime: "image/png", size: 100 }
  const first = { id: "generated-image:conversation:send:a", type: "generated_image" as const, images: [asset] }
  const updated = { ...first, images: [asset, { ...asset, id: "b".repeat(64) }] }
  const send = (change: Parameters<typeof ui.receive>[0] & { type: "render" }) => ui.receive(change)
  send({ type: "render", conversationId: "conversation", viewId: "view",
    change: { type: "append", items: [first] } })
  expect(view.buffer.snapshot()).toEqual([first])
  send({ type: "render", conversationId: "conversation", viewId: "view",
    change: { type: "update", id: first.id, item: updated } })
  expect(view.buffer.snapshot()).toEqual([updated])
  send({ type: "render", conversationId: "conversation", viewId: "view",
    change: { type: "batch", mutations: [{ type: "update", id: first.id, item: first }] } })
  expect(view.buffer.snapshot()).toEqual([first])
  expect(() => ui.resync({ conversationId: "conversation", viewId: "view", rows: [updated],
    atTail: true, activities: [] } as Parameters<typeof ui.resync>[0])).not.toThrow()
  expect(view.buffer.snapshot()).toEqual([updated])
  const html = renderToStaticMarkup(createElement(ChatContainer, { selectionCore,
    renderBuffer: view.buffer, conversationId: "conversation", inputBuffer: { push() {} },
    imageUrl: id => `http://127.0.0.1/assets/${id}`,
  }))
  expect(html).toContain("generated-image-gallery")
})

test("UI rejects malformed generated image asset metadata instead of swallowing the payload", () => {
  const ui = createDesktopUiState()
  ui.open("conversation", "view")
  expect(() => ui.receive({ type: "render", conversationId: "conversation", viewId: "view",
    change: { type: "update", id: "image", item: {
      id: "image", type: "generated_image", images: [{ id: "not-hash", mime: "image/png", size: 4 }],
    } },
  })).toThrow(/Invalid UI row update/)
})
