import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { Children, type ReactElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { ComposerDraftQueue, ComposerDraftActions } from "../src/presentation/chat_container/composer_draft_queue.js"
import { isRequest, type QueuedUserMessage } from "../../desktop_protocol/src/protocol.public.js"

const first: QueuedUserMessage = { type: "send", id: "draft-one", conversationId: "chat-a",
  text: "Bổ sung yêu cầu giữa phiên", items: { model_id: "model/a", access: "net" }, status: "queued" }
const second: QueuedUserMessage = { ...first, id: "draft-two", text: "Đang chuyển vào Session", status: "submitting" }

test("running Session drafts stay inside Composer until backend publishes transcript rows", () => {
  const html = renderToStaticMarkup(<ComposerDraftQueue drafts={[first, second]}
    onRemove={() => {}} onConfirm={() => {}}/>)
  expect(html).toContain("Hàng đợi tin nhắn")
  expect(html).toContain("Bổ sung yêu cầu giữa phiên")
  expect(html).toContain("Đang chuyển vào Session")
  expect(html).toContain("Đang gửi vào phiên")
  expect(html).not.toContain("Trong hàng đợi")
  expect(html).toContain('data-status="submitting"')
  expect(html).not.toContain("user-bubble")
  expect(html.match(/aria-label="Xác nhận gửi tin nhắn vào phiên"/g)).toHaveLength(2)
  // Once submitted, both destructive and duplicate-confirm actions are disabled.
  expect(html.match(/disabled=""/g)).toHaveLength(2)
  expect(html).toContain('class="composer-reveal-text composer-draft-queue__text"')
})

test("short waiting text remains one line, while newline content exposes a detail button", () => {
  const multiline = { ...first, id: "draft-multiline",
    text: "Dòng đầu tiên\nDòng nội dung thứ hai chưa hiển thị trong bản xem trước" }
  const html = renderToStaticMarkup(<ComposerDraftQueue drafts={[first, multiline]}
    onRemove={() => {}} onConfirm={() => {}}/>)
  expect(html).toContain('class="composer-reveal-text composer-draft-queue__text"')
  expect(html).toContain("Dòng đầu tiên")
  expect(html.match(/aria-label="Xem chi tiết tin nhắn chờ"/g)).toHaveLength(1)
  expect(html).toContain("Xem chi tiết")
  const css = readFileSync(new URL("../src/presentation/chat_container/composer.css", import.meta.url), "utf8")
  expect(css).toMatch(/\.composer-draft-queue__item\s*\{[^}]*background: transparent;/)
  expect(css).toMatch(/\.composer-draft-queue__text\s*\{[^}]*white-space: nowrap;/)
  expect(css).toMatch(/\.composer-draft-queue__text\s*\{[^}]*font: 14px\/1\.4/)
  expect(css).toMatch(/\.composer-draft-queue__detail\s*\{[^}]*font: 14px\/1\.4/)
  expect(css).toMatch(/\.composer-draft-queue__images\s*\{[^}]*font: 14px\/1\.2/)
  expect(css).toMatch(/\.composer-draft-detail__body\s*\{[^}]*overflow-y: auto;/)
})

test("draft operations are addressable by conversation and the exact queue ID", () => {
  expect(isRequest({ method: "queue_draft", input: first })).toBe(true)
  expect(isRequest({ method: "draft_queue_list", conversationId: "chat-a" })).toBe(true)
  expect(isRequest({ method: "remove_draft", conversationId: "chat-a", draftId: "draft-one" })).toBe(true)
  expect(isRequest({ method: "confirm_draft", conversationId: "chat-a", draftId: "draft-one" })).toBe(true)
  expect(isRequest({ method: "confirm_draft", conversationId: "chat-a", draftId: "" })).toBe(false)
  expect(isRequest({ method: "queue_draft", input: { ...first, text: "", images: [] } })).toBe(false)
})

test("the x and tick controls dispatch the exact backend draft ID", () => {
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
