import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { deserialize, serialize } from "node:v8"
import { resolve } from "node:path"
import { HubChannel } from "@hh/message-hub/channel"
import { createUiHubOutbound } from "../src/package/ui-hub-outbound.js"
import { is_hh_error } from "@hh/error-contract"
import {
  createHostChatActivityBuffer, createHostChatContextUsageBuffer,
  createHostChatRenderBuffer,
} from "../src/package/host-ui-buffers.js"

const executable = resolve(import.meta.dir, "../../../../../executable/homegrowth_harness.exe")

test.skipIf(process.platform !== "win32" || !existsSync(executable)
  || process.env.HH_TEST_NATIVE_UI_HUB !== "1")(
  "Host publishes render, context and activity without terminal-panel Hub addresses",
  async () => {
    const id = "ui-" + randomUUID()
    const hub = await HubChannel.own(`\\\\.\\pipe\\hh-ui-outbound-${randomUUID()}`, executable)
    const errors: unknown[] = []
    const outgoing = createUiHubOutbound(hub, id, cause => errors.push(cause), is_hh_error)
    const tui = await HubChannel.connect(hub.endpoint, executable)
    try {
      await outgoing.activate()
      const messages = new Map<string, string>()
      for (const type of ["init", "render", "activity", "context"])
        messages.set(type, await tui.register(`tui.${id}.${type}`))
      const renderBuffer = createHostChatRenderBuffer()
      const activity = createHostChatActivityBuffer()
      const context = createHostChatContextUsageBuffer({ used: null, limit: 0 })
      outgoing.publishRender(renderBuffer)
      outgoing.publishActivity(activity)
      outgoing.publishContext(context)

      const ready = outgoing.awaitUiReady()
      await tui.send(`host.${id}.ui.ready`, serialize({ type: "ready", conversationId: id }))
      await ready
      await outgoing.publishInit({ models: [{ model_id: "demo", name: "demo", provider: "fixture" }],
        activeModelId: "demo", accessOptions: [{ id: "none", description: "none" }] })
      const init = deserialize(Buffer.from((await tui.receive(messages.get("init")!)).payload))
      expect(init.activeModelId).toBe("demo")

      renderBuffer.push({ type: "user", id: "u1", content: "Hello" })
      activity.set("Đang suy nghĩ")
      context.set({ used: 321, limit: 1024 })
      const render = deserialize(Buffer.from((await tui.receive(messages.get("render")!)).payload))
      expect(render).toMatchObject({ type: "append", items: [{ id: "u1", content: "Hello" }] })
      expect(deserialize(Buffer.from((await tui.receive(messages.get("activity")!)).payload)))
        .toEqual({ value: "Đang suy nghĩ" })
      expect(deserialize(Buffer.from((await tui.receive(messages.get("context")!)).payload)))
        .toEqual({ used: 321, limit: 1024 })
      expect(errors).toEqual([])
    } finally {
      outgoing.stop()
      tui.close()
      hub.close()
    }
  }, 15000,
)
