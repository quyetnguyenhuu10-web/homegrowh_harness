import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { existsSync, readFileSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"

// The built SDK imports local JSON dictionaries, which Bun can load directly.
// Keep this Node test runner compatible with the rest of the SDK's test suite.
const rendered = (() => {
  const run = spawnSync("bun", ["-e", [
    'import { createElement } from "react"',
    'import { renderToStaticMarkup } from "react-dom/server"',
    'import { retryTool } from "./dist/presentation/tools/retry/render_retry.js"',
    'const state = status => ({ status, attempt: 2, maximum: 5, turnId: "turn-1" })',
    'const render = status => renderToStaticMarkup(retryTool(state(status)))',
    'const simultaneous = renderToStaticMarkup(createElement("div", null, retryTool(state("running")), retryTool(state("running"))))',
    'process.stdout.write(JSON.stringify({ running: render("running"), completed: render("completed"), failed: render("failed"), simultaneous }))',
  ].join("\n")], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8", windowsHide: true, timeout: 30000,
})
  assert.equal(run.status, 0, run.stderr || run.error?.message)
  return JSON.parse(run.stdout)
})()

const styles = readFileSync(fileURLToPath(new URL("../src/presentation/tools/styles.css", import.meta.url)), "utf8")
const original = readFileSync(fileURLToPath(new URL("../src/presentation/tools/retry/WifiFade.svg", import.meta.url)))

test("retry Wi-Fi and animated Wi-Fi Fade share the same optically centered icon slot", () => {
  const sharedSelector = /\.retry-tool \.tool-header > \.tool-indicator\s*\{([^}]+)\}/
  const alignment = styles.match(sharedSelector)?.[1]
  assert.ok(alignment, "Both retry icon states must use a shared alignment rule")
  assert.match(alignment, /align-self:\s*center/)
  assert.match(alignment, /transform:\s*translateY\(-2px\)/)
  for (const html of [rendered.running, rendered.completed, rendered.failed]) {
    assert.match(html, /<div class="tool-header"[^>]*>\s*<span class="tool-indicator"/)
  }
  assert.doesNotMatch(alignment, /animation:|stroke:|opacity:/,
    "Vertical positioning must not modify the original animated artwork")
})

test("ongoing native retry renders the original WifiFade paths as live SVG, not img", () => {
  const html = rendered.running
  assert.match(html, /data-status="running"/)
  assert.match(html, /<svg[^>]*class="retry-wifi-fade"[^>]*>/)
  assert.doesNotMatch(html, /<img\b/)
  const originalPaths = [...original.toString("utf8").matchAll(/<path\b[^>]*\bd="([^"]+)"/g)]
    .map(match => match[1])
  const renderedPaths = [...html.matchAll(/<path\b[^>]*\bd="([^"]+)"/g)]
    .map(match => match[1])
  assert.deepEqual(renderedPaths, originalPaths)
  assert.equal((html.match(/<animate\b/g) ?? []).length, 6)
  assert.doesNotMatch(html, /M2 2l20 20/)
  assert.equal(createHash("sha256").update(original).digest("hex"),
    "d82e87c8735606eed6949c302543df462f4948062033c6ecac38a33dd87f093f")
})

test("inline WifiFade retains the original six SMIL animations and recurring cycle", () => {
  const svg = original.toString("utf8")
  assert.equal((svg.match(/<path\b/g) ?? []).length, 3)
  assert.equal((svg.match(/<animate\b/g) ?? []).length, 6)
  assert.match(svg, /begin="0;SVGAiUxzdjl\.end\+0\.2s"/)
  assert.match(svg, /begin="SVGkbUu7KtW\.end"/)
  assert.match(svg, /begin="SVG2sZSgdIQ\.end"/)
  assert.equal((svg.match(/begin="SVGV9fG3lbe\.end\+0\.5s"/g) ?? []).length, 3)
  const animated = [...rendered.running.matchAll(/<animate\b[^>]*>/g)].map(match => match[0])
  const idOf = tag => tag.match(/\bid="([^"]+)"/)?.[1]
  const [low, lowFade, middle, , high] = [idOf(animated[0]), idOf(animated[1]), idOf(animated[2]), null, idOf(animated[4])]
  assert.ok(low && lowFade && middle && high)
  // Chromium's SMIL syncbase parser does not resolve React's usual `_R_1_`
  // prefixed IDs, although the initial `begin="0"` still plays. This exact
  // regression made only the lowest Wi-Fi band visible with no repeat cycle.
  for (const id of [low, lowFade, middle, high]) {
    assert.match(id, /^wifi[A-Za-z0-9]+SVG[A-Za-z0-9]+$/,
      "SMIL syncbase IDs must start with letters and contain no punctuation")
  }
  assert.ok(animated[0].includes(`begin="0;${lowFade}.end+0.2s"`))
  assert.ok(animated[2].includes(`begin="${low}.end"`))
  assert.ok(animated[4].includes(`begin="${middle}.end"`))
  for (const index of [1, 3, 5]) {
    assert.ok(animated[index].includes(`begin="${high}.end+0.5s"`))
    assert.match(animated[index], /dur="0\.1s"/)
  }
  for (const index of [0, 2, 4]) assert.match(animated[index], /dur="0\.25s"/)
  assert.match(styles, /\.retry-tool \.retry-wifi-fade\s*\{[^}]*color:\s*#b4b4b4/)
  assert.doesNotMatch(styles, /hh-retry-wifi-low|hh-retry-wifi-middle|hh-retry-wifi-high/)
})

test("retry completion restores Wi-Fi or Wi-Fi-slash, not the fade icon", () => {
  const completed = rendered.completed
  const failed = rendered.failed
  assert.match(completed, /data-status="completed"/)
  assert.match(completed, /M2 8\.8a15 15 0 0 1 20 0/)
  assert.doesNotMatch(completed, /<animate\b/)
  assert.match(failed, /data-status="failed"/)
  assert.match(failed, /M12 20h\.01M2 2l20 20/)
  assert.doesNotMatch(failed, /<animate\b/)
})

test("simultaneous retry indicators preserve independent animation IDs", () => {
  const html = rendered.simultaneous
  assert.equal((html.match(/<svg[^>]+class="retry-wifi-fade"/g) ?? []).length, 2)
  assert.equal((html.match(/<animate\b/g) ?? []).length, 12)
  const ids = [...html.matchAll(/<animate\b[^>]*\bid="([^"]+)"/g)].map(match => match[1])
  assert.equal(ids.length, 8)
  assert.equal(new Set(ids).size, 8)
})

test("actual Chromium animates all three Wi-Fi bands and repeats the original cycle", async t => {
  const chrome = [process.env.HH_CHROMIUM_PATH,
    process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, "Google/Chrome/Application/chrome.exe"),
    process.env["PROGRAMFILES(X86)"] && join(process.env["PROGRAMFILES(X86)"], "Microsoft/Edge/Application/msedge.exe"),
  ].find(path => path && existsSync(path))
  if (!chrome) { t.skip("Chromium is not installed on this test machine"); return }
  const dir = await mkdtemp(join(tmpdir(), "hh-retry-wifi-smil-"))
  const fixture = join(dir, "wifi-cycle.html")
  await writeFile(fixture, `<!doctype html><html><body>${rendered.running}</body></html>`)
  const child = spawn(chrome, ["--headless=new", "--no-sandbox", "--no-first-run",
    "--disable-gpu", "--disable-extensions", "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding", "--remote-debugging-port=0",
    `--user-data-dir=${dir}`, pathToFileURL(fixture).href], { stdio: "ignore", windowsHide: true })
  let ws
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
  try {
    let port
    for (let i = 0; i < 60; i++) {
      try { port = (await readFile(join(dir, "DevToolsActivePort"), "utf8")).split("\n")[0]; break }
      catch { await pause(100) }
    }
    assert.ok(port, "Chromium did not open its debugging port")
    let page
    for (let i = 0; i < 40; i++) {
      const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
      page = pages.find(candidate => candidate.type === "page" && candidate.url.includes("wifi-cycle.html"))
      if (page) break
      await pause(100)
    }
    assert.ok(page, "Chromium did not open the retry indicator fixture")
    ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true })
      ws.addEventListener("error", reject, { once: true })
    })
    let nextId = 0
    const pending = new Map()
    ws.addEventListener("message", event => {
      const response = JSON.parse(event.data)
      if (!pending.has(response.id)) return
      pending.get(response.id)(response)
      pending.delete(response.id)
    })
    const readOpacity = () => new Promise(resolve => {
      const id = ++nextId
      pending.set(id, resolve)
      ws.send(JSON.stringify({ id, method: "Runtime.evaluate", params: {
        expression: `JSON.stringify({time:document.querySelector('.retry-wifi-fade').getCurrentTime(), opacity:[...document.querySelectorAll('.retry-wifi-fade path')].map(path=>Number(getComputedStyle(path).opacity))})`,
        returnByValue: true,
      } }))
    }).then(response => JSON.parse(response.result.result.value))
    const observations = []
    for (let i = 0; i < 32; i++) {
      observations.push(await readOpacity())
      await pause(110)
    }
    const inCycle = cycle => observations.filter(observation =>
      Math.floor(observation.time / 1.55) === cycle)
    for (const cycle of [0, 1]) {
      const phases = inCycle(cycle)
      assert.ok(phases.some(v => v.opacity[1] > .7), `middle band missing in cycle ${cycle}`)
      assert.ok(phases.some(v => v.opacity[2] > .7), `high band missing in cycle ${cycle}`)
    }
  } finally {
    ws?.close()
    child.kill()
    await rm(dir, { force: true, recursive: true, maxRetries: 3, retryDelay: 100 }).catch(() => {})
  }
}, { timeout: 15000 })
