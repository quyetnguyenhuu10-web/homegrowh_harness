import { afterEach, expect, spyOn, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { GitHubErrorBanner } from "../src/panel/error_banner.js"
import { clearPanelError, panelError, panelErrorStore, panelErrors, reportPanelError, watchPanelError } from "../src/panel/panel_view.public.js"

const failure = (message: string) => ({ source: "github", operation: "changes", type: "system_error",
  message, data: [{ exitCode: 128, stderr: "original git diagnostic" }], causes: [] })
afterEach(() => clearPanelError())

test("Public panel normalizes unknown errors once and forwards a valid HHError by identity", () => {
  const raw = new Error("Git endpoint was unavailable")
  const normalized = reportPanelError(raw, "load_changes_ui")
  expect(normalized).toMatchObject({
    source: "github_ui", operation: "load_changes_ui", type: "exception",
    message: "Git endpoint was unavailable", causes: [],
  })
  expect(panelErrors()[0]?.error).toBe(normalized)
  expect(reportPanelError(normalized, "poll_again")).toBe(normalized)
  expect(panelErrors()).toHaveLength(1)
})

test("GitHub stacks five oldest-first errors, preserves causes and dismisses by identity", () => {
  const original = { ...failure("Context"), causes: [failure("Root cause")] }
  expect(reportPanelError(original, "changes")).toBe(original)
  expect(panelErrors()[0]?.error).toBe(original)
  for (let index = 0; index < 6; index++) reportPanelError(failure(`Failure ${index}`), "changes")
  expect(panelErrors().map(notice => notice.error.message)).toEqual([
    "Failure 1", "Failure 2", "Failure 3", "Failure 4", "Failure 5",
  ])
  const middle = panelErrors()[2]!
  clearPanelError(middle.id)
  expect(panelErrors().map(notice => notice.id)).not.toContain(middle.id)
  expect(panelErrors()).toHaveLength(4)
  expect(panelError()?.message).toBe("Failure 5")
})

test("repeat polling does not duplicate a visible error or restart its ten-second timer", () => {
  const timer = spyOn(globalThis, "setTimeout")
  const cancel = spyOn(globalThis, "clearTimeout")
  let updates = 0
  const stop = watchPanelError(() => { updates++ })
  try {
    const first = failure("First")
    reportPanelError(first, "changes")
    const id = panelErrors()[0]!.id
    const expire = timer.mock.calls[0]?.[0]
    expect(timer.mock.calls[0]?.[1]).toBe(10_000)
    reportPanelError(structuredClone(first), "changes")
    expect(timer).toHaveBeenCalledTimes(1)
    expect(updates).toBe(1)
    reportPanelError(failure("Second"), "changes")
    if (typeof expire !== "function") throw Error("Missing notice expiration")
    expire()
    expect(panelErrors().map(notice => notice.id)).not.toContain(id)
    expect(panelError()?.message).toBe("Second")
    clearPanelError()
    expect(panelError()).toBeNull()
    expect(cancel).toHaveBeenCalledTimes(2)
    expire() // An already-queued callback cannot dismiss a later notice.
    expect(updates).toBe(4)
  } finally { stop(); clearPanelError(); timer.mockRestore(); cancel.mockRestore() }
})

test("banner matches Workspace controls while keeping the original error private until expanded", () => {
  reportPanelError({ ...failure("Wrapper context"), causes: [failure("Root cause")] }, "changes")
  reportPanelError(failure("Another error"), "changes")
  const html = renderToStaticMarkup(<GitHubErrorBanner store={panelErrorStore}/>)
  expect(html).toContain('class="github-panel-error-stack"')
  expect(html.match(/role="alert"/g)).toHaveLength(2)
  expect(html.match(/aria-expanded="false"/g)).toHaveLength(2)
  expect(html).toContain("Xem chi tiết lỗi")
  expect(html).toContain("Sao chép lỗi đầy đủ")
  expect(html).toContain("Đóng thông báo lỗi")
  expect(html).toContain("Root cause")
  expect(html).not.toContain("Wrapper context")
  expect(html).not.toContain("original git diagnostic")
  expect(panelErrors()[0]?.error.causes[0]?.data).toEqual(failure("Root cause").data)
})
