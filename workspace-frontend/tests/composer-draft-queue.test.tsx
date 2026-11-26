import { beforeAll, afterAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { Children, type ReactElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { ComposerDraftQueue, ComposerDraftActions } from "../../package/chat-ui-react/src/presentation/chat_container/composer_draft_queue.js"
import { isRequest, type QueuedUserMessage } from "../../package/desktop_protocol/src/protocol.public.js"
import { getLocale, setLocale } from "../../package/chat-ui-react/src/i18n/locale.public.js"

const previousLocale = getLocale()
beforeAll(() => setLocale("vi"))
afterAll(() => setLocale(previousLocale))

const first: QueuedUserMessage = { type: "intervention", id: "draft-one", conversationId: "chat-a",
  text: "Bổ sung yêu cầu giữa phiên", status: "queued" }
const second: QueuedUserMessage = { ...first, id: "draft-two", text: "Đang chuyển vào Session", status: "submitting" }

test("running Session drafts stay inside Composer until backend publishes transcript rows", () => {
  const html = renderToStaticMarkup(<ComposerDraftQueue drafts={[first, second]}
    onRemove={() => {}} onConfirm={() => {}}/>)
  expect(html).toContain('aria-label="Tin nhắn chờ"')
  expect(html).toContain("Bổ sung yêu cầu giữa phiên")
  expect(html).toContain("Đang chuyển vào Session")
  expect(html).not.toContain('class="composer-draft-queue__status"')
  expect(html).toContain('class="composer-draft-queue__send-spinner"')
  expect(html).not.toContain("Trong hàng đợi")
  expect(html).toContain('data-status="submitting"')
  expect(html).not.toContain("user-bubble")
  expect(html.match(/aria-label="Xác nhận gửi tin nhắn vào phiên"/g)).toHaveLength(1)
  expect(html).toContain('aria-label="Đang gửi vào phiên"')
  // Once submitting, destructive, edit and duplicate-confirm actions are disabled.
  expect(html.match(/disabled=""/g)).toHaveLength(3)
  expect(html).toContain('class="composer-reveal-text composer-draft-queue__text"')
})

test("each queued row keeps one-line preview and exposes a pencil to edit the prompt", () => {
  const multiline = { ...first, id: "draft-multiline",
    text: "Dòng đầu tiên\nDòng nội dung thứ hai chưa hiển thị trong bản xem trước" }
  const html = renderToStaticMarkup(<ComposerDraftQueue drafts={[first, multiline]}
    onRemove={() => {}} onConfirm={() => {}}/>)
  expect(html).toContain('class="composer-reveal-text composer-draft-queue__text"')
  expect(html).toContain("Dòng đầu tiên")
  expect(html.match(/aria-label="Sửa tin nhắn chờ"/g)).toHaveLength(2)
  expect(html.match(/class="composer-draft-queue__detail-action"/g)).toHaveLength(2)
  expect(html.match(/class="composer-draft-queue__send"/g)).toHaveLength(2)
  expect(html.match(/class="composer-draft-queue__remove"/g)).toHaveLength(2)
  expect(html).toContain("Sửa tin nhắn chờ")
  const css = readFileSync(new URL("../../package/chat-ui-react/src/presentation/chat_container/composer.css", import.meta.url), "utf8")
  expect(css).toMatch(/\.composer-draft-queue__item\s*\{[^}]*background: transparent;/)
  expect(css).toMatch(/\.composer-draft-queue__text\s*\{[^}]*white-space: nowrap;/)
  expect(css).toMatch(/\.composer-draft-queue__text\s*\{[^}]*font: 14px\/1\.4/)
  expect(css).toMatch(/\.composer-draft-queue__detail\s*\{[^}]*font: 14px\/1\.4/)
  expect(css).toMatch(/\.composer-draft-queue__images\s*\{[^}]*font: 14px\/1\.2/)
  expect(css).toMatch(/\.composer-draft-detail__body\s*\{[^}]*overflow-y: auto;/)
})

test("a native-proven draft stays visible as a short, inert success receipt", () => {
  const html = renderToStaticMarkup(<ComposerDraftQueue drafts={[]} confirmed={[{
    id: "draft-one", conversationId: "chat-a", text: "Bổ sung yêu cầu giữa phiên",
  }]} onRemove={() => { throw Error("Cannot remove an already confirmed input") }}
  onConfirm={() => { throw Error("Cannot resubmit a confirmed input") }}/>)
  expect(html).toContain('data-status="confirmed"')
  expect(html).toContain("Đã gửi vào phiên")
  expect(html).toContain("Bổ sung yêu cầu giữa phiên")
  expect(html).not.toContain('aria-label="Xác nhận gửi tin nhắn vào phiên"')
  expect(html).not.toContain('aria-label="Xóa tin nhắn khỏi hàng đợi"')
})

test("draft operations are addressable by conversation and the exact queue ID", () => {
  const intervention = { id: first.id, conversationId: first.conversationId, text: first.text }
  expect(isRequest({ method: "queue_draft", input: intervention })).toBe(true)
  expect(isRequest({ method: "draft_queue_list", conversationId: "chat-a" })).toBe(true)
  expect(isRequest({ method: "remove_draft", conversationId: "chat-a", draftId: "draft-one" })).toBe(true)
  expect(isRequest({ method: "confirm_draft", conversationId: "chat-a", draftId: "draft-one" })).toBe(true)
  expect(isRequest({ method: "confirm_draft", conversationId: "chat-a", draftId: "" })).toBe(false)
  expect(isRequest({ method: "edit_draft", conversationId: "chat-a", draftId: "draft-one",
    text: "Prompt đã sửa" })).toBe(true)
  expect(isRequest({ method: "edit_draft", conversationId: "chat-a", draftId: "draft-one",
    text: " " })).toBe(false)
  expect(isRequest({ method: "queue_draft", input: { ...intervention, text: "", images: [] } })).toBe(false)
  expect(isRequest({ method: "queue_draft", input: { ...intervention, items: { model_id: "model/a" } } })).toBe(false)
  expect(isRequest({ method: "queue_draft", input: { ...intervention, type: "send" } })).toBe(false)
})

test("send arrow and trash icons keep the same exact backend draft IDs", () => {
  const calls: string[] = []
  const controls = ComposerDraftActions({ draft: first, disabled: false,
    onRemove: id => { calls.push(`remove:${id}`) },
    onConfirm: id => { calls.push(`confirm:${id}`) },
  })
  const buttons = Children.toArray(controls.props.children) as ReactElement<{
    onClick: () => void; disabled: boolean
  }>[]
  expect(buttons).toHaveLength(2)
  expect(buttons.every(button => !button.props.disabled)).toBe(true)
  buttons[0]!.props.onClick()
  buttons[1]!.props.onClick()
  expect(calls).toEqual(["remove:draft-one", "confirm:draft-one"])

  const submitting = ComposerDraftActions({ draft: second, disabled: true,
    onRemove: () => { throw Error("Submitted draft is not removable") },
    onConfirm: () => { throw Error("Submitted draft must not be confirmed again") },
  })
  const disabledButtons = Children.toArray(submitting.props.children) as ReactElement<{
    disabled: boolean
  }>[]
  expect(disabledButtons.every(button => button.props.disabled)).toBe(true)
})
