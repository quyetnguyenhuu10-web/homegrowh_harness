import { afterEach, expect, test } from "bun:test"
import { createRequire } from "node:module"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { is_hh_error } from "../../../package/error_contract/error.mjs"
const require = createRequire(import.meta.url)
const { plugin } = require("../dist/plugin.cjs") as { plugin: { invoke(request: { api: number; input?: unknown }): Promise<unknown> } }
const roots: string[] = []
afterEach(async () => { await plugin.invoke({ api: 7 }); for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true }) })
async function fixture() {
  const path = await mkdtemp(join(import.meta.dir, ".panel-")); roots.push(path)
  await writeFile(join(path, "file.ts"), "const safe = true")
  return path
}
async function open(id: string, repositoryPath: string) {
  return await plugin.invoke({ api: 3, input: { instanceId: id, repositoryPath, rendererOrigin: "http://127.0.0.1:4567" } }) as { ready: true; url: string }
}
async function api<T>(url: string, operation: string, args: Record<string, unknown> = {}) {
  const response = await fetch(new URL("api", url), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ operation, args }) })
  return await response.json() as { value: T; error: unknown }
}
test("manifest lifecycle, repository generations, plain files and idempotent close shut down server", async () => {
  const a = await fixture(); const b = await fixture()
  const { url, ready } = await open("one", a)
  expect(ready).toBe(true)
  expect((await fetch(new URL("embedded.js", url))).status).toBe(200)
  const icon = await fetch(new URL("file-icon.svg?name=README.md", url))
  expect(icon.headers.get("content-type")).toBe("image/svg+xml")
  expect(await icon.text()).toContain('<svg xmlns="http://www.w3.org/2000/svg"')
  const first = (await api<{ epoch: number; name: string }>(url, "status")).value
  expect((await api<{ content: string }>(url, "file", { epoch: first.epoch, path: "file.ts" })).value.content).toBe("const safe = true")
  const noChange = await plugin.invoke({ api: 6, input: { instanceId: "one", repositoryPath: a } }) as { updated: boolean }
  expect(noChange.updated).toBe(false)
  await plugin.invoke({ api: 6, input: { instanceId: "one", repositoryPath: b } })
  const second = (await api<{ epoch: number }>(url, "status")).value
  expect(second.epoch).toBeGreaterThan(first.epoch)
  const stale = await api(url, "file", { epoch: first.epoch, path: "file.ts" })
  expect(stale.value).toBeNull(); expect(is_hh_error(stale.error)).toBe(true)
  expect(await plugin.invoke({ api: 5, input: { instanceId: "one" } })).toEqual({ closed: true })
  expect(await plugin.invoke({ api: 5, input: { instanceId: "one" } })).toEqual({ closed: true })
  await expect(fetch(url)).rejects.toThrow()
})
test("transport rejects wrong token/origin, retains filesystem root cause, and can explicitly switch after failure", async () => {
  const path = await fixture(); const { url } = await open("errors", path)
  expect((await fetch(new URL("/wrong/api", url))).status).toBe(404)
  expect((await fetch(new URL("api", url), { method: "POST", headers: { Origin: "https://evil.example", "Content-Type": "application/json" }, body: "{}" })).status).toBe(403)
  const origin = await fetch(new URL("api", url), { method: "OPTIONS", headers: { Origin: "http://127.0.0.1:4567", "Access-Control-Request-Method": "POST" } })
  expect(origin.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:4567")
  const status = (await api<{ epoch: number }>(url, "status")).value
  const missing = await api(url, "file", { epoch: status.epoch, path: "missing.ts" })
  expect(is_hh_error(missing.error)).toBe(true)
  expect(JSON.stringify(missing.error)).toContain("ENOENT")
  await expect(plugin.invoke({ api: 6, input: { instanceId: "errors", repositoryPath: join(path, "missing") } })).rejects.toBeDefined()
  const failed = await api(url, "status"); expect(is_hh_error(failed.error)).toBe(true)
  await plugin.invoke({ api: 6, input: { instanceId: "errors", repositoryPath: path } })
  expect((await api(url, "status")).error).toBeNull()
})
test("close during startup and uninstall release all owned endpoints", async () => {
  const path = await fixture()
  const first = await open("startup", path)
  await plugin.invoke({ api: 5, input: { instanceId: "startup" } })
  await expect(fetch(first.url)).rejects.toThrow()
  const a = await open("a", path); const b = await open("b", path)
  expect(await plugin.invoke({ api: 7 })).toEqual({ uninstalled: true })
  await expect(fetch(a.url)).rejects.toThrow(); await expect(fetch(b.url)).rejects.toThrow()
})
