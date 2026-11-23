import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { ChatContainer } from "./support/composed_chat_container.js"
import { selectionCore, createChatRenderBuffer } from "../../../package/chat-workspace/src/ui/presentation.public.js"

const send = "send-now"
const first = Date.now() - 4200
const user = {
  id: send, inputId: send, type: "user" as const,
  content: "Chạy kiểm thử", timestampMs: first, activeSessionId: send,
}
const reply = {
  id: "reply-now", sendId: send, type: "reply" as const,
  content: "Đang chạy kiểm thử.",
}
const render = (rows: Parameters<typeof createChatRenderBuffer>[0], active = true,
  actions = false) =>
  renderToStaticMarkup(<ChatContainer selectionCore={selectionCore}
    renderBuffer={createChatRenderBuffer(rows)}
    inputBuffer={{ push() {} }} composerItems={[]}
    {...(actions ? {
      onCopySession: async (_sendId: string) => {},
      onRateSession: async (_sendId: string, _rating: "like" | "dislike" | null) => {},
    } : {})}
    activeSession={active ? { sendId: send, startedAtMs: first + 3500, prompt: "Task" } : null}/>)

test("production ChatContainer shows the approximate clock directly after user Send, before any AI row", () => {
  const html = render([user])
  expect(html).toContain('data-duration-mode="approximate"')
  expect(html).toContain("Đang làm việc trong khoảng")
  expect(html).not.toContain("chat-work-duration__line")
  expect(html).toContain("chat-work-duration__icon")
  expect(html).toContain('data-row-id="send-now"')
  expect(html.indexOf('data-row-id="send-now"')).toBeLessThan(
    html.indexOf('data-duration-mode="approximate"'))
})

test("running duration follows each new reply fragment even when native sendId is absent", () => {
  const firstReply = { id: "first-fragment", type: "reply" as const,
    sendId: send, content: "Đang xử lý." }
  const secondReply = { id: "second-fragment", type: "reply" as const,
    content: "Tôi tiếp tục xử lý." }
  const initial = render([user, firstReply])
  expect(initial.indexOf('data-row-id="first-fragment"')).toBeLessThan(
    initial.indexOf('data-duration-mode="approximate"'))
  const updated = render([user, firstReply, secondReply])
  expect(updated.indexOf('data-row-id="second-fragment"')).toBeLessThan(
    updated.indexOf('data-duration-mode="approximate"'))
  expect((updated.match(/data-duration-mode="approximate"/g) ?? []).length).toBe(1)
  const lastTool = { id: "last-tool", type: "tool" as const, name: "summary" as const,
    payload: { status: "running" as const, seconds: 2 } }
  const withTool = render([user, firstReply, secondReply, lastTool])
  expect(withTool.indexOf('data-row-id="last-tool"')).toBeLessThan(
    withTool.indexOf('data-duration-mode="approximate"'))
})

test("native EOF duration replaces the live clock after trailing uncorrelated text", () => {
  const exact = {
    id: 'session-duration:["owner","send-now"]',
    type: "session_duration" as const, sendId: send,
    firstAiRowAtMs: first + 2000, sessionEndedAtMs: first + 64000,
  }
  const tail = { id: "late-text", type: "reply" as const, content: "Trả lời cuối." }
  const anotherUser = { id: "new-send", inputId: "new-send", type: "user" as const,
    content: "Câu hỏi tiếp theo", timestampMs: first + 65000 }
  const html = render([user, reply, exact, tail, anotherUser], false)
  expect((html.match(/class="chat-work-duration"/g) ?? []).length).toBe(1)
  expect(html).not.toContain('data-duration-mode="approximate"')
  expect(html).toContain('data-duration-mode="finalizing"')
  expect(html.indexOf('data-row-id="late-text"')).toBeLessThan(
    html.indexOf('data-duration-mode="finalizing"'))
  expect(html.indexOf('data-duration-mode="finalizing"')).toBeLessThan(
    html.indexOf('data-row-id="new-send"'))
})

test("native EOF alone holds the duration row in finalizing without exposing feedback or copy", () => {
  const exact = {
    id: 'session-duration:["owner","send-now"]',
    type: "session_duration" as const, sendId: send,
    firstAiRowAtMs: first + 2000, sessionEndedAtMs: first + 64000,
  }
  const html = render([user, reply, exact], false, true)
  expect(html).toContain("Đang chốt phiên · 1p 4s")
  expect(html).not.toContain("Đang làm việc trong khoảng")
  expect(html).toContain('data-duration-mode="finalizing"')
  expect(html).not.toContain('data-duration-mode="approximate"')
  expect(html).not.toContain('aria-label="Sao chép phiên"')
  expect(html).not.toContain('aria-label="Thích phiên này"')
  expect(html).not.toContain('aria-label="Không thích phiên này"')
  expect((html.match(/chat-work-duration__line/g) ?? []).length).toBe(0)
  expect(html.indexOf('data-row-id="reply-now"')).toBeLessThan(
    html.indexOf('data-duration-mode="finalizing"'))
})

test("DB durable seal changes status to provided alarm icon, elapsed time, copy and mutually-exclusive feedback", () => {
  const exact = {
    id: 'session-duration:["owner","send-now"]',
    type: "session_duration" as const, sendId: send,
    firstAiRowAtMs: first + 2000, sessionEndedAtMs: first + 64000,
    finalized: true, rating: "like" as const,
  }
  const html = render([user, reply, exact], false, true)
  expect((html.match(/class="chat-work-duration"/g) ?? []).length).toBe(1)
  expect(html).not.toContain('data-duration-mode="approximate"')
  expect(html).toContain('data-duration-mode="finalized"')
  expect(html).not.toContain("Đã làm việc trong")
  expect(html).not.toContain("Đang chốt phiên")
  expect(html).toContain("1p 4s")
  // All six source SVGs are bundled as verified data URIs so the standalone
  // WebContentsView never depends on a missing ../assets/alarm.svg URL.
  expect(html).toContain('class="chat-work-duration__icon" src="data:image/svg+xml;base64,')
  expect(html).toContain('aria-label="Sao chép phiên"')
  expect(html).toContain('aria-label="Thích phiên này"')
  expect(html).toContain('aria-label="Không thích phiên này"')
  expect(html).toContain('aria-pressed="true"')
  expect(html).toContain('aria-pressed="false"')
  const likeSource = html.match(/aria-label="Thích phiên này"[^>]*><img src="(data:image\/svg\+xml;base64,[^"]+)"/)?.[1]
  const dislikeSource = html.match(/aria-label="Không thích phiên này"[^>]*><img src="(data:image\/svg\+xml;base64,[^"]+)"/)?.[1]
  expect(likeSource).toBeDefined()
  expect(dislikeSource).toBeDefined()
  expect(Buffer.from(likeSource!.split(",")[1]!, "base64").toString()).toContain('fill="currentColor"')
  expect(Buffer.from(dislikeSource!.split(",")[1]!, "base64").toString()).toContain('stroke="currentColor"')
})

test("finished Session without a committed seal never displays action controls while a new session may start", () => {
  const unsealed = {
    id: 'session-duration:["owner","send-now"]',
    type: "session_duration" as const, sendId: send,
    firstAiRowAtMs: first + 2000, sessionEndedAtMs: first + 64000,
    finalized: false,
  }
  const html = render([user, reply, unsealed], true, true)
  expect((html.match(/class="chat-work-duration"/g) ?? []).length).toBe(1)
  expect(html).toContain('data-duration-mode="finalizing"')
  expect(html).not.toContain("chat-work-duration__actions")
})

test("one AI row at native EOF cannot collapse the completed Send duration to 0s", () => {
  // The only AI row arrives at the same time as session_finished. Its
  // firstAiRowAtMs is not the start of the user's request.
  const finalAi = {
    id: "reply-final", type: "reply" as const, sendId: send,
    content: "Đã hoàn thành.",
  }
  const exact = {
    id: 'session-duration:["owner","send-now"]',
    type: "session_duration" as const, sendId: send,
    firstAiRowAtMs: first + 64000, sessionEndedAtMs: first + 64000,
    finalized: true,
  }
  const html = render([user, finalAi, exact], false, true)
  expect(html).toContain('data-duration-mode="finalized"')
  expect(html).toContain("1p 4s")
  expect(html).not.toContain(">0s</span>")
  expect(html).toContain('aria-label="Sao chép phiên"')
})

test("DB-persisted Send start survives older history pages lacking the original user row", () => {
  const row = {
    id: 'session-duration:["owner","send-now"]',
    type: "session_duration" as const, sendId: send,
    firstAiRowAtMs: first + 64000,
    sessionEndedAtMs: first + 64000,
    sendStartedAtMs: first,
    finalized: true,
  }
  const html = render([reply, row], false, true)
  expect(html).toContain("1p 4s")
  expect(html).not.toContain(">0s</span>")
  expect(html).toContain('data-duration-mode="finalized"')
})
