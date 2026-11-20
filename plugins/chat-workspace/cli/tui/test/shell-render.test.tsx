/** @jsxImportSource @opentui/solid */

import { testRender } from "@opentui/solid"
import { RGBA, createTextAttributes } from "@opentui/core"
import { expect, test } from "bun:test"

import { renderTool } from "../src/chat_container/container.public.js"
import { createChatContainer, createChatRenderBuffer } from "../src/index.js"
import { parseAnsiOutput } from "../src/tools/shell/ansi.js"
import { contrastRatio, softenAnsiStyle } from "../src/tools/shell/palette.js"

test("shell renders the original command and output via both tool names", async () => {
  const ui = await testRender(() => (
    <box flexDirection="column" width="100%">
      {renderTool("shell", { command: "echo first && echo second", output: "first\nsecond\n", description: "Run chained commands" })}
      {renderTool("Shell", { command: "exit 17", output: "Process exited with code 17", description: "Check exit code" })}
    </box>
  ), { width: 100, height: 20 })

  try {
    await ui.renderOnce()
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain("Shell")
    expect(frame).toMatch(/Shell\s+Run chained commands/)
    expect(frame).toMatch(/Shell\s+Check exit code/)
    expect(frame).toContain("echo first && echo second")
    expect(frame).toContain("first")
    expect(frame).toContain("second")
    expect(frame).toContain("exit 17")
    expect(frame).toContain("Process exited with code 17")
  } finally {
    ui.renderer.destroy()
  }
})

test("shell renders empty output without inventing a success state", async () => {
  const ui = await testRender(() => renderTool("shell", { command: "echo suppressed", output: "", description: "Silent command" }), {
    width: 80,
    height: 10,
  })
  try {
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain("echo suppressed")
    expect(frame).toMatch(/Shell\s+Silent command/)
    expect(frame).toContain("(no output)")
    expect(frame).not.toContain("success")
  } finally {
    ui.renderer.destroy()
  }
})

test("a long command gets its own horizontal scroll line without wrapping into output", async () => {
  const command = "Get-ChildItem -Recurse | Where-Object { $_.Name -like '*.tsx' } | Select-Object -First 50 -ExpandProperty FullName"
  const ui = await testRender(() => renderTool("Shell", { command, output: "SHELL_OUTPUT", description: "Find TSX files" }), {
    width: 46,
    height: 12,
  })
  try {
    await ui.renderOnce()
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain("Get-ChildItem")
    expect(frame).toMatch(/Shell\s+Find TSX files/)
    expect(frame).toContain("SHELL_OUTPUT")
    expect(frame).toContain("▁")
    expect(frame).not.toContain("Select-Object -First 50")
    expect(frame.split("\n").filter((line) => line.includes("Get-ChildItem"))).toHaveLength(1)
  } finally {
    ui.renderer.destroy()
  }
})

test("shell renders ANSI colors and styles in a real OpenTUI frame without raw escape codes", async () => {
  const output = "before \x1b[31mRED\x1b[0m after\n\x1b[38;2;20;220;110mTRUECOLOR\x1b[0m \x1b[1;4mBOLD\x1b[0m \x1b[48;5;20mBACKGROUND\x1b[0m"
  const ui = await testRender(() => renderTool("shell", {
    command: "run colored tool", output, description: "Colored output",
  }), { width: 90, height: 14 })
  try {
    await ui.renderOnce()
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain("before RED after")
    expect(frame).toContain("TRUECOLOR BOLD")
    expect(frame).not.toContain("\x1b")
    const spans = ui.captureSpans().lines.flatMap((line) => line.spans)
    const truecolor = spans.find((span) => span.text.includes("TRUECOLOR"))
    const truecolorRgb = truecolor?.fg.toInts().slice(0, 3)
    expect(truecolorRgb).toBeDefined()
    expect(truecolorRgb).not.toEqual([20, 220, 110])
    expect(truecolorRgb?.[1]).toBeGreaterThan(truecolorRgb?.[0] ?? 0)
    const red = spans.find((span) => span.text.includes("RED"))
    const redRgb = red?.fg.toInts().slice(0, 3)
    expect(red?.fg.intent).toBe("rgb")
    expect(redRgb?.[0]).toBeGreaterThan(redRgb?.[1] ?? 0)
    expect(contrastRatio(red!.fg, RGBA.fromHex("#0b0d10"))).toBeGreaterThanOrEqual(4.5)
    const before = spans.find((span) => span.text.includes("before"))
    const after = spans.find((span) => span.text.includes("after"))
    expect(after?.fg.toInts()).toEqual(before?.fg.toInts())
    const bold = spans.find((span) => span.text.includes("BOLD"))
    const emphasis = createTextAttributes({ bold: true, underline: true })
    expect((bold?.attributes ?? 0) & emphasis).toBe(emphasis)
    const background = spans.find((span) => span.text.includes("BACKGROUND"))
    expect(background?.bg.intent).toBe("rgb")
    expect(background?.bg.toInts().slice(0, 3)).not.toEqual(RGBA.fromIndex(20).toInts().slice(0, 3))
    expect(contrastRatio(background!.fg, background!.bg)).toBeGreaterThanOrEqual(4.5)
  } finally {
    ui.renderer.destroy()
  }
})

test("ANSI 256-color, background and reset persist correctly across lines", () => {
  const lines = parseAnsiOutput("\x1b[38;5;196mRED\nSTILL RED\x1b[48;2;1;2;3m BG\x1b[39;49m plain\n", "#9ca3b0")
  expect(lines).toHaveLength(2)
  expect(lines.map((line) => line.text)).toEqual(["RED", "STILL RED BG plain"])
  expect(lines[0]?.chunks[0]?.fg?.slot).toBe(196)
  expect(lines[1]?.chunks[0]?.fg?.slot).toBe(196)
  expect(lines[1]?.chunks[1]?.bg?.toInts().slice(0, 3)).toEqual([1, 2, 3])
  expect(lines[1]?.chunks[2]?.fg?.toInts().slice(0, 3)).toEqual([156, 163, 176])
  expect(lines[1]?.chunks[2]?.bg).toBeUndefined()
  expect(lines[0]?.width).toBe(3)
  expect(lines[1]?.width).toBe(Bun.stringWidth("STILL RED BG plain"))
})

test("terminal control codes do not become visible shell output or affect width", () => {
  const lines = parseAnsiOutput("\x1b]0;hidden title\x07\x1b[?25l\x1b[32mOK\x1b[0m\x1b[2K", "#9ca3b0")
  expect(lines.map((line) => line.text)).toEqual(["OK"])
  expect(lines[0]?.width).toBe(2)
})

test("softened ANSI colors preserve hue and meet minimum readability contrast", () => {
  const neutral = RGBA.fromHex("#9ca3b0")
  const surface = RGBA.fromHex("#0b0d10")
  const chroma = (color: RGBA) => {
    const rgb = color.toInts().slice(0, 3)
    return Math.max(...rgb) - Math.min(...rgb)
  }
  for (const source of ["#ff0000", "#00ff00", "#ffff00", "#00ffff", "#050505"]) {
    const original = RGBA.fromHex(source)
    const result = softenAnsiStyle(original, undefined, neutral, surface)
    expect(contrastRatio(result.fg, surface)).toBeGreaterThanOrEqual(4.5)
    if (chroma(original) > 0) expect(chroma(result.fg)).toBeLessThan(chroma(original))
  }
  const green = softenAnsiStyle(RGBA.fromHex("#00ff00"), undefined, neutral, surface).fg.toInts()
  expect(green[1]).toBeGreaterThan(green[0])
  expect(green[1]).toBeGreaterThan(green[2])
  expect(softenAnsiStyle(neutral, undefined, neutral, surface).fg.toInts()).toEqual(neutral.toInts())
})

test("bright ANSI backgrounds become dark surfaces with legible foregrounds", () => {
  const neutral = RGBA.fromHex("#9ca3b0")
  const surface = RGBA.fromHex("#0b0d10")
  const result = softenAnsiStyle(RGBA.fromIndex(0), RGBA.fromHex("#ffff00"), neutral, surface)
  expect(result.bg).toBeDefined()
  expect(contrastRatio(result.fg, result.bg!)).toBeGreaterThanOrEqual(4.5)
  expect(result.bg!.toInts()[0]).toBeLessThan(100)
  expect(result.bg!.toInts()[1]).toBeLessThan(100)
})

test("ChatContainer renders Shell alongside user and model reply with softened ANSI", async () => {
  const renderBuffer = createChatRenderBuffer([
    { id: "user-1", type: "user", content: "Run the test command" },
    {
      id: "tool-2",
      type: "tool",
      name: "Shell",
      payload: {
        command: "npm test",
        description: "Run unit tests",
        output: "\x1b[32mPASS\x1b[0m test completed",
      },
    },
    { id: "reply-3", type: "reply", content: "All tests completed." },
  ])
  const ui = await testRender(() => createChatContainer({
    renderBuffer,
    inputBuffer: { push() {} },
  }), { width: 96, height: 25 })
  try {
    await ui.renderOnce()
    await Bun.sleep(0)
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain("Run the test command")
    expect(frame).toContain("Shell Run unit tests")
    expect(frame).toContain("npm test")
    expect(frame).toContain("PASS test completed")
    expect(frame).toContain("All tests completed.")
    expect(frame).not.toContain("\x1b")
    const pass = ui.captureSpans().lines.flatMap((line) => line.spans)
      .find((span) => span.text.includes("PASS"))
    expect(pass).toBeDefined()
    expect(pass?.fg.toInts().slice(0, 3)).not.toEqual(RGBA.fromIndex(2).toInts().slice(0, 3))
  } finally {
    ui.renderer.destroy()
  }
})
