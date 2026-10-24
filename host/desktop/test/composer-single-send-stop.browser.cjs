/* Real browser regression for a SINGLE active Session send/stop control. */
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const root = path.resolve(__dirname, "../../..")

if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  fs.mkdirSync(path.join(root, ".verify-audit"), { recursive: true })
  const directory = fs.mkdtempSync(path.join(root, ".verify-audit/composer-single-send-stop-"))
  try {
    const composer = path.join(root, "package/chat-workspace/src/presentation/chat_container/composer.public.tsx").replaceAll("\\", "/")
    // Resolve the very same React installation as Composer, not a second
    // root-level React bundled with the test fixture (invalid hook call).
    const react = require.resolve("react", { paths: [path.join(root, "package/chat-workspace")] }).replaceAll("\\", "/")
    const reactDom = require.resolve("react-dom/client", { paths: [path.join(root, "package/chat-workspace")] }).replaceAll("\\", "/")
    fs.writeFileSync(path.join(directory, "fixture.tsx"), `
import { createElement } from ${JSON.stringify(react)}
import { createRoot } from ${JSON.stringify(reactDom)}
import { ChatComposer } from ${JSON.stringify(composer)}
const probe = window.probe = { sent: [], running: true }
probe.errors = []
window.addEventListener('error', event => probe.errors.push(event.message))
window.addEventListener('unhandledrejection', event => probe.errors.push(String(event.reason)))
const root = createRoot(document.getElementById("root"))
probe.render = () => root.render(createElement("div", { className: "hh-chat-container" },
  createElement(ChatComposer, { composerItems: [], canCancel: probe.running,
    pinToBottom() {}, inputBuffer: { push(input) { probe.sent.push(input); return Promise.resolve(true) } },
  })))
probe.render()
`)
    const built = spawnSync("bun", ["build", path.join(directory, "fixture.tsx"),
      "--target", "browser", "--outdir", directory], { cwd: root, encoding: "utf8", windowsHide: true })
    if (built.error) throw built.error
    assert.equal(built.status, 0, built.stdout + built.stderr)
    fs.writeFileSync(path.join(directory, "index.html"), '<!doctype html><div id="root"></div><script type="module" src="./fixture.js"></script>')
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
    const result = spawnSync(require("electron"), [__filename, directory],
      { cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 30000 })
    if (result.error) throw result.error
    process.exitCode = result.status ?? 1
  } finally { fs.rmSync(directory, { recursive: true, force: true }) }
} else {
  const { app, BrowserWindow } = require("electron")
  app.commandLine.appendSwitch("disable-gpu")
  ;(async () => {
    await app.whenReady()
    const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } })
    try {
      await win.loadFile(path.join(process.argv[2], "index.html"))
      const result = await win.webContents.executeJavaScript(`(async () => {
        const pause = () => new Promise(resolve => setTimeout(resolve, 30))
        const check = (v, message) => { if (!v) throw Error(message) }
        for (let i = 0; i < 100 && !document.querySelector('.chat-composer__cancel'); i++) await pause()
        const controls = () => document.querySelectorAll('.chat-composer__cancel, .chat-composer__send')
        const stop = () => document.querySelector('[aria-label="Dừng phiên hiện tại"]')
        const send = () => document.querySelector('[aria-label="Send message"]')
        check(controls().length === 1 && !!stop() && !send(), 'Running + empty must show ONLY Stop: ' +
          [...controls()].map(node => node.outerHTML).join(' / ') + ' canCancel=' + window.probe.running
          + ' allButtons=' + [...document.querySelectorAll('button')].map(node => node.outerHTML.slice(0,140)).join(' || ')
          + ' footer=' + document.querySelector('.composer-bottom')?.outerHTML.slice(-1300)
          + ' errors=' + JSON.stringify(window.probe.errors)
          + ' body=' + document.body.innerHTML.slice(0,900))
        const edit = document.querySelector('textarea')
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
        setter.call(edit, 'Can thiệp tiếp'); edit.dispatchEvent(new Event('input', { bubbles: true }))
        await pause()
        check(controls().length === 1 && !stop() && !!send() && !send().disabled,
          'Typing must replace Stop with ONE enabled Send')
        send().click(); await pause(); await pause()
        check(window.probe.sent.length === 1 && window.probe.sent[0].text === 'Can thiệp tiếp',
          'Send must forward the exact typed input, without /cancel')
        check(controls().length === 1 && !!stop() && !send(),
          'After accepted text clears, SAME action slot must restore Stop')
        stop().click(); await pause()
        check(window.probe.sent.length === 2 && window.probe.sent[1].text === '/cancel',
          'Stop must send exactly the existing cancel command')
        window.probe.running = false; window.probe.render(); await pause()
        check(controls().length === 1 && !!send() && !stop(),
          'Idle must show only Send, never Stop')
        return true
      })()`)
      assert.equal(result, true)
      console.log("COMPOSER_SINGLE_ACTION_PASS: running empty Stop -> typing Send -> accepted Stop -> idle Send")
    } finally { win.destroy() }
  })().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
}
