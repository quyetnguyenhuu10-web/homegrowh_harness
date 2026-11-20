import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const composerCss = readFileSync(new URL(
  "../../../package/chat-ui-react/src/presentation/chat_container/composer.css", import.meta.url), "utf8")
const trayCss = readFileSync(new URL(
  "../../../package/chat-ui-react/src/presentation/chat_container/composer_tool_tray.css", import.meta.url), "utf8")

test("main composer casts a deeper neutral layered shadow than the secondary bar", () => {
  const main = composerCss.match(/\.hh-chat-container \.chat-composer\s*\{([^}]+)\}/)?.[1]
  const focused = composerCss.match(/\.hh-chat-container \.chat-composer:focus-within\s*\{([^}]+)\}/)?.[1]
  const secondary = trayCss.match(/\.hh-chat-container \.composer-tool-tray__bar\s*\{([^}]+)\}/)?.[1]
  expect(main).toContain("0 18px 48px rgba(0, 0, 0, .48)")
  expect(main).toContain("inset 0 1px 0 rgba(255, 255, 255, .04)")
  expect(focused).toContain("0 22px 56px rgba(0, 0, 0, .52)")
  expect(secondary).toContain("0 3px 18px rgba(0, 0, 0, .22)")
  expect(main).toContain("border-radius: 20px")
  expect(secondary).toContain("height: 51px")
})
