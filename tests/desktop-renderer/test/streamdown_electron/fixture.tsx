import { selectionCore } from '../../../../workspace-frontend/src/ui/presentation.public.js'
import { useEffect, useMemo } from "react"
import { createRoot } from "react-dom/client"
import { ChatContainer } from "../support/composed_chat_container.js"
import { createChatRenderBuffer } from "../../../../workspace-frontend/src/ui/presentation.public.js"

declare global {
  interface Window {
    streamdownProbe?: {
      append: (content: string) => void
      think: (content: string) => void
      snapshot: (content: string) => void
      finish: (content: string) => void
      ready: boolean
      copied: string[]
      failCopy?: boolean
    }
  }
}

const chart = JSON.stringify({ type: "bar", title: "Doanh thu quý", xKey: "quarter",
  series: [{ dataKey: "revenue", name: "Doanh thu" }, { dataKey: "cost", name: "Chi phí" }],
  data: [{ quarter: "Q1", revenue: 120, cost: 70 }, { quarter: "Q2", revenue: 145, cost: 91 }],
}, null, 2)

const samples = [
  { id: "question", type: "user" as const, content: "Trình bày Markdown, code, công thức, biểu đồ và sơ đồ với màu tối đồng nhất." },
  { id: "thought-completed", type: "thinking" as const, content: "Suy luận đã hoàn tất",
    lifecycle: { status: "completed" as const, startedAtMs: 1000, finishedAtMs: 3500 } },
  { id: "tools-completed", type: "tool" as const, name: "read",
    payload: { filePath: "done.txt" },
    lifecycle: { status: "completed" as const, startedAtMs: 1000, finishedAtMs: 1500 } },
  { id: "markdown", type: "reply" as const, content: [
    "## Nội dung định dạng", "", "Một đoạn **in đậm**, *in nghiêng* và `inline-code`.", "",
    "- Danh sách một", "- Danh sách hai", "", "> Trích dẫn cần dễ đọc", "",
    "| Hạng mục | Giá trị |", "| --- | ---: |", "| Số lượng | 42 |", "",
    "Công thức nội dòng $e^{i\\pi}+1=0$ và hiển thị:", "", "$$\\int_0^1 x^2\\,dx=\\frac13$$",
  ].join("\n") },
  { id: "code", type: "reply" as const, content: [
    "### Cú pháp mã", "", "```typescript", "const message = 'Hello Homegrowh'", "console.log(message)", "```",
  ].join("\n") },
  { id: "chart", type: "reply" as const, content: `### Biểu đồ\n\n\`\`\`chart\n${chart}\n\`\`\`` },
  { id: "mermaid", type: "reply" as const, content: [
    "### Sơ đồ", "", "```mermaid", "flowchart LR", "A[Nhập] --> B[Xử lý]", "B --> C[Kết quả]", "```",
  ].join("\n") },
  { id: "stream", type: "reply" as const, content: "Đoạn **ổn định**.\n\nNội dung đang tới",
    tokenStream: { ownerId: "streamdown-probe", frame: 1 } },
  { id: "snapshot-live", type: "reply" as const, content: "Ảnh chụp ban đầu",
    activeSessionId: "send-snapshot-live" },
  { id: "scroll-code", type: "reply" as const, content: [
    "### Khối mã nhiều dòng", "", "```powershell",
    ...Array.from({ length: 85 }, (_, i) => `Write-Output "line ${i + 1} \\t content"`),
    "```",
  ].join("\n") },
  { id: "scroll-table", type: "reply" as const, content: [
    "### Bảng nhiều dòng", "", "| STT | Tên | Số lượng |", "| --- | --- | ---: |",
    ...Array.from({ length: 60 }, (_, i) => `| ${i + 1} | Hàng số ${i + 1} | ${i + 3} |`),
  ].join("\n") },
  { id: "thought-running", type: "thinking" as const, content: "Đang nhận token suy luận",
    lifecycle: { status: "running" as const, startedAtMs: Date.now() - 1000 },
    tokenStream: { ownerId: "thinking-live", frame: 1 } },
  { id: "tools-running", type: "tool" as const, name: "read",
    payload: { filePath: "live.txt" },
    lifecycle: { status: "running" as const, startedAtMs: Date.now() - 1000 } },
]

function Fixture() {
  const buffer = useMemo(() => createChatRenderBuffer(samples), [])
  useEffect(() => {
    let frame = 1
    let thinkingFrame = 1
    window.streamdownProbe = { ready: true, copied: [], append(content) {
      buffer.push({ id: "stream", type: "reply", content,
        tokenStream: { ownerId: "streamdown-probe", frame: ++frame } })
    }, think(content) {
      buffer.push({ id: "thought-running", type: "thinking", content,
        lifecycle: { status: "running", startedAtMs: Date.now() - 1000 },
        tokenStream: { ownerId: "thinking-live", frame: ++thinkingFrame } })
    }, snapshot(content) {
      buffer.push({ id: "snapshot-live", type: "reply", content, activeSessionId: "send-snapshot-live" })
    }, finish(content) { buffer.push({ id: "stream", type: "reply", content }) } }
    return () => { delete window.streamdownProbe }
  }, [buffer])
  return <div className="hh-ui"><ChatContainer selectionCore={selectionCore} renderBuffer={buffer}
    inputBuffer={{ push() {} }} streamAnimation="flowtoken-fade"
    copyText={async text => {
      if (window.streamdownProbe?.failCopy) throw Error("Test clipboard write denied")
      window.streamdownProbe?.copied.push(text)
    }}/></div>
}

const root = document.getElementById("root")
if (!root) throw Error("Missing Streamdown fixture root")
createRoot(root).render(<Fixture/>)
