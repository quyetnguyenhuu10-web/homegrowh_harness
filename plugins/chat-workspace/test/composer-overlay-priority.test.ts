import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const directory = "../../../package/chat-ui-react/src/presentation/chat_container/"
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

test("final permission and + panels are shadowless without changing unrelated popup styles", () => {
  const finalPermission = composer.slice(composer.indexOf("/* Permission panel — match the original composer popup"))
  expect(block(finalPermission, ".hh-chat-container .composer-popover.composer-popover--access"))
    .toContain("box-shadow: none;")
  expect(block(plus, ".hh-chat-container .composer-add-panel")).toContain("box-shadow: none;")
})

test("the four-pill strip takes 40px of dock height above the main composer", () => {
  const rule = block(tray, ".hh-chat-container .composer-tool-tray")
  expect(rule).toContain("position: relative;")
  expect(rule).toContain("width: auto;")
  expect(rule).toContain("margin: 0 14px -11px;")
  const bar = block(tray, ".hh-chat-container .composer-tool-tray__bar")
  expect(bar).toContain("height: 51px;")
  expect(bar).toContain("clip-path: inset(0 0 11px 0);")
})

test("main composer menus cover the lower-layered upper pill popups", () => {
  const tools = layer(block(tray, ".hh-chat-container .composer-tool-tray"))
  const main = layer(block(tray, ".hh-chat-container .chat-composer-main"))
  const permission = layer(block(composer, ".hh-chat-container .composer-popover.composer-popover--access"))
  const add = layer(block(plus, ".hh-chat-container .composer-add-panel"))
  const input = layer(block(composer, ".hh-chat-container .chat-composer"))
  expect(main).toBeGreaterThan(tools)
  expect(permission).toBeGreaterThan(input)
  expect(add).toBeGreaterThan(input)
  expect(input).toBeGreaterThan(tools)
})
