import { expect, test } from "bun:test"
import { readFileSync, readdirSync } from "node:fs"
import { resolve } from "node:path"

const root = resolve(import.meta.dir, "../../..")
const read = (path: string) => readFileSync(resolve(root, path), "utf8")

test("desktop Host does not import or build the MCP manager; workspace owns creation and cleanup", () => {
  for (const file of readdirSync(resolve(root, "host/desktop/src"))) {
    if (!/\.tsx?$/.test(file)) continue
    expect(read(`host/desktop/src/${file}`)).not.toMatch(/mcp-workspace|createMcpManager|startMcpPeer/)
  }
  expect(read("host/desktop/scripts/build.mjs")).not.toContain("lib/mcp-workspace")
  const runtime = read("backend/src/runtime.public.ts")
  expect(runtime).toContain("await createMcpManager(")
  expect(runtime).toContain("() => mcp?.close()")
})

test("workspace supplies the same revisioned live catalog to MCP page and composer", () => {
  const runtime = read("package/chat-workspace/src/ui/runtime.public.tsx")
  expect(runtime).toContain("value.revision < mcpRevision.current")
  expect(runtime).toContain('event.type === "mcp_catalog"')
  expect(runtime).toContain("mcpServers?.filter(server => server.connected)")
  expect(runtime).toContain("connectedMcpServers={connectedMcpServers} onAddPanelOpen={refreshMcp}")
  expect(runtime).toContain("<McpWorkspace servers={mcpServers}")
  expect(read("package/chat-ui-react/src/presentation/chat_container/container.public.tsx"))
    .toContain("connectedMcpServers={options.connectedMcpServers}")
  // The web preview must not shadow production MCP with an isolated list.
  const preview = read("plugins/chat-workspace/src/production_web/controls.tsx")
  expect(preview).not.toContain("<McpWorkspace")
  expect(preview).not.toContain("setServers")
})
