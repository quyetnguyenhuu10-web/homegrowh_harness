import { createRoot } from "react-dom/client"
import { useEffect, useRef, useState } from "react"
import type { ChatRenderItem } from "@hh/chat-ui-react/types"
import { RenderToolRow, groupExecuteReasonRows } from "@hh/chat-ui-react/container"
// oxlint-disable-next-line import/no-unassigned-import -- bundle the installed SDK stylesheet
import "@hh/chat-ui-react/chat.css"
// oxlint-disable-next-line import/no-unassigned-import -- bundle the demo-specific stylesheet
import "./styles.css"
import { batches } from "./fixture.js"
import { displayedBatches } from "./tool-rows.js"
import { GoalIcon } from "./goal-icon.js"
import { scheduleToolStream } from "./stream-simulation.js"

type ToolItem = Extract<ChatRenderItem, { type: "tool" }>
type DisplayBatch = (typeof displayedBatches)[number]
type ReasonGroup = Extract<NonNullable<ReturnType<typeof groupExecuteReasonRows>>[number], { kind: "reason" }>
const timeline = scheduleToolStream(batches)
const toolPositions = new Map(timeline.map((event, index) => [event.callId, index]))

function useToolStreamDemo() {
  const [playbackId, setPlaybackId] = useState(0)
  const [startedTools, setStartedTools] = useState(0)
  const [finishedTools, setFinishedTools] = useState(0)

  useEffect(() => {
    setStartedTools(0)
    setFinishedTools(0)

    const timers = timeline.flatMap((event, index) => [
      window.setTimeout(() => setStartedTools(index + 1), event.startMs),
      window.setTimeout(() => setFinishedTools(index + 1), event.finishMs),
    ])

    return () => {
      for (const timer of timers) window.clearTimeout(timer)
    }
  }, [playbackId])

  const visibleBatches: DisplayBatch[] = displayedBatches.flatMap(batch => {
    const children = batch.children.filter(item => {
      const position = item.callId ? toolPositions.get(item.callId) : undefined
      return position !== undefined && position < startedTools
    }).map(item => {
      const position = toolPositions.get(item.callId ?? "")!
      if (position < finishedTools) return item
      // A call appears as running before its mocked result is delivered.
      return {
        ...item,
        lifecycle: { ...item.lifecycle, status: "running" as const, finishedAtMs: undefined },
      } as ToolItem
    })
    return children.length ? [{ ...batch, children }] : []
  })

  return {
    visibleBatches,
    playbackId,
    replay: () => setPlaybackId(id => id + 1),
  }
}

function ChildTool({ item }: { item: ToolItem }) {
  // Match ChatContainer > ChatRow > RenderToolRow. Calling renderTool()
  // directly, as the previous demo did, bypasses the production row behavior.
  return <div className="transcript-row transcript-row--tool transcript-row--ai-bubble-group reason-demo__child"
    data-tool-id={item.callId} data-tool-name={item.name} data-tool-status={item.lifecycle?.status}>
    <RenderToolRow item={item} renderWorkspaceAccess={() => <></>}/>
  </div>
}

function ReasonBranch({ group, animated, windStrength, phaseOffset }: {
  group: ReasonGroup; animated: boolean; windStrength: number; phaseOffset: number
}) {
  const [expanded, setExpanded] = useState(true)
  return <section className="reason-demo__branch" data-reason-id={group.parent.callId}
    data-parent-count={group.parentRows.length}>
    <span className="reason-demo__goal-marker" aria-hidden="true">
      <GoalIcon animated={animated} strength={windStrength} phaseOffset={phaseOffset}/>
    </span>
    <button type="button" className="reason-demo__reason"
      aria-expanded={expanded} aria-controls={`reason-children-${group.parent.callId}`}
      onClick={() => setExpanded(current => !current)}>
      <span className="reason-demo__reason-text">{group.statusMessage}</span>
    </button>
    <div id={`reason-children-${group.parent.callId}`} className="reason-demo__children tool-group__content"
      hidden={!expanded}>
      {group.children.map(item => <ChildTool key={item.callId} item={item}/>)}
    </div>
  </section>
}

function Demo() {
  const stream = useToolStreamDemo()
  const [flagMotion, setFlagMotion] = useState(true)
  const [windStrength, setWindStrength] = useState(1)
  const reasonsRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const reasons = reasonsRef.current
    if (!reasons) return
    const resize = () => {
      const style = getComputedStyle(reasons)
      const top = parseFloat(style.getPropertyValue("--reason-rail-top"))
      const bottom = parseFloat(style.getPropertyValue("--reason-rail-bottom"))
      const height = Math.max(0, reasons.getBoundingClientRect().height - top - bottom)
      reasons.style.setProperty("--reason-rail-height", `${height}px`)
    }
    const observer = new ResizeObserver(resize)
    observer.observe(reasons)
    return () => observer.disconnect()
  }, [])
  const rows: ChatRenderItem[] = stream.visibleBatches.flatMap(batch => [batch.parent, ...batch.children])
  const reasonGroups = (groupExecuteReasonRows(rows) ?? []).filter(
    (segment): segment is ReasonGroup => segment.kind === "reason")

  return <main className="reason-demo">
    <div className="reason-demo__content">
      <div className="reason-demo__meta">
        <span>Goal · Flag motion prototype</span>
        <span>DEMO ONLY · LOCALHOST</span>
      </div>
      <section className="reason-demo__motion-lab" aria-labelledby="flag-lab-title">
        <div className="reason-demo__lab-heading">
          <div>
            <h1 id="flag-lab-title">Goal · Vẽ vòng và hạ cờ</h1>
            <p>Vòng mục tiêu được vẽ từ trong ra ngoài. Lá cờ xuất hiện từ phía trên, hạ xuống tâm vòng rồi tiếp tục bay nhẹ trong gió.</p>
          </div>
          <label className="reason-demo__motion-switch">
            <input type="checkbox" checked={flagMotion} onChange={event => setFlagMotion(event.target.checked)}/>
            <span className="reason-demo__motion-track" aria-hidden="true"/>
            <span>Chuyển động</span>
          </label>
        </div>
        <div className="reason-demo__wind-control">
          <label htmlFor="goal-wind-strength">Sức gió</label>
          <input id="goal-wind-strength" type="range" min={0.35} max={1.7} step={0.05}
            value={windStrength} onChange={event => setWindStrength(Number(event.target.value))}/>
          <output htmlFor="goal-wind-strength">{windStrength < 0.75 ? "Nhẹ" : windStrength < 1.3 ? "Tự nhiên" : "Mạnh"}</output>
        </div>
        <div className="reason-demo__icon-comparison">
          <div className="reason-demo__icon-example" data-preview="static">
            <GoalIcon size={72}/>
            <span>Nguyên bản · tĩnh</span>
          </div>
          <div className="reason-demo__icon-example" data-preview="wind">
            <GoalIcon key={stream.playbackId} size={72} animated={flagMotion} strength={windStrength}/>
            <span>{flagMotion ? "Vẽ vòng · Hạ cờ · Gió nhẹ" : "Đã tạm dừng"}</span>
          </div>
          <div className="reason-demo__icon-example" data-preview="phase-arcs">
            <GoalIcon key={`phase-${stream.playbackId}`} size={72} animated={flagMotion}
              strength={windStrength} variant="phase-arcs"/>
            <span>{flagMotion ? "Hai vòng cung lệch pha" : "Đã tạm dừng"}</span>
          </div>
        </div>
      </section>
      <div className="reason-demo__section-label">
        <span>Ngữ cảnh thật · icon 18px</span>
        <span>Các Goal có độ lệch pha gió độc lập</span>
      </div>
      <section className="hh-chat-container reason-demo__sdk-scope">
        <div className="tool-group reason-demo__group" data-demo="execute-reason-tree">
          <div ref={reasonsRef} className="reason-demo__reasons" data-motion={flagMotion ? "on" : "off"}>
            {reasonGroups.map((group, index) =>
              <ReasonBranch key={group.parent.callId} group={group} animated={flagMotion}
                windStrength={windStrength} phaseOffset={index * 1.27}/>)}
          </div>
        </div>
      </section>
      <div className="reason-demo__footer">
        <p className="reason-demo__footnote">Mô phỏng stream: tool qua Tool Status và RenderToolRow của SDK. Không gọi tool thật.</p>
        <button type="button" className="reason-demo__replay" onClick={stream.replay}>
          Phát lại stream
        </button>
      </div>
    </div>
  </main>
}

const root = document.getElementById("root")
if (!root) throw Error("Missing #root for Execute reason demo")
createRoot(root).render(<Demo/>)
