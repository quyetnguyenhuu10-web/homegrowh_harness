/** @jsxImportSource @opentui/solid */

import { createCliRenderer } from "@opentui/core"
import { render } from "@opentui/solid"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"

import { edit } from "../src/tools/edit/index.js"

const fixtureDir = join(
  import.meta.dir,
  "very-long-workspace-name",
  "packages",
  "authentication",
  "src",
  "middleware",
  "nested",
  "implementation",
)
await mkdir(fixtureDir, { recursive: true })
const fixturePath = join(
  fixtureDir,
  "extremely-long-edit-context-fixture-file-name-for-testing-path-wrapping.txt",
)
await Bun.write(fixturePath, [
  "// before edit",
  "function greet(name: string) {",
  "  const message = \`Hello, \${name}!\`",
  "  return message",
  "}",
  "const afterOne = true",
  "const afterTwo = true",
  "const afterThree = true",
  "",
].join("\n"))

const renderer = await createCliRenderer({
  targetFps: 30,
  gatherStats: false,
  exitOnCtrlC: true,
  clearOnShutdown: true,
  useMouse: true,
  backgroundColor: "#0b0d10",
})

await render(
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
  renderer,
)
