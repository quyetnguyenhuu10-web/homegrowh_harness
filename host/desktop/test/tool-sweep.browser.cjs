/* Chromium regression for Chat Workspace's real CSS sweep measurements.
 * Run: node host/desktop/test/tool-sweep.browser.cjs
 * Does not open the user's DB or start any Session/provider.
 */
const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { join, resolve } = require("node:path")
const root = resolve(__dirname, "../../..")

if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require("electron"), [__filename], {
    cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 45000,
  })
  if (result.error) console.error(result.error)
  process.exit(result.status ?? 1)
}

const { app, BrowserWindow } = require("electron")
app.commandLine.appendSwitch("disable-gpu")
app.commandLine.appendSwitch("disable-background-timer-throttling")

async function run() {
  await app.whenReady()
  const win = new BrowserWindow({ width: 1100, height: 400, show: false,
    paintWhenInitiallyHidden: true, webPreferences: { backgroundThrottling: false } })
  try {
    win.setPosition(-2000, -2000)
    win.showInactive()
    const css = [
      "plugins/chat-workspace/src/tools/styles.css",
      "plugins/chat-workspace/src/tools/summary/styles.css",
      "plugins/chat-workspace/src/tools/cancel/styles.css",
    ].map(file => readFileSync(join(root, file), "utf8")).join("\n")
    const html = `<!doctype html><meta charset="utf-8"><style>${css}</style>
      <div class="hh-chat-container" style="--chat-font-size:14px;--hh-interface-font:Arial">
        <div id="short" class="tool-sweep" data-tool-sweep="active">
          <span class="tool-heading__primary"><span class="tool-title">Read</span></span>
        </div>
        <div id="long" class="tool-sweep" data-tool-sweep="active">
          <span class="tool-heading__primary"><span class="tool-title">Read</span>
          <span class="tool-subject">D:/homegrowh_harness/plugins/chat-workspace/src/some-long-path.tsx</span></span>
        </div>
        <div id="summary" class="tool-sweep" data-tool-sweep="active">
          <span class="compaction-tool__title" data-text="Compressing context">Compressing context</span>
        </div>
        <div id="cancel" class="tool-sweep" data-tool-sweep="active">
          <span class="cancel-tool__text">Phiên đang dừng</span>
        </div>
      </div>`
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
    const result = await win.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
      await sleep(80)
      const animations = {}
      const details = {}
      for (const [id, name, selector] of [
        ["short","tool-heading-sweep",".tool-heading__primary"],
        ["long","tool-heading-sweep",".tool-heading__primary"],
        ["summary","compaction-title-scan",".compaction-tool__title"],
        ["cancel","cancel-text-scan",".cancel-tool__text"],
      ]) {
        const root = document.querySelector("#" + id)
        const animation = root.getAnimations({ subtree:true }).find(entry =>
          entry instanceof CSSAnimation && entry.animationName === name)
        const target = root.querySelector(selector)
        const width = target.getBoundingClientRect().width
        animations[id] = animation
        details[id] = { width, duration: animation?.effect?.getComputedTiming().duration,
          animation: animation?.animationName }
      }
      const animation = animations.short
      if (!animation) return { details, timing: null }
      const start = animation.currentTime
      await sleep(120)
      const running = animation.currentTime - start
      const before = animation.currentTime
      animation.updatePlaybackRate(2400 / 550)
      const afterRateChange = animation.currentTime
      await sleep(100)
      const finishing = animation.currentTime - afterRateChange
      return { details, timing: { running, finishing, deltaAtChange: afterRateChange - before } }
    })()`)
    for (const key of ["short", "long", "summary", "cancel"]) {
      assert.equal(result.details[key].animation, key === "summary" ? "compaction-title-scan"
        : key === "cancel" ? "cancel-text-scan" : "tool-heading-sweep")
      assert(Math.abs(result.details[key].duration - 2400) < 3, `${key}: incorrect CSS duration`)
    }
    assert(result.details.long.width > result.details.short.width * 2, "Measured heading widths did not differ")
    assert(result.timing?.running > 65, "The running CSS animation did not advance")
    assert(result.timing.finishing > result.timing.running * 2,
      `Completion did not accelerate the existing animation: ${JSON.stringify(result.timing)}`)
    assert(Math.abs(result.timing.deltaAtChange) < 55,
      `Completion restarted the animation instead of retaining its phase: ${JSON.stringify(result.timing)}`)
    console.log("PASS measured widths, 2.4s CSS passes, 4 heading families, in-place completion acceleration")
  } finally { win.destroy() }
}

void run().then(() => app.quit(), cause => { console.error(cause); app.exit(1) })
