import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { parseChartSpec, StreamdownChart } from "../../../package/chat-ui-react/src/presentation/chat_container/streamdown_chart.js"
import { StreamdownReply } from "../../../package/chat-ui-react/src/presentation/chat_container/streamdown_renderer.js"

const spec = JSON.stringify({
  type: "bar", title: "Chi phí hàng tháng", xKey: "month",
  series: [{ dataKey: "cost", name: "Chi phí" }],
  data: [{ month: "Tháng 1", cost: 100 }, { month: "Tháng 2", cost: 120 }],
})

test("Chart JSON fence renders as a safe, responsive interactive visualization", () => {
  const html = renderToStaticMarkup(<StreamdownReply
    content={`## Thống kê\n\n\`\`\`chart\n${spec}\n\`\`\``}
    streaming={false}/>)
  expect(html).toContain('data-chart-state="ready"')
  expect(html).toContain('aria-label="Chi phí hàng tháng"')
  expect(html).not.toContain("markdown-codeblock__copy")
  expect(html).toContain('data-markdown-renderer="streamdown"')
})

test("Chart invalid JSON stays visible for correction instead of crashing the renderer", () => {
  const html = renderToStaticMarkup(<StreamdownChart
    language="chart" code="{invalid-json}" isIncomplete={false}/>)
  expect(html).toContain('data-chart-state="invalid"')
  expect(html).toContain("{invalid-json}")
  expect(parseChartSpec("not JSON")).toBeNull()
})

test("Chart partial streaming never parses incomplete JSON", () => {
  const html = renderToStaticMarkup(<StreamdownChart
    language="chart" code={spec.slice(0, 8)} isIncomplete/>)
  expect(html).toContain('data-chart-state="pending"')
  expect(html).not.toContain('data-chart-state="ready"')
})

test("Chart decoder only accepts finite numerical data with bounded shapes", () => {
  expect(parseChartSpec(spec)?.data).toHaveLength(2)
  expect(parseChartSpec(JSON.stringify({
    type: "line", xKey: "x", yKey: "y", data: [{ x: "Jan", y: 42 }],
  }))?.series).toHaveLength(1)
  expect(parseChartSpec(JSON.stringify({ type: "bar",
    xKey: "name", series: [{ dataKey: "value" }],
    data: [{ name: "A", value: "alert(1)" }],
  }))).toBeNull()
  expect(parseChartSpec(JSON.stringify({ type: "bar",
    xKey: "name", series: [{ dataKey: "value" }],
    data: [{ name: "A", value: Infinity }],
  }))).toBeNull()
  expect(parseChartSpec(JSON.stringify({ type: "pie",
    xKey: "name", series: [{ dataKey: "value" }],
    data: [{ name: "A", value: 1 }, { name: "B", value: 2 }],
  }))?.type).toBe("pie")
})

test("Mermaid lazy renderer exposes safe fallback during server rendering", () => {
  const html = renderToStaticMarkup(<StreamdownReply streaming
    content={"```mermaid\nflowchart LR\n A[Start] --> B[End]\n```"}/>)
  expect(html).toContain('data-markdown-renderer="streamdown"')
  // Lazy-load timing depends on whether another test has already imported
  // the Mermaid chunk. Both its skeleton and native block are valid in SSR.
  expect(html.includes("animate-spin") || html.includes('data-streamdown="mermaid-block"')).toBe(true)
  expect(html).not.toContain("onerror=")
})
