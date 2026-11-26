/* Real Chromium regression; no user database, provider, Session or OS clipboard. */
const { resolve, join } = require("node:path")
const { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, rmSync } = require("node:fs")
const { createRequire } = require("node:module")
const { spawnSync } = require("node:child_process")
const root = resolve(__dirname, "../../../..")

if (!process.versions.electron) {
  const audit = join(root, ".verify-audit")
  mkdirSync(audit, { recursive: true })
  const temporary = mkdtempSync(join(audit, "copy-feedback-"))
  try {
    const build = spawnSync("bun", ["build", join(__dirname, "fixture.tsx"), "--target=browser", "--outdir", temporary],
      { cwd: root, windowsHide: true, stdio: "inherit" })
    if (build.error) throw build.error
    if (build.status !== 0) throw Error("Copy feedback fixture build failed")
    writeFileSync(join(temporary, "index.html"), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="./fixture.css"><div id="root"></div><script type="module" src="./fixture.js"></script>')
    const env = { ...process.env, HH_COPY_FEEDBACK_AUDIT: temporary }
    delete env.ELECTRON_RUN_AS_NODE
    const electron = createRequire(join(root, "host/desktop/package.json"))("electron")
    const child = spawnSync(electron, [__filename], { cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 45000 })
    if (child.error) throw child.error
    const report = join(temporary, "result.json")
    if (existsSync(report)) console.log(readFileSync(report, "utf8"))
    else console.error(`Electron did not produce a test report (status=${child.status}, signal=${child.signal})`)
    process.exitCode = child.status ?? 1
  } finally { rmSync(temporary, { recursive: true, force: true }) }
} else {
  const report = value => writeFileSync(join(process.env.HH_COPY_FEEDBACK_AUDIT, "result.json"), JSON.stringify(value))
  report({ status: "starting" })
  const { app, BrowserWindow } = require("electron")
  app.commandLine.appendSwitch("disable-gpu")
  void (async () => {
    await app.whenReady()
    const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } })
    try {
      await win.loadFile(join(process.env.HH_COPY_FEEDBACK_AUDIT, "index.html"))
      const result = await win.webContents.executeJavaScript("window.copyFeedbackRegression")
      report({ status: "passed", result })
    } finally { win.destroy() }
  })().then(() => app.exit(0), error => { report({ status: "failed", error: String(error?.stack ?? error) }); app.exit(1) })
}
