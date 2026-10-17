import { expect, test } from "bun:test"
import { readFile, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createChatRenderBuffer } from "../../../../../plugins/ui/src/index"
import type { ChatRenderItem } from "../../../../../plugins/ui/src/index"
import { plugin } from "../../../../../plugins/database/dist/index.js"
import { createToolEventDispatcher } from "../dist/dispatcher.public.js"

test("public UI render buffer updates only the selected conversation's existing row", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-ui-dispatch-"))
  const document = JSON.parse(await readFile(new URL("../../../lib/tool_status/tool_status.json", import.meta.url), "utf8"))
  const manifest = JSON.parse(await readFile(new URL("../../../../../plugins/database/plugin.json", import.meta.url), "utf8"))
  const apis = new Map(manifest.apis.map((api: { name: string; id: number }) => [api.name, api.id]))
  const buffer = createChatRenderBuffer()
  let selected = true
  const dispatcher = createToolEventDispatcher({ document, autoDispatch: false,
    database: { invoke: (name, input) => plugin.invoke({ api: apis.get(name) as number, input }) as Promise<{ value: unknown; error: unknown }> },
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
    await dispatcher.flush("a")
    expect(buffer.snapshot()).toHaveLength(1)
    expect(buffer.snapshot()[0]?.type === "tool" && buffer.snapshot()[0]?.lifecycle?.status).toBe("running")
    selected = false
    queue.push({ ...base, sequence: 2, timestamp_ms: 200, type: "tool_result", data: {
      call_id: "call", result: { role: "tool", tool_call_id: "call", content: '{"results":[{"ok":true,"value":{"output":"ok"},"error":null}]}' },
    } })
    await dispatcher.flush("a")
    expect(buffer.snapshot()[0]?.type === "tool" && buffer.snapshot()[0]?.lifecycle?.status).toBe("running")
    selected = true
    dispatcher.refresh("a")
    expect(buffer.snapshot()[0]?.type === "tool" && buffer.snapshot()[0]?.lifecycle?.status).toBe("completed")
    buffer.clear()
    dispatcher.refresh("a")
    expect(buffer.snapshot()).toHaveLength(0)
  } finally { await dispatcher.dispose(); await rm(directory, { recursive: true, force: true }) }
})
