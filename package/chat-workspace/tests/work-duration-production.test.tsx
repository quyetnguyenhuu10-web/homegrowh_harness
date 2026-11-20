import { expect, test } from "bun:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { setLocale, getLocale } from "../../../package/chat-ui-react/src/i18n/locale.shared_leaf.js"
import { WorkDurationRow, formatWorkDuration } from "../../../package/chat-ui-react/src/presentation/chat_container/work_duration.js"

test("production SDK duration ranges s → p s → h p s → d h p s without removing zeros", () => {
  const times: [number, string][] = [
    [0, "0s"], [59, "59s"], [60, "1p 0s"], [125, "2p 5s"],
    [3599, "59p 59s"], [3600, "1h 0p 0s"], [3725, "1h 2p 5s"],
    [86399, "23h 59p 59s"], [86400, "1d 0h 0p 0s"],
    [90061, "1d 1h 1p 1s"],
  ]
  for (const [seconds, text] of times) expect(formatWorkDuration(seconds)).toBe(text)
  expect(() => formatWorkDuration(-1)).toThrow()
  expect(() => formatWorkDuration(1.5)).toThrow()
})

test("production SDK exact native timestamp removes approximation, supports Vietnamese and English", () => {
  const previous = getLocale()
  try {
    const first = Date.now() - 3900000
    setLocale("vi")
    let html = renderToStaticMarkup(createElement(WorkDurationRow, {
      startAtMs: first, endedAtMs: first + 3725000,
    }))
    expect(html).toContain("Đã làm việc trong 1h 2p 5s")
    expect(html).not.toContain("khoảng")
    expect(html).toContain('data-duration-mode="exact"')
    expect(html).not.toContain("chat-work-duration__icon")

    html = renderToStaticMarkup(createElement(WorkDurationRow, { startAtMs: Date.now() - 2500 }))
    expect(html).toContain("Đang làm việc trong khoảng")
    expect(html).toContain('data-duration-mode="approximate"')
    expect(html).toContain("chat-work-duration__icon")
    // One SVG document per icon, with unchanged begin/end references. React
    // never generates IDs or builds an SVG element inside its DOM tree.
    expect(html).toContain("data:image/svg+xml")
    expect(html).toContain("SVGYUW1Wdmy")

    setLocale("en")
    html = renderToStaticMarkup(createElement(WorkDurationRow, {
      startAtMs: first, endedAtMs: first + 3725000,
    }))
    expect(html).toContain("Worked for 1h 2p 5s")
  } finally { setLocale(previous) }
})
