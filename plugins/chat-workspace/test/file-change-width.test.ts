import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { FileChanges } from "../../../package/chat-ui-react/src/presentation/chat_container/file_changes.js"

test("File Changes fills the actual transcript content width without a fixed pixel cap", () => {
  const css = readFileSync(new URL(
    "../../../package/chat-ui-react/src/presentation/chat_container/file_changes.css", import.meta.url), "utf8")
  const card = css.match(/\.hh-chat-container \.file-change-card\s*\{([^}]*)\}/)?.[1]
  expect(card).toBeDefined()
  expect(card).toMatch(/\bwidth:\s*100%;/)
  expect(card).toMatch(/\bmax-width:\s*100%;/)
  expect(card).not.toContain("730px")
  expect(css).toMatch(/\.hh-chat-container \.transcript-row--file_changes\s*\{\s*width:\s*100%;\s*\}/)
})

test("Undo history info keeps a bounded, independently scrollable popup", () => {
  const css = readFileSync(new URL(
    "../../../package/chat-ui-react/src/presentation/chat_container/file_changes.css", import.meta.url), "utf8")
  const popup = css.match(/\.hh-chat-container \.file-change-popover\s*\{([^}]*)\}/)?.[1]
  expect(popup).toMatch(/max-height:\s*380px;/)
  expect(popup).toMatch(/overflow:\s*auto;/)
  expect(popup).toMatch(/overscroll-behavior:\s*contain;/)
  const attempt = css.match(/\.hh-chat-container \.file-change-attempt\s*\{([^}]*)\}/)?.[1]
  expect(attempt).toMatch(/flex:\s*none;/)
})

test("File Changes keeps its body transparent, matches the show-more footer to its header, and highlights filenames", () => {
  const css = readFileSync(new URL(
    "../../../package/chat-ui-react/src/presentation/chat_container/file_changes.css", import.meta.url), "utf8")
  const card = css.match(/\.hh-chat-container \.file-change-card\s*\{([^}]*)\}/)?.[1]
  expect(card).toMatch(/background:\s*transparent;/)
  expect(css).toMatch(/\.hh-chat-container \.file-change-header\s*\{[^}]*background:\s*var\(--chat-panel-header-bg, #161616\);/)
  expect(css).toMatch(/\.hh-chat-container \.file-change-tabs\s*\{[^}]*background:\s*transparent;/)
  expect(css).toMatch(/\.hh-chat-container \.file-change-more\s*\{[^}]*background:\s*var\(--chat-panel-header-bg, #161616\);/)
  expect(css).toMatch(/\.hh-chat-container \.file-change-more\s*\{[^}]*border-top:\s*1px solid var\(--chat-panel-border, #303033\);/)
  expect(css).toMatch(/\.hh-chat-container \.file-change-list\s*\{[^}]*background:\s*transparent;/)
  expect(css).toMatch(/\.hh-chat-container \.file-change-path\s*\{[^}]*color:\s*#8f8f96;/)
  expect(css).toMatch(/\.hh-chat-container \.file-change-filename\s*\{\s*color:\s*var\(--md-text\);/)

  const paths = ["lib/secrets/tests/public_boundary_test.cpp", "C:\\repo\\module\\config.ts"]
  const html = renderToStaticMarkup(createElement(FileChanges, {
    item: {
      id: "files", type: "file_changes", conversationId: "conversation", sendId: "send",
      files: paths.map(path => ({ path, additions: 2, deletions: 1, edits: 1 })),
      additions: 4, deletions: 2,
      undo: { status: "idle", history: [], attempts: [], remaining: 2 },
    },
  }))
  expect(html).toContain('class="file-change-directory">lib/secrets/tests/</span><span class="file-change-filename">public_boundary_test.cpp</span>')
  expect(html).toContain('class="file-change-directory">C:\\repo\\module\\</span><span class="file-change-filename">config.ts</span>')
})
