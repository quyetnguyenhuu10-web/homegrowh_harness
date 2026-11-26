import { createPortal } from "react-dom"
import { useEffect, useMemo, useRef, useState } from "react"
import {
  ChatComposer, ChatContainer, ConversationSplitLayout, createConversationNavigationState,
  Icon, menuItems,
} from "@hh/chat-ui-react"
import { setLocale, useLocale } from "@hh/chat-ui-react/locale"
import type { ChatInput, ChatRenderItem, ChatContainerMenuData } from "@hh/chat-ui-react/types"
import { selectionCore, createChatActivityBuffer, createChatContextUsageBuffer, createChatRenderBuffer }
  from "../../../workspace-frontend/src/ui/presentation.public.js"
import { type SessionClock, workDurationLabel } from "./work-session-timing.js"
// The exact installed SDK styles, not a handcrafted imitation of chat rows.
// oxlint-disable-next-line import/no-unassigned-import -- bundle the installed SDK stylesheet
import "@hh/chat-ui-react/chat.css"
// oxlint-disable-next-line import/no-unassigned-import -- bundle the demo-specific stylesheet
import "./work-session-timer.css"

type Phase = "idle" | "starting" | "running" | "paused" | "finished"
const repository = "D:\\homegrowh_harness"
const renderBuffer = createChatRenderBuffer()
// The old global activity labels are deliberately never emitted in this demo:
// 'Đang gọi mô hình', 'Đang suy nghĩ', 'Đang dùng công cụ', and 'Thử lại'.
// Retry belongs exclusively to the SDK retry tool row.
const activityBuffer = createChatActivityBuffer("")
const usageBuffer = createChatContextUsageBuffer({ used: 19280, limit: 128000 })
const menuData: ChatContainerMenuData = {
  models: [{ model_id: "gpt-6", name: "GPT-6", provider: "OpenAI",
    context_limit: 128000, reasoning_efforts: ["low", "medium", "high"], reasoning_effort: "high" }],
  activeModelId: "gpt-6", contextUsageBuffer: usageBuffer,
}
const navigationState = createConversationNavigationState("work-session-timer", repository)
const navigationItems = [{
  kind: "repository" as const, name: "homegrowh_harness", path: repository,
  conversations: [
    { kind: "conversation" as const, id: "work-session-timer", title: "Mô phỏng thời lượng phiên" },
    { kind: "conversation" as const, id: "work-reference", title: "Giao diện Chat React SDK" },
  ],
}]

function DurationMarker({ clock }: { clock: SessionClock | null }) {
  const { locale } = useLocale()
  const [now, setNow] = useState(Date.now)
  const [target, setTarget] = useState<HTMLElement | null>(null)
  useEffect(() => {
    // Demo-only portal: insert a lightweight visual footer inside the SDK's
    // existing scroll pane. Do NOT create another render buffer or modify a
    // ChatRenderItem. Production ChatContainer DOM/API remains unchanged.
    const transcript = document.querySelector<HTMLElement>(
      ".work-session-demo .hh-chat-container .chat-transcript:not(.chat-transcript--staged) .transcript-inner")
    if (!transcript) return
    const node = document.createElement("div")
    node.className = "work-session-duration-portal"
    transcript.append(node)
    setTarget(node)
    return () => { node.remove() }
  }, [])
  useEffect(() => {
    if (!clock || clock.sessionEndedAtMs !== undefined) return
    setNow(Date.now())
    const id = window.setInterval(() => setNow(Date.now()), 250)
    return () => window.clearInterval(id)
  }, [clock?.firstAiRowAtMs, clock?.sessionEndedAtMs])
  if (!target || !clock) return null
  return createPortal(<div className="work-session-duration" data-finished={clock.sessionEndedAtMs !== undefined}>
    <div className="work-session-duration__line" aria-hidden="true"/>
    <div className="work-session-duration__caption" role="status" aria-live="off"
      data-duration-mode={clock.sessionEndedAtMs === undefined ? "approximate" : "exact"}>
      {clock.sessionEndedAtMs === undefined && <img className="work-session-duration__icon"
        src="./BouncingBall.svg" alt="" aria-hidden="true" />}
      <span>{workDurationLabel(clock, locale, now)}</span>
    </div>
  </div>, target)
}

export function WorkSessionTimerDemo() {
  const { locale } = useLocale()
  // Optional production-SDK smoke variant; existing comparison demo remains
  // unchanged at ?demo=work-duration.
  const productionSdk = new URLSearchParams(window.location.search).get("demo") === "work-duration-sdk"
  useEffect(() => { document.documentElement.lang = locale }, [locale])
  const [phase, setPhase] = useState<Phase>("idle")
  const [clock, setClock] = useState<SessionClock | null>(null)
  const [demoId, setDemoId] = useState(0)
  const [showRightPanel, setShowRightPanel] = useState(true)
  const [showRetry, setShowRetry] = useState(true)
  const [rightTab, setRightTab] = useState<"chat" | "accounts">("chat")
  const phaseRef = useRef<Phase>("idle")
  const clockRef = useRef<SessionClock | null>(null)
  const idRef = useRef(0)
  const timers = useRef<ReturnType<typeof setTimeout>[]>([])
  const startRef = useRef<(text?: string) => void>(() => {})
  const stopRef = useRef<() => void>(() => {})
  const menuItemsForDemo = useMemo(() => [
    ...menuItems(menuData),
    { kind: "select" as const, id: "access", label: "Quyền", placement: "permission" as const,
      selectedIndex: 0, options: [
        { label: "Chỉ trong thư mục", value: "read_only", description: "Demo không truy cập file thật" },
        { label: "Truy cập đầy đủ", value: "full_access", description: "Chỉ mô phỏng giao diện" },
      ] },
  ], [])
  const changePhase = (next: Phase) => { phaseRef.current = next; setPhase(next) }
  const changeClock = (next: SessionClock | null) => { clockRef.current = next; setClock(next) }
  const clearScheduled = () => {
    for (const timer of timers.current) clearTimeout(timer)
    timers.current = []
  }
  const schedule = (id: number, delay: number, action: () => void) => {
    const execute = () => {
      if (id !== idRef.current) return
      if (phaseRef.current === "paused") {
        timers.current.push(setTimeout(execute, 200))
        return
      }
      if (phaseRef.current === "finished") return
      action()
    }
    timers.current.push(setTimeout(execute, delay))
  }
  const finish = (cancelled = false) => {
    if (!["starting", "running", "paused"].includes(phaseRef.current)) return
    clearScheduled()
    // A real application uses native session_finished.timestamp_ms (or
    // cancel_finished.timestamp_ms), never the last React render timestamp.
    if (clockRef.current) {
      const ended = Date.now()
      changeClock({ ...clockRef.current, sessionEndedAtMs: ended })
      if (productionSdk) renderBuffer.push({
        id: `session-duration:demo:${idRef.current}`,
        type: "session_duration", sendId: `work-demo-${idRef.current}`,
        firstAiRowAtMs: clockRef.current.firstAiRowAtMs,
        sessionEndedAtMs: ended,
      })
    }
    if (cancelled) renderBuffer.push({ id: `work-cancel-${idRef.current}`,
      type: "tool", name: "cancel", payload: { status: "completed" } })
    changePhase("finished")
  }
  const start = (prompt = "Chạy thử gate import/include, xem kết quả và tổng hợp cho tôi.") => {
    clearScheduled()
    const id = ++idRef.current
    setDemoId(id)
    changeClock(null)
    changePhase("starting")
    renderBuffer.clear()
    activityBuffer.set("")
    renderBuffer.push({ id: `work-user-${id}`, type: "user", content: prompt,
      timestampMs: Date.now(), sendId: `work-demo-${id}` })
    // A faithful chronological fixture: native event time is captured at the
    // FIRST AI row, then the same SDK buffer handles tools and streamed reply.
    const begin = () => {
      const at = Date.now()
      changeClock({ firstAiRowAtMs: at })
      changePhase("running")
      renderBuffer.push({ id: `work-intro-${id}`, type: "reply", streamId: `stream-${id}-0`,
        content: "Tôi sẽ kiểm tra các cạnh phụ thuộc trước, sau đó chạy gate để đối chiếu kết quả.",
        sendId: `work-demo-${id}` })
    }
    schedule(id, 650, begin)
    const readStart = Date.now() + 1700
    const readRow = (done: boolean): ChatRenderItem => ({
      id: `work-read-${id}`, type: "tool", name: "read", callId: `read-${id}`,
      sendId: `work-demo-${id}`,
      lifecycle: { status: done ? "completed" : "running", startedAtMs: readStart,
        ...(done ? { finishedAtMs: Date.now() } : {}) },
      payload: { filePath: "scripts/architecture/check_source_boundaries.mjs",
        offset: 0, limit: 80, success: done,
        output: done ? "const violations = checkSourceBoundaries(source)\n// Validated 1,499 production files." : "" },
    })
    schedule(id, 1700, () => renderBuffer.push(readRow(false)))
    schedule(id, 2800, () => renderBuffer.update(`work-read-${id}`, readRow(true)))
    if (showRetry) {
      schedule(id, 3600, () => renderBuffer.push({
        id: `work-retry-${id}`, type: "tool", name: "retry", sendId: `work-demo-${id}`,
        payload: { status: "running", attempt: 1, maximum: 3, turnId: `turn-${id}`,
          upcomingAttempt: 2, waitUntilMs: Date.now() + 1400 },
      }))
      schedule(id, 5050, () => renderBuffer.update(`work-retry-${id}`, {
        id: `work-retry-${id}`, type: "tool", name: "retry", sendId: `work-demo-${id}`,
        payload: { status: "completed", attempt: 2, maximum: 3, turnId: `turn-${id}` },
      }))
    }
    const terminalStart = Date.now() + 5500
    const terminalRow = (done: boolean): ChatRenderItem => ({
      id: `work-terminal-${id}`, type: "tool", name: "TerminalRun",
      callId: `terminal-${id}`, sendId: `work-demo-${id}`,
      lifecycle: { status: done ? "completed" : "running", startedAtMs: terminalStart,
        ...(done ? { finishedAtMs: Date.now() } : {}) },
      payload: { action: "run",
        arguments: { command: "node scripts/architecture/check_source_boundaries.mjs",
          workdir: repository, pty: false },
        result: { terminalId: `term-demo-${id}`, pid: 4820,
          status: done ? "completed" : "running",
          ansiOutput: done ? "Strict production source boundaries\nFiles: 1,499\nViolations: 0\nPASS" : "Strict production source boundaries..." },
        success: true, status: done ? "completed" : "running",
        ...(done ? { seconds: 2 } : {}) },
    })
    schedule(id, 5500, () => renderBuffer.push(terminalRow(false)))
    schedule(id, 7500, () => renderBuffer.update(`work-terminal-${id}`, terminalRow(true)))
    const chunks = [
      "**Đã kiểm tra gate import/include.**",
      "**Đã kiểm tra gate import/include.**\n\nĐã quét 1.499 tệp production và kiểm tra các cạnh phụ thuộc trực tiếp.",
      "**Đã kiểm tra gate import/include.**\n\nĐã quét 1.499 tệp production và kiểm tra các cạnh phụ thuộc trực tiếp.\n\n**Kết quả mô phỏng:** 0 vi phạm, gate PASS. Các tool và kết quả bên trên chỉ dùng để trình diễn SDK.",
    ]
    chunks.forEach((content, index) => schedule(id, 7900 + index * 850, () => {
      const row: ChatRenderItem = { id: `work-answer-${id}`, type: "reply",
        content, streamId: `stream-${id}-1`, sendId: `work-demo-${id}`,
        ...(index === chunks.length - 1 ? {} : { tokenStream: {
          ownerId: `work-answer-${id}`, frame: index + 1 } }) }
      if (index === 0) renderBuffer.push(row)
      else renderBuffer.update(row.id!, row)
    }))
    schedule(id, 11150, () => finish())
  }
  startRef.current = start
  stopRef.current = () => finish(true)
  useEffect(() => {
    const timer = setTimeout(() => startRef.current(), 450)
    return () => { clearTimeout(timer); clearScheduled(); idRef.current++ }
  }, [])
  const active = phase === "starting" || phase === "running" || phase === "paused"
  const sendId = `work-demo-${demoId}`
  const inputBuffer = useMemo(() => ({ push(input: ChatInput) {
    if (input.text.trim() === "/cancel") { stopRef.current(); return true }
    startRef.current(input.text.trim() || undefined)
    return true
  } }), [])
  return <div className="work-session-demo hh-ui" data-demo="work-duration">
    <div className="work-session-titlebar">
      <span className="work-session-titlebar__nav">‹</span><span className="work-session-titlebar__nav">›</span>
      <span className="work-session-titlebar__label">Homegrowth Harness — Chat React SDK · Web demo</span>
      <span className="work-session-titlebar__window">─　□　×</span>
    </div>
    <div className="work-session-frame">
      <div className="work-session-center">
        <ConversationSplitLayout navigation={{ items: navigationItems, state: navigationState,
          requestBuffer: { push: () => undefined } }}>
          <div className="work-session-chat">
            <header className="work-session-chat-header">
              <span className="work-session-chat-header__title">chạy gate import/include và sửa các cạnh phụ thuộc</span>
              <span className="work-session-chat-header__actions"><Icon name="scroll-text" size={18}/></span>
            </header>
            <ChatContainer composerComponent={ChatComposer} selectionCore={selectionCore}
              showHeader={false} conversationId="work-session-timer"
              conversationTitle="Mô phỏng thời lượng phiên" renderBuffer={renderBuffer}
              inputBuffer={inputBuffer} activityBuffer={activityBuffer}
              streamAnimation="flowtoken-fade" composerItems={menuItemsForDemo}
              workspacePath={repository} canCancel={active}
              activeSession={active ? { sendId, startedAtMs: clock?.firstAiRowAtMs ?? Date.now(),
                prompt: "Chạy gate import/include", ...(phase === "paused" ? { pauseState: "paused" as const } : {}) } : undefined}
              onPause={async () => { if (phaseRef.current === "running") changePhase("paused") }}
              onResume={async () => { if (phaseRef.current === "paused") changePhase("running") }}
              placeholder="Nhập yêu cầu để chạy lại mô phỏng..."
              transcriptOverlay={productionSdk ? undefined : <DurationMarker clock={clock}/>}
            />
          </div>
        </ConversationSplitLayout>
      </div>
      {showRightPanel && <aside className="work-session-right">
        <div className="work-session-right__tabbar"><div className="work-session-right__tab">✦　hi <span>×</span></div><span>＋</span></div>
        <div className="work-session-right__tabs">
          <button type="button" aria-selected={rightTab === "chat"} onClick={() => setRightTab("chat")}>Hội thoại</button>
          <button type="button" aria-selected={rightTab === "accounts"} onClick={() => setRightTab("accounts")}>Quản lý tài khoản</button>
          <button type="button">Điều hướng hội thoại</button>
        </div>
        <div className="work-session-right__content">
          {rightTab === "chat" ? <>
            <div className="work-session-right__badge">BẢN DEMO — KHÔNG GỌI MODEL</div>
            <h3>Mô phỏng Session</h3>
            <p>ChatContainer, tool rows, reply streaming và Composer sử dụng SDK React thật.</p>
            <div className="work-session-right__line"><span>Row đầu tiên</span><b>{clock ? new Date(clock.firstAiRowAtMs).toLocaleTimeString(locale) : "—"}</b></div>
            <div className="work-session-right__line"><span>Native kết thúc</span><b>{clock?.sessionEndedAtMs ? new Date(clock.sessionEndedAtMs).toLocaleTimeString(locale) : "—"}</b></div>
            <div className="work-session-right__line"><span>Trạng thái cũ</span><b>Đã ẩn trong demo</b></div>
            <div className="work-session-right__line"><span>Retry</span><b>Chỉ hiển thị row riêng</b></div>
          </> : <p>Không kết nối tài khoản thật trong bản demo.</p>}
        </div>
      </aside>}
    </div>
    <div className="work-session-controls" role="toolbar" aria-label="Điều khiển bản demo">
      <span className="work-session-controls__tag">DEMO · SDK CHAT REACT UI</span>
      <span className="work-session-controls__detail">Tự chạy tool + reply · không sửa ứng dụng chính</span>
      <label><input type="checkbox" checked={showRetry} onChange={event => setShowRetry(event.target.checked)}/> Có row Retry</label>
      <button type="button" onClick={() => setLocale(locale === "vi" ? "en" : "vi")}>
        <Icon name="globe" size={15}/> {locale.toUpperCase()}</button>
      <button type="button" aria-pressed={showRightPanel} onClick={() => setShowRightPanel(value => !value)}>
        <Icon name="panel-right" size={15}/> Panel phải</button>
      <button type="button" onClick={() => start()}><Icon name="arrow" size={15}/> Chạy lại</button>
      <button type="button" disabled={!active} onClick={() => finish()}><Icon name="check" size={15}/> Kết thúc native</button>
    </div>
  </div>
}
