/** @jsxImportSource @opentui/solid */

import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { edit } from "../src/tools/edit/index.js"

// Headless regression: never bind the test runner's real stdin.
test("edit fixture renders and releases its owned renderer", async () => {
  const fixtureDir = await mkdtemp(join(tmpdir(), "hh-tui-edit-very-long-workspace-"))
  const fixturePath = join(
    fixtureDir,
    "extremely-long-edit-context-fixture-file-name-for-testing-path-wrapping.txt",
  )
  await Bun.write(fixturePath, [
    "// before edit",
    "function greet(name: string) {",
    '  const message = `Hello, ${name}!`',
    "  return message",
    "}",
    "const afterOne = true",
    "const afterTwo = true",
    "const afterThree = true",
    "",
  ].join("\n"))

  const ui = await testRender(
    () => (
      <box width="100%" height="100%" flexDirection="column">
        {edit(
          [
            "function greet(name: string, options: { prefix: string; suffix: string; uppercase: boolean; locale: string; fallback: string }) {",
            "  return `${options.prefix} Hello ${name} ${options.suffix} :: locale=${options.locale} :: fallback=${options.fallback} :: uppercase=${options.uppercase}`",
            "}",
            "",
          ].join("\n"),
          [
            "function greet(name: string, options: { prefix: string; suffix: string; uppercase: boolean; locale: string; fallback: string }) {",
            "  const message = `${options.prefix} Hello, ${name}! ${options.suffix} :: locale=${options.locale} :: fallback=${options.fallback} :: uppercase=${options.uppercase} :: source=edit-tool-horizontal-scroll-fixture`",
            "  return options.uppercase ? message.toLocaleUpperCase(options.locale) : message",
            "}",
            "",
          ].join("\n"),
          fixturePath,
          true,
          2,
          2,
          "",
        )}
        {edit(
          [
            "const config = {",
            "  enabled: false,",
            "}",
            "",
          ].join("\n"),
          [
            "const config = {",
            "  enabled: true,",
            "}",
            "",
          ].join("\n"),
          "D:\\homegrowh_harness\\src\\config.ts",
          false,
          120,
          2,
          "old content was not found in the target file",
        )}
      </box>
    ),
    { width: 140, height: 180 },
  )

  try {
    await ui.renderOnce()
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain("Edit")
    expect(frame).toContain("old content was not found")
  } finally {
    ui.renderer.destroy()
    await rm(fixtureDir, { recursive: true, force: true })
  }
})
