/* Real React/DOM regression for attach-time uploads; no backend or transport changes. */
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const root = path.resolve(__dirname, "../../..")
if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  fs.mkdirSync(path.join(root, ".verify-audit"), { recursive: true })
  const directory = fs.mkdtempSync(path.join(root, ".verify-audit/composer-image-upload-"))
  try {
    const composer = path.join(root, "package/chat-workspace/src/presentation/chat_container/composer.public.tsx").replaceAll("\\", "/")
    const fixture = path.join(directory, "fixture.tsx")
    fs.writeFileSync(fixture, `
import { createElement } from "react"
import { createRoot } from "react-dom/client"
import { ChatComposer } from ${JSON.stringify(composer)}
const calls = [], sends = [], errors = [], revoked = []
const revoke = URL.revokeObjectURL.bind(URL)
URL.revokeObjectURL = url => { revoked.push(url); revoke(url) }
const probe = window.probe = { calls, sends, errors, revoked, accepted: true }
const root = createRoot(document.getElementById("root"))
probe.unmount = () => root.unmount()
root.render(createElement("div", { className: "hh-chat-container" }, createElement(ChatComposer, {
  composerItems: [], pinToBottom() {},
  inputBuffer: { push(input) { sends.push(input); return Promise.resolve(probe.accepted) } },
  onImageError(message) { errors.push(message) },
  uploadImage(file, progress) {
    return new Promise((resolve, reject) => calls.push({ file, progress, resolve, reject }))
  },
})))
`)
    const built = spawnSync("bun", ["build", fixture, "--target", "browser", "--outdir", directory], {
      cwd: root, encoding: "utf8", windowsHide: true,
    })
    if (built.error) throw built.error
    assert.equal(built.status, 0, built.stdout + built.stderr)
    fs.writeFileSync(path.join(directory, "index.html"), '<!doctype html><div id="root"></div><script type="module" src="./fixture.js"></script>')
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const result = spawnSync(require("electron"), [__filename, directory], {
      cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 30000,
    })
    if (result.error) throw result.error
    process.exitCode = result.status ?? 1
  } finally { fs.rmSync(directory, { recursive: true, force: true }) }
} else {
  const { app, BrowserWindow } = require("electron")
  app.commandLine.appendSwitch("disable-gpu")
  const run = async () => {
    await app.whenReady()
    const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } })
    try {
      await win.loadFile(path.join(process.argv[2], "index.html"))
      const results = await win.webContents.executeJavaScript(`(async () => {
        const check = (condition, message) => { if (!condition) throw Error(message) }
        const sleep = () => new Promise(resolve => setTimeout(resolve, 20))
        for (let i = 0; i < 100 && !document.querySelector('input[type="file"]'); i++) await sleep()
        const probe = window.probe
        const picker = document.querySelector('input[type="file"]')
        const send = () => document.querySelector('[aria-label="Send message"]')
        const previews = () => document.querySelectorAll('.chat-composer__image')
        const file = name => new File(['png'], name, { type: 'image/png' })
        const data = files => { const value = new DataTransfer(); files.forEach(item => value.items.add(item)); return value }
        const select = files => { picker.files = data(files).files; picker.dispatchEvent(new Event('change', { bubbles: true })) }
        const asset = id => ({ id: id.repeat(64), mime: 'image/png', size: 3 })
        select([file('first.png'), file('second.png')])
        check(probe.calls.length === 2 && probe.sends.length === 0, 'Selection must upload immediately without Send')
        await sleep()
        check(!send().disabled, 'Send must be available while uploads are pending')
        check(!document.querySelector('.chat-composer__send-spinner'), 'Send spinner starts only after pressing Send')
        check(!document.querySelector('textarea').disabled, 'Typing must remain available before pressing Send')
        probe.accepted = false
        send().click()
        document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        await sleep()
        check(send().disabled && !!document.querySelector('.chat-composer__send-spinner'), 'One click must show the waiting spinner and lock duplicate Sends')
        check(probe.sends.length === 0, 'Queued Send must wait for pending images')
        probe.calls[0].progress(1, 2)
        probe.calls[1].resolve(asset('b'))
        await sleep()
        check(document.querySelectorAll('.chat-composer__image-loading').length === 1, 'Progress belongs to each image')
        check(document.querySelector('.chat-composer__image-loading').textContent.includes('50%'), 'Upload progress must render before Send')
        check(probe.sends.length === 0, 'Partial completion must not send a subset')
        probe.calls[0].resolve(asset('a'))
        await sleep()
        check(probe.sends.length === 1, 'Completing every upload must automatically send exactly once')
        check(!send().disabled && !document.querySelector('.chat-composer__send-spinner'), 'Host rejection must release the Send lock')
        check(previews().length === 2, 'Host rejection must retain drafts')
        probe.accepted = true
        send().click(); await sleep()
        check(probe.calls.length === 2 && probe.sends.length === 2, 'Send/retry must not upload again')
        check(JSON.stringify(probe.sends[1].images) === JSON.stringify([asset('a'), asset('b')]), 'Send must retain selection order and Host attachment IDs')
        check(previews().length === 0 && probe.revoked.length === 2, 'Successful Send must release draft previews')

        // The requested 10-image case: six ready, four still uploading.
        select(Array.from({ length: 10 }, (_, i) => file('ten-' + i + '.png')))
        for (let i = 0; i < 6; i++) probe.calls[i + 2].resolve(asset(String(i)))
        await sleep()
        check(!send().disabled, 'Six of ten ready must still allow pressing Send')
        send().click(); await sleep()
        check(send().disabled && !!document.querySelector('.chat-composer__send-spinner'), 'Ten-image Send must wait with a spinner')
        for (let i = 6; i < 9; i++) probe.calls[i + 2].resolve(asset(String(i)))
        await sleep()
        check(probe.sends.length === 2, 'Nine of ten ready must not send')
        probe.calls[11].resolve(asset('9')); await sleep()
        check(probe.sends.length === 3 && probe.sends[2].images.length === 10, 'Last image must auto-send the entire ten-image batch once')
        check(probe.calls.length === 12 && previews().length === 0, 'Ten-image Send must reuse existing uploads')

        select([file('bad.png')]); await sleep(); send().click(); await sleep()
        probe.calls[12].reject(Error('Upload failed precisely')); await sleep()
        check(send().disabled && !document.querySelector('.chat-composer__send-spinner')
          && probe.errors.at(-1) === 'Upload failed precisely' && probe.sends.length === 3,
          'Upload failure must cancel the queued Send, stop the spinner and report its error')
        document.querySelector('[aria-label="Xóa ảnh bad.png"]').click(); await sleep()
        check(!document.querySelector('[role="alert"]'), 'Removing failed image must clear its error')
        select([file('late.png')]); await sleep()
        document.querySelector('[aria-label="Xóa ảnh late.png"]').click(); await sleep()
        probe.calls[13].progress(3, 3); probe.calls[13].resolve(asset('c')); await sleep()
        check(previews().length === 0, 'Late completion must not restore a removed draft')

        const area = document.querySelector('.composer-area')
        area.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data([file('paste.png')]), bubbles: true }))
        area.dispatchEvent(new DragEvent('drop', { dataTransfer: data([file('drop.png')]), bubbles: true, cancelable: true }))
        check(probe.calls.length === 16, 'Paste and drop must upload immediately too')
        await sleep()
        select(Array.from({ length: 11 }, (_, i) => file('excess-' + i + '.png')))
        check(probe.calls.length === 16, 'Over-limit selection must not start any extra uploads')
        send().click(); await sleep()
        check(!!document.querySelector('.chat-composer__send-spinner'), 'Unmount scenario must have a queued Send')
        const priorErrors = probe.errors.length
        probe.unmount()
        probe.calls[14].reject(Error('Late unmounted failure')); probe.calls[15].resolve(asset('d')); await sleep()
        check(probe.errors.length === priorErrors, 'Unmounted uploads must not report into another conversation')
        check(probe.revoked.length === 16, 'Remove and unmount must release all remaining previews')
        check(probe.sends.length === 3, 'An unmounted conversation must cancel its queued Send')
        return { immediate: true, noReupload: true, errors: true, cleanup: true, pasteDrop: true }
      })()`)
      assert.deepEqual(results, { immediate: true, noReupload: true, errors: true, cleanup: true, pasteDrop: true })
      console.log("Composer attach-time image upload, progress, Send/retry and cleanup PASS")
    } finally { win.destroy() }
  }
  run().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
}
