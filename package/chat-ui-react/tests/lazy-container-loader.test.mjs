import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { resolve } from "node:path"

test("lazy chat container composes one stable on-demand SDK loader and retains header skeleton policy", () => {
  // Bun's bundler owns the package's real CSS side-effect imports. Run the
  // compiled React SDK itself rather than a mock or a source-pinned alias.
  const script = `
    import { LazyChatContainer } from "./dist/presentation/chat_container/lazy.public.js"
    import { createElement } from "react"
    import { renderToString } from "react-dom/server"
    let firstCalls = 0, secondCalls = 0
    const first = () => { firstCalls++; return new Promise(() => {}) }
    const second = () => { secondCalls++; return new Promise(() => {}) }
    const withoutHeader = renderToString(createElement(LazyChatContainer, {
      loadContainer: first, showHeader: false,
    }))
    const withHeader = renderToString(createElement(LazyChatContainer, {
      loadContainer: first, showHeader: true,
    }))
    const independent = renderToString(createElement(LazyChatContainer, {
      loadContainer: second, showHeader: true,
    }))
    console.log(JSON.stringify({ firstCalls, secondCalls,
      fallbackFirst: withoutHeader.includes('hh-chat-skeleton'),
      fallbackSecond: independent.includes('hh-chat-skeleton'),
      headerHidden: !withoutHeader.includes('hh-skeleton-chat-header'),
      headerShown: withHeader.includes('hh-skeleton-chat-header'),
    }))
  `
  const child = spawnSync("bun", ["-e", script], {
    cwd: resolve(import.meta.dirname, ".."), encoding: "utf8", windowsHide: true,
  })
  assert.equal(child.status, 0, child.stderr)
  const observed = JSON.parse(child.stdout.trim())
  assert.deepEqual(observed, {
    firstCalls: 1, secondCalls: 1,
    fallbackFirst: true, fallbackSecond: true,
    headerHidden: true, headerShown: true,
  })
})
