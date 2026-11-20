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
    const composer = path.join(root, "package/chat-ui-react/src/presentation/chat_container/composer.public.tsx").replaceAll("\\", "/")
    const selectionCore = path.join(root, "package/composer-selection-core/src/index.ts").replaceAll("\\", "/")
    // Resolve React and React DOM from the Composer's own package; mixing in
    // a different workspace copy causes invalid-hook-call failures.
    const react = require.resolve("react", { paths: [path.dirname(composer)] }).replaceAll("\\", "/")
    const reactDom = require.resolve("react-dom/client", { paths: [path.dirname(composer)] }).replaceAll("\\", "/")
    fs.writeFileSync(path.join(directory, "fixture.tsx"), `
import { createElement } from ${JSON.stringify(react)}
import { createRoot } from ${JSON.stringify(reactDom)}
import { ChatComposer } from ${JSON.stringify(composer)}
import * as selectionCore from ${JSON.stringify(selectionCore)}
const probe = window.probe = { sent: [], running: true, sendId: 'first', rejectStop: false }
probe.errors = []
window.addEventListener('error', event => probe.errors.push(event.message + ' ' +
  (event.error?.stack || JSON.stringify(event.error))))
window.addEventListener('unhandledrejection', event => probe.errors.push(String(event.reason)))
const root = createRoot(document.getElementById("root"))
probe.render = () => root.render(createElement("div", { className: "hh-chat-container" },
  createElement(ChatComposer, { selectionCore, composerItems: [
    { kind: 'model', id: 'model_id', label: 'Model', models: [
      { model_id: 'fixture', name: 'Fixture', provider: 'test', context_limit: 8000 },
    ] },
  ], canCancel: probe.running,
    activeSession: probe.running ? { sendId: probe.sendId } : null,
    pinToBottom() {}, inputBuffer: { push(input) {
      probe.sent.push(input)
      return Promise.resolve(input.text === '/cancel' && probe.rejectStop ? false : true)
    } },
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
        const send = () => document.querySelector('.chat-composer__send')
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
          'Typing must replace Stop with ONE enabled Send: ' + [...controls()].map(x => x.outerHTML).join(' / ')
          + ' value=' + edit.value + ' errors=' + JSON.stringify(window.probe.errors))
        send().click(); await pause(); await pause()
        check(window.probe.sent.length === 1 && window.probe.sent[0].text === 'Can thiệp tiếp',
          'Send must forward the exact typed input, without /cancel')
        check(controls().length === 1 && !!stop() && !send(),
          'After accepted text clears, SAME action slot must restore Stop')
        stop().click(); await pause()
        check(window.probe.sent.length === 2 && window.probe.sent[1].text === '/cancel',
          'Stop must send exactly the existing cancel command')
        const busyStop = () => document.querySelector('.chat-composer__cancel')
        check(busyStop()?.disabled && busyStop().getAttribute('aria-busy') === 'true'
          && !!busyStop().querySelector('.chat-composer__send-spinner'),
          'Stop must immediately become a disabled spinner, not an active Stop button')
        busyStop().click(); await pause()
        check(window.probe.sent.length === 2, 'Repeated Stop cannot dispatch duplicate Cancel')
        // The native Cancel row may already say "completed", while Host is
        // still settling the Session. A rerender must preserve the waiting button.
        window.probe.render(); await pause()
        check(busyStop()?.disabled && !!busyStop().querySelector('.chat-composer__send-spinner'),
          'Accepted Cancel must stay locked until Session activity actually ends')
        window.probe.running = false; window.probe.render(); await pause()
        check(controls().length === 1 && !!send() && !stop(),
          'Idle must show only Send, never Stop')
        window.probe.running = true; window.probe.sendId = 'second'
        window.probe.rejectStop = true; window.probe.render(); await pause()
        check(!!stop() && !busyStop().disabled, 'Next Session must start with an unlocked Stop')
        stop().click(); await pause()
        check(!!stop() && !busyStop().disabled && !busyStop().querySelector('.chat-composer__send-spinner'),
          'Rejected Stop must unlock for a retry')
        window.probe.rejectStop = false
        stop().click(); await pause()
        check(busyStop().disabled && !!busyStop().querySelector('.chat-composer__send-spinner'),
          'Retry must enter waiting state again')
        window.probe.sendId = 'third'; window.probe.render(); await pause()
        check(!!stop() && !busyStop().disabled, 'New active send ID must never inherit prior Stop lock')
        return true
      })()`)
      assert.equal(result, true)
      console.log("COMPOSER_SINGLE_ACTION_PASS: Stop locks with spinner until Session exit, rejects unlock, new Send clears lock")
    } finally { win.destroy() }
  })().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
}
