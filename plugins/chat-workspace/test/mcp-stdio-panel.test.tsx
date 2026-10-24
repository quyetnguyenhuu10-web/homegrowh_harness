import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { readFileSync } from "node:fs"
import { McpPanel } from "../../../package/chat-workspace/src/presentation/panel_mcp/panel_mcp.public.js"

test("MCP creation panel offers local stdio without submitting when switching transports", () => {
  const html = renderToStaticMarkup(<McpPanel requestBuffer={{ push() {} }}/>)
  expect(html).toContain("Tiến trình cục bộ (stdio)")
  expect(html).toContain('role="tab" aria-selected="false"')
  expect(html.match(/type="button" role="tab"/g)).toHaveLength(3)
  expect(html).toContain('type="url" required=""')
  expect(html).toContain("2025-11-25")
  expect(html).toContain("2026-07-28")
  expect(html).not.toContain("EXAMPLE_KEY=value")
  expect(html).not.toContain("Working directory")
})

test("MCP form uses chat scrollbar colors and visibly marks the selected transport", () => {
  const css = readFileSync(new URL("../../../package/chat-workspace/src/presentation/panel_mcp/styles.css", import.meta.url), "utf8")
  expect(css).toMatch(/\.hh-panel-mcp\s*\{[^}]*scrollbar-width:\s*thin;/)
  expect(css).toMatch(/\.hh-panel-mcp\s*\{[^}]*scrollbar-color:\s*rgba\(255,255,255,\.16\) transparent;/)
  expect(css).toMatch(/\.hh-panel-mcp textarea\s*\{[^}]*scrollbar-color:\s*rgba\(255,255,255,\.16\) transparent;/)
  expect(css).toMatch(/\.hh-panel-mcp__tabs button\[aria-selected="true"\]::after\s*\{[^}]*background:\s*#f2f2f2;/)
  const html = renderToStaticMarkup(<McpPanel requestBuffer={{ push() {} }}/>)
  expect(html).toMatch(/aria-selected="true" class="is-active"[^>]*>URL máy chủ<\/button>/)
})

test("MCP tunnel form uses provider-independent ID and explicit endpoint template", () => {
  const source = readFileSync(new URL("../../../package/chat-workspace/src/presentation/panel_mcp/panel_mcp.public.tsx", import.meta.url), "utf8")
  expect(source).toContain("Tunnel ID</label>")
  expect(source).toContain("endpointUrlTemplate")
  expect(source).toContain('placeholder="https://mcp.example.com/connect/{tunnel_id}"')
  expect(source).not.toContain("OpenAI Tunnel ID")
  expect(source).not.toContain("tunnel_0123456789abcdef")
})
