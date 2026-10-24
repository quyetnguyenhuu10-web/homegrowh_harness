import { expect, test } from "bun:test"
import { menuItems } from "../../../package/chat-workspace/src/presentation/chat_container/menu_data.js"
import { createChatContextUsageBuffer } from "../../../package/chat-workspace/src/presentation/chat_container/buffers.js"
import { initialSelection, selectedItems, selectOption } from "../../../package/chat-workspace/src/presentation/chat_container/composer_state.js"

test("restored conversation model and reasoning initialize the actual Send selection", () => {
  const usageBuffer = createChatContextUsageBuffer({ used: null, limit: 8000 })
  const models = [
    { model_id: "a", name: "Model A", provider: "provider", reasoning_efforts: ["low", "high"], reasoning_effort: "high" },
    { model_id: "b", name: "Model B", provider: "provider", reasoning_efforts: [] },
  ]
  const items = menuItems({ models, activeModelId: "a", contextUsageBuffer: usageBuffer })
  const selection = initialSelection(items)
  expect(selectedItems(items, selection)).toEqual({ model_id: "a", reasoning_effort: "high" })
  const changed = selectOption(items, selection, 0, 1)
  expect(selectedItems(items, changed)).toEqual({ model_id: "b" })
})
