import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { workDurationLabel, durationSeconds, formatDuration } from "../demo/work-session-timing.js"

test("demo i18n changes approximate live duration to exact native duration on EOF", () => {
  const firstAiRowAtMs = 1794700000550
  const live = { firstAiRowAtMs }
  expect(workDurationLabel(live, "vi", firstAiRowAtMs + 3900))
    .toBe("Đang làm việc trong khoảng 3s")
  expect(workDurationLabel(live, "en", firstAiRowAtMs + 3900))
    .toBe("Working for about 3s")
  expect(workDurationLabel(live, "vi", firstAiRowAtMs - 500))
    .toBe("Đang làm việc trong khoảng 0s")
  const finished = { firstAiRowAtMs, sessionEndedAtMs: firstAiRowAtMs + 8430 }
  expect(workDurationLabel(finished, "vi", firstAiRowAtMs + 45000))
    .toBe("Đã làm việc trong 8s")
  expect(workDurationLabel(finished, "en", firstAiRowAtMs + 45000))
    .toBe("Worked for 8s")
  expect(durationSeconds(firstAiRowAtMs, firstAiRowAtMs)).toBe(0)
  expect(() => durationSeconds(firstAiRowAtMs + 1, firstAiRowAtMs)).toThrow()
})

test("duration units switch at minute, hour and day boundaries without dropping lower units", () => {
  const cases: [number, string][] = [
    [0, "0s"], [59, "59s"], [60, "1p 0s"], [125, "2p 5s"],
    [3599, "59p 59s"], [3600, "1h 0p 0s"], [3725, "1h 2p 5s"],
    [86399, "23h 59p 59s"], [86400, "1d 0h 0p 0s"],
    [90061, "1d 1h 1p 1s"], [2 * 86400 + 3 * 3600 + 4 * 60 + 5, "2d 3h 4p 5s"],
  ]
  for (const [seconds, label] of cases) {
    expect(formatDuration(seconds)).toBe(label)
    const firstAiRowAtMs = 1794700000550
    expect(workDurationLabel({ firstAiRowAtMs }, "vi", firstAiRowAtMs + seconds * 1000))
      .toBe(`Đang làm việc trong khoảng ${label}`)
    expect(workDurationLabel({ firstAiRowAtMs, sessionEndedAtMs: firstAiRowAtMs + seconds * 1000 },
      "vi", firstAiRowAtMs + seconds * 1000 + 50000))
      .toBe(`Đã làm việc trong ${label}`)
  }
  expect(() => formatDuration(-1)).toThrow()
  expect(() => formatDuration(1.5)).toThrow()
})

test("isolated SDK web demo adds one transcript marker, tools, retry row and streaming reply", async () => {
  const root = new URL("../demo/work-session-timer.tsx", import.meta.url)
  const source = await readFile(root, "utf8")
  expect(source).toContain('from "@hh/chat-ui-react"')
  expect(source).toContain('import "@hh/chat-ui-react/chat.css"')
  expect(source).toContain("createChatRenderBuffer()")
  expect(source).toContain('transcriptOverlay={<DurationMarker clock={clock}/>}') 
  expect(source).toContain('name: "retry"')
  expect(source).toContain('name: "TerminalRun"')
  expect(source).toContain('name: "read"')
  expect(source).toContain('type: "reply"')
  expect(source).toContain('activityBuffer = createChatActivityBuffer("")')
  const css = await readFile(new URL("../demo/work-session-timer.css", import.meta.url), "utf8")
  expect(css).toContain(".work-session-duration__line")
  expect(css).toContain("height: 1px")
  expect(css).toContain("align-items: stretch")
  expect(css).toContain("justify-content: flex-start")
  expect(css).toContain("font-size: var(--chat-font-size)")
  expect(css).toContain("font-family: var(--hh-interface-font)")
  expect(css).not.toContain("right: calc(100% + 6px)")
  expect(source).not.toContain("work-session-duration__stroke")
  expect(source).toContain('src="./BouncingBall.svg"')
  expect(source).not.toContain("work-session-duration__pulse")
  const svg = await readFile(new URL("../demo/BouncingBall.svg", import.meta.url), "utf8")
  expect((svg.match(/<animate /g) ?? [])).toHaveLength(5)
  expect(svg).toContain('begin="0;SVGYUW1Wdmy.end"')
  expect(svg).toContain('begin="SVGb9s1Jd3o.end"')
  expect(svg).not.toContain("useId")
  expect(css).toContain(".work-session-duration-portal")
  const entry = await readFile(new URL("../demo/main.tsx", import.meta.url), "utf8")
  expect(entry).toContain('=== "work-duration"')
})
