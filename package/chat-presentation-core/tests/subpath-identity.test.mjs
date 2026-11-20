import { test } from "node:test"
import assert from "node:assert/strict"
import * as root from "@hh/chat-presentation-core"
import * as buffers from "@hh/chat-presentation-core/buffers"
import { createConversationActivityState } from "@hh/chat-presentation-core/activity"
import { createImageGenerationHandle } from "@hh/chat-presentation-core/image"
import { createRetryHandle } from "@hh/chat-presentation-core/retry"

test("precise public presentation modules preserve root export identity", () => {
  assert.strictEqual(root.createChatRenderBuffer, buffers.createChatRenderBuffer)
  assert.strictEqual(root.createChatActivityBuffer, buffers.createChatActivityBuffer)
  assert.strictEqual(root.createChatContextUsageBuffer, buffers.createChatContextUsageBuffer)
  assert.strictEqual(root.createConversationActivityState, createConversationActivityState)
  assert.strictEqual(root.createImageGenerationHandle, createImageGenerationHandle)
  assert.strictEqual(root.createRetryHandle, createRetryHandle)
})
