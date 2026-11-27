import { Fragment, createContext, memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react"

import type { ReactElement, ReactNode } from "react"
import { runningSweepPlaybackRate, finishSweepPlaybackRate, remainingSweepMs } from "./sweep_velocity.shared_leaf.js"
import { RUNNING_SWEEP_MS } from "./sweep_velocity.shared_leaf.js"
import { measureSweepTextLines, sweepLineKeyframes } from "./sweep_line_path.shared_leaf.js"
import type { SweepGeometry } from "./sweep_velocity.contract.js"

import { useCopyFeedback } from "../copy_feedback.shared_leaf.js"
import { translate } from "../../i18n/locale.shared_leaf.js"


import type { ChatContainerOptions } from "./types.contract.js";
import type { ChatRenderItem, TerminalRequestBuffer } from "./types.contract.js";
import { createErrorBanner, ErrorBanner } from "../error_banner/banner.js"
import { menuItems } from "./menu_data.js"
// Public ChatContainer owns the model/composer menu projection and exposes the
// same function used by its own render path, without an extra implementation.
export { menuItems }
import { useComposerDock } from "./composer_dock.js"
import { useChatScrollController } from "./scroll_controller.js"
import { createTranscriptLayout } from "./transcript_layout.js"
import { createTranscriptGeometry } from "./transcript_geometry.js"
import { attachInstantWheelScroll, insideNestedScroller, scrollEdgeReached } from "./wheel_scroll.js"
import { attachScrollbarInput } from "./scrollbar_input.js"
import { createPageBoundaryLatch } from "./page_boundary_latch.js"
import { createPageTransaction } from "./page_transaction.js"
import { createPageWheelGate } from "./page_wheel_gate.js"
import { capturePageAnchor, pageAnchorTarget, createScrollCorrectionTracker } from "./page_anchor.js"
import type { ChatScrollMechanics } from "./scroll_controller.contract.js"
import { TranscriptCommitBoundary } from "./transcript_commit.js"
import { createSessionCompensation, type CompensationScope } from "./token_stream_height.js"
import { ToolWorkspaceContext, fileName } from "../tools/file_path.shared_leaf.js"
import { ToolFileIconContext } from "../tools/file_icon.shared_leaf.js"
import { WorkspaceAccessInline } from "./workspace_access_inline.js"
import { approvalsForToolGroup } from "./workspace_access_inline.js"
import { latestTodoTasks } from "../tools/todo_write/todo_popup.js"
import { ThinkingRow } from "../status_response/thinking.js"
import { StreamdownReply, type StreamdownRenderingAssets } from "./streamdown_renderer.js"
import { defaultRehypePlugins } from "streamdown"
import { code } from "@streamdown/code"
import { createMathPlugin } from "@streamdown/math"
import { mermaid } from "@streamdown/mermaid"
import { cjk } from "@streamdown/cjk"
import { StreamdownChart } from "./streamdown_chart.js"
import { attachStreamdownClipboard } from "./streamdown_clipboard.js"
import { mdAiColorSwatchPlugin, mdAiFileLinePlugin } from "./md_ai_decorations.js"
import { attachMdAiHeaderLabels } from "./md_ai_header.js"
import { ChatTranscriptSkeleton } from "./skeleton.shared_leaf.js"
import { ToolGroupScroll, expandReadToolRows, groupToolRuns, retainedToolRunBoundaries, statisticsSweepStates } from "./tool_group_scroll.js"
import { groupExecuteReasonRows, type ReasonSegment, type ErrorSegment, type SessionControlSegment } from "./execute_reason_group.js"
import { latestAnimatedExecuteCallId } from "./execute_goal_activity.js"
import { GoalFlagIcon } from "./goal_flag_icon.js"
export { groupExecuteReasonRows } from "./execute_reason_group.js"
import { UserBubble } from "./user_bubble.js"
import { UserMessageActions } from "./user_message_actions.js"
import { ImageGenerationLoader } from "./aceternity-image-generation-loader.js"
import { FileChanges } from "./file_changes.js"
import { placeFileChanges } from "./file_change_placement.js"
import { useLocale } from "../../i18n/locale.shared_leaf.js"
import { useUserBubbleColor, useThinkingVisible, useTextAppearance, useWebKeywordColor } from "../personalization/appearance.shared_leaf.js"
import { Icon } from "../icons.shared_leaf.js"
import { ChatConversationHeader } from "./header.js"
import { WorkDurationRow, resolveFinishedSendStart } from "./work_duration.js"
// oxlint-disable-next-line import/no-unassigned-import -- bundler uses the stylesheet side effect
import "./styles.css"
// oxlint-disable-next-line import/no-unassigned-import -- bundler uses the stylesheet side effect
import "./theme.css"
// oxlint-disable-next-line import/no-unassigned-import -- bundler uses the stylesheet side effect
import "./bubble_group_spacing.css"
// oxlint-disable-next-line import/no-unassigned-import -- bundler uses the stylesheet side effect
import "./tool_group_spacing.css"
// oxlint-disable-next-line import/no-unassigned-import -- bundler uses the stylesheet side effect
import "../tools/styles.css"
// oxlint-disable-next-line import/no-unassigned-import -- scoped personalization overrides
import "./text_appearance.css"

export type * from "./types.js"

/** A duration is a Send footer. An older native EOF snapshot may be inserted
 * before the last uncorrelated reply fragment; keep the footer after that
 * content but stop at the first row explicitly owned by a different Send. */
function placeDurationFooters(rows: readonly ChatRenderItem[]): ChatRenderItem[] {
  const ordered = [...rows]
  for (const duration of rows) {
    if (duration.type !== "session_duration") continue
    const start = ordered.findIndex(row => row.type === "user"
      && (row.inputId === duration.sendId || row.id === duration.sendId))
    const index = ordered.indexOf(duration)
    if (start < 0 || index < start) continue
    let end = index
    for (let at = index + 1; at < ordered.length; at++) {
      const next = ordered[at]!
      if (next.type === "session_duration" && next.sendId !== duration.sendId
        || next.type === "user" && next.inputId !== duration.sendId && next.id !== duration.sendId
          && next.activeSessionId !== duration.sendId && next.sendId !== duration.sendId
        || next.sendId !== undefined && next.sendId !== duration.sendId
        || next.activeSessionId !== undefined && next.activeSessionId !== duration.sendId) break
      end = at
    }
    if (end > index) {
      ordered.splice(index, 1)
      ordered.splice(end, 0, duration)
    }
  }
  return ordered
}


/** Loading overlays either boundary without displacing retained messages,
 * including empty pages and pages extending an internally bounded tool run. */
function ChatPagePlaceholder({ phase, direction, onRetry }: {
  phase: "requested" | "delayed" | "received" | "rejected"
  direction: "older" | "newer"
  onRetry: () => void
}) {
  return <div className="chat-page-transaction" data-phase={phase} data-direction={direction}
    role="status" aria-live="polite" aria-label={phase === "rejected" ? "Tải lịch sử thất bại"
      : direction === "older" ? "Đang tải tin nhắn trước" : "Đang tải tin nhắn sau"}>
    {phase === "rejected" ? <div className="chat-page-transaction__retry">
      <span>Không tải được trang</span>
      <button type="button" onClick={onRetry}>Thử lại</button>
    </div> : <div className="chat-page-transaction__skeleton" aria-hidden="true">
      <div className="chat-page-transaction__line chat-page-transaction__line--short"/>
      <div className="chat-page-transaction__line"/>
      <div className="chat-page-transaction__line chat-page-transaction__line--medium"/>
    </div>}
  </div>
}

/** Public ChatContainer owns the composition boundary; the scroll hook retains
 * every original mounted DOM, page, ResizeObserver and input lifecycle. */
const scrollMechanics: ChatScrollMechanics = {
  createPageTransaction,
  createPageWheelGate,
  createTranscriptLayout: (viewport, inner, onResize) =>
    createTranscriptLayout(viewport, inner, onResize, createTranscriptGeometry()),
  attachInstantWheelScroll, attachScrollbarInput,
  insideNestedScroller, scrollEdgeReached, createPageBoundaryLatch,
  capturePageAnchor, pageAnchorTarget, createScrollCorrectionTracker,
}

/** Compose independent Streamdown plugins once, at the public ChatContainer
 * boundary. The memoized parser/renderer keeps the original stable identities. */
const markdownRendering: StreamdownRenderingAssets = {
  plugins: {
    code, math: createMathPlugin({ singleDollarTextMath: true }), mermaid, cjk,
    renderers: [{ language: ["chart", "recharts"], component: StreamdownChart }],
  },
  rehypePlugins: [...Object.values(defaultRehypePlugins), mdAiColorSwatchPlugin, mdAiFileLinePlugin],
  attachClipboard: attachStreamdownClipboard,
  attachHeaderLabels: attachMdAiHeaderLabels,
}

/** Promote Cancel from UI intent to native command without restarting its shared gradient. */
export function chatRowReactKey(item: ChatRenderItem, rowId: string): string {
  if (item.type !== "tool" || item.name !== "cancel") return rowId
  const optimistic = /^ui-cancel-intent:([^:]+):([^:]+)$/.exec(rowId)
  const native = /^cancel:([^:]+):([^:]+):[1-9]\d*$/.exec(rowId)
  const match = optimistic ?? native
  return match ? `cancel-lifecycle:${match[1]}:${match[2]}` : rowId
}

/** Public transcript composition: call the independent tool/thinking presenters. */
const ActivityUnconfirmedContext = createContext(false)
function VisibleThinkingRow({ item }: {
  item: Extract<ChatRenderItem, { type: "thinking" }>
}) {
  const visible = useThinkingVisible()
  const unconfirmed = useContext(ActivityUnconfirmedContext)
  // Never remove the row from the transcript or native history. Only suspend
  // its expensive presentation subtree while the user hides thinking.
  return visible ? <ThinkingRow item={item} unconfirmed={unconfirmed}/> : null
}

function renderChatItem(item: ChatRenderItem, terminalRequestBuffer?: TerminalRequestBuffer,
  fadeReply = false, copyText?: (text: string) => Promise<void>,
  imageUrl?: (id: string) => string, onCopyError?: (error: unknown) => void,
  onUndoFiles?: (conversationId: string, sendId: string) => Promise<void>,
  onCopySession?: ChatContainerOptions["onCopySession"],
  onRateSession?: ChatContainerOptions["onRateSession"],
  sendUserStarts?: ReadonlyMap<string, number>) {
  switch (item.type) {
    case "error": return <div className="execute-reason-run"><SendErrorRow item={item} copyText={copyText} onCopyError={onCopyError}/></div>
    case "file_changes": return <FileChanges item={item} onUndo={onUndoFiles}/>
    case "generated_image":
      return <div className="message assistant generated-image-message">
        <div className="assistant-mark">✳</div>
        {item.status === "running" || item.status === "generating"
          ? <div className="image-generation-running" role="status" aria-live="polite">
              <span className="image-generation-label">{item.status === "generating" ? "Đang tạo ảnh" : "Đang chuẩn bị tạo ảnh"}</span>
              <div className="image-generation-canvas" aria-hidden="true">
                <div className="image-generation-backdrop" />
                <ImageGenerationLoader effect="scale-wave" easing="ease-in-out" text="GENERATING"
                  cellSize={3} gap={1} bandHeight={48} duration={4000}
                  colors={["#78a9ff", "#263a90"]} />
              </div>
              <span className="image-generation-caption">Đang xử lý hình ảnh · Hoạt ảnh không thể hiện phần trăm tiến độ</span>
            </div>
          : item.status === "failed" ? <div className="image-generation-failed">Tạo ảnh không thành công</div>
          : <div className="generated-image-gallery">{item.images.map((image, index) => {
          const src = imageUrl?.(image.id)
          return src ? <a key={`${image.id}:${index}`} href={src} download={`generated-${index + 1}.${image.mime.split("/")[1] ?? "png"}`}
            title="Lưu ảnh" aria-label={`Lưu ảnh ${index + 1}`}>
            <img src={src} alt={`Ảnh được tạo ${index + 1}`} loading="lazy" decoding="async"/>
          </a> : null
        })}</div>}
      </div>
    case "user":
      return <div className="message user"><span className="user-avatar">U</span>
        <div className="user-message__body">{item.images?.length ? <div className="user-image-message">
          <div className="user-images">{item.images.map(image =>
            <img key={image.id} src={imageUrl?.(image.id)} alt="Ảnh đã gửi" loading="eager" decoding="sync"/>)}</div>
          {item.content && <UserBubble content={item.content}/>}
        </div> : <UserBubble content={item.content}/>}
        <UserMessageActions content={item.content} timestampMs={item.timestampMs}
          copyText={copyText} onCopyError={onCopyError}/></div>
      </div>
    case "session_duration":
      return <WorkDurationRow startAtMs={resolveFinishedSendStart(item, sendUserStarts?.get(item.sendId))}
        endedAtMs={item.sessionEndedAtMs}
        finalized={item.finalized} sendId={item.sendId} rating={item.rating}
        onCopySession={onCopySession} onRateSession={onRateSession} onActionError={onCopyError}/>
    case "tool":
      return <RenderToolRow item={item} terminalRequestBuffer={terminalRequestBuffer} copyText={copyText}
        renderWorkspaceAccess={(payload, status) => <WorkspaceAccessInline payload={payload} status={status}/>}/>
    case "thinking":
      return <VisibleThinkingRow item={item}/>
    case "reply":
      return <div className="message assistant"><div className="assistant-mark">✳</div>
        <StreamdownReply content={item.content} streaming={fadeReply} copyText={copyText}
          rendering={markdownRendering}
          onCopyError={onCopyError}/>
      </div>
  }
  return null
}

/** A correlated failure is a standalone execution timeline branch, not a
 * fabricated tool invocation. Keep its raw payload accessible after retraction. */
export function SendErrorRow({ item, rowId, copyText, onCopyError }: {
  item: Extract<ChatRenderItem, { type: "error" }>
  rowId?: string
  copyText?: (text: string) => Promise<void>
  onCopyError?: (cause: unknown) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const [copied, setCopied] = useCopyFeedback()
  const generation = useRef(0)
  const bodyId = useId()
  const raw = JSON.stringify(item.error, null, 2)
  const toggle = () => {
    generation.current++
    setCopied(false)
    setExpanded(value => !value)
  }
  const copy = async () => {
    const current = generation.current
    try {
      if (copyText) await copyText(raw)
      else await navigator.clipboard.writeText(raw)
      if (generation.current === current) setCopied(true)
    } catch (cause) {
      if (generation.current === current) setCopied(false)
      onCopyError?.(cause)
    }
  }
  return <section className="execute-reason-branch send-error-branch" data-row-id={rowId ?? item.id} data-send-id={item.sendId}>
      <span className="execute-reason-marker send-error-marker" aria-hidden="true">
        <svg viewBox="0 0 12 12" fill="none" stroke="currentColor"><circle cx="5.5" cy="6.5" r="5"/>
          <path strokeLinecap="round" d="M5.5 3.5v3"/><circle cx="5.5" cy="9" r="1" stroke="none" fill="currentColor"/></svg>
      </span>
      <button type="button" className="execute-reason-label send-error-label" aria-expanded={expanded}
        aria-controls={bodyId} onClick={toggle}>
        <span className="send-error-summary">{item.error.message}</span>
        <svg className="send-error-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>
      </button>
      <div id={bodyId} className="send-error-bubble" hidden={!expanded}>
        <div className="send-error-output">
        <button type="button" className="shell-tool__copy send-error-copy" onClick={() => { void copy() }}
          aria-label={copied ? "Đã sao chép" : "Sao chép chi tiết lỗi"} title={copied ? "Đã sao chép" : "Sao chép chi tiết lỗi"}>
          <Icon name={copied ? "check" : "copy"} size={14}/>
        </button>
        <pre>{raw}</pre>
        </div>
      </div>
    </section>
}

/** Keep stable DOM rows mounted while the Render Buffer updates one other ID.
 * snapshot() returns a new array but unchanged row objects retain identity.
 */
export function initialReplyFade(item: ChatRenderItem, streamAnimation?: "flowtoken-fade"): boolean {
  return streamAnimation === "flowtoken-fade" && item.type === "reply"
    && (!!item.tokenStream || !!item.activeSessionId)
}
const ChatRow = memo(function ChatRow({ item, rowId, terminalRequestBuffer, streamAnimation,
  copyText, imageUrl, onCopyError, onUndoFiles, onCopySession, onRateSession,
  sendUserStarts, animateToolEntrance }: {
  item: ChatRenderItem
  rowId: string
  terminalRequestBuffer?: TerminalRequestBuffer
  streamAnimation?: "flowtoken-fade"
  copyText?: (text: string) => Promise<void>
  onCopyError?: (error: unknown) => void
  imageUrl?: (id: string) => string
  onUndoFiles?: (conversationId: string, sendId: string) => Promise<void>
  onCopySession?: ChatContainerOptions["onCopySession"]
  onRateSession?: ChatContainerOptions["onRateSession"]
  sendUserStarts?: ReadonlyMap<string, number>
  animateToolEntrance: boolean
}) {
  const tokenStream = item.type === "reply" || item.type === "thinking" ? item.tokenStream : undefined
  const streamingReply = item.type === "reply" && streamAnimation === "flowtoken-fade"
  // Some providers deliver successive content snapshots rather than token
  // deltas. The Session owner still marks them live even without tokenStream.
  const liveReply = streamingReply && (!!tokenStream || !!item.activeSessionId)
  // An Execute continuation can deliver all its deltas and its final
  // content_snapshot before the first renderer paint. That live reply has no
  // tokenStream by the time this row mounts; keep its first text paint faded
  // exactly like an ordinary streaming reply. Restored history has no
  // activeSessionId and must remain static.
  const [fadeTail, setFadeTail] = useState(() => initialReplyFade(item, streamAnimation))
  // A tool entrance belongs to its first committed row, not to streaming
  // output updates, disclosure toggles, or restored/staged history.
  const [toolEntering, setToolEntering] = useState(animateToolEntrance)
  useEffect(() => {
    if (!toolEntering) return undefined
    // Allow the entire 400ms FlowToken fade; expire even when a parent is
    // hidden, so reopening an old status cannot replay its tool entrances.
    const timer = setTimeout(() => setToolEntering(false), 450)
    return () => clearTimeout(timer)
  }, [toolEntering])
  useEffect(() => {
    if (!streamingReply) return undefined
    if (liveReply) {
      setFadeTail(true)
      return undefined
    }
    if (!fadeTail) return undefined
    // Last fragment keeps its entire 400ms fade even when the native request
    // and DB snapshot complete in the same frame. Historical rows never fade.
    const timer = setTimeout(() => setFadeTail(false), 400)
    return () => clearTimeout(timer)
  }, [streamingReply, liveReply, tokenStream?.ownerId, tokenStream?.frame, fadeTail])
  return <div data-row-id={rowId}
    data-tool-status={item.type === "tool" ? item.lifecycle?.status : undefined}
    data-tool-entering={toolEntering ? "true" : undefined}
    className={`transcript-row transcript-row--${item.type} transcript-row--${item.type === "user" ? "user-bubble-group" : "ai-bubble-group"}`}>
    {renderChatItem(item, terminalRequestBuffer, streamingReply && (liveReply || fadeTail),
      copyText, imageUrl, onCopyError, onUndoFiles, onCopySession, onRateSession,
      sendUserStarts)}
  </div>
})

/** Execute parent metadata is a presentation header, never a child tool row.
 * The tool renderer/scroll owner stays attached to the children only. */
const CompensationContext = createContext<{ owner: ReturnType<typeof createSessionCompensation>; scope: CompensationScope; tailIds: ReadonlySet<string> } | null>(null)
function ExecuteReasonSection({ group, rowId, animated, enterOnMount, superseded, nextLiveBoundary, children }: {
  group: ReasonSegment; rowId: (item: ChatRenderItem) => string
  animated: boolean; enterOnMount: boolean; superseded: boolean; nextLiveBoundary?: string; children: ReactNode
}) {
  // At first mount, all default-collapsed tool disclosures are closed.
  // Apply the same chronological rule to restored history and live batches.
  const [expanded, setExpanded] = useState(() => !superseded)
  const compensation = useContext(CompensationContext)
  const branch = useRef<HTMLElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const label = useRef<HTMLButtonElement>(null)
  const intent = useRef(expanded)
  const wasSuperseded = useRef(superseded)
  const change = (open: boolean, automatic = false) => {
    const node = content.current, button = label.current
    if (branch.current && compensation) {
      if (automatic && nextLiveBoundary && compensation.tailIds.has(nextLiveBoundary)
        && compensation.tailIds.has(rowId(group.parent))) compensation.owner.beginCollapse(compensation.scope.key, branch.current)
      else compensation.owner.stopCollapse(branch.current)
    }
    intent.current = open
    if (!open && node?.contains(document.activeElement)) button?.focus({ preventScroll: true })
    // Disclosure and the incoming message commit immediately. Compensation
    // still observes the exact automatic collapse, without a visual tween.
    setExpanded(open)
  }
  useLayoutEffect(() => {
    if (!expanded && branch.current) compensation?.owner.settleCollapse(branch.current)
  }, [expanded])
  useLayoutEffect(() => {
    const justSuperseded = superseded && !wasSuperseded.current
    wasSuperseded.current = superseded
    // A later Execute, reply or thinking row may auto-collapse this branch.
    // A manually opened, default-collapsed tool keeps its branch visible;
    // default-open previews and unrelated nested controls do not qualify.
    if (justSuperseded && intent.current && !content.current?.querySelector('[data-tool-default-collapsed="true"][aria-expanded="true"]')) {
      change(false, true)
    }
  }, [superseded, nextLiveBoundary])
  const contentId = useId()
  // Chronological activity, not manual disclosure, owns the Goal and rail.
  const activeGoal = animated && !superseded
  return <section ref={branch} className="execute-reason-branch" data-row-id={rowId(group.parent)}
    data-execute-status-message={group.statusMessage} data-execute-parent-count={group.parentRows.length}
    data-execute-active={activeGoal ? "true" : "false"}>
    {activeGoal && <span className="execute-reason-marker" aria-hidden="true">
      <GoalFlagIcon animated={animated} enterOnMount={enterOnMount}/>
    </span>}
    <button ref={label} type="button" className="execute-reason-label" aria-expanded={expanded}
      aria-controls={contentId} onClick={() => change(!intent.current)}>
      {group.statusMessage}
    </button>
    <div id={contentId} ref={content} className="execute-reason-children" hidden={!expanded} inert={!expanded} aria-hidden={!expanded}>
      <div className="execute-reason-children-body">{children}</div>
    </div>
  </section>
}

/** Animate only the painted rail, never the transcript's measured layout.
 * Existing and staged history retain the normal inset-based geometry. */
function ExecuteReasonRun({ live, children }: { live: boolean; children: ReactNode }) {
  const element = useRef<HTMLDivElement>(null)
  const mounted = useRef(false)
  useLayoutEffect(() => {
    const run = element.current
    const alreadyMounted = mounted.current
    mounted.current = true
    if (!run || !live) return
    const rail = () => getComputedStyle(run, "::before")
    const resize = () => {
      const style = rail()
      const top = parseFloat(style.getPropertyValue("--execute-rail-top"))
      const bottom = parseFloat(style.getPropertyValue("--execute-rail-bottom"))
      const height = Math.max(0, run.getBoundingClientRect().height - top - bottom)
      run.style.setProperty("--execute-rail-height", `${height}px`)
    }
    const baseline = alreadyMounted ? parseFloat(rail().height) || 0 : 0
    run.style.setProperty("--execute-rail-height", `${baseline}px`)
    run.dataset.railMotion = "on"
    // Resolve the starting height before admitting the next measured target.
    void rail().height
    const observer = new ResizeObserver(resize)
    observer.observe(run)
    return () => {
      observer.disconnect()
      delete run.dataset.railMotion
      run.style.removeProperty("--execute-rail-height")
    }
  }, [live])
  return <div className="execute-reason-run" ref={element}>{children}</div>
}

/** An unchanged historical run must not remeasure its nested scroller whenever
 * an unrelated live row or composer status updates. Rows in the render buffer
 * are immutable; only a run containing a replaced row needs another render. */
const EMPTY_LIVE_ROWS: ReadonlySet<string> = new Set()
/** A visible Execute may first appear on a later child append. Test the raw
 * buffer identity, not the synthetic :read/:command rows of its presenter. */
function liveReasonBoundary(group: ReasonSegment, sourceRows: readonly ChatRenderItem[],
  liveRows: ReadonlySet<string>, rowId: (row: ChatRenderItem) => string): string | undefined {
  if (!liveRows.size) return undefined
  const calls = new Set(group.parentRows.map(row => row.callId).filter(Boolean))
  return group.parentRows.some(row => liveRows.has(rowId(row))) || sourceRows.some(row => {
    if (row.type !== "tool" || !row.callId || !liveRows.has(rowId(row))) return false
    const marker = row.callId.lastIndexOf("/child/")
    return marker > 0 && calls.has(row.callId.slice(0, marker))
  }) ? rowId(group.parent) : undefined
}
const ChatTranscriptGroup = memo(function ChatTranscriptGroup({ items, sweepActive,
  renderRowId, streamAnimation, terminalRequestBuffer, copyText,
  activeExecuteCallId, liveRun, hasLaterBoundary, liveRowIds, nextLiveBoundary,
  imageUrl, onCopyError, onUndoFiles, onCopySession, onRateSession, sendUserStarts,
}: {
  items: readonly ChatRenderItem[]
  sweepActive: boolean
  activeExecuteCallId: string | null
  liveRun: boolean
  hasLaterBoundary: boolean
  liveRowIds: ReadonlySet<string>
  nextLiveBoundary?: string
  renderRowId: (item: ChatRenderItem) => string
  streamAnimation?: ChatContainerOptions["streamAnimation"]
  terminalRequestBuffer?: TerminalRequestBuffer
  copyText?: (text: string) => Promise<void>
  imageUrl?: (id: string) => string
  onCopyError: (error: unknown) => void
  onUndoFiles?: (conversationId: string, sendId: string) => Promise<void>
  onCopySession?: ChatContainerOptions["onCopySession"]
  onRateSession?: ChatContainerOptions["onRateSession"]
  sendUserStarts?: ReadonlyMap<string, number>
}) {
  const first = items[0]
  if (!first) return null
  const rowId = renderRowId(first)
  const visibleItems = expandReadToolRows(items)
  const enteringIds = new Set(expandReadToolRows(items.filter(item => liveRowIds.has(renderRowId(item)))).map(renderRowId))
  const renderItems = (rows: readonly ChatRenderItem[]) => rows.map(item =>
    <ChatRow key={chatRowReactKey(item, renderRowId(item))}
    rowId={renderRowId(item)} item={item}
    animateToolEntrance={streamAnimation === "flowtoken-fade" && item.type === "tool" && enteringIds.has(renderRowId(item))}
    streamAnimation={streamAnimation} terminalRequestBuffer={terminalRequestBuffer}
    copyText={copyText} imageUrl={imageUrl} onCopyError={onCopyError} onUndoFiles={onUndoFiles}
    onCopySession={onCopySession} onRateSession={onRateSession} sendUserStarts={sendUserStarts}/>)
  const reasonSegments = groupExecuteReasonRows(visibleItems)
  if (reasonSegments) {
    const lastExecute = reasonSegments.filter(segment => segment.kind === "reason").at(-1)
    // A rejected Execute may contain only parent metadata; it must not
    // manufacture an empty tool run or a 12px boundary in the transcript.
    if (reasonSegments.length === 0) return null
    // Separate contiguous reason sections from legacy groups so that a
    // direct/unreasoned tool never gets an inherited connector above it.
    const sections: ({ kind: "reasons"; groups: (ReasonSegment | ErrorSegment | SessionControlSegment)[] } |
      Extract<(typeof reasonSegments)[number], { kind: "legacy" }>)[] = []
    for (const segment of reasonSegments) {
      if (segment.kind === "legacy") { sections.push(segment); continue }
      const previous = sections.at(-1)
      if (previous?.kind === "reasons") previous.groups.push(segment)
      else sections.push({ kind: "reasons", groups: [segment] })
    }
    // Treat the *entire* consecutive tool run as a single transcript row.
    // Its outer boundary is what receives the legacy tool-to-AI spacing;
    // inner status sections and legacy child scrollers must not each add a
    // second 12px gap. Keeping one stable data-row-id also preserves the
    // scroll controller's two-edge page-commit geometry.
    return <div className="transcript-row transcript-row--tool transcript-row--ai-bubble-group execute-status-tool-run"
      data-row-id={rowId}>
      {sections.map(section => section.kind === "reasons"
      ? <ExecuteReasonRun key={renderRowId(section.groups[0].kind === "reason" ? section.groups[0].parent : section.groups[0].row)}
          live={liveRun && section === sections.at(-1) && !section.groups.some(group => group.kind === "reason")}>
          {section.groups.map(group => group.kind === "error"
            ? <SendErrorRow key={renderRowId(group.row)} rowId={renderRowId(group.row)} item={group.row}
                copyText={copyText} onCopyError={onCopyError}/>
            : group.kind === "control"
            ? <Fragment key={chatRowReactKey(group.row, renderRowId(group.row))}>
                {group.row.name === "cancel" && isCancelPayload(group.row.payload)
                  ? cancelTool(group.row.payload, renderRowId(group.row))
                  : group.row.name === "retry" && isRetryPayload(group.row.payload)
                    ? retryTool(group.row.payload, renderRowId(group.row))
                    : group.row.name === "summary" && isSummaryPayload(group.row.payload)
                      ? summaryTool(group.row.payload, renderRowId(group.row), group.row.lifecycle)
                    : <section className="execute-reason-branch session-control-branch" data-row-id={renderRowId(group.row)}><span className="execute-reason-label">Invalid {group.row.name} payload</span></section>}
              </Fragment>
            : <ExecuteReasonSection key={renderRowId(group.parent)}
            group={group} rowId={renderRowId}
            enterOnMount={liveRun}
            nextLiveBoundary={(() => {
              const following = reasonSegments.slice(reasonSegments.indexOf(group) + 1).find(segment => segment.kind === "reason")
              return following?.kind === "reason" ? liveReasonBoundary(following, items, liveRowIds, renderRowId) : nextLiveBoundary
            })()}
            superseded={hasLaterBoundary || (lastExecute !== undefined && group !== lastExecute)}
            animated={activeExecuteCallId !== null
              && group.parentRows.some(row => row.callId === activeExecuteCallId)}>
            {group.children.length > 0 && <ToolGroupScroll
              rowId={renderRowId(group.children[0])} items={group.children}
              showStatistics={false} sweepActive={false}>
              {renderItems(group.children)}
            </ToolGroupScroll>}
          </ExecuteReasonSection>)}
        </ExecuteReasonRun>
      : <ToolGroupScroll rowId={renderRowId(section.children[0])}
          key={renderRowId(section.children[0])} items={section.children}
          sweepActive={sweepActive}>
          {renderItems(section.children)}
        </ToolGroupScroll>)}
    </div>
  }
  const rendered = renderItems(visibleItems)
  return first.type === "tool" && first.name !== "cancel"
    ? <ToolGroupScroll rowId={rowId} items={visibleItems} sweepActive={sweepActive}>
        {rendered}
      </ToolGroupScroll>
    : rendered[0]
})

/** Composition root only; transcript, composer, menus and banner own their logic. */
export function ChatContainer(options: ChatContainerOptions) {
  const { t, locale } = useLocale()
  const userBubbleColor = useUserBubbleColor()
  const textAppearance = useTextAppearance()
  const webKeywordColor = useWebKeywordColor()
  const showThinking = useThinkingVisible()
  if (options.menuData && options.composerItems) {
    throw Error("Provide menuData or composerItems, not both")
  }
  const composerItems = useMemo(() => options.menuData ? menuItems(options.menuData) : [...(options.composerItems ?? [])],
    [options.menuData, options.composerItems])
  const [banner] = useState(() => options.errorBanner ?? createErrorBanner())
  const onCopyError = useCallback((cause: unknown) => banner.show(
    "Sao chép thất bại", cause instanceof Error ? cause.message : String(cause), "error"), [banner])
  const [compensationOwner] = useState(createSessionCompensation)
  useLayoutEffect(() => () => compensationOwner.clear(), [compensationOwner])
  const transcript = useChatScrollController(options, banner, scrollMechanics)
  const composerDock = useComposerDock(transcript.onOverlayResize)
  const workspaceAccessApprovals = approvalsForToolGroup(transcript.rows, options.pendingWorkspaceAccess ?? [])
  // Todo is a session-scoped overlay, never a checklist inherited from an earlier Send.
  const activeRowIndex = options.activeSession ? transcript.rows.findIndex(row =>
    row.type === "user" && (row.inputId === options.activeSession?.sendId
      || row.id === options.activeSession?.sendId)) : -1
  // A bounded history window may have evicted the active Send's user row.
  // Correlated tool rows still identify the current Send unambiguously.
  const activeTodoTasks = !options.activeSession ? undefined
    : latestTodoTasks(transcript.rows.filter((row, index) =>
        row.sendId !== undefined ? row.sendId === options.activeSession?.sendId
          : row.activeSessionId !== undefined ? row.activeSessionId === options.activeSession?.sendId
          : activeRowIndex >= 0 && index > activeRowIndex))
  const inputBuffer = useMemo(() => ({ push(input: Parameters<typeof options.inputBuffer.push>[0], onPrepared?: () => void) {
    const id = options.conversationId
    if (!id) {
      return options.inputBuffer.push(input, onPrepared)
    }
    return options.inputBuffer.push({ ...input, conversationId: id }, onPrepared)
  } }), [options.inputBuffer, options.conversationId])
  // Reuse unchanged groups across immutable buffer snapshots. React.memo can
  // then skip their presenters AND their per-commit layout measurements while
  // the live tail receives its normal, immediate streaming updates.
  const rowIdSource = useRef(transcript.renderRowId)
  rowIdSource.current = transcript.renderRowId
  const renderRowId = useCallback((item: ChatRenderItem) => rowIdSource.current(item), [])
  // Keep group boundaries scoped to the same DOM pane across hidden staging
  // and promotion. Recomputing a promoted pane with default grouping would
  // merge its retained tool groups again AFTER the geometry was verified.
  const pageGroupBoundaries = useRef(new Map<number, {
    starts: ReadonlySet<string>; ends: ReadonlySet<string>
  }>())
  const previousRuns = useRef<readonly (readonly ChatRenderItem[])[]>([])
  const { toolRuns, statisticsSweeps } = useMemo(() => {
    const boundary = pageGroupBoundaries.current.get(transcript.activePane)
    const groups = groupToolRuns(placeDurationFooters(placeFileChanges(transcript.rows)),
      boundary?.starts, boundary?.ends, renderRowId)
    const toolRuns = groups.map((items, index) => {
      const previous = previousRuns.current[index]
      return previous?.length === items.length && items.every((item, i) => item === previous[i])
        ? previous : items
    })
    return { toolRuns, statisticsSweeps: statisticsSweepStates(toolRuns) }
  }, [transcript.rows, transcript.activePane, renderRowId])
  const sendUserStarts = useMemo(() => {
    const starts = new Map<string, number>()
    for (const row of transcript.rows) {
      if (row.type !== "user" || !row.inputId || typeof row.timestampMs !== "number"
        || !Number.isSafeInteger(row.timestampMs) || row.timestampMs < 0) continue
      const previous = starts.get(row.inputId)
      if (previous === undefined || row.timestampMs < previous) starts.set(row.inputId, row.timestampMs)
    }
    return starts
  }, [transcript.rows])
  const stagedSendUserStarts = useMemo(() => {
    const starts = new Map<string, number>()
    for (const row of transcript.stagedPage?.rows ?? []) {
      if (row.type === "user" && row.inputId && typeof row.timestampMs === "number"
        && Number.isSafeInteger(row.timestampMs) && row.timestampMs >= 0)
        starts.set(row.inputId, row.timestampMs)
    }
    return starts
  }, [transcript.stagedPage?.rows])
  // The optimistic user row is inserted synchronously when Send is clicked;
  // it owns the *approximate* clock before Host/Session assigns an active ID.
  const pendingUser = [...transcript.rows].reverse().find(row => row.type === "user"
    && row.activeSessionId && (row.inputId === row.activeSessionId || row.id === row.activeSessionId))
  const livePresentationSuspended = options.activityUnconfirmed || options.activityEnded
  const candidateSendId = options.activeSession?.sendId ?? (pendingUser?.type === "user"
    ? pendingUser.activeSessionId : undefined)
  const activeWorkSendId = livePresentationSuspended || !candidateSendId
    || options.isSendLive && !options.isSendLive(candidateSendId) ? undefined : candidateSendId
  // Native EOF may settle the active Session/user marker before its precise
  // session_duration row reaches the viewport. Keep the already mounted clock
  // for that SAME Send during this transport gap. A duration row is native EOF
  // proof and wins immediately, even if reply fading or tool animation persists.
  const lastSeenWork = useRef<{ conversationId?: string; sendId: string; startedAtMs: number } | null>(null)
  const latestUser = [...transcript.rows].reverse().find(row => row.type === "user")
  const remembered = lastSeenWork.current
  const finalization = options.finalizingSend
  // Finalizing is explicit normal-completion evidence, not inferred from an
  // ended/cancelled activity. A newer Send fences an old finalization even
  // while the owner is replacing its projection.
  const finalizing = finalization && finalization.sendId
    && (!options.activeSession || options.activeSession.sendId === finalization.sendId)
    && (!latestUser?.activeSessionId || latestUser.activeSessionId === finalization.sendId)
    && (!latestUser || latestUser.inputId === finalization.sendId || latestUser.id === finalization.sendId
      || !transcript.rows.some(row => row.type === "user" && (row.inputId === finalization.sendId || row.id === finalization.sendId)))
    ? finalization : undefined
  const waitingForNativeDuration = !livePresentationSuspended && !activeWorkSendId && remembered !== null
    && (!options.isSendLive || options.isSendLive(remembered.sendId))
    && remembered.conversationId === options.conversationId
    && latestUser?.type === "user"
    && (latestUser.inputId === remembered.sendId || latestUser.id === remembered.sendId)
    && !transcript.rows.some(row => row.type === "session_duration" && row.sendId === remembered.sendId)
  const workSendId = finalizing?.sendId ?? activeWorkSendId ?? (waitingForNativeDuration ? remembered?.sendId : undefined)
  const workUser = workSendId ? transcript.rows.find(row => row.type === "user"
    && (row.inputId === workSendId || row.id === workSendId)) : undefined
  const candidateWorkStart = workUser?.type === "user" && typeof workUser.timestampMs === "number"
    ? workUser.timestampMs : options.activeSession?.sendId === workSendId ? options.activeSession?.startedAtMs : undefined
  // The provisional user row records the Send click, while the later Host
  // user echo may be delayed by preflight. Never move a running approximate
  // clock forwards just because that authoritative row replaces the pending
  // object under the same ID.
  if (activeWorkSendId && typeof candidateWorkStart === "number"
    && Number.isSafeInteger(candidateWorkStart) && candidateWorkStart >= 0) {
    const previously = lastSeenWork.current
    if (previously?.sendId !== activeWorkSendId || previously.conversationId !== options.conversationId)
      lastSeenWork.current = { conversationId: options.conversationId,
        sendId: activeWorkSendId, startedAtMs: candidateWorkStart }
    else if (candidateWorkStart < previously.startedAtMs)
      previously.startedAtMs = candidateWorkStart
  } else if (!waitingForNativeDuration && !finalizing) lastSeenWork.current = null
  const retainedWorkStart = lastSeenWork.current
  const workStartedAtMs = finalizing?.startedAtMs ?? (retainedWorkStart !== null && workSendId !== undefined
    && retainedWorkStart.sendId === workSendId && retainedWorkStart.conversationId === options.conversationId
    ? retainedWorkStart.startedAtMs : candidateWorkStart)
  const hasExactWorkDuration = !!workSendId && transcript.rows.some(row =>
    row.type === "session_duration" && row.sendId === workSendId)
  const latestUserId = latestUser?.type === "user" ? latestUser.inputId ?? latestUser.id : undefined
  const compensationSend = latestUserId && candidateSendId && latestUserId !== candidateSendId
    && transcript.rows.some(row => row.type === "user" && (row.inputId === candidateSendId || row.id === candidateSendId))
    ? latestUserId : candidateSendId ?? finalizing?.sendId ?? latestUserId ?? remembered?.sendId
  const compensationTail = useMemo(() => {
    const tailIds = new Set<string>(), groupIds = new Set<string>()
    if (!compensationSend) return { tailIds, groupIds }
    let start = transcript.rows.length - 1
    for (; start >= 0; start--) {
      const row = transcript.rows[start]!
      if (row.type === "user" && (row.inputId === compensationSend || row.id === compensationSend)) break
    }
    for (let index = transcript.rows.length - 1; index >= Math.max(start, 0); index--) {
      const row = transcript.rows[index]!
      const owner = row.sendId ?? row.activeSessionId
      if (row.type === "user" && index !== start || row.sendId !== undefined && row.sendId !== compensationSend
        || row.activeSessionId !== undefined && row.activeSessionId !== compensationSend) break
      if (owner === compensationSend || start >= 0) tailIds.add(renderRowId(row))
      else break
    }
    for (const group of toolRuns) {
      if (group.every(row => tailIds.has(renderRowId(row)))) groupIds.add(renderRowId(group[0]!))
    }
    return { tailIds, groupIds }
  }, [compensationSend, transcript.rows, toolRuns, renderRowId])
  const compensationScope: CompensationScope | undefined = options.conversationId && compensationSend
    && !options.transcriptLoading && !transcript.hasNewer && !transcript.stagedPage
    && (!options.requestBuffer || transcript.edgeProof)
    && !["requested", "delayed", "received"].includes(transcript.pageProgress.phase)
    ? { key: JSON.stringify([options.conversationId, compensationSend, transcript.activePane, transcript.windowRevision]),
      sendId: compensationSend, live: activeWorkSendId === compensationSend && !finalizing && !hasExactWorkDuration,
      rows: compensationTail.groupIds } : undefined
  const syncCompensation = (tokens?: readonly import("./token_stream_height.js").TokenShrinkReceipt[]) => {
    const inner = transcript.scroll.current?.querySelector<HTMLElement>(".transcript-inner")
    compensationOwner.sync(compensationScope, inner, inner?.querySelector<HTMLElement>(":scope > .session-compensation-spacer"), tokens)
  }
  useLayoutEffect(() => { syncCompensation() })
  const showLiveWorkDuration = !!workSendId && !hasExactWorkDuration
    && (!!finalizing || typeof workStartedAtMs === "number" && Number.isSafeInteger(workStartedAtMs))
  // Until native EOF, this selected conversation's active Send owns its live
  // tail. Reply/tool fragments can arrive without sendId; never pin the timer
  // beside an earlier correlated tool while new content is still appended.
  // A footer is a keyed presentation sibling, never an invented buffer row.
  // The same Send keeps its component when content appends, EOF supplies the
  // real duration row and the SQLite seal unlocks its actions.
  const workFooter = (sendId: string, row?: Extract<ChatRenderItem, { type: "session_duration" }>, active = true) =>
    <div key={`work-footer:${JSON.stringify([options.conversationId, sendId])}`}
      className="transcript-row transcript-row--session_duration transcript-row--ai-bubble-group"
      data-row-id={row ? renderRowId(row) : undefined}>
      <WorkDurationRow sendId={sendId}
        startAtMs={row ? resolveFinishedSendStart(row, (active ? sendUserStarts : stagedSendUserStarts).get(sendId)) : workStartedAtMs}
        endedAtMs={row ? row.sessionEndedAtMs : finalizing?.endedAtMs}
        finalizing={!row && !!finalizing} finalized={row?.finalized} rating={row?.rating}
        onCopySession={options.onCopySession} onRateSession={options.onRateSession} onActionError={onCopyError}/>
    </div>
  useLayoutEffect(() => { previousRuns.current = toolRuns }, [toolRuns])
  // The scroll owner recreates the source callback during render. The stable
  // ref-backed forwarding callback above lets memoized groups reuse the same
  // identity resolver across the active and staged page.
  const pagePhase = transcript.pageProgress.phase
  // Keep the loading skeleton on the OLD visible pane throughout request and
  // hidden setup, including "received". It disappears only when that pane is
  // discarded after the staged pane passes both viewport-edge checks.
  // The overlay is positioned out of flow and never changes row geometry.
  const pageDirection = pagePhase === "requested" || pagePhase === "delayed"
    || pagePhase === "received" || pagePhase === "rejected"
    ? transcript.pageProgress.direction : null
  const stagedRuns = useMemo(() => {
    if (!transcript.stagedPage) return null
    // During dual-render paging, the previous pane is still the authority for
    // the identity of its already-mounted tool groups. New tool rows on either
    // side must not absorb a retained group's first item and erase that
    // group's data-row-id, which the two viewport-edge rulers depend on.
    const boundary = retainedToolRunBoundaries(toolRuns, renderRowId)
    const groups = groupToolRuns(placeDurationFooters(placeFileChanges(transcript.stagedPage.rows)),
      boundary.starts, boundary.ends, renderRowId)
    return { groups, sweeps: statisticsSweepStates(groups),
      boundary }
  }, [transcript.stagedPage, toolRuns, renderRowId])
  useLayoutEffect(() => {
    if (!transcript.stagedPage || !stagedRuns) return
    pageGroupBoundaries.current.set(transcript.stagedPage.pane, stagedRuns.boundary)
  }, [transcript.stagedPage, stagedRuns])
  useLayoutEffect(() => {
    for (const pane of pageGroupBoundaries.current.keys()) {
      if (pane !== transcript.activePane && pane !== transcript.stagedPage?.pane)
        pageGroupBoundaries.current.delete(pane)
    }
  }, [transcript.activePane, transcript.stagedPage?.pane])
  const renderPane = (pane: number, active: boolean, items: readonly ChatRenderItem[],
    groups: readonly (readonly ChatRenderItem[])[], sweeps: readonly boolean[]) => {
    // The latest Execute in the current tail owns the only moving Goal.
    // Thinking/Reply (and a new User) terminate that tool run immediately.
    // Hidden staged pages never run an independent animation loop.
    const activeExecuteCallId = active && !livePresentationSuspended ? latestAnimatedExecuteCallId(items) : null
    // An Execute, reply or thinking row is a chronological boundary for the
    // preceding status. Keep this separate from the moving Goal's lifetime.
    // Parent-only Execute metadata is not a visible StatusMessage yet. In
    // particular a retained paging boundary can put it in another run.
    // Use the same visible-reason grouping as the presenter for both collapse
    // and the incoming motion receipt.
    const executeBoundaries = groups.map(group => {
      if (!group.some(item => item.type === "tool" && item.name === "execute_reason")) return undefined
      const reason = groupExecuteReasonRows(group)?.find(segment => segment.kind === "reason")
      return reason?.kind === "reason" ? reason : undefined
    })
    let lastBoundaryGroup = -1
    for (let index = groups.length - 1; index >= 0; index--) {
      if (executeBoundaries[index] || groups[index]!.some(item => item.type === "reply" || item.type === "thinking")) {
        lastBoundaryGroup = index
        break
      }
    }
    const motionRows = active && !livePresentationSuspended && !options.transcriptLoading && !transcript.stagedPage && !transcript.hasNewer
      ? transcript.liveRowIds : EMPTY_LIVE_ROWS
    const nextBoundaries = new Map<number, string>()
    let nextBoundary: string | undefined
    for (let index = groups.length - 1; index >= 0; index--) {
      if (nextBoundary) nextBoundaries.set(index, nextBoundary)
      const boundary = groups[index]!.find(item => item.type === "reply" || item.type === "thinking")
      const execute = executeBoundaries[index]
      if (execute) nextBoundary = liveReasonBoundary(execute, groups[index]!, motionRows, renderRowId)
      else if (boundary) nextBoundary = motionRows.has(renderRowId(boundary)) ? renderRowId(boundary) : undefined
    }
    // The same presentation owner that admits the moving Goal also admits
    // its entrance and connector. Session metadata can arrive after the
    // tool rows; requiring it here silently skips the initial animation.
    return (
    <div key={pane} className={active ? "chat-transcript" : "chat-transcript chat-transcript--staged"}
      ref={active ? transcript.scroll : transcript.stagingScroll}
      tabIndex={active ? 0 : -1} aria-hidden={!active} inert={!active}
      onPointerDownCapture={active ? transcript.onPointerDown : undefined}
      onPointerUpCapture={active ? transcript.onPointerUp : undefined}
      onPointerCancelCapture={active ? transcript.onPointerUp : undefined}
      onScroll={active ? transcript.onScroll : undefined}
      onScrollEnd={active ? transcript.onScrollEnd : undefined}
      onKeyDown={active ? transcript.onScrollKeyDown : undefined}>
      <TranscriptCommitBoundary rows={items}
        capture={() => {
          if (!active) return null
          const tokens = compensationScope?.live ? compensationOwner.beforeTokens(compensationScope.key,
            new Set([...transcript.liveTokenIds].filter(id => compensationTail.tailIds.has(id)))) : undefined
          return { scroll: transcript.captureBeforeRowsCommit(), tokens }
        }}
        committed={snapshot => {
          if (!active) return
          syncCompensation(snapshot.tokens)
          if (snapshot.scroll) transcript.rowsCommitted(snapshot.scroll)
        }}>
      <div className="transcript-inner">
        {active && pageDirection === "older" && <ChatPagePlaceholder phase={pagePhase as "requested" | "delayed" | "received" | "rejected"}
          direction="older" onRetry={transcript.retryPage}/>}
        {items.length === 0 && !options.transcriptOverlay && (options.transcriptLoading ? <ChatTranscriptSkeleton spinnerOnly/>
          : options.requestBuffer && transcript.edgeProof && (transcript.hasOlder || transcript.hasNewer)
          ? <div className="empty-chat">
              {transcript.hasOlder && <button type="button" disabled={transcript.pageProgress.phase === "requested" || transcript.pageProgress.phase === "delayed" || transcript.pageProgress.phase === "received"}
                onClick={() => transcript.requestPage("older", "keyboard", true)}>{t("history.loadOlder")}</button>}
              {transcript.hasNewer && <button type="button" disabled={transcript.pageProgress.phase === "requested" || transcript.pageProgress.phase === "delayed" || transcript.pageProgress.phase === "received"}
                onClick={() => transcript.requestPage("newer", "keyboard", true)}>{t("history.loadNewer")}</button>}
            </div> : <div className="empty-chat">
          <h2>Homegrowth harness</h2>
          {options.workspacePath
            ? <p>{t("chat.startProject")}{" "}
                {options.onOpenRepository
                  ? <button type="button" className="empty-chat__repository-link"
                      title={options.workspacePath}
                      onClick={() => { if (options.workspacePath) options.onOpenRepository?.(options.workspacePath) }}>
                      {fileName(options.workspacePath)}
                    </button>
                  : <span className="empty-chat__repository-name" title={options.workspacePath}>
                      {fileName(options.workspacePath)}
                    </span>}
              </p>
            : <p>{t("chat.startNew")}</p>}
        </div>)}
        <CompensationContext.Provider value={active && compensationScope?.live ? { owner: compensationOwner, scope: compensationScope, tailIds: compensationTail.tailIds } : null}>
        {[...groups.map((group, groupIndex) => {
          const first = group[0]!
          if (first.type === "session_duration") return workFooter(first.sendId, first, active)
          return <Fragment key={renderRowId(first)}>
          <ChatTranscriptGroup items={group} sweepActive={!livePresentationSuspended && (sweeps[groupIndex] ?? false)}
            hasLaterBoundary={groupIndex < lastBoundaryGroup}
            nextLiveBoundary={nextBoundaries.get(groupIndex)}
            liveRowIds={active && !livePresentationSuspended && !options.transcriptLoading && !transcript.stagedPage && !transcript.hasNewer
              && group.some(item => transcript.liveRowIds.has(renderRowId(item))) ? transcript.liveRowIds : EMPTY_LIVE_ROWS}
            liveRun={active && !livePresentationSuspended && ((activeExecuteCallId !== null && group.some(item => item.type === "tool"
                  && item.name === "execute_reason" && item.callId === activeExecuteCallId))
              || (!!options.activeSession && !transcript.hasNewer && !transcript.stagedPage
                && !options.transcriptLoading && groupIndex === groups.length - 1))}
            activeExecuteCallId={activeExecuteCallId !== null && group.some(item =>
              item.type === "tool" && item.name === "execute_reason"
                && item.callId === activeExecuteCallId) ? activeExecuteCallId : null}
            renderRowId={renderRowId}
            streamAnimation={livePresentationSuspended ? undefined : options.streamAnimation}
            terminalRequestBuffer={options.terminalRequestBuffer} copyText={options.copyText}
            imageUrl={options.imageUrl} onCopyError={onCopyError} onUndoFiles={options.onUndoFiles}
            onCopySession={options.onCopySession} onRateSession={options.onRateSession}
            sendUserStarts={active ? sendUserStarts : stagedSendUserStarts}/>
        </Fragment>}), ...(active && showLiveWorkDuration && workSendId ? [workFooter(workSendId)] : [])]}
        </CompensationContext.Provider>
        {active && pageDirection === "newer" && <ChatPagePlaceholder phase={pagePhase as "requested" | "delayed" | "received" | "rejected"}
          direction="newer" onRetry={transcript.retryPage}/>}
        <div className="session-compensation-spacer" aria-hidden="true" inert/>
      </div>
      </TranscriptCommitBoundary>
    </div>
    )
  }

  useEffect(() => () => { if (!options.errorBanner) banner.dispose() }, [banner, options.errorBanner])

  // The application selects the independently published Composer capability.
  // React still owns this component's key and lifecycle within its dock.
  const ChatComposer = options.composerComponent
  return <ToolWorkspaceContext.Provider value={options.workspacePath}>
    <ToolFileIconContext.Provider value={options.resolveFileIcon}>
    <ActivityUnconfirmedContext.Provider value={!!livePresentationSuspended}>
    <div className="hh-chat-container" data-conversation-id={options.conversationId ?? undefined}
      data-activity-unconfirmed={options.activityUnconfirmed ? "true" : undefined}
      data-show-thinking={showThinking}
      style={{ "--md-user-bubble": userBubbleColor,
        "--chat-ai-font": textAppearance.ai.fontFamily || undefined,
        "--chat-ai-color": textAppearance.ai.color || undefined,
        "--chat-user-font": textAppearance.user.fontFamily || undefined,
        "--chat-user-color": textAppearance.user.color || undefined,
        "--chat-tool-font": textAppearance.tool.fontFamily || undefined,
        "--chat-tool-color": textAppearance.tool.color || undefined,
        "--chat-web-keyword-color": webKeywordColor || undefined,
      } as React.CSSProperties}>
    {options.showHeader !== false && <ChatConversationHeader
      title={options.conversationTitle ?? ""} newChatLabel={t("nav.newChat")}
      onNewConversation={options.onNewConversation}
      hostOverviewAnchor={options.hostOverviewAnchor}
      mountOverviewAction={options.mountOverviewAction}/>}
    <div className="chat-transcript-region"
      data-page-phase={transcript.pageProgress.phase}
      data-page-request-id={transcript.pageProgress.requestId ?? undefined}
      data-page-direction={transcript.pageProgress.direction ?? undefined}
      data-page-origin={transcript.pageProgress.origin ?? undefined}
      data-page-boundary={transcript.pageProgress.boundary ?? undefined}>
    {renderPane(transcript.activePane, true, transcript.rows, toolRuns, statisticsSweeps)}
    {transcript.stagedPage && stagedRuns && renderPane(transcript.stagedPage.pane, false,
      transcript.stagedPage.rows, stagedRuns.groups, stagedRuns.sweeps)}
    <div className="chat-transcript-scrollbar" aria-hidden="true"/>
    {options.transcriptOverlay}
    </div>
    <div className="chat-composer-dock" ref={composerDock}>
    {options.activityUnconfirmed && <div role="status" className="chat-activity-unconfirmed">
      {locale === "en" ? "Session activity unconfirmed" : "Chưa xác nhận được trạng thái phiên"}
    </div>}
    <ChatComposer selectionCore={options.selectionCore} key={options.composerSelectionKey} composerItems={composerItems} inputBuffer={inputBuffer}
      queuedDrafts={options.queuedDrafts}
      recoveredSend={options.recoveredSend} imageUrl={options.imageUrl}
      canSend={options.canSend ?? true} canCancel={options.canCancel}
      onPause={options.onPause} onResume={options.onResume} loading={options.composerLoading}
      activeSession={options.activeSession}
      modelCatalogLoading={options.modelCatalogLoading}
      restoredModelSelection={options.restoredModelSelection}
      unavailableModelId={options.unavailableModelId}
      onModelSelectionChange={options.onModelSelectionChange}
      onComposerSelectionSnapshot={options.onComposerSelectionSnapshot}
      onAccessSelectionChange={options.onAccessSelectionChange}
      onPermissionSelectionChange={options.onPermissionSelectionChange}
      onHostLoopbackSelectionChange={options.onHostLoopbackSelectionChange}
      readOnlyFolders={options.readOnlyFolders} listDirectory={options.listDirectory}
      resolveFileIcon={options.resolveFileIcon}
      readonlyDirectoryChange={options.readonlyDirectoryChange}
      initialExplorerRoot={options.workspacePath ?? ""}
      onReadOnlyFoldersChange={options.onReadOnlyFoldersChange}
      pendingWorkspaceAccess={workspaceAccessApprovals}
      onWorkspaceAccessDecision={options.onWorkspaceAccessDecision}
      pendingExtensionDeploy={options.pendingExtensionDeploy}
      onExtensionDeployDecision={options.onExtensionDeployDecision}
      pendingTerminalUnsandboxed={options.pendingTerminalUnsandboxed}
      onTerminalUnsandboxedDecision={options.onTerminalUnsandboxedDecision}
      todoTasks={activeTodoTasks}
      placeholder={options.placeholder}
      addPanelItems={options.addPanelItems} onAddPanelSelect={options.onAddPanelSelect}
      connectedMcpServers={options.connectedMcpServers} onAddPanelOpen={options.onAddPanelOpen}
      uploadImage={options.uploadImage} onImageError={options.onImageError}
      onPageUp={transcript.pageUp} onPageDown={transcript.pageDown}/>
    </div>
    <ErrorBanner banner={banner} copyText={options.copyText} persistenceWarning={options.persistenceWarning}/>
    </div>
    </ActivityUnconfirmedContext.Provider>
    </ToolFileIconContext.Provider>
  </ToolWorkspaceContext.Provider>
}

export const createChatContainer = (options: ChatContainerOptions) => <ChatContainer {...options}/>
export const chatContainer = createChatContainer

// Single owned React ChatContainer implementation includes the former tool
// row lifecycle and dispatcher, without cross-owner Public imports.
/** The public tool presenter composes the one canonical clipboard hook,
 * locale and icon implementation. The shared ToolFrame never coordinates
 * unrelated shared leaves. CodePane retains its original presentation API. */
export function CodePane({ content, className = "", maxLines = 12 }: {
  content: string; className?: string; maxLines?: number
}) {
  const [copied, setCopied] = useCopyFeedback()
  const [copyFailed, setCopyFailed] = useState(false)
  const lineCount = content ? content.split("\n").length : 0
  const copy = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable")
      await navigator.clipboard.writeText(content)
      setCopied(true)
      setCopyFailed(false)
    } catch {
      setCopyFailed(true)
      setCopied(false)
    }
  }
  return <div className={`tool-code-panel ${className}`}>
    <div className="tool-code-panel__bar">
      <span className="tool-code-panel__label">{translate("tool.output")}</span>
      <span className="tool-code-panel__count">{lineCount} {translate(lineCount === 1
        ? "tool.output.line" : "tool.output.lines")}</span>
      <button type="button" className="tool-code-panel__copy" onClick={() => { void copy() }}
        aria-label={translate("tool.output.copy")} title={translate(copied ? "tool.output.copied"
          : copyFailed ? "tool.output.copyFailed" : "tool.output.copy")}>
        <Icon name={copied ? "check" : "copy"} size={13}/>
        <span>{translate(copied ? "tool.output.copied" : copyFailed
          ? "tool.output.unavailable" : "tool.output.copy")}</span>
      </button>
    </div>
    <pre className="tool-output" style={{ maxHeight: `${maxLines * 1.5 + 1}em` }}>{content || translate("tool.output.empty")}</pre>
  </div>
}
import { cancelTool } from "../tools/cancel/render_cancel.js"
import { retryTool } from "../tools/retry/render_retry.js"
import { read } from "../tools/read/render_read.js"
import { write } from "../tools/write/render_write.js"
import { edit } from "../tools/edit/render_edit.js"
import { shell } from "../tools/shell/render_shell.js"
import { parseAnsiOutput } from "../tools/shell/ansi.js"
import { glob } from "../tools/glob/render_glob.js"
import { grep } from "../tools/grep/render_grep.js"
import { web } from "../tools/web/render_web.js"
import { todoWriteTool } from "../tools/todo_write/render_todo_write.js"
import { summaryTool } from "../tools/summary/render_summary.js"
import { terminal } from "../tools/terminal/render_terminal.js"
import { terminalManager } from "../tools/terminal/render_manager.js"
import { viewImage } from "../tools/view_image/render_view_image.js"
import { computerUseTool } from "../tools/computer_use/render_computer_use.js"
import { mcp } from "../tools/mcp/render_mcp.js"
import { extensionTool } from "../tools/extension/render_extension.js"
import { sendMessageTool, listConversationsTool } from "../tools/send_message/render_send_message.js"
import { sessionPermissionsTool } from "../tools/session_permissions/render_session_permissions.js"
// The tool renderer Public owns this variant and its direct public entry.
export { sessionPermissionsTool }
import type {
  CancelRenderPayload, RetryRenderPayload, GlobResult, GrepResult, RenderToolName, RenderToolPayloadMap,
  SummaryPayload, TerminalRenderPayload,
} from "../tool_renderer.types.js"
export type { RenderToolName, RenderToolPayloadMap } from "../tool_renderer.types.js";

function isTerminalPayload(value: RenderToolPayloadMap[RenderToolName]): value is TerminalRenderPayload {
  return "action" in value && "arguments" in value && "result" in value && "success" in value
}
function isCancelPayload(value: RenderToolPayloadMap[RenderToolName]): value is CancelRenderPayload {
  return "status" in value && (value.status === "running" || value.status === "completed" || value.status === "failed")
}
function isRetryPayload(value: RenderToolPayloadMap[RenderToolName]): value is RetryRenderPayload {
  return "status" in value && ["running", "completed", "failed"].includes(String(value.status))
    && "attempt" in value && Number.isInteger(value.attempt) && value.attempt >= 0
    && "maximum" in value && Number.isInteger(value.maximum) && value.maximum >= value.attempt
    && "turnId" in value && typeof value.turnId === "string"
    && (!("waitUntilMs" in value) || value.waitUntilMs === undefined
      || typeof value.waitUntilMs === "number" && Number.isSafeInteger(value.waitUntilMs)
        && value.waitUntilMs > 0)
}
function isSummaryPayload(value: RenderToolPayloadMap[RenderToolName]): value is SummaryPayload {
  return "status" in value && (value.status === "finish" || value.status === "completed"
    || value.status === "running" || value.status === "runing" || value.status === "failed")
}
function isGlobResult(value: GlobResult | GrepResult | null): value is GlobResult | null {
  return value === null || "count" in value.metadata
}
function isGrepResult(value: GlobResult | GrepResult | null): value is GrepResult | null {
  return value === null || "matches" in value.metadata
}
function isViewImagePayload(value: RenderToolPayloadMap[RenderToolName]): value is RenderToolPayloadMap["view_image"] {
  return "requestedImages" in value && Array.isArray(value.requestedImages)
    && (!("images" in value) || Array.isArray(value.images))
}

/** Public tool API: direct tool components, no intermediate ToolPresentation/view-model. */
export function renderTool<K extends RenderToolName>(toolName: K, payload: RenderToolPayloadMap[K],
  terminalRequestBuffer?: TerminalRequestBuffer,
  status?: "running" | "completed",
  copyText?: (text: string) => Promise<void>): ReactElement {
  switch (toolName) {
    case "execute_reason":
      // Fallback for out-of-band consumers of renderTool(). The transcript
      // composition instead owns this reason as a header above its children.
      return <span className="execute-reason-fallback">{(payload as RenderToolPayloadMap["execute_reason"]).statusMessage
        ?? (payload as RenderToolPayloadMap["execute_reason"]).reason}</span>
    case "ListConversations":
      return listConversationsTool(payload as RenderToolPayloadMap["ListConversations"], status)
    case "SendMessage":
      return sendMessageTool(payload as RenderToolPayloadMap["SendMessage"], status)
    case "SessionPermissions":
      return sessionPermissionsTool(payload as RenderToolPayloadMap["SessionPermissions"], status, copyText)
    case "ExtensionDeploy":
      return extensionTool("ExtensionDeploy", payload as RenderToolPayloadMap["ExtensionDeploy"], status, copyText)
    case "ExtensionOpen":
      return extensionTool("ExtensionOpen", payload as RenderToolPayloadMap["ExtensionOpen"], status, copyText)
    case "ExtensionList":
      return extensionTool("ExtensionList", payload as RenderToolPayloadMap["ExtensionList"], status, copyText)
    case "RequestWorkspaceAccess": {
      // TypeScript cannot correlate a generic discriminant with its payload.
      const request = payload as RenderToolPayloadMap["RequestWorkspaceAccess"]
      const state = request.status === "failed" ? "failed" : status ??
        (request.status === "running" ? "running" : "completed")
      return <WorkspaceAccessInline payload={request} status={state}/>
    }
    case "mcp":
      return "mcpName" in payload && typeof payload.mcpName === "string"
        && "rawResult" in payload && (payload.rawResult === null || typeof payload.rawResult === "string")
        ? mcp(payload, status) : <span>Invalid MCP payload</span>
    case "ComputerMovePoint":
    case "ComputerLeftClickPoint":
    case "ComputerRightClickPoint":
    case "ComputerDoubleClickPoint":
    case "ComputerScrollPoint":
    case "ComputerTypeTextPoint":
    case "ComputerPressKeyPoint":
    case "ComputerDragPoint":
    case "ComputerMoveElement":
    case "ComputerLeftClickElement":
    case "ComputerRightClickElement":
    case "ComputerDoubleClickElement":
    case "ComputerScrollElement":
    case "ComputerTypeTextElement":
    case "ComputerPressKeyElement":
    case "ComputerDragElement":
    case "ComputerRegisterSession":
    case "ComputerCancelSession":
    case "ComputerScanWindows":
    case "ComputerGetWindow":
    case "ComputerListElements":
      return "success" in payload && typeof payload.success === "boolean"
        ? computerUseTool(toolName) : <span>Invalid Computer Use payload</span>
    case "ComputerScreenshotWindow":
      return "image" in payload && "window" in payload && "success" in payload
        ? computerUseTool(toolName, payload) : <span>Invalid Computer Screenshot payload</span>
    case "view_image": {
      return isViewImagePayload(payload) ? viewImage(payload, status) : <span>Invalid View Image payload</span>
    }
    case "cancel":
      return isCancelPayload(payload) ? cancelTool(payload) : <span>Invalid Cancel payload</span>
    case "retry":
      return isRetryPayload(payload) ? retryTool(payload) : <span>Invalid Retry payload</span>
    case "Terminal":
      return isTerminalPayload(payload)
        ? payload.action === "manager" ? terminalManager(payload, copyText) : terminal(payload, terminalRequestBuffer, copyText)
        : <span>Invalid Terminal payload</span>
    case "TerminalManager":
      return isTerminalPayload(payload) ? terminalManager(payload, copyText) : <span>Invalid Terminal Manager payload</span>
    case "TerminalRun":
    case "TerminalInput":
      return isTerminalPayload(payload) ? terminal(payload, terminalRequestBuffer, copyText) : <span>Invalid Terminal payload</span>
    // Historical TerminalWrite rows remain readable after removing its live tool.
    case "TerminalWrite":
    case "TerminalKill":
      return isTerminalPayload(payload) ? terminal(payload, terminalRequestBuffer, copyText) : <span>Invalid Terminal payload</span>
    case "shell":
    case "Shell":
      return "command" in payload && typeof payload.command === "string"
        ? shell(payload.command,
          "output" in payload && typeof payload.output === "string" ? payload.output : "",
          "seconds" in payload && typeof payload.seconds === "number" ? payload.seconds : undefined,
          "status" in payload && (payload.status === "running" || payload.status === "completed")
            ? payload.status : undefined, copyText, parseAnsiOutput)
        : <span>Invalid Shell payload</span>
    case "read": {
      const readPayload = payload as RenderToolPayloadMap["read"]
      if (Array.isArray(readPayload.reads) && readPayload.reads.length > 0) {
        return <div className="read-tool__batch">{readPayload.reads.map((entry, index) =>
          <div key={`${entry.filePath}:${index}`}>
            {read(entry.filePath, entry.offset, entry.limit,
              readPayload.results?.[index]?.filePath === entry.filePath
                ? readPayload.results[index]?.output : undefined)}
          </div>)}</div>
      }
      const path = readPayload.path
      const filePath = readPayload.filePath
      return read(path ?? filePath,
        readPayload.offset, readPayload.limit, readPayload.output)
    }
    case "write": {
      const batch = payload as RenderToolPayloadMap["write"]
      if (Array.isArray(batch.writes) && batch.writes.length > 0) {
        return <div className="write-tool__batch">{batch.writes.map((entry, index) => {
          const result = batch.results?.[index]
          const savedSuccess = batch.successfulWrites?.some(item =>
            item.index === index && item.result.ok === true && item.result.filePath === entry.filePath)
          const applied = result
            ? result.ok === true && result.filePath === entry.filePath
            : batch.success === false ? savedSuccess === true : true
          return <div key={`${entry.filePath}:${index}`}>
            {write(applied ? entry.content : undefined, entry.filePath, copyText)}
          </div>
        })}</div>
      }
      if (!("path" in payload) || typeof payload.path !== "string")
        return <span>Invalid Write payload</span>
      return write("success" in payload && payload.success === false ? undefined
        : "content" in payload ? payload.content : undefined, payload.path, copyText)
    }
    case "edit":
    case "edit_file": {
      const batch = payload as RenderToolPayloadMap["edit_file"]
      if ("edits" in batch && batch.edits.length > 0) {
        return <div className="edit-tool__batch">{batch.edits.map((entry, index) => {
          const fullResult = batch.results?.[index]
          const preservedSuccess = batch.successfulEdits?.some(item =>
            item.index === index && item.result.ok === true && item.result.path === entry.path)
          const applied = fullResult
            ? fullResult.ok === true && fullResult.path === entry.path
            : batch.success === false ? preservedSuccess === true : true
          return <div key={`${entry.path}:${index}`}>{edit(
            applied ? entry.oldContent : undefined, applied ? entry.newContent : undefined,
            entry.path, undefined, undefined, copyText)}</div>
        })}</div>
      }
      // Historic single-edit rows still render; the model-facing edit_file API only accepts edits[].
      if (!("path" in payload) || typeof payload.path !== "string")
        return <span>Invalid Edit payload</span>
      const single = payload as RenderToolPayloadMap["edit"]
      const applied = single.success !== false
      return edit(applied ? single.oldContent : undefined, applied ? single.newContent : undefined,
        single.path, single.startLine, single.context, copyText)
    }
    case "glob": {
      if (!("pattern" in payload && "path" in payload && "result" in payload && "success" in payload)
        || !isGlobResult(payload.result)) return <span>Invalid Glob payload</span>
      return glob(payload.pattern, payload.path, payload.result)
    }
    case "grep": {
      if (!("pattern" in payload && "path" in payload && "include" in payload
        && "success" in payload && "result" in payload) || !isGrepResult(payload.result))
        return <span>Invalid Grep payload</span>
      return grep(payload.pattern, payload.path, payload.result)
    }
    case "web":
    case "webfetch": {
      if (!("action" in payload && "target" in payload && "result" in payload && "success" in payload))
        return <span>Invalid Web payload</span>
      // Only fetch inside the combined web tool uses BookOpenGlobe;
      // the independent webfetch tool retains its existing globe icon.
      return web(payload.action, payload.target, payload.result, status, toolName === "web")
    }
    case "todo_write":
    case "todowrite": {
      if (!("todos" in payload && "success" in payload)) return <span>Invalid Todo payload</span>
      return todoWriteTool(payload.todos)
    }
    case "summary":
      return isSummaryPayload(payload) ? summaryTool(payload) : <span>Invalid Summary payload</span>
  }
  return <span>Unsupported tool payload</span>
}

export function ToolRow({ item }: { item: Extract<ChatRenderItem, { type: "tool" }> }) {
  return renderTool(item.name, item.payload)
}

type ToolItem = Extract<ChatRenderItem, { type: "tool" }>
type WorkspaceAccessRender = (payload: RenderToolPayloadMap["RequestWorkspaceAccess"],
  status: "running" | "completed" | "failed") => ReactElement

const animatedHeading = [
  ".tool-heading__primary", ".read-tool__heading", ".edit-tool__heading",
  ".write-tool__heading", ".shell-tool__heading", ".cancel-tool__text",
].join(", ")

function sweepGeometry(root: HTMLElement, animation: Animation): {
  target: HTMLElement; values: SweepGeometry
} | null {
  const kind = typeof CSSAnimation !== "undefined" && animation instanceof CSSAnimation
    ? animation.animationName : "tool-heading-sweep"
  const selector = kind === "compaction-title-scan" ? ".compaction-tool__title"
    : animatedHeading
  const target = root.querySelector<HTMLElement>(selector)
  const duration = animation.effect?.getComputedTiming().duration
  if (!target || typeof duration !== "number" || duration <= 0) return null
  const width = target.getBoundingClientRect().width
  if (!Number.isFinite(width) || width <= 0) return null
  const bandProperty = kind === "compaction-title-scan"
    ? "--compaction-scan-width" : "--tool-sweep-band"
  const declared = Number.parseFloat(getComputedStyle(target).getPropertyValue(bandProperty))
  const band = Number.isFinite(declared) && declared > 0 ? declared
    : kind === "compaction-title-scan" ? 168 : 140
  return {
    target,
    values: {
      width, band, durationMs: duration,
      visibleFraction: 1,
    },
  }
}

/** The clock is owned by the mounted row, never by the buffer or a global timer. */
export function RenderToolRow({ item, terminalRequestBuffer, copyText, renderWorkspaceAccess }: {
  item: ToolItem; terminalRequestBuffer?: TerminalRequestBuffer; copyText?: (text: string) => Promise<void>
  renderWorkspaceAccess: WorkspaceAccessRender
}) {
  // Every mounted tool row subscribes to the language preference. Historical
  // rows keep their raw call/results and change presentation immediately.
  useLocale()
  const unconfirmed = useContext(ActivityUnconfirmedContext)
  const summaryRunning = item.name === "summary"
    && (item.payload.status === "running" || item.payload.status === "runing")
  const running = item.lifecycle?.status === "running" || (item.lifecycle === undefined && summaryRunning)
  // A tool already completed at first paint gets only its row entrance.
  // Never manufacture a running gradient from a live/settled Session marker.
  const [sweepVisible, setSweepVisible] = useState(running)
  const sweepRoot = useRef<HTMLDivElement>(null)
  const wasRunning = useRef(running)
  const lineSweep = useRef<{ target: HTMLElement; animation: Animation; signature: string } | null>(null)
  const refreshLineSweep = useRef<() => void>(() => {})
  useLayoutEffect(() => {
    const root = sweepRoot.current
    const target = sweepVisible && !unconfirmed ? root?.querySelector<HTMLElement>(animatedHeading) : null
    if (!target || typeof target.animate !== "function"
      || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return undefined
    const clear = () => {
      lineSweep.current?.animation.cancel()
      lineSweep.current = null
      delete target.dataset.toolSweepLines
      target.style.removeProperty("--tool-sweep-line-height")
    }
    const update = () => {
      const lines = measureSweepTextLines(target)
      if (lines.length < 2) { if (lineSweep.current) clear(); return }
      const band = Number.parseFloat(getComputedStyle(target).getPropertyValue("--tool-sweep-band")) || 140
      const height = Math.max(...lines.map(line => line.height))
      const signature = JSON.stringify({ lines, band, height })
      if (lineSweep.current?.target === target && lineSweep.current.signature === signature) return
      const previous = lineSweep.current?.animation
      const oldTime = typeof previous?.currentTime === "number" ? previous.currentTime : 0
      const oldDuration = previous?.effect?.getComputedTiming().duration
      const phase = typeof oldDuration === "number" && oldDuration > 0
        ? oldTime / oldDuration % 1 : 0
      target.dataset.toolSweepLines = "true"
      target.style.setProperty("--tool-sweep-line-height", `${height}px`)
      const animation = target.animate(sweepLineKeyframes(lines, band), {
        duration: RUNNING_SWEEP_MS, iterations: Infinity, easing: "linear",
      })
      animation.currentTime = phase * RUNNING_SWEEP_MS
      animation.updatePlaybackRate(previous?.playbackRate ?? 1)
      previous?.cancel()
      lineSweep.current = { target, animation, signature }
    }
    refreshLineSweep.current = update
    update()
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null
    observer?.observe(target)
    return () => {
      observer?.disconnect()
      refreshLineSweep.current = () => {}
      clear()
    }
  }, [sweepVisible, item.name, unconfirmed])
  // Text can change with identical box dimensions (e.g. elapsed seconds), so
  // also re-read Range geometry after React paints an updated tool heading.
  useLayoutEffect(() => refreshLineSweep.current?.())
  useLayoutEffect(() => {
    if (unconfirmed) { wasRunning.current = false; setSweepVisible(false); return undefined }
    const root = sweepRoot.current
    const cssAnimation = root?.getAnimations?.({ subtree: true }).find((entry): entry is CSSAnimation =>
      typeof CSSAnimation !== "undefined" && entry instanceof CSSAnimation && [
        "tool-heading-sweep", "compaction-title-scan",
      ].includes(entry.animationName))
    const animation = lineSweep.current?.animation ?? cssAnimation
    const geometry = root && animation ? sweepGeometry(root, animation) : null
    if (running) {
      wasRunning.current = true
      if (!sweepVisible) setSweepVisible(true)
      // A width-aware full pass always takes RUNNING_SWEEP_MS, even though
      // Compaction and regular headings may have different CSS durations.
      // Changing playbackRate keeps the same animation and current phase.
      if (animation && geometry) animation.updatePlaybackRate(runningSweepPlaybackRate(geometry.values))
      return undefined
    }
    if (!wasRunning.current) return undefined
    wasRunning.current = false
    if (!animation || typeof animation.currentTime !== "number") {
      setSweepVisible(false)
      return undefined
    }
    if (!geometry) {
      setSweepVisible(false)
      return undefined
    }
    // Continue the current sweep at a relative speed that covers the *whole*
    // measured heading in FINISH_SWEEP_MS. Only the unfinished fraction runs.
    const speed = finishSweepPlaybackRate(geometry.values)
    const remainingMs = remainingSweepMs(animation.currentTime,
      geometry.values.durationMs, geometry.values.visibleFraction, speed)
    const endSweep = () => setSweepVisible(false)
    const onIteration = (event: AnimationEvent) => {
      if (typeof CSSAnimation !== "undefined" && animation instanceof CSSAnimation
        && event.animationName === animation.animationName) endSweep()
    }
    root?.addEventListener("animationiteration", onIteration)
    animation.updatePlaybackRate(speed)
    const fallback = setTimeout(endSweep, remainingMs + 40)
    return () => {
      clearTimeout(fallback)
      root?.removeEventListener("animationiteration", onIteration)
    }
  }, [running, sweepVisible, unconfirmed])
  const hasClock = item.name === "summary" || item.name === "shell" || item.name === "Shell"
    || item.name === "TerminalRun" || item.name === "TerminalWrite"
    || (item.name === "Terminal" && (item.payload.action === "run" || item.payload.action === "write"))
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!running || !hasClock || unconfirmed) return undefined
    setNow(Date.now())
    const ticker = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(ticker)
  }, [running, hasClock, unconfirmed])

  const start = item.lifecycle?.startedAtMs ?? (summaryRunning && item.name === "summary"
    && "startedAtMs" in item.payload ? item.payload.startedAtMs : undefined)
  // A split TerminalRun row uses its own native clock. For an old single-
  // command result, the display owner marks the parent clock as approximate.
  // Multi-command batches never inherit the parent's total duration.
  const commandClock = item.name !== "TerminalRun" || item.payload.commandView !== true
    || item.payload.approximateDuration === true
      && (running || item.lifecycle?.finishedAtMs !== undefined)
    || (typeof item.payload.result?.startedAtMs === "number"
      && (running || typeof item.payload.result?.finishedAtMs === "number"))
  const elapsed = start !== undefined && hasClock && commandClock
    ? Math.max(0, Math.floor(((running ? now : item.lifecycle?.finishedAtMs ?? now) - start) / 1000))
    : undefined
  let content
  if (item.name === "RequestWorkspaceAccess") {
    const status = item.lifecycle?.status === "failed" || item.payload.status === "failed" ? "failed"
      : item.lifecycle?.status === "running" || item.payload.status === "running"
        && item.lifecycle?.status !== "completed" ? "running" : "completed"
    content = renderWorkspaceAccess(item.payload, status)
  } else if (item.name === "SendMessage" || item.name === "ListConversations") {
    content = renderTool(item.name, item.payload, undefined, running ? "running" : "completed", copyText)
  } else if (item.name === "SessionPermissions" || item.name === "ExtensionDeploy"
    || item.name === "ExtensionOpen" || item.name === "ExtensionList") {
    content = renderTool(item.name, item.payload, undefined, running ? "running" : "completed", copyText)
  } else if (item.name === "summary" && elapsed !== undefined) {
    const status = item.lifecycle?.status === "failed" ? "failed" : running ? "running" : "completed"
    content = renderTool("summary", { status, seconds: elapsed }, undefined, undefined, copyText)
  } else if ((item.name === "shell" || item.name === "Shell") && elapsed !== undefined) {
    content = renderTool(item.name, { ...item.payload, seconds: elapsed,
      status: item.lifecycle?.status === "running" ? "running" : "completed" }, undefined, undefined, copyText)
  } else if (item.name === "TerminalRun" || item.name === "TerminalWrite" || item.name === "Terminal") {
    // Pending TerminalRun commands can have a native terminal ID before any
    // per-command start timestamp is available. The clock is optional, but
    // routing the active tool/Send correlation for feedback is NOT. Never
    // fall through to the generic renderer merely because elapsed is absent.
    content = renderTool(item.name, { ...item.payload,
      ...(elapsed === undefined ? {} : { seconds: elapsed }),
      ...(running ? { status: "running" } : {}),
      ...(item.name === "TerminalRun" && item.callId
        && (item.payload.earlyFinishPendingResult === true
          || item.payload.earlyFinishPendingResult === undefined && item.payload.result === null) ? {
        finishEarly: { toolCallId: item.callId,
          ...(item.sendId || item.activeSessionId ? { sendId: item.sendId ?? item.activeSessionId } : {}) },
      } : {}),
    }, terminalRequestBuffer, undefined, copyText)
  } else if (item.name === "web" || item.name === "webfetch" || item.name === "view_image" || item.name === "mcp") {
    content = renderTool(item.name, item.payload, undefined, running ? "running" : "completed", copyText)
  } else {
    content = renderTool(item.name, item.payload, terminalRequestBuffer, undefined, copyText)
  }
  return <div className="tool-sweep" data-tool-sweep={sweepVisible && !unconfirmed ? "active" : undefined} ref={sweepRoot}
    onMouseOver={event => {
      if (!(event.target instanceof Element)) return
      const header = event.target.closest<HTMLElement>(".tool-header, .workspace-access-inline__header")
      if (!header || !event.currentTarget.contains(header)) return
      // Preserve original full paths/commands; refresh generated titles after streaming updates.
      for (const node of [header, ...header.querySelectorAll<HTMLElement>(
        ".tool-heading, .tool-heading__primary, .tool-subject, .tool-detail, .tool-title")]) {
        if (!node.hasAttribute("title") || node.dataset.toolGeneratedTitle === "true") {
          node.title = node.textContent?.trim() ?? ""
          node.dataset.toolGeneratedTitle = "true"
        }
      }
    }}>
    {content}
  </div>
}
