import { expect, test } from "bun:test"
import type { PluginHandle, PluginResult } from "../../../../../package/plugin/src/index.js"
import { createPluginHubDispatcher } from "../../../../../package/plugin/src/hub_service.js"

test("independent Loader dispatches allow Cancel to bypass a blocked stream_event and reuse the handle", async () => {
  let release!: () => void
  const blocked = new Promise<void>(done => { release = done })
  const calls: string[] = []
  const original = { source: "sessions_v2", operation: "cancel_session", type: "dependency_error",
    message: "cancel refused", data: [{ requestId: 40 }], causes: [
      { source: "ipc", operation: "write", type: "system_error", message: "broken pipe",
        data: [{ code: 109 }], causes: [] },
    ] }
  let loads = 0
  const handle: PluginHandle = {
    manifest: { id: "test", version: "1", api_version: 1,
      execution: { mode: "module", runtimes: ["bun"], entry: "index.ts" },
      lifecycle: { scope: "host" }, sandbox: { enabled: false, filesystem: [], network: "none" },
      references: [], apis: [], data: null },
    apis: [{ id: 1, name: "cancel_session", input: true, output: true,
      invoke: async () => ({ value: null, error: original }) }],
    async call(name) {
      calls.push(name)
      if (name === "stream_event") {
        await blocked
        return { value: { event: "after cancel" }, error: null }
      }
      if (name === "cancel_session") return { value: null, error: original }
      return { value: true, error: null }
    },
  }
  const registry = { async load(): Promise<PluginResult<PluginHandle>> {
    loads++
    return { value: handle, error: null }
  } }
  const dispatch = createPluginHubDispatcher(registry)
  const request = (method: "load" | "call" | "invoke", name?: string) =>
    ({ id: method, manifest: "C:/temp/plugin.json", method, name, args: [], reply_address: "test.reply" })
  const streaming = dispatch(request("call", "stream_event"))
  await Promise.resolve()
  const cancelled = await dispatch(request("call", "cancel_session"))
  expect(cancelled.error).toEqual(original)
  expect(cancelled.error?.causes[0]).toEqual(original.causes[0])
  expect(calls).toEqual(["stream_event", "cancel_session"])
  const invoked = await dispatch(request("invoke", "cancel_session"))
  expect(invoked.error).toEqual(original)
  const metadata = await dispatch(request("load"))
  expect(metadata.error).toBeNull()
  expect((metadata.value as { apis: { name: string }[] }).apis[0]?.name).toBe("cancel_session")
  expect(loads).toBe(1)
  release()
  expect((await streaming).value).toEqual({ event: "after cancel" })
})
