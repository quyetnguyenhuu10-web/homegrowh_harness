import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const directory = "../../../package/chat-workspace/src/presentation/chat_container/"
const css = readFileSync(new URL(directory + "composer.css", import.meta.url), "utf8")
const addCss = readFileSync(new URL(directory + "composer_add_panel.css", import.meta.url), "utf8")

test("permission panels use the same two composer gutters as the + panel, not a fixed popup width", () => {
  // The extra class ties :not(.model-dropup)'s specificity, so the generic
  // 460px maximum cannot silently cap the full-width permission panel.
  const rule = css.match(/\.hh-chat-container \.composer-popover\.composer-popover--access\s*\{([^}]+)\}/)?.[1]
  const addRule = addCss.match(/\.hh-chat-container \.composer-add-panel\s*\{([^}]+)\}/)?.[1]
  expect(rule).toBeDefined()
  expect(addRule).toBeDefined()
  for (const block of [rule!, addRule!]) {
    expect(block).toMatch(/left:\s*var\(--chat-x-padding\);/)
    expect(block).toMatch(/right:\s*var\(--chat-x-padding\);/)
    expect(block).toMatch(/width:\s*auto;/)
    expect(block).toMatch(/min-width:\s*0;/)
    expect(block).toMatch(/box-sizing:\s*border-box;/)
  }
  expect(rule).toMatch(/max-width:\s*none;/)
  expect(css).not.toMatch(/\.composer-popover--access\s*\{[^}]*width:\s*(?:278|310)px/)
  expect(css).not.toContain("left: calc(var(--chat-x-padding) + 38px)")
})

test("permission and + panels sit 2px above the composer without moving other popovers", () => {
  const permission = css.match(/\.hh-chat-container \.composer-popover\.composer-popover--access\s*\{([^}]+)\}/)?.[1]
  const add = addCss.match(/\.hh-chat-container \.composer-add-panel\s*\{([^}]+)\}/)?.[1]
  expect(permission).toContain("bottom: calc(100% + 2px);")
  expect(add).toContain("bottom: calc(100% + 2px);")
  // The general/model menu has its own position, unaffected by this change.
  expect(css).toContain("bottom: calc(100% + 6px);")
})
