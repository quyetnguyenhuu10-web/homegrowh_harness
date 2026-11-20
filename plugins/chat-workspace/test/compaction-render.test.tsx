import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { renderToStaticMarkup } from "react-dom/server"
import { renderTool } from "../../../package/chat-ui-react/src/presentation/chat_container/container.public.js"
import { getLocale, setLocale } from "../../../package/chat-ui-react/src/i18n/locale.public.js"

test("compaction is one static row when finished, and only running accepts the scan", () => {
  const previous = getLocale()
  try {
    setLocale("en")
    const cases = [
      { status: "runing", expected: "running", title: "Compressing context" },
      { status: "running", expected: "running", title: "Compressing context" },
      { status: "finish", expected: "finish", title: "Context compressed" },
      { status: "completed", expected: "finish", title: "Context compressed" },
    ] as const
    for (const entry of cases) {
      const html = renderToStaticMarkup(renderTool("summary", { status: entry.status, seconds: 3 }))
      expect(html).toContain('class="tool-row compaction-tool"')
      expect(html).toContain(`data-status="${entry.expected}"`)
      expect(html).toContain(entry.title)
      expect(html).toContain("(3s)")
      expect(html).toContain('data-tool-icon="layers-3"')
      expect(html).not.toContain("spinner")
      expect(html).not.toContain("tool-outcome")
      expect(html).not.toContain("tool-preview")
      expect(html).not.toContain("tool-expanded")
      expect(html).not.toContain("<button")
    }
    expect(renderToStaticMarkup(renderTool("summary", { status: "finish" }))).toContain("Context compressed")
  } finally { setLocale(previous) }
})

test("the md_ai text-only scan applies to running state only", () => {
  const css = readFileSync(join(import.meta.dir, "../../../package/chat-ui-react/src/presentation/tools/summary/styles.css"), "utf8")
  expect(css).toContain('.tool-sweep[data-tool-sweep="active"] .compaction-tool__title::after')
  expect(css).toContain("animation: compaction-title-scan")
  expect(css).toContain("content: attr(data-text)")
  expect(css).toContain("background-clip: text")
  expect(css).not.toContain('data-status="finish"] .compaction-tool__title::after')
  expect(css).toContain("@media (prefers-reduced-motion: reduce)")
})
