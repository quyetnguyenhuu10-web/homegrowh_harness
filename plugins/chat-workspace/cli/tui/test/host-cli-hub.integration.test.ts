import { expect, test } from "bun:test"
import { deserialize, serialize } from "node:v8"
import { resolve } from "node:path"
import { HubChannel } from "../../../../../lib/message_hub/ts/hub-channel.js"
import { createTuiHubRuntime } from "../src/chat_container/container.public.js"

const native = process.platform === "win32" && process.env.HH_TEST_NATIVE_TUI_HUB === "1"

test.skipIf(!native)("TUI and Host exchange v8 payloads over native Message Hub", async () => {
  const executable = process.env.HH_TUI_HUB_TEST_EXECUTABLE
    ?? resolve(import.meta.dir, "../../../../../executable/homegrowth_harness.exe")
  const id = `native-${crypto.randomUUID()}`
  const endpoint = `\\\\.\\pipe\\hh-tui-${id}`
  const owner = await HubChannel.own(endpoint, executable)
  const host = await HubChannel.connect(endpoint, executable)
  let tui: ReturnType<typeof createTuiHubRuntime> | undefined
  let client: HubChannel | undefined
  try {
    const readyHandle = await host.register(`host.${id}.ui.ready`)
    const sendHandle = await host.register(`host.${id}.send`)
    await host.register(`host.${id}.page`)
    client = await HubChannel.connect(endpoint, executable)
    tui = createTuiHubRuntime(client, id)
    const ready = await host.receive(readyHandle)
    expect(ready.kind).toBe("data")
    expect(deserialize(Buffer.from(ready.payload))).toEqual({ type: "ready", conversationId: id })
    await host.send(`tui.${id}.init`, serialize({
      models: [{ model_id: "m1", provider: "openai", name: "M1" }], activeModelId: "m1",
      accessOptions: [{ id: "full", description: "Full access" }], placeholder: "Write",
    }))
    expect((await tui.ready).activeModelId).toBe("m1")

    await host.send(`tui.${id}.render`, serialize({ type: "append",
      items: [{ type: "reply", id: "r1", content: "native render" }] }))
    const arrived = new Promise<void>((done, reject) => {
      const timeout = setTimeout(() => { unsubscribe(); reject(new Error("Native render not delivered")) }, 4000)
      const unsubscribe = tui!.renderBuffer.subscribe(() => {
        if (tui!.renderBuffer.snapshot().length === 1) {
          clearTimeout(timeout)
          unsubscribe()
          done()
        }
      })
    })
    await arrived
    expect(tui.renderBuffer.snapshot()[0]).toEqual({ type: "reply", id: "r1", content: "native render" })
    tui.inputBuffer.push({ type: "send", id: "sent-1", text: "hello", items: { model: "m1" } })
    const received = await host.receive(sendHandle)
    expect(received.kind).toBe("data")
    expect(deserialize(Buffer.from(received.payload))).toEqual({ type: "send", id: "sent-1",
      text: "hello", items: { model: "m1" } })
  } finally {
    tui?.stop()
    client?.close()
    host.close()
    owner.close()
  }
}, 30000)
