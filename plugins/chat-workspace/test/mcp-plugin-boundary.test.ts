import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { readFile, readdir } from "node:fs/promises"
import { resolve, join } from "node:path"

const root = resolve(import.meta.dir, "../../..")

test("Chat Workspace composes the public local MCP facade, not backend implementation or Service RPC", async () => {
  const main = await readFile(join(root, "package/chat-workspace/src/runtime.public.ts"), "utf8")
  const host = await readFile(join(root, "package/chat-workspace/src/backend/host.public.ts"), "utf8")
  expect(main).toContain('from "../../../lib/mcp-workspace/index.js"')
  expect(main).toContain("await createMcpManager(")
  expect(host).toContain('from "../../../../lib/mcp-workspace/index.js"')
  expect(main).not.toMatch(/resolve\(["']mcp\.workspace/)
  for (const name of ["mcp.public.ts", "mcp_store.ts", "mcp_peer.ts"])
    expect(existsSync(join(root, "plugins/chat-workspace/desktop/backend", name))).toBe(false)
})

test("MCP provider production sources never reach back into Chat Workspace", async () => {
  const source = join(root, "lib/mcp-workspace/src")
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".ts")) {
      const text = await readFile(join(source, entry.name), "utf8")
      expect(text).not.toMatch(/chat-workspace|private\/|plugin_service|startPluginHubService/)
    }
  }
})
