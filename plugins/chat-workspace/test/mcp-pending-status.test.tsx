import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { renderToStaticMarkup } from "react-dom/server"
import { McpWorkspace } from "../../../package/chat-ui-react/src/presentation/panel_mcp/workspace.public.js"

const servers = [
  { id: "a", name: "Code graph", connected: false },
  { id: "b", name: "Code memory", connected: true },
]
const render = (pendingConnections?: ReadonlyMap<string, boolean>, current = servers) =>
  renderToStaticMarkup(<McpWorkspace servers={current} pendingConnections={pendingConnections}
    requestBuffer={{ push() {} }}/>)

test("MCP initially shows the backend status for each server, not an inferred status", () => {
  const html = render()
  expect(html).toContain("Code graph")
  expect(html).toContain("Chưa kết nối")
  expect(html).toContain("Code memory")
  expect(html).toContain("Đã kết nối")
  expect(html).not.toContain("hh-mcp-workspace__pending-dots")
  expect(html).not.toContain('disabled=""')
})

test("connecting and disconnecting stay pending without optimistically changing connected status", () => {
  const html = render(new Map([["a", true], ["b", false]]))
  expect(html).toContain("Đang kết nối")
  expect(html).toContain("Đang ngắt kết nối")
  expect(html).not.toContain("Chưa kết nối")
  expect(html).not.toContain("Đã kết nối")
  expect(html.match(/hh-mcp-workspace__pending-dots/g)).toHaveLength(2)
  expect(html.match(/disabled=""/g)).toHaveLength(2)
  expect(html).not.toContain('role="menuitem"')
})

test("confirmed catalog statuses replace pending labels in either direction", () => {
  const html = render(undefined, [
    { id: "a", name: "Code graph", connected: true },
    { id: "b", name: "Code memory", connected: false },
  ])
  expect(html).toContain("Đã kết nối")
  expect(html).toContain("Chưa kết nối")
  expect(html).not.toContain("Đang kết nối")
  expect(html).not.toContain("Đang ngắt kết nối")
})

test("pending ellipsis cycles 1, 2, 3 dots without changing label width", () => {
  const css = readFileSync(resolve(import.meta.dir,
    "../../../package/chat-ui-react/src/presentation/panel_mcp/workspace.css"), "utf8")
  expect(css).toContain("hh-mcp-pending-dot-two")
  expect(css).toContain("hh-mcp-pending-dot-three")
  expect(css).toContain("0%, 32.9% { opacity: 0; }")
  expect(css).toContain("33%, 100% { opacity: 1; }")
  expect(css).toContain("0%, 65.9% { opacity: 0; }")
  expect(css).toContain("66%, 100% { opacity: 1; }")
})
