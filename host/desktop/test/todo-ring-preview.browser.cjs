/* Check real Chromium geometry of the current Todo source, without a stale preview server. */
const assert = require("node:assert/strict")
const path = require("node:path")
const fs = require("node:fs")
const root = path.resolve(__dirname, "../../..")
if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const directory = fs.mkdtempSync(path.join(root, "package/chat-workspace/.verify-todo-ring-"))
  try {
    const source = path.join(root, "package/chat-workspace/src/presentation/tools/todo_write/todo_popup.tsx")
      .replaceAll("\\", "/")
    fs.writeFileSync(path.join(directory, "fixture.tsx"), `
import { createElement } from "react"
import { createRoot } from "react-dom/client"
import { TodoWritePopup } from "${source}"
createRoot(document.getElementById("root")).render(createElement(TodoWritePopup, {
  tasks: [
    { content: "Hoàn thành", status: "completed", priority: "high" },
    { content: "Đang thực hiện", status: "in_progress", priority: "medium" },
    { content: "Chưa bắt đầu", status: "pending", priority: "low" },
  ],
}))
`)
    const compiled = spawnSync("bun", ["build", path.join(directory, "fixture.tsx"),
      "--target=browser", "--outdir", directory], { cwd: root, encoding: "utf8", windowsHide: true })
    if (compiled.error) throw compiled.error
    assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr)
    fs.writeFileSync(path.join(directory, "index.html"),
      '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="./fixture.css">' +
      '<style>body{background:#101010;margin:24px;color:#ddd}#root{width:480px}' +
      '.hh-chat-container{--md-text:#ddd;--md-composer:#292929;--hh-interface-font:Arial,sans-serif}</style>' +
      '<div id="root" class="hh-chat-container"></div><script type="module" src="./fixture.js"></script>')
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const result = spawnSync(require("electron"), [__filename, directory], {
      cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 30000,
    })
    if (result.error) console.error(result.error)
    process.exitCode = result.status ?? 1
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
  process.exit(process.exitCode ?? 1)
}
const { app, BrowserWindow } = require("electron")
app.commandLine.appendSwitch("disable-gpu")
async function run() {
  await app.whenReady()
  const win = new BrowserWindow({ width: 1200, height: 820, show: false,
    webPreferences: { backgroundThrottling: false } })
  try {
    await win.loadFile(path.join(process.argv[2], "index.html"))
    const result = await win.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
      for (let i = 0; i < 80 && document.querySelectorAll(".todo-write-popup__ring").length !== 3; i++) await sleep(100)
      const props = el => {
        const rect = el.getBoundingClientRect()
        const cs = getComputedStyle(el)
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height,
          cx: rect.x + rect.width / 2, cy: rect.y + rect.height / 2,
          fontSize: cs.fontSize }
      }
      const slots = [...document.querySelectorAll(".todo-write-popup__slot")]
      return { slots: slots.map(slot => ({
        slot: props(slot),
        ring: props(slot.querySelector(".todo-write-popup__ring")),
        tick: slot.querySelector(".todo-write-popup__tick") ?
          { markup: slot.querySelector(".todo-write-popup__tick").getAttribute("d"),
            stroke: getComputedStyle(slot.querySelector(".todo-write-popup__tick")).stroke } : null,
      })),
      circleCount: document.querySelectorAll(".todo-write-popup__ring circle").length,
      digitCount: document.querySelectorAll(".todo-write-popup__digit,.todo-write-popup__badge").length }
    })()`)
    console.log("TODO_RING_GEOMETRY", JSON.stringify(result, null, 2))
    assert.equal(result.slots.length, 3)
    assert.equal(result.circleCount, 3)
    assert.equal(result.digitCount, 0)
    for (const item of result.slots) {
      // Desktop preview may be scaled by an ancestor (layout animation/zoom).
      assert(Math.abs(item.slot.width - 24) < 0.5)
      assert(Math.abs(item.slot.height - 24) < 0.5)
      assert(Math.abs(item.ring.width - item.slot.width * 21 / 24) < 0.1)
      assert(Math.abs(item.ring.height - item.slot.height * 21 / 24) < 0.1)
      assert(Math.abs(item.ring.cx - item.slot.cx) < 0.1)
      assert(Math.abs(item.ring.cy - item.slot.cy) < 0.1)
    }
    assert.equal(result.slots[0].tick.stroke, "rgb(208, 209, 212)")
    assert.equal(result.slots.slice(1).filter(item => item.tick !== null).length, 0)
    if (process.env.HH_TODO_RING_SCREENSHOT === "1") {
      const { writeFileSync } = require("node:fs")
      await new Promise(resolve => setTimeout(resolve, 1000))
      await win.webContents.capturePage()
      const first = await win.webContents.executeJavaScript(`(() => {
        const rect = document.querySelector('.todo-write-popup__slot').getBoundingClientRect()
        return { x: rect.x, y: rect.y }
      })()`)
      const crop = await win.webContents.capturePage({
        x: Math.max(0, Math.floor(first.x - 28)),
        y: Math.max(0, Math.floor(first.y - 24)), width: 450, height: 138,
      })
      writeFileSync(path.resolve(__dirname, "todo-ring-preview-crop.png"), crop.toPNG())
    }
  } finally {
    win.destroy()
    app.quit()
  }
}
run().catch(err => { console.error(err); app.exit(1) })
