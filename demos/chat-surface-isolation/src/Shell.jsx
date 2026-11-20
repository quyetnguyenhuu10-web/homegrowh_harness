import React, { useEffect, useLayoutEffect, useRef, useState } from "react"

const CHATS = [
  { id: "codex", label: "Kiểm tra renderer", vendor: "CX", color: "#88c8ec" },
  { id: "gemini", label: "Gemini signature", vendor: "GM", color: "#b6abfc" },
  { id: "claude", label: "Tối ưu Session", vendor: "CL", color: "#dfad8a" },
]

function usePerformance() {
  const [metrics, setMetrics] = useState({ fps: 60, max: 17, latency: 0 })
  useEffect(() => {
    let raf = 0, frames = 0, worst = 0, last = performance.now(), start = last
    let lastTimer = performance.now()
    let latency = 0
    const timer = setInterval(() => {
      const now = performance.now()
      latency = Math.max(latency, Math.max(0, now - lastTimer - 100))
      lastTimer = now
    }, 100)
    const measure = now => {
      const step = now - last
      if (frames > 0) worst = Math.max(step, worst)
      last = now
      frames++
      if (now - start >= 1000) {
        setMetrics({ fps: Math.round(frames * 1000 / (now - start)),
          max: Math.round(worst), latency: Math.round(latency) })
        start = now
        frames = 0
        worst = 0
        latency = 0
      }
      raf = requestAnimationFrame(measure)
    }
    raf = requestAnimationFrame(measure)
    return () => { cancelAnimationFrame(raf); clearInterval(timer) }
  }, [])
  return metrics
}

function Panel({ title, subtitle, trailing, children, className = "" }) {
  return <div className={"demo-panel " + className}>
    <div className="demo-panel-header">
      <div><strong>{title}</strong><small>{subtitle}</small></div>
      {trailing}
    </div>
    {children}
  </div>
}

function Slot({ id, visible }) {
  return <div id={"slot-" + id} className={"demo-surface " + (visible ? "surface-visible" : "surface-hidden")}
    data-pane={id} aria-hidden={!visible}/>
}

export function Shell({ mode, onMounted, onLevel, onGeometry, children }) {
  const [active, setActive] = useState("codex")
  const [sideVisible, setSideVisible] = useState(true)
  const [sideWidth, setSideWidth] = useState(390)
  const [stress, setStress] = useState(3)
  const [clickLatency, setClickLatency] = useState(null)
  const [pids, setPids] = useState({})
  const heartbeat = useRef(null)
  const main = useRef(null)
  const shell = useRef(null)
  const perf = usePerformance()
  useEffect(() => { onMounted?.() }, [onMounted])
  useEffect(() => window.demoNative?.onPids(value => setPids(value)), [])
  useEffect(() => window.demoNative?.onEmergencyStop(() => setStress(0)), [])
  useEffect(() => {
    let frame = 0
    const animate = now => {
      if (heartbeat.current) {
        const position = ((now / 1100) % 2)
        heartbeat.current.style.transform = `translateX(${(position <= 1 ? position : 2 - position) * 224}px)`
      }
      frame = requestAnimationFrame(animate)
    }
    frame = requestAnimationFrame(animate)
    return () => cancelAnimationFrame(frame)
  }, [])
  useEffect(() => { onLevel?.(stress) }, [stress, onLevel])
  useLayoutEffect(() => {
    if (!onGeometry) return
    let frame = 0
    const send = () => {
      frame = 0
      const geometries = {}
      for (const id of ["codex", "gemini", "claude"]) {
        const node = document.getElementById("slot-" + id)
        if (!node) continue
        const rect = node.getBoundingClientRect()
        geometries[id] = { x: rect.left, y: rect.top, width: rect.width,
          height: rect.height, visible: getComputedStyle(node).visibility === "visible" }
      }
      onGeometry(geometries)
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(send) }
    const observer = new ResizeObserver(schedule)
    for (const id of ["codex", "gemini", "claude"]) {
      const node = document.getElementById("slot-" + id)
      if (node) observer.observe(node)
    }
    if (shell.current) observer.observe(shell.current)
    window.addEventListener("resize", schedule)
    window.addEventListener("scroll", schedule, true)
    schedule()
    return () => {
      if (frame) cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener("resize", schedule)
      window.removeEventListener("scroll", schedule, true)
    }
  }, [onGeometry, active, sideVisible, sideWidth])
  const ping = event => {
    // event.timeStamp is recorded before the event handler runs. Include the
    // time queued on the JS event loop AND the first paint opportunity.
    const queued = Math.max(0, performance.now() - event.timeStamp)
    requestAnimationFrame(() => setClickLatency(Math.round(queued + 2)))
  }
  const dragging = useRef(false)
  const onPointerDown = event => { dragging.current = true; event.currentTarget.setPointerCapture(event.pointerId) }
  const onPointerMove = event => {
    if (!dragging.current || !shell.current) return
    const rect = shell.current.getBoundingClientRect()
    setSideWidth(Math.max(260, Math.min(650, rect.right - event.clientX)))
  }
  const onPointerUp = event => {
    dragging.current = false
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId)
  }
  const performanceHint = perf.fps < 35 ? "Có giật" : perf.fps < 53 ? "Không ổn định" : "Mượt"
  return <main className="demo-root">
    <header className="demo-topbar">
      <div className="demo-brand"><span className="demo-mark">◈</span><strong>Chat Surface Laboratory</strong>
        <span className="demo-version">ELECTRON / REACT</span></div>
      <div className="demo-mode-badge">{mode === "current" ? "A · REACT PORTAL" : "B · WEBCONTENTSVIEW"}</div>
      <div className="demo-top-right"><span className="demo-status-light"/> DEMO ĐỘC LẬP</div>
    </header>
    <section className="demo-body">
      <aside className="demo-navigation">
        <div className="demo-nav-heading">WORKSPACE</div>
        <div className="demo-repo"><span>▣</span><strong>homegrowh_harness</strong><span className="demo-muted">⌄</span></div>
        <div className="demo-nav-section">HỘI THOẠI</div>
        {CHATS.map(chat => <button type="button" key={chat.id}
          className={"demo-conversation " + (active === chat.id ? "selected" : "")}
          onClick={() => chat.id !== "claude" && setActive(chat.id)}
          title={chat.id === "claude" ? "Đang ở panel bên phải" : "Chuyển hội thoại chính"}>
          <span className="demo-conversation-icon" style={{ color:chat.color }}>{chat.vendor}</span>
          <span>{chat.label}</span>
          {chat.id === "claude" && <span className="demo-side-indicator">BÊN PHẢI</span>}
        </button>)}
        <div className="demo-nav-hint">
          <span className="demo-hint-icon">i</span>
          Ba ChatPane đều được mount và chạy tải. Chuyển tab không hủy tải nền.
        </div>
        <div className="demo-nav-bottom">
          <div className="demo-proc-title">RENDERER PROCESS</div>
          <div>Host <code>PID {pids.host ?? "…"}</code></div>
          {mode === "isolated" ? CHATS.map(chat =>
            <div key={chat.id}>{chat.vendor} <code>PID {pids[chat.id] ?? "…"}</code></div>)
            : <div>Chat 1 / 2 / 3 <code>cùng PID</code></div>}
        </div>
      </aside>
      <div className="demo-workspace">
        <section className="demo-dashboard">
          <div className="demo-title">
            <div className="demo-overline">SO SÁNH KIẾN TRÚC RENDER</div>
            <h1>{mode === "current" ? "Một renderer, nhiều React Portal" : "Mỗi hội thoại một renderer riêng"}</h1>
            <p>{mode === "current" ?
              "Cả ba ChatPane chung JS event loop và cùng một React root; một pane nặng có thể cản tất cả." :
              "Host và ba ChatPane chạy ở các renderer riêng. Host đo kích thước panel và đặt native view bám đúng vị trí."}</p>
          </div>
          <div className="demo-stats">
            <div className="demo-stat"><small>HOST FPS</small><strong>{perf.fps}</strong><span>{performanceHint}</span></div>
            <div className="demo-stat"><small>FRAME CHẬM NHẤT</small><strong>{perf.max}<sub>ms</sub></strong><span>trong 1 giây</span></div>
            <div className="demo-stat"><small>TRỄ TIMER</small><strong>{perf.latency}<sub>ms</sub></strong><span>độ trễ event loop</span></div>
          </div>
        </section>
        <div className="demo-heartbeat">
          <span>HOST FRAME CLOCK</span>
          <div className="demo-heartbeat-track"><div className="demo-heartbeat-dot" ref={heartbeat}/></div>
          <small>Điểm sáng phải chạy liên tục. Nếu giật/dừng, luồng Host đang bị nghẽn.</small>
        </div>
        <div className="demo-toolbar">
          <div className="demo-control">
            <label htmlFor="demo-stress">Tải giả lập</label>
            <input id="demo-stress" type="range" min="0" max="4" step="1"
              value={stress} onChange={event => setStress(Number(event.target.value))}/>
            <strong>{stress}/4</strong>
          </div>
          <button className="demo-light-btn" type="button" onClick={() => setStress(0)}>Dừng tải</button>
          <button className="demo-accent-btn" type="button" onClick={() => setStress(4)}>GÂY NGHẼN 4/4</button>
          <button className="demo-accent-btn" type="button" onClick={ping}>
            Độ trễ nhấn {clickLatency !== null ? "· ~" + clickLatency + "ms" : "↗"}
          </button>
          <label className="demo-toggle"><input type="checkbox" checked={sideVisible}
            onChange={event => setSideVisible(event.target.checked)}/> Panel phải</label>
        </div>
        <div className="demo-panels" ref={shell} style={{ "--demo-right-width": sideVisible ? sideWidth + "px" : "0px" }}>
          <Panel title="Hội thoại chính" subtitle="Chuyển Codex ↔ Gemini ở thanh trái"
            className="demo-main-panel" trailing={<span className="demo-mini-label">ACTIVE VIEW</span>}>
            <div className="demo-panel-body" ref={main}>
              <Slot id="codex" visible={active === "codex"}/>
              <Slot id="gemini" visible={active === "gemini"}/>
            </div>
          </Panel>
          {sideVisible && <div className="demo-drag" role="separator" aria-orientation="vertical"
            aria-label="Kéo thay đổi độ rộng panel"
            onPointerDown={onPointerDown} onPointerMove={onPointerMove}
            onPointerUp={onPointerUp} onLostPointerCapture={onPointerUp}>
            <span/></div>}
          <Panel title="Hội thoại bên phải" subtitle="Claude · hoạt động song song"
            className={"demo-side-panel " + (!sideVisible ? "demo-side-collapsed" : "")}
            trailing={<span className="demo-mini-label">SIDE VIEW</span>}>
            <div className="demo-panel-body"><Slot id="claude" visible={sideVisible}/></div>
          </Panel>
        </div>
        <div className="demo-footnote">
          <span>●</span> 900 hàng/chat × 3; mỗi pane chặn JS đến 115ms / 140ms.
          Phím F9 dừng khẩn cấp · demo giả lập, không gọi model thật.
        </div>
      </div>
    </section>
    {children}
  </main>
}
