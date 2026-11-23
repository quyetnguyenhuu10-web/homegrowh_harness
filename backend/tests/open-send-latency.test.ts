import { error, object } from "../../package/chat-workspace/src/protocol.public.js"
import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { createConversationStore } from "../../lib/conversation-store/dist/index.js"
import { createDesktopHost } from "./legacy_host_fixture.js"
import { readConfig } from "../src/backend/config.js"
import type { PluginRegistry, PluginHandle } from "../../package/chat-workspace/internal/session/dist/session.public.js"
import type { Bootstrap, HostEvent } from "../../package/chat-workspace/src/protocol.public.js"
const root = resolve(import.meta.dir, "../..")
const ok = (value: unknown) => ({ value, error: null })
async function fixture() {
  const audit = join(root, ".verify-audit"); await mkdir(audit, { recursive: true })
  const directory = await mkdtemp(join(audit, "open-send-latency-")), workspace = join(directory, "repo")
  await mkdir(workspace)
  const config = await readConfig({ root, workspace, runtimePath: join(root, "configs/runtimev2.toml"), databaseRoot: join(directory,"db") }, { error, object })
  const store = createConversationStore(), calls: string[] = [], messages: HostEvent[] = []
  let forbidden = false, entered!: () => void, release!: () => void
  const reached = new Promise<void>(done => { entered = done })
  const gate = new Promise<void>(done => { release = done })
  let block = false, blocked = false
  const database: PluginHandle = { async invoke(name, input) {
    calls.push(name)
    if (forbidden) throw Error("Same-view Send confirmation must not recover/read/checkpoint SQLite: " + name)
    if (block && !blocked) { blocked = true; entered(); await gate }
    return store.invoke(name, input)
  } }
  const model = {model_id:"m",name:"Fixture",provider:"openai",reasoning_efforts:[]}
  const models: PluginHandle = { async invoke(name) { return ok(name === "list_models" ? [model] : model) } }
  const session: PluginHandle = { async invoke() { throw Error("Opening a view must not start native Session") } }
  const registry: PluginRegistry = { async resolve(capability) {
    return ok(capability === "database.events" ? database : capability === "session.model" ? models : session)
  } }
  const host = await createDesktopHost(config, registry, event => messages.push(event))
  const bootstrap = await host.request({method:"bootstrap"}) as Bootstrap
  return { host, owner: bootstrap.selectedId, calls, messages, reached, release,
    forbid: () => { forbidden = true }, block: () => { block = true },
    async close() { forbidden = false; release(); await host.close(); await rm(directory,{recursive:true,force:true}) } }
}
test("Send's same-view open is idempotent: no SQLite/recovery, render replay or cursor reset", async () => {
  const f = await fixture()
  try {
    const request = {method:"open" as const,conversationId:f.owner,viewId:"view"}
    const first = await f.host.request(request)
    const calls = f.calls.length, rendered = f.messages.filter(e=>e.type==="render").length
    f.forbid()
    expect(await f.host.request(request)).toEqual(first)
    expect(f.calls.length).toBe(calls)
    expect(f.messages.filter(e=>e.type==="render").length).toBe(rendered)
  } finally { await f.close() }
})
test("concurrent opens of the same view join the original real hydration instead of starting another one", async () => {
  const f = await fixture()
  try {
    f.block()
    const request = {method:"open" as const,conversationId:f.owner,viewId:"view"}
    const first = f.host.request(request); await f.reached
    const calls = f.calls.length
    const second = f.host.request(request)
    for (let i=0;i<10;i++) await Promise.resolve()
    expect(f.calls.length).toBe(calls)
    f.release()
    expect(await second).toEqual(await first)
    expect(f.messages.filter(e=>e.type==="render" && e.viewId==="view")).toHaveLength(1)
  } finally { await f.close() }
})


test("sidebar hydration never replaces primary and release only removes its own viewport", async () => {
  const f = await fixture()
  try {
    await f.host.request({ method: "open", conversationId: f.owner, viewId: "primary" })
    await f.host.request({ method: "open", conversationId: f.owner, viewId: "secondary", secondary: true })
    expect(await f.host.request({ method: "release_view", conversationId: "wrong", viewId: "secondary" })).toBe(false)
    expect(await f.host.request({ method: "release_view", conversationId: f.owner, viewId: "secondary" })).toBe(true)
    expect(await f.host.request({ method: "release_view", conversationId: f.owner, viewId: "secondary" })).toBe(false)
    expect(await f.host.request({ method: "resync", conversationId: f.owner, viewId: "secondary" })).toBeNull()
    expect(await f.host.request({ method: "resync", conversationId: f.owner, viewId: "primary" })).toMatchObject({ viewId: "primary" })
    expect((await f.host.request({ method: "bootstrap" }) as { selectedId: string }).selectedId).toBe(f.owner)
  } finally { await f.close() }
})

test("X during sidebar hydration rejects late render and reopen uses a fresh viewport", async () => {
  const f = await fixture()
  try {
    f.block()
    const opening = f.host.request({ method: "open", conversationId: f.owner, viewId: "closed", secondary: true })
    await f.reached
    expect(await f.host.request({ method: "release_view", conversationId: f.owner, viewId: "closed" })).toBe(true)
    f.release(); await opening
    expect(f.messages.some(event => event.type === "render" && event.viewId === "closed")).toBe(false)
    await f.host.request({ method: "open", conversationId: f.owner, viewId: "fresh", secondary: true })
    expect(f.messages.some(event => event.type === "render" && event.viewId === "fresh")).toBe(true)
  } finally { await f.close() }
})
