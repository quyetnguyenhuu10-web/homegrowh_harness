import { expect, test } from "bun:test"
import { isRenderItem } from "../../package/desktop_protocol/src/protocol.public.js"
import { generatedImageRow } from "../src/backend/generated_image_output.js"

const asset = { id: "a".repeat(64), mime: "image/png", size: 134 }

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
