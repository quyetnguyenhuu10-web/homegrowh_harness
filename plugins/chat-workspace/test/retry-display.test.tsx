import { afterAll, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { renderTool } from "../../../package/chat-ui-react/src/presentation/chat_container/container.public.js"
import { getLocale, setLocale } from "../../../package/chat-ui-react/src/i18n/locale.shared_leaf.js"

const initialLocale = getLocale()
afterAll(() => setLocale(initialLocale))

test("localized backoff displays only completed native retries and a real deadline", () => {
  const before = Date.now
  Date.now = () => 100_000
  try {
    setLocale("vi")
    const waiting = renderToStaticMarkup(renderTool("retry", {
      status: "running", attempt: 4, maximum: 5, turnId: "14", waitUntilMs: 125_000,
    }))
    expect(waiting).toContain("Đã thử kết nối lại 4/5")
    expect(waiting).toContain("· ")
    expect(waiting).toContain("Thử kết nối lại sau 25 giây")
    expect(waiting).toContain('class="retry-wifi-fade"')
    expect(waiting).not.toContain('M2 2l20 20')
    Date.now = () => 125_000
    const expired = renderToStaticMarkup(renderTool("retry", {
      status: "running", attempt: 4, maximum: 5, turnId: "14", waitUntilMs: 125_000,
    }))
    expect(expired).toContain("Đang kết nối lại")
    expect(expired).not.toContain("4/5")
    expect(expired).not.toContain("giây")
    const started = renderToStaticMarkup(renderTool("retry", {
      status: "running", attempt: 5, maximum: 5, turnId: "15",
    }))
    expect(started).toContain("Đang kết nối lại")
    expect(started).not.toContain("5/5")
    expect(started).not.toContain("giây")
    expect(started).toContain('class="retry-wifi-fade"')
    expect(started).not.toContain('M2 2l20 20')
    Date.now = () => 100_000
    const finished = renderToStaticMarkup(renderTool("retry", {
      status: "completed", attempt: 5, maximum: 5, turnId: "15",
    }))
    expect(finished).toContain("Đã kết nối lại")
    expect(finished).not.toContain("5/5")
    expect(finished).toContain('d="M2 8.8a15 15 0 0 1 20 0"')
    expect(finished).not.toContain('M2 2l20 20')
    const failed = renderToStaticMarkup(renderTool("retry", {
      status: "failed", attempt: 5, maximum: 5, turnId: "15",
    }))
    expect(failed).toContain('M2 2l20 20')
    setLocale("en")
    const english = renderToStaticMarkup(renderTool("retry", {
      status: "running", attempt: 0, maximum: 5, turnId: "10", waitUntilMs: 105_000,
    }))
    expect(english).toContain("Reconnect attempts made 0/5")
    expect(english).toContain("Retrying connection in 5 seconds")
    Date.now = () => 105_000
    const englishConnecting = renderToStaticMarkup(renderTool("retry", {
      status: "running", attempt: 0, maximum: 5, turnId: "10", waitUntilMs: 105_000,
    }))
    expect(englishConnecting).toContain("Reconnecting")
    expect(englishConnecting).not.toContain("0/5")
    expect(englishConnecting).not.toContain("seconds")
    const englishDone = renderToStaticMarkup(renderTool("retry", {
      status: "completed", attempt: 2, maximum: 5, turnId: "12",
    }))
    expect(englishDone).toContain("Reconnected")
    expect(englishDone).not.toContain("2/5")
  } finally { Date.now = before }
})
