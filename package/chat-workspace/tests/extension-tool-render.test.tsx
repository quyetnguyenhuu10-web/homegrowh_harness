import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { RenderToolRow } from "../src/presentation/chat_container/render_tool_row.js"
import { renderTool } from "../src/presentation/tool_renderer.public.js"
import type { RenderToolPayloadMap } from "../src/presentation/tool_renderer.types.js"

const base: RenderToolPayloadMap["ExtensionDeploy"] = {
  extensionId: "sample-extension", install: true,
  success: true, failureMessage: "",
}

test("all extension tools use the neutral plug icon and ordinary running gradient row", () => {
  for (const [name, payload] of [
    ["ExtensionDeploy", base],
    ["ExtensionOpen", { extensionId: "sample-extension", success: true }],
    ["ExtensionList", { success: true }],
  ] as const) {
    const html = renderToStaticMarkup(<RenderToolRow item={{
      type: "tool", name, payload,
      lifecycle: { status: "running", startedAtMs: 100 },
    }}/>)
    expect(html).toContain('data-tool-icon="plug"')
    expect(html).toContain('class="tool-heading__primary"')
    expect(html).toContain('data-tool-sweep="active"')
    expect(html).toContain("tone-running")
    expect(html).not.toContain("extension-tool__result")
  }
})

test("completed deploy opens the bubble automatically with the actual Host result", () => {
  const result = { extensionId: "sample-extension", published: true, installed: true,
    entries: [{ id: "sample-extension", installed: true }] }
  const html = renderToStaticMarkup(<RenderToolRow item={{
    type: "tool", name: "ExtensionDeploy",
    payload: { ...base, hostResult: result },
    lifecycle: { status: "completed", startedAtMs: 100, finishedAtMs: 400 },
  }}/>)
  expect(html).toContain('data-tool-icon="plug"')
  expect(html).not.toContain('data-tool-sweep="active"')
  expect(html).toContain('aria-label="ExtensionDeploy tool result"')
  expect(html).toContain("extension-tool__result")
  expect(html).toContain("&quot;published&quot;: true")
  expect(html).toContain("&quot;installed&quot;: true")
  expect(html).toContain("sample-extension")
})

test("listing preserves the Host array, denial and failures still show a result bubble", () => {
  const list = renderToStaticMarkup(renderTool("ExtensionList", {
    success: true, hostResult: [
      { id: "a", installed: true }, { id: "b", installed: false },
    ],
  }, undefined, "completed"))
  expect(list).toContain('aria-label="ExtensionList tool result"')
  expect(list).toContain("&quot;id&quot;: &quot;b&quot;")

  const denied = renderToStaticMarkup(renderTool("ExtensionDeploy", {
    extensionId: "sample-extension", install: false, decision: "denied", success: true,
    hostResult: { status: "denied", published: false, installed: false },
  }, undefined, "completed"))
  expect(denied).toContain("Đã từ chối triển khai")
  expect(denied).toContain("&quot;status&quot;: &quot;denied&quot;")

  const failed = renderToStaticMarkup(renderTool("ExtensionOpen", {
    extensionId: "sample-extension", success: false, failureMessage: "Host mount failed",
    hostError: { source: "desktop", operation: "extension_open", type: "dependency_error",
      message: "Host mount failed", data: [], causes: [{ message: "Plugin failed to initialize" }] },
  }, undefined, "completed"))
  expect(failed).toContain("Mở extension thất bại")
  expect(failed).toContain("Host mount failed")
  expect(failed).toContain("Plugin failed to initialize")
  expect(failed).toContain("extension-tool__result")
})
