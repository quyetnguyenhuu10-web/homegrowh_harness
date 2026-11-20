import { expect, test } from "bun:test"
import { readFile, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createChatRenderBuffer } from "@hh/chat-presentation-core/buffers"
import type { ChatRenderItem } from "@hh/chat-ui-react"
import { createConversationStore } from "../../../../../lib/conversation-store/dist/index.js"
import { createToolEventDispatcher } from "../dist/dispatcher.public.js"

test("public UI render buffer updates only the selected conversation's existing row", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-ui-dispatch-"))
  const document = JSON.parse(await readFile(new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))
  const database = createConversationStore()
  const buffer = createChatRenderBuffer<ChatRenderItem>()
  let selected = true
  const dispatcher = createToolEventDispatcher({ document, autoDispatch: false,
    database,
    locateConversation: owner => ({ directory: join(directory, owner), file: "conversation.db" }),
    ui: { bufferFor: () => selected ? { snapshot: () => buffer.snapshot(), update: (id, row) => buffer.update(id, row as ChatRenderItem) } : null,
      onToolReady: (_owner, row) => buffer.append([row as ChatRenderItem]) },
  })
  try {
    const queue = dispatcher.sessionBuffer("a", "run")
    const base = { kind: "event", source: "sessions_v2", level: 1, references: [] }
    queue.push({ ...base, sequence: 1, timestamp_ms: 100, type: "tool_snapshot", data: {
      turn_id: 1, tool_index: 0, ready: true, tool_call: { id: "call", type: "function", function: { name: "read", arguments: '{"filePath":"a.ts"}' } },
    } })
    expect(buffer.snapshot()).toHaveLength(1)
    expect(buffer.snapshot()[0]?.type === "tool" && buffer.snapshot()[0]?.lifecycle?.status).toBe("running")
    selected = false
    queue.push({ ...base, sequence: 2, timestamp_ms: 200, type: "tool_result", data: {
      call_id: "call", result: { role: "tool", tool_call_id: "call", content: '{"results":[{"ok":true,"value":{"output":"ok"},"error":null}]}' },
    } })
    // This test covers the selected renderer's live RAM projection, not
    // SQLite persistence (the Node pipeline tests commit at Session EOF).
    expect(buffer.snapshot()[0]?.type === "tool" && buffer.snapshot()[0]?.lifecycle?.status).toBe("running")
    selected = true
    dispatcher.refresh("a")
    expect(buffer.snapshot()[0]?.type === "tool" && buffer.snapshot()[0]?.lifecycle?.status).toBe("completed")
    buffer.clear()
    dispatcher.refresh("a")
    expect(buffer.snapshot()).toHaveLength(0)
  } finally { await dispatcher.dispose(); await rm(directory, { recursive: true, force: true }) }
})
