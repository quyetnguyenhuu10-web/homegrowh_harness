import { test } from "node:test"
import assert from "node:assert/strict"
import * as root from "@hh/conversation-timeline"
import { createConversationTimeline } from "@hh/conversation-timeline/timeline"
import { createTimelineWindow } from "@hh/conversation-timeline/viewport"
import { createTextTranscript } from "@hh/conversation-timeline/transcript"

test("public subpaths keep the same module identity as the original root API", () => {
  assert.strictEqual(root.createConversationTimeline, createConversationTimeline)
  assert.strictEqual(root.createTimelineWindow, createTimelineWindow)
  assert.strictEqual(root.createTextTranscript, createTextTranscript)
})
