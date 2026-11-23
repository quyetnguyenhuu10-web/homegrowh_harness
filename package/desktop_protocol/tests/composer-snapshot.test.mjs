import assert from "node:assert/strict"
import { test } from "node:test"
import { isRequest } from "../dist/protocol.public.js"

const valid = {
  method: "composer_snapshot", conversationId: "conversation-1", viewId: "view-1",
  items: { model_id: "antigravity/gemini-4-carbon", reasoning_effort: "high" },
}

test("Composer snapshot accepts only model and reasoning; permissions stay in Workspace", () => {
  assert.equal(isRequest(valid), true)
  assert.equal(isRequest({ ...valid, items: { model_id: "m" } }), true)
  for (const invalid of [
    { ...valid, conversationId: "" }, { ...valid, viewId: "" },
    { ...valid, items: { ...valid.items, model_id: "" } },
    { ...valid, items: { ...valid.items, access: "none" } },
    { ...valid, items: { ...valid.items, reasoning_effort: 4 } },
    { ...valid, items: { ...valid.items, filesystem_mode: "root" } },
    { ...valid, items: { ...valid.items, host_loopback: "yes" } },
    { ...valid, items: { ...valid.items, read_only_folders: ["/ok", 5] } },
    { ...valid, items: { ...valid.items, unexpected: true } },
  ]) assert.equal(isRequest(invalid), false, JSON.stringify(invalid))
})
