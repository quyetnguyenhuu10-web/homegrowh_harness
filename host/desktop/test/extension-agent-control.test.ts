import { error as catalogError, object as catalogObject } from "@hh/desktop-protocol"
const testCatalogProtocol = { error: catalogError, object: catalogObject }
import { test, expect } from "bun:test"
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { startExtensionAgentControl } from "../src/extension_agent_control.owner.js"
import { createExtensionCatalog } from "../src/extension_catalog.owner.js"
import { error, object } from "@hh/desktop-protocol"
import { normalize_error } from "@hh/error-contract"

const root = resolve(import.meta.dir, "../../..")
const fixture = [
  "version = 1", "[[extension]]",
  'id = "agent-demo"', 'logic = "process"',
  'process_entry = "dist/plugin.cjs"', 'process_order = "serial"',
  'name = "Agent Demo"', 'version = "1.0"', 'description = "Generated extension"',
  'icon = "package"', 'location = "Right Panel"', 'capability = "panel.right"',
  'view = "right.panel"', 'script = "embedded.js"', 'style = "embedded.css"',
].join("\n")

test("published generated extension survives Host restart and does not alter shipped TOML", async () => {
  const tempRoot = resolve(root, ".verify-audit")
  await mkdir(tempRoot, { recursive: true })
  const temp = await mkdtemp(join(tempRoot, "extension-agent-catalog-"))
  const profile = join(temp, "profile")
  await mkdir(profile)
  const shipped = resolve(root, "configs/extension.toml")
  const unchanged = await readFile(shipped, "utf8")
  try {
    const catalog = await createExtensionCatalog(shipped, profile, testCatalogProtocol)
    expect(catalog.previewPublication("agent-demo", fixture).processEntry).toBe("dist/plugin.cjs")
    await catalog.publish("agent-demo", fixture)
    expect((await catalog.list()).find(item => item.id === "agent-demo")?.installed).toBe(false)
    await catalog.install("agent-demo")
    const restarted = await createExtensionCatalog(shipped, profile, testCatalogProtocol)
    expect((await restarted.list()).find(item => item.id === "agent-demo"))
      .toMatchObject({ installed: true, logicMode: "process", processEntry: "dist/plugin.cjs" })
    await expect(restarted.publish("github", fixture.replaceAll("agent-demo", "github")))
      .rejects.toThrow("Cannot replace a shipped extension")
    await expect(restarted.publish("agent-demo", fixture.replaceAll("agent-demo", "other-id")))
      .rejects.toThrow("identity mismatch")
    expect(await readFile(shipped, "utf8")).toBe(unchanged)
    expect(JSON.parse(await readFile(join(profile, "extensions-published.json"), "utf8")))
      .toMatchObject({ version: 1, extensions: [{ id: "agent-demo", toml: fixture }] })
  } finally { await rm(temp, { recursive: true, force: true }) }
})

test("Host endpoint rejects unauthenticated and invalid requests, then returns correlated results", async () => {
  const received: unknown[] = []
  const service = await startExtensionAgentControl(async command => {
    received.push(command)
    return { value: { received: command.method, extensionId: "agent-demo" }, error: null }
  }, {
    error, object,
    normalizeError: (cause, operation) => normalize_error(cause, { source: "desktop", operation }),
  })
  const post = async (payload: unknown, token = service.secret) => {
    const response = await fetch(service.url, { method: "POST", headers: {
      Authorization: `Bearer ${token}`, "Content-Type": "application/json",
    }, body: JSON.stringify(payload) })
    return { status: response.status, result: await response.json() as Record<string, unknown> }
  }
  try {
    const unauthorized = await post({ method: "deploy", extensionId: "agent-demo", install: true }, "wrong")
    expect(unauthorized.status).toBe(401)
    expect(received.length).toBe(0)
    expect((await post({ method: "deploy", extensionId: "../outside", install: true })).status).toBe(400)
    expect((await post({ method: "deploy", extensionId: "agent-demo", install: "yes" })).status).toBe(400)
    expect((await post({ method: "open", extensionId: "agent-demo", code: "arbitrary" })).status).toBe(400)
    expect((await post({ method: "list", unused: true })).status).toBe(400)
    expect(received.length).toBe(0)
    expect((await post({ method: "list" })).result.value).toEqual({ received: "list", extensionId: "agent-demo" })
    expect((await post({ method: "deploy", extensionId: "agent-demo", install: false })).status).toBe(200)
    expect((await post({ method: "open", extensionId: "agent-demo", conversationId: "owner-1" })).status).toBe(200)
    expect(received).toEqual([{ method: "list" },
      { method: "deploy", extensionId: "agent-demo", install: false },
      { method: "open", extensionId: "agent-demo", conversationId: "owner-1" }])
  } finally { await service.close() }
})
