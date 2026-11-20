import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { deserialize, serialize } from "node:v8"
import { HubChannel } from "../../../../../lib/message_hub/ts/hub-channel.js"

const native = resolve(process.env.HH_EXECUTABLE_DIR ?? resolve(
  process.env.LOCALAPPDATA ?? "", "Programs/Homegrowh Harness/bin"), "homegrowth_harness.exe")
const shouldRun = process.platform === "win32" && existsSync(native)

async function beforeDeadline<T>(value: Promise<T>, description: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_done, fail) => {
    timeout = setTimeout(() => fail(new Error(`${description} timed out`)), 12000)
  })
  try {
    return await Promise.race([value, deadline])
  } finally {
    clearTimeout(timeout)
  }
}

const nativeTest = shouldRun ? test : test.skip
nativeTest("Plugin Service entry preserves native Hub RPC and six-field errors", async () => {
  const endpoint = `\\\\.\\pipe\\hh-plugin-service-test-${randomUUID()}`
  const directory = await mkdtemp(join(tmpdir(), "hh-plugin-service-empty-"))
  const hub = await HubChannel.own(endpoint, native)
  let processHandle: ReturnType<typeof Bun.spawn> | undefined
  try {
    const readyHandle = await hub.register("host.plugin.ready")
    processHandle = Bun.spawn([process.execPath,
      resolve(import.meta.dir, "../../service/plugin_service.public.ts")], {
      cwd: resolve(import.meta.dir, "../../../../.."), stdin: "ignore",
      stdout: "ignore", stderr: "pipe", windowsHide: true,
      env: { ...process.env, HH_PLUGIN_HUB_ENDPOINT: endpoint,
        HH_PLUGIN_HUB_EXECUTABLE: native,
        HH_PLUGIN_HUB_SERVICE_ADDRESS: "plugin.service.requests",
        HH_PLUGIN_DIRECTORY: directory },
    })
    const ready = await beforeDeadline(hub.receive(readyHandle), "Plugin Service ready")
    expect(ready.kind).toBe("data")
    expect(deserialize(Buffer.from(ready.payload))).toEqual({ type: "ready", ok: true })

    const replyAddress = `plugin.test.reply.${randomUUID()}`
    const replyHandle = await hub.register(replyAddress)
    await hub.send("plugin.service.requests", serialize({ id: "probe-1", method: "resolve",
      capability: "missing.capability", reply_address: replyAddress }), replyAddress)
    let response = await beforeDeadline(hub.receive(replyHandle), "Plugin Service response")
    while (response.kind === "receipt")
      response = await beforeDeadline(hub.receive(replyHandle), "Plugin Service response")
    const result = deserialize(Buffer.from(response.payload))
    expect(result.id).toBe("probe-1")
    expect(result.result.value).toBeNull()
    expect(result.result.error).toMatchObject({ source: "plugin_service", operation: "resolve",
      type: "dependency_error", data: [{ capability: "missing.capability" }] })
    expect(Object.keys(result.result.error).sort()).toEqual([
      "causes", "data", "message", "operation", "source", "type",
    ])
  } finally {
    processHandle?.kill()
    hub.close()
    await rm(directory, { recursive: true, force: true })
  }
}, 20000)
