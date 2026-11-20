import React, { useEffect, useMemo, useRef, useState } from "react"

const CONFIG = {
  codex: { title: "Codex · Cải thiện renderer", initials: "CX", model: "gpt-6-codex", accent: "#88c8ec" },
  gemini: { title: "Gemini · Kiểm tra signatures", initials: "GM", model: "gemini-3-pro", accent: "#b6abfc" },
  claude: { title: "Claude · Tối ưu Session", initials: "CL", model: "claude-sonnet", accent: "#dfad8a" },
}

const LABELS = [
  "Phân tích độ trễ cập nhật khi các tool gửi nhiều sự kiện SSE đồng thời",
  "Đối chiếu hành vi mở hội thoại, phân trang và bảo toàn context",
  "Kiểm thử giao diện render khi kết quả tool thay đổi liên tục",
  "Phân tích các trường hợp hồi phục Session sau khi đóng panel",
]
const CODE = ["const viewport = renderBuffer.snapshot();", "for (const row of viewport) {", "  updateProjection(row);", "  keepAnchorStable();", "}"]

// Intentionally saturate the shared JS event loop in mode A. In mode B the
// exact same timer, React updates and CPU load run INSIDE each child renderer.
// This models catastrophic synchronous work, not a production benchmark.
export const MESSAGE_COUNT = 900
export const UPDATE_INTERVAL_MS = 140
export const STRESS_BUDGET_MS = [0, 20, 42, 78, 115]
function burnCpu(level) {
  const budget = STRESS_BUDGET_MS[level] ?? 0
  const end = performance.now() + budget
  let hash = 1
  while (performance.now() < end) {
    for (let n = 0; n < 900; n++) hash = (hash * 1664525 + 1013904223) >>> 0
  }
  return hash
}

const rows = Array.from({ length: MESSAGE_COUNT }, (_, index) => ({
  id: index, role: index % 6 === 0 ? "user" : "assistant",
  tool: index % 4 === 1, title: LABELS[index % LABELS.length],
  duration: (index % 11) * 0.7 + 0.2,
}))

function ToolRow({ item, tick }) {
  const [expanded, setExpanded] = useState(item.id === MESSAGE_COUNT - 3)
  return <div className="mock-tool">
    <button type="button" className="mock-tool-header" onClick={() => setExpanded(value => !value)}
      aria-expanded={expanded}>
      <span className="mock-tool-chevron">{expanded ? "⌄" : "›"}</span>
      <span className="mock-tool-symbol">⌘</span>
      <span className="mock-tool-name">{item.id % 2 ? "TerminalRun" : "Execute"}</span>
      <span className="mock-tool-note">batch_{String(item.id).padStart(3, "0")} · {item.duration.toFixed(1)}s</span>
      <span className="mock-tool-done">✓</span>
    </button>
    {expanded && <pre className="mock-code">{CODE.map((line, i) => <div key={i}>
      <span className="mock-line">{i + 1}</span>{line}</div>)}
      <span className="mock-code-foot">✓ 12 checks · revision {tick % 100}</span>
    </pre>}
  </div>
}

function MessageRow({ item, tick }) {
  if (item.role === "user") return <div className="mock-message mock-message-user">
    <div className="mock-user-bubble">{item.title}. Phân tích tiếp và giữ nguyên trạng thái tool.</div>
  </div>
  return <div className="mock-message mock-message-assistant">
    {item.tool ? <ToolRow item={item} tick={tick}/> : <>
      <p><strong>{item.title}</strong></p>
      <p>Hệ thống đang chạy cùng một bộ dữ liệu trong ba hội thoại. Tốc độ tải và
        khả năng tương tác phụ thuộc vào cách các renderer được tổ chức.</p>
      <div className="mock-inline-tags">
        <span>Session {String(item.id).padStart(3, "0")}</span>
        <span>Event {tick % 997}</span>
        <span>History restored</span>
      </div>
    </>}
  </div>
}

export function ChatPane({ paneId, stressLevel = 3 }) {
  const config = CONFIG[paneId] ?? CONFIG.codex
  const [tick, setTick] = useState(0)
  const [checksum, setChecksum] = useState(0)
  const [prompt, setPrompt] = useState("")
  const [sent, setSent] = useState([])
  const [lastBlock, setLastBlock] = useState(0)
  const transcriptRef = useRef(null)
  const initialScroll = useRef(false)
  useEffect(() => {
    let stopped = false
    const timer = setInterval(() => {
      if (stopped || stressLevel === 0) return
      const begin = performance.now()
      const value = burnCpu(stressLevel)
      setLastBlock(Math.round(performance.now() - begin))
      setChecksum(value)
      setTick(value => value + 1)
    }, UPDATE_INTERVAL_MS)
    return () => { stopped = true; clearInterval(timer) }
  }, [stressLevel])
  useEffect(() => {
    if (initialScroll.current || !transcriptRef.current) return
    const id = requestAnimationFrame(() => {
      if (transcriptRef.current) transcriptRef.current.scrollTop = transcriptRef.current.scrollHeight
      initialScroll.current = true
    })
    return () => cancelAnimationFrame(id)
  }, [])
  const renderedRows = useMemo(() => rows, [])
  const send = event => {
    event.preventDefault()
    if (!prompt.trim()) return
    setSent(previous => [...previous.slice(-5), prompt.trim()])
    setPrompt("")
    requestAnimationFrame(() => {
      const scroller = transcriptRef.current
      if (scroller) scroller.scrollTop = scroller.scrollHeight
    })
  }
  return <section className="mock-chat" style={{ "--mock-accent": config.accent }}>
    <header className="mock-chat-head">
      <span className="mock-vendor-icon">{config.initials}</span>
      <span className="mock-chat-head-title">{config.title}</span>
      <span className="mock-session-status"><span className="mock-online"/>Đang hoạt động</span>
    </header>
    <div className="mock-chat-scroll" ref={transcriptRef}>
      <div className="mock-chat-inner">
        <div className="mock-transcript-note">DEMO · {MESSAGE_COUNT} hàng tin nhắn/tool mỗi hội thoại</div>
        {renderedRows.map(item => <MessageRow key={item.id} item={item} tick={tick}/>)}
        {sent.map((message, i) => <div className="mock-message-user mock-message" key={i}>
          <div className="mock-user-bubble">{message}</div></div>)}
      </div>
    </div>
    <div className="mock-composer-dock">
      <form className="mock-composer" onSubmit={send}>
        <textarea rows={2} value={prompt} onChange={event => setPrompt(event.target.value)}
          onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault(); event.currentTarget.form?.requestSubmit() } }}
          placeholder="Nhập tin nhắn để thử độ trễ tương tác…"/>
        <div className="mock-composer-tools">
          <span className="mock-model-pill">◉ {config.model}</span>
          <span className="mock-think-pill">High</span>
          <span className="mock-composer-spacer"/>
          <button className="mock-send" type="submit" aria-label="Gửi tin nhắn">↑</button>
        </div>
      </form>
      <div className="mock-load">
        <span className={"mock-pulse " + (stressLevel ? "running" : "")}/>
        Stress {stressLevel}/4 · tick {tick} · CPU block {lastBlock}ms / {UPDATE_INTERVAL_MS}ms
        <span className="mock-checksum">{checksum.toString(16).slice(0, 6)}</span>
      </div>
    </div>
  </section>
}
