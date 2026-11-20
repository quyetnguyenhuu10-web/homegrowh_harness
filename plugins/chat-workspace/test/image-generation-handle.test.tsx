import { selectionCore } from '../../../package/chat-workspace/src/ui/presentation.js'
import { expect, test } from "bun:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { createImageHandle } from "../../../package/chat-workspace/src/ui/presentation.js"
import { createChatRenderBuffer } from "../../../package/chat-workspace/src/ui/presentation.js"
import { ChatContainer } from "./support/composed_chat_container.js"
import { isRenderItem } from "../../../package/desktop_protocol/src/protocol.public.js"
import { generatedImageRow } from "../../../backend/src/backend/generated_image_output.js"

const asset = { id: "a".repeat(64), mime: "image/png", size: 134 }

test("native image handle holds one row through start, generating, completed, then rejects reopening", () => {
  const buffer = createChatRenderBuffer()
  const changes: string[] = []
  buffer.subscribe(change => changes.push(change.type))
  const handle = createImageHandle(buffer, "owner", "send", "ig-native")
  expect(handle.id).toBe("generated-image:owner:send:ig-native")
  expect(buffer.snapshot()).toMatchObject([{
    id: handle.id, type: "generated_image", status: "running", images: [],
  }])
  expect(isRenderItem(buffer.snapshot()[0])).toBe(true)
  const waiting = renderToStaticMarkup(createElement(ChatContainer, { selectionCore,
    renderBuffer: buffer, inputBuffer: { push() {} },
  }))
  expect(waiting).toContain("image-generation-running")
  expect(waiting).toContain("Đang chuẩn bị tạo ảnh")
  expect(waiting).toContain("image-generation-canvas")
  expect(waiting).toContain("<canvas")
  expect(waiting).not.toContain("Stardust")
  expect(handle.update("generating")).toBe(true)
  expect(handle.update("running")).toBe(false)
  expect(handle.finish([asset])).toBe(true)
  expect(handle.finish([asset])).toBe(false)
  expect(handle.update("generating")).toBe(false)
  expect(buffer.snapshot()).toEqual([{ id: handle.id, type: "generated_image", status: "completed", images: [asset] }])
  const completed = renderToStaticMarkup(createElement(ChatContainer, { selectionCore,
    renderBuffer: buffer, inputBuffer: { push() {} }, imageUrl: id => `http://127.0.0.1/assets/${id}`,
  }))
  expect(completed).toContain("generated-image-gallery")
  expect(completed).not.toContain("image-generation-running")
  expect(changes).toEqual(["append", "update", "update"])
})

test("a native failed image keeps a single failed row, without a fake completed asset", () => {
  const buffer = createChatRenderBuffer()
  const handle = createImageHandle(buffer, "owner", "send", "failure")
  expect(handle.fail()).toBe(true)
  expect(handle.finish([asset])).toBe(false)
  expect(buffer.snapshot()).toMatchObject([{ id: handle.id, status: "failed", images: [] }])
  const html = renderToStaticMarkup(createElement(ChatContainer, { selectionCore,
    renderBuffer: buffer, inputBuffer: { push() {} },
  }))
  expect(html).toContain("Tạo ảnh không thành công")
})

test("stored model image lifecycle materializes the same native row identity", () => {
  const native = (status: string, images: unknown[]) => ({
    source: "chat_workspace", type: "generated_image", data: {
      output_item_id: "ig-native", status, images,
    },
  })
  const started = generatedImageRow("owner", "send", native("running", []))
  const finished = generatedImageRow("owner", "send", native("completed", [asset]))
  expect(started?.id).toBe(finished?.id)
  expect(isRenderItem(started)).toBe(true)
  expect(isRenderItem(finished)).toBe(true)
  expect(() => generatedImageRow("owner", "send", native("completed", []))).toThrow()
})
