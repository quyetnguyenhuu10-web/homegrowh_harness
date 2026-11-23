import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { spawn, spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const base = fileURLToPath(new URL("..", import.meta.url))

test("Read line range uses the same font-weight token as the containing tool heading", () => {
  const css = readFileSync(new URL("../src/presentation/tools/styles.css", import.meta.url), "utf8")
  const range = css.match(/\.hh-chat-container \.read-tool__range\s*\{([^}]*)\}/)?.[1]
  assert.ok(range, "Read line range CSS is missing")
  assert.match(range, /font-weight:\s*var\(--tool-header-font-weight,\s*inherit\)/,
    "The range must not pin font-weight: 400 when Execute uses weight 500")
})

test("Chromium computes matching Read label, filename and line-range weights in legacy and status groups", {
  timeout: 20_000,
}, async t => {
  const chrome = [process.env.HH_CHROMIUM_PATH,
    process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, "Google/Chrome/Application/chrome.exe"),
    process.env["PROGRAMFILES(X86)"] && join(process.env["PROGRAMFILES(X86)"], "Microsoft/Edge/Application/msedge.exe"),
  ].find(path => path && existsSync(path))
  if (!chrome) { t.skip("Chromium not installed"); return }

  // The actual compiled Read renderer emits the line-range span. Test the
  // real markup, rather than a synthetic span missing surrounding selectors.
  const code = [
    'import { renderToStaticMarkup } from "react-dom/server"',
    'import { read } from "./dist/presentation/tools/read/render_read.js"',
    'console.log(renderToStaticMarkup(read("src/core.rs", 12, 8)))',
  ].join("\n")
  const rendered = spawnSync("bun", ["-e", code], {
    cwd: base, encoding: "utf8", timeout: 10_000, windowsHide: true,
  })
  assert.equal(rendered.status, 0, rendered.stderr || String(rendered.error))
  assert.match(rendered.stdout, /class="read-tool__range"/)
  const row = rendered.stdout.trim()
  const wrapper = (name, inner) => `<div id="${name}" class="transcript-row transcript-row--tool">
    <div class="tool-group__content"><div class="transcript-row transcript-row--tool">${inner}</div></div>
  </div>`
  const legacy = `<div class="tool-group">${wrapper("legacy", row)}</div>`
  const status = `<div class="execute-reason-children"><div class="tool-group">${wrapper("status", row)}</div></div>`

  const dir = await mkdtemp(join(tmpdir(), "hh-read-range-weight-"))
  const stylesheet = ["../dist/presentation/tools/styles.css",
    "../dist/presentation/chat_container/tool_group_spacing.css"].map(path =>
      `<link rel="stylesheet" href="${new URL(path, import.meta.url).href}">`).join("")
  const fixture = join(dir, "fixture.html")
  await writeFile(fixture, `<!doctype html><html><head>${stylesheet}</head>
    <body><div class="hh-chat-container">${legacy}${status}</div></body></html>`)
  const browser = spawn(chrome, ["--headless=new", "--no-sandbox", "--no-first-run", "--disable-gpu",
    "--disable-extensions", "--remote-debugging-port=0", "--allow-file-access-from-files",
    `--user-data-dir=${dir}`, pathToFileURL(fixture).href], { stdio: "ignore", windowsHide: true })
  let ws
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
  try {
    let port
    for (let i = 0; i < 65; i++) {
      try { port = (await readFile(join(dir, "DevToolsActivePort"), "utf8")).split("\n")[0]; break }
      catch { await pause(100) }
    }
    assert.ok(port, "Chromium debugging port not available")
    let page
    for (let i = 0; i < 50; i++) {
      const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
      page = pages.find(item => item.type === "page" && item.url.includes("fixture.html"))
      if (page) break
      await pause(100)
    }
    assert.ok(page, "Chromium fixture not loaded")
    ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true })
      ws.addEventListener("error", reject, { once: true })
    })
    let nextId = 0
    const pending = new Map()
    ws.addEventListener("message", event => {
      const response = JSON.parse(event.data)
      pending.get(response.id)?.(response)
      pending.delete(response.id)
    })
    const evaluate = expression => new Promise(resolve => {
      const id = ++nextId
      pending.set(id, resolve)
      ws.send(JSON.stringify({ id, method: "Runtime.evaluate",
        params: { expression, returnByValue: true } }))
    }).then(response => response.result?.result?.value)
    for (let i = 0; i < 30 && await evaluate("document.readyState") !== "complete"; i++)
      await pause(100)
    const actual = JSON.parse(await evaluate(`JSON.stringify(
      ["legacy","status"].map(id => {
        const group = document.getElementById(id)
        const weight = selector => getComputedStyle(group.querySelector(selector)).fontWeight
        return { id, header: weight(".tool-header"), label: weight(".tool-title"),
          filename: weight(".read-tool__path"), range: weight(".read-tool__range") }
      })
    )`))
    assert.deepEqual(actual, [
      { id: "legacy", header: "400", label: "400", filename: "400", range: "400" },
      { id: "status", header: "500", label: "500", filename: "500", range: "500" },
    ])
  } finally {
    ws?.close()
    browser.kill()
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {})
  }
})
