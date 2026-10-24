import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const directory = "../../../package/chat-workspace/src/presentation/chat_container/"
const css = (name: string) => readFileSync(new URL(directory + name, import.meta.url), "utf8")
const composer = css("composer.css")
const tray = css("composer_tool_tray.css")
const plus = css("composer_add_panel.css")
const block = (source: string, selector: string) => {
  const start = source.indexOf(selector + " {")
  expect(start).toBeGreaterThanOrEqual(0)
  return source.slice(start, source.indexOf("}", start) + 1)
}
const layer = (rule: string) => Number(rule.match(/z-index:\s*(\d+)/)?.[1])

test("permission and + panels are shadowless without changing unrelated popup styles", () => {
  expect(block(composer, ".hh-chat-container .composer-popover.composer-popover--access"))
    .toContain("box-shadow: none;")
  expect(block(plus, ".hh-chat-container .composer-add-panel")).toContain("box-shadow: none;")
})

test("Todo, consent and session bar share an out-of-flow anchor just above the composer", () => {
  const rule = block(tray, ".hh-chat-container .composer-tool-tray")
  expect(rule).toContain("position: absolute;")
  expect(rule).toContain("left: calc(var(--chat-x-padding) + 14px);")
  expect(rule).toContain("right: calc(var(--chat-x-padding) + 14px);")
  expect(rule).toContain("bottom: calc(100% - 14px);")
  expect(rule).toContain("width: auto;")
  expect(rule).toContain("margin: 0;")
})

test("permission/+ menus cover the tool surfaces while the input covers the tray underlap", () => {
  const tools = layer(block(tray, ".hh-chat-container .composer-tool-tray"))
  const permission = layer(block(composer, ".hh-chat-container .composer-popover.composer-popover--access"))
  const add = layer(block(plus, ".hh-chat-container .composer-add-panel"))
  const input = layer(block(composer, ".hh-chat-container .chat-composer"))
  expect(permission).toBeGreaterThan(tools)
  expect(add).toBeGreaterThan(tools)
  expect(permission).toBeGreaterThan(input)
  expect(add).toBeGreaterThan(input)
  expect(input).toBeGreaterThan(tools)
})
