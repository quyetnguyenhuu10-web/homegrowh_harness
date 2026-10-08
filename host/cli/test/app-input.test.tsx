/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { Home } from "../src/app.js"
import { ChatWorkspace } from "../src/stream/workspace.js"
import { deferred, idle } from "./helpers.js"

test("composer types visibly, Enter sends, Escape does not cancel, and /cancel cancels", async () => {
  const sent: string[] = []
  let cancelled = 0
  const workspace = new ChatWorkspace(async () => ({ events: [], has_older: false, has_newer: false }))
  const chat = {
    workspace,
    isActive() { return false },
    async waitForIdle() {},
    setErrorHandler() {},
    async send(input: string) { sent.push(input) },
    async cancel() { ++cancelled },
    async selectModel() {},
    async selectAccess() {},
    async page() {},
    async latest() {},
    async shutdown() {},
  }
  const ui = await testRender(() => <Home
    access={{ listAccess: async () => [], defaultAccess: async () => ({ id: "approval_required", filesystem_access: "read_write", network_access: "none", description: "fixture" }), setErrorHandler() {} } as any}
    conversation={{
      currentConversation: () => ({ conversation_id: "c", db_path: "db", db_file: "file", repository: {
        path: "fixture", access: "read_only", filesystem_access: "read_only", network_access: "none",
      } }),
      setAccess: async () => {}, setErrorHandler() {},
    } as any}
    credential={{
      listProviders: async () => [{ id: "openai/default", provider: "openai", credential_signature: "openai/default", model_ids: ["fixture"] }],
      confirm: async () => ({ credential_signature: "openai/default", event: { source: "secrets", operation: "set", type: "success", message: "stored", data: [], causes: [] } }),
      setErrorHandler() {},
    } as any}
    menu={{ listMenu: async () => [
      { id: "access", command: "/access", target: "access", description: "Chọn quyền truy cập" },
      { id: "model", command: "/model", target: "model", description: "Chọn model" },
      { id: "cancel", command: "/cancel", target: "cancel", description: "Hủy request hiện tại" },
    ], setErrorHandler() {} } as any}
    model={{
      listModels: async () => [{ provider: "openai", model_id: "fixture", name: "Fixture", credential_signature: "openai/default" }],
      activeModel: async () => ({ provider: "openai", model_id: "fixture", name: "Fixture", credential_signature: "openai/default" }),
      setActiveModel: async () => {}, setErrorHandler() {},
    } as any}
    send={{ setErrorHandler() {} } as any}
    chat={chat as any}
  />, { width: 100, height: 35, exitOnCtrlC: false })
  try {
    await idle(); await ui.renderOnce()

    await ui.mockInput.typeText("secret")
    ui.mockInput.pressEnter()
    await idle(); await ui.renderOnce()
    ui.mockInput.pressArrow("down")
    ui.mockInput.pressEnter()
    await idle(); await ui.renderOnce()

    expect(ui.captureCharFrame()).toContain("Nhập tin nhắn...")
    expect(ui.captureCharFrame()).toContain("Model: Fixture · Access: read_only · Context -/-")
    workspace.updateContextWindow({ used: 1234n, limit: 64000n, checkpointExact: false })
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Context 1234/64000")
    workspace.updateContextWindow({ used: 4321n, limit: 64000n, checkpointExact: true })
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Context 4321/64000")
    await ui.mockInput.typeText("/")
    await idle(); await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("/cancel")
    ui.mockInput.pressEscape()
    await ui.renderOnce()
    ui.mockInput.pressBackspace()
    await ui.renderOnce()
    await ui.mockInput.typeText("hello")
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("hello")

    ui.mockInput.pressEnter()
    await idle(); await ui.renderOnce()
    expect(sent).toEqual(["hello"])

    ui.mockInput.pressEscape()
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(cancelled).toBe(1)

    await ui.mockInput.typeText("/cancel")
    ui.mockInput.pressEnter()
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(cancelled).toBe(2)
    expect(sent).toEqual(["hello"])

  } finally {
    ui.renderer.destroy()
  }
})

test("model and access selections are deferred while a Session is active and last selection wins", async () => {
  const workspace = new ChatWorkspace(async () => ({ events: [], has_older: false, has_newer: false }))
  const finish = deferred<void>()
  let active = false
  const modelWrites: string[] = []
  const accessWrites: string[] = []
  const sends: string[] = []
  const order: string[] = []
  const chat = {
    workspace,
    isActive() { return active },
    async waitForIdle() { if (active) await finish.promise },
    setErrorHandler() {},
    async send(input: string) {
      sends.push(input)
      order.push(`send:${input}`)
      active = true
      if (input === "run") await finish.promise
      active = false
    },
    async cancel() {
      if (active) {
        active = false
        finish.resolve()
      }
      return true
    },
    async selectModel(id: string) { modelWrites.push(id); order.push(`model:${id}`) },
    async selectAccess(value: { id: string }) { accessWrites.push(value.id); order.push(`access:${value.id}`) },
    async page() {},
    async latest() {},
    async shutdown() { return true },
  }
  const ui = await testRender(() => <Home
    access={{
      listAccess: async () => [
        { id: "read_only", filesystem_access: "read_only", network_access: "none", description: "read" },
        { id: "full_access", filesystem_access: "read_write", network_access: "internet_client", description: "full" },
      ],
      defaultAccess: async () => ({ id: "read_only", filesystem_access: "read_only", network_access: "none", description: "read" }),
      setErrorHandler() {},
    } as any}
    conversation={{
      currentConversation: () => ({ conversation_id: "c", db_path: "db", db_file: "file", repository: {
        path: "fixture", access: "read_only", filesystem_access: "read_only", network_access: "none",
      } }),
      async setAccess(value: { id: string }) { accessWrites.push(value.id); order.push(`access:${value.id}`) },
      setErrorHandler() {},
    } as any}
    credential={{
      listProviders: async () => [{ id: "openai/default", provider: "openai", credential_signature: "openai/default", model_ids: ["m1", "m2"] }],
      confirm: async () => ({ credential_signature: "openai/default", event: { source: "secrets", operation: "set", type: "success", message: "stored", data: [], causes: [] } }),
      setErrorHandler() {},
    } as any}
    menu={{ listMenu: async () => [
      { id: "access", command: "/access", target: "access", description: "access" },
      { id: "model", command: "/model", target: "model", description: "model" },
      { id: "cancel", command: "/cancel", target: "cancel", description: "cancel" },
    ], setErrorHandler() {} } as any}
    model={{
      listModels: async () => [
        { provider: "openai", model_id: "m1", name: "M1", credential_signature: "openai/default" },
        { provider: "openai", model_id: "m2", name: "M2", credential_signature: "openai/default" },
      ],
      activeModel: async () => ({ provider: "openai", model_id: "m1", name: "M1", credential_signature: "openai/default" }),
      async setActiveModel(id: string) { modelWrites.push(id); order.push(`model:${id}`) },
      setErrorHandler() {},
    } as any}
    send={{ setErrorHandler() {} } as any}
    chat={chat as any}
  />, { width: 100, height: 35, exitOnCtrlC: false })

  const clearComposer = async (count: number) => {
    for (let index = 0; index < count; index += 1) ui.mockInput.pressBackspace()
    await idle(); await ui.renderOnce()
  }

  try {
    await idle(); await ui.renderOnce()
    await ui.mockInput.typeText("secret"); ui.mockInput.pressEnter(); await idle(); await ui.renderOnce()
    ui.mockInput.pressArrow("down"); ui.mockInput.pressEnter(); await idle(); await ui.renderOnce()

    await ui.mockInput.typeText("run"); ui.mockInput.pressEnter(); await idle(); await ui.renderOnce()
    expect(active).toBe(true)

    await ui.mockInput.typeText("/model"); await idle(); await ui.renderOnce(); ui.mockInput.pressEnter(); await idle()
    expect(modelWrites).toEqual([])
    await clearComposer(6)

    await ui.mockInput.typeText("/model"); await idle(); await ui.renderOnce(); ui.mockInput.pressArrow("down"); ui.mockInput.pressEnter(); await idle()
    expect(modelWrites).toEqual([])
    await clearComposer(6)

    await ui.mockInput.typeText("/access"); await idle(); await ui.renderOnce(); ui.mockInput.pressArrow("down"); ui.mockInput.pressEnter(); await idle()
    expect(accessWrites).toEqual([])

    await clearComposer(7)
    await ui.mockInput.typeText("next"); ui.mockInput.pressEnter(); await idle(); await ui.renderOnce()
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(modelWrites).toEqual(["m2"])
    expect(accessWrites).toEqual(["full_access"])
    expect(sends).toEqual(["run", "next"])
    expect(order.indexOf("model:m2")).toBeLessThan(order.indexOf("send:next"))
    expect(order.indexOf("access:full_access")).toBeLessThan(order.indexOf("send:next"))

    await ui.mockInput.typeText("/model"); await idle(); await ui.renderOnce(); ui.mockInput.pressEnter(); await new Promise(resolve => setTimeout(resolve, 20))
    expect(modelWrites).toEqual(["m2", "m1"])
  } finally {
    ui.renderer.destroy()
  }
})
