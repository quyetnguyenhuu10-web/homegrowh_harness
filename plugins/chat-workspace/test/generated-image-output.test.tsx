import { selectionCore } from '../../../package/chat-workspace/src/ui/presentation.public.js'
import { expect, test } from "bun:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { ChatContainer } from "./support/composed_chat_container.js"
import { createDesktopUiState } from "../../../package/chat-workspace/src/ui/state.public.js"
import { error, isRenderItem } from "@hh/desktop-protocol"

const createState = () => createDesktopUiState({ error, isRenderItem })

test("generated image rows cross the desktop UI boundary on append, update, batch and resync", () => {
  const ui = createState()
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
  expect(html).toContain(`http://127.0.0.1/assets/${asset.id}`)
  expect(html).toContain("download=")
  expect(html).not.toContain("data:image")
})

test("UI rejects malformed generated image asset metadata instead of swallowing the payload", () => {
  const ui = createState()
  ui.open("conversation", "view")
  expect(() => ui.receive({ type: "render", conversationId: "conversation", viewId: "view",
    change: { type: "update", id: "image", item: {
      id: "image", type: "generated_image", images: [{ id: "not-hash", mime: "image/png", size: 4 }],
    } },
  })).toThrow(/Invalid UI row update/)
})
