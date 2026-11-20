import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const directory = "../../../package/chat-ui-react/src/presentation/chat_container/"
const css = readFileSync(new URL(directory + "composer.css", import.meta.url), "utf8")
const addCss = readFileSync(new URL(directory + "composer_add_panel.css", import.meta.url), "utf8")

test("permission and image panels span the full main composer, not the inset pill bar", () => {
  // The extra class ties :not(.model-dropup)'s specificity, so the generic
  // 460px maximum cannot silently cap the full-width permission panel.
  const rule = css.match(/\.hh-chat-container \.composer-popover\.composer-popover--access\s*\{([^}]+)\}/)?.[1]
  const addRule = addCss.match(/\.hh-chat-container \.composer-add-panel\s*\{([^}]+)\}/)?.[1]
  expect(rule).toBeDefined()
  expect(addRule).toBeDefined()
  for (const block of [rule!, addRule!]) {
    expect(block).toMatch(/left:\s*0;/)
    expect(block).toMatch(/right:\s*0;/)
    expect(block).not.toMatch(/(?:left|right):\s*var\(--chat-x-padding\);/)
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

test("sandbox permission panel follows the active tab's real option count instead of reserving a fixed height", () => {
  const finalPanel = css.slice(css.indexOf("/* Permission panel — match the original composer popup"))
  const options = finalPanel.match(/\.hh-chat-container \.composer-popover--access \.composer-permission__options\s*\{([^}]+)\}/)?.[1]
  const panel = finalPanel.match(/\.hh-chat-container \.composer-popover\.composer-popover--access\s*\{([^}]+)\}/)?.[1]
  expect(options).toBeDefined()
  expect(options).toMatch(/flex:\s*0 1 auto;/)
  expect(options).toMatch(/min-height:\s*0;/)
  expect(options).toMatch(/overflow-y:\s*auto;/)
  expect(panel).toMatch(/max-height:\s*min\(75vh,\s*470px\);/)
  // Narrow layouts use the same content-sized options instead of a second floor.
  expect(finalPanel).not.toMatch(/\.composer-permission__options\s*\{[^}]*min-height:\s*(?:160|172)px;/)
})

test("sandbox permission panel uses the same 20px corner radius as the composer", () => {
  const composer = css.match(/\.hh-chat-container \.chat-composer\s*\{([^}]+)\}/)?.[1]
  const finalPanel = css.slice(css.indexOf("/* Permission panel — match the original composer popup"))
  const panel = finalPanel.match(/\.hh-chat-container \.composer-popover\.composer-popover--access\s*\{([^}]+)\}/)?.[1]
  expect(composer).toMatch(/border-radius:\s*20px;/)
  expect(panel).toMatch(/border-radius:\s*20px;/)
})
