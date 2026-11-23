import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { readFile, readdir } from "node:fs/promises"
import { resolve, join } from "node:path"

const root = resolve(import.meta.dir, "../..")

test("Chat Workspace composes the public local MCP facade, not backend implementation or Service RPC", async () => {
  const main = await readFile(join(root, "plugins/chat-workspace/scripts/workspace-backend-service.mjs"), "utf8")
  const rootRuntime = await readFile(join(root, "backend/src/runtime.public.ts"), "utf8")
  const host = await readFile(join(root, "backend/src/backend/host.public.ts"), "utf8")
  expect(main).toContain('from "@hh/mcp-workspace"')
  expect(main).toContain("mcp = await createMcpManager(")
  expect(rootRuntime).not.toContain("await createMcpManager(")
  expect(rootRuntime).not.toContain("mcp?.route")
  expect(host).not.toMatch(/lib\/mcp-workspace\/src\/|mcp-workspace\/src\//)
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
