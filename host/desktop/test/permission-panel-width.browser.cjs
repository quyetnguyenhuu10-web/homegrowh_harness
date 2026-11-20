/* Isolated real DOM geometry regression; no production server required. */
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const root = path.resolve(__dirname, "../../..")
if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const audit = path.join(root, ".verify-audit")
  fs.mkdirSync(audit, { recursive: true })
  const directory = fs.mkdtempSync(path.join(audit, "permission-panel-width-"))
  const source = path.join(root, "package/chat-ui-react/src/presentation/chat_container").replaceAll("\\", "/")
  try {
    fs.writeFileSync(path.join(directory, "fixture.tsx"), `
import { createElement, useMemo, useState } from "react"
import { createRoot } from "react-dom/client"
import { ChatContainer, createChatRenderBuffer, createChatActivityBuffer } from "${source}/container.public.tsx"
import { filesystemPermissionOptions, hostLoopbackPermissionOptions } from "${source}/permission_options.ts"
function Fixture() {
  const [active, setActive] = useState(true)
  window.setFixtureSession = setActive
  return createElement(ChatContainer, {
  activityBuffer: createChatActivityBuffer("Đang gọi mô hình"),
  renderBuffer: useMemo(() => createChatRenderBuffer([
    ...Array.from({ length: 12 }, (_, index) => ({ id: "history-" + index, type: "reply", content: "History paragraph. ".repeat(100) })),
    { id: "user", inputId: "send", type: "user", content: "Priority regression" },
    { id: "todo", type: "tool", name: "todowrite", payload: { success: true,
      todos: [{ content: "Keep the tray attached", status: "in_progress", priority: "high" }] } },
    { id: "approval", type: "tool", name: "RequestWorkspaceAccess", callId: "call",
      payload: { path: "outside", status: "running" } },
  ]), []), inputBuffer: { push() {} },
  activeSession: active ? { sendId: "send", startedAtMs: Date.now(), prompt: "Priority regression" } : undefined,
  pendingWorkspaceAccess: [{ requestId: "request", conversationId: "fixture", sendId: "send",
    toolCallId: "call", path: "outside", reason: "Check layer priority" }], onWorkspaceAccessDecision() {},
  composerItems: [
    { id: "filesystem_mode", label: "Tệp", placement: "permission", options: filesystemPermissionOptions },
    { id: "access", label: "Mạng", placement: "permission", options: [{ label: "Tắt", value: "none" }] },
    { id: "host_loopback", label: "Máy cục bộ", placement: "permission", options: hostLoopbackPermissionOptions },
  ],
  addPanelItems: [{ id: "fixture", label: "Action", icon: "plus" }], onAddPanelSelect() {},
  })
}
createRoot(document.getElementById("root")).render(createElement(Fixture))
`)
    const build = spawnSync("bun", ["build", path.join(directory, "fixture.tsx"), "--target=browser", "--outdir", directory],
      { cwd: root, encoding: "utf8", windowsHide: true })
    if (build.error) throw build.error
    assert.equal(build.status, 0, build.stdout + build.stderr)
    fs.writeFileSync(path.join(directory, "index.html"), '<!doctype html><link rel="stylesheet" href="./fixture.css"><style>html,body{margin:0}#root{height:700px;display:flex;flex-direction:column}</style><div id="root"></div><script type="module" src="./fixture.js"></script>')
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const run = spawnSync(require("electron"), [__filename, directory],
      { cwd: root, env, stdio: "inherit", windowsHide: true, timeout: 45000 })
    if (run.error) throw run.error
    process.exitCode = run.status ?? 1
  } finally { fs.rmSync(directory, { recursive: true, force: true }) }
} else {
  const { app, BrowserWindow } = require("electron")
  app.disableHardwareAcceleration()
  const run = async () => {
    await app.whenReady()
    const win = new BrowserWindow({ show: false, width: 1200, height: 850,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } })
    win.webContents.on('console-message', (_, level, message) => console.log('PERMISSION_FIXTURE_CONSOLE', level, message))
    win.webContents.on('did-fail-load', (_, errorCode, errorDescription, url) => console.error('PERMISSION_FIXTURE_LOAD_FAIL', errorCode, errorDescription, url))
    try {
      await win.loadFile(path.join(process.argv[2], "index.html"))
      for (const [viewport, container] of [[1200, 1200], [650, 650], [420, 420], [1200, 480]]) {
        win.setContentSize(viewport, 850)
        const results = await win.webContents.executeJavaScript(`(async () => {
          const pause = () => new Promise(done => setTimeout(done, 30))
          for (let i = 0; i < 100 && !document.querySelector('.chat-composer__sandbox'); i++) await pause()
          document.getElementById('root').style.width = '${container}px'
          await pause()
          const bounds = node => { if (!node) throw Error('Missing expected DOM element. Rendered shell: ' + document.body.innerHTML.slice(0, 800)); const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width } }
          const composer = bounds(document.querySelector('.chat-composer'))
          const add = document.querySelector('.chat-composer__add')
          add.click(); await pause()
          const plus = bounds(document.querySelector('.composer-add-panel'))
          add.click(); await pause()
          const panels = []
          const accessButton = document.querySelector('.chat-composer__sandbox')
          accessButton.click(); await pause()
          const panel = document.querySelector('.composer-popover--access')
          const tabs = [...panel.querySelectorAll('.composer-permission__tab')]
          if (tabs.length !== 3) throw Error('Missing one of the three permission tabs')
          for (const tab of tabs) {
            tab.click(); await pause()
            const current = document.querySelector('.composer-popover--access')
            panels.push({ label: tab.textContent.trim(), ...bounds(current),
              summary: current.querySelectorAll('.composer-permission__summary-value').length,
              dividers: current.querySelectorAll('.composer-permission__separator').length,
              background: getComputedStyle(current).backgroundColor,
              footer: current.querySelector('.composer-permission__summary').textContent.trim(),
              selectedTabs: current.querySelectorAll('.composer-permission__tab[aria-selected="true"]').length })
          }
          accessButton.click(); await pause()
          // Let tray arrival finish before comparing vertical coordinates.
          await new Promise(done => setTimeout(done, 300))
          const rect = selector => document.querySelector(selector).getBoundingClientRect()
          const transcript = document.querySelector('.chat-transcript')
          // Neither a pinned tail nor a manually selected reading position may
          // move when Session activity changes; the removed status bar must not reappear.
          const geometry = () => ({
            container: rect('.hh-chat-container').toJSON(),
            viewport: transcript.getBoundingClientRect().toJSON(),
            top: transcript.scrollTop, total: transcript.scrollHeight,
            padding: getComputedStyle(document.querySelector('.transcript-inner')).paddingBottom,
          })
          for (const fraction of [1, .4]) {
            transcript.scrollTop = transcript.scrollHeight * fraction
            transcript.dispatchEvent(new Event('scroll', { bubbles: true }))
            await pause()
            const before = geometry()
            for (const visible of [false, true]) {
              window.setFixtureSession(visible)
              await new Promise(done => setTimeout(done, 300))
              const after = geometry()
              if (JSON.stringify(before) !== JSON.stringify(after))
                throw Error('Session activity moved chat geometry/scroll at ' + fraction + ': ' + JSON.stringify({ before, after }))
            }
          }
          transcript.scrollTop = transcript.scrollHeight
          transcript.dispatchEvent(new Event('scroll', { bubbles: true }))
          await pause()
          const viewportHeight = transcript.clientHeight
          const tailPadding = Number.parseFloat(getComputedStyle(document.querySelector('.transcript-inner')).paddingBottom)
          const dockHeight = rect('.chat-composer-dock').height
          const barY = rect('.composer-tool-tray__bar').top
          const inputY = rect('.chat-composer').top
          const verify = (condition, message) => { if (!condition) throw Error(message) }
          verify(rect('.activity-row').bottom + 20 <= barY, 'Bottom activity text is covered by the upper pill bar')
          verify(tailPadding >= dockHeight + 23, 'Transcript padding omits the measured upper pill bar')
          verify(!document.querySelector('.composer-session-bar'), 'Removed Session strip reappeared')
          const attached = () => {
            verify(transcript.clientHeight === viewportHeight, 'Overlay changed the scroll viewport height')
            verify(Math.abs(Number.parseFloat(getComputedStyle(document.querySelector('.transcript-inner')).paddingBottom) - tailPadding) <= 1,
              'Todo/approval expansion changed transcript tail padding')
            verify(Math.abs(rect('.chat-composer').top - inputY) <= 1, 'Popup moved the composer')
            verify(Math.abs(rect('.composer-tool-tray__bar').top - barY) <= 1, 'Popup displaced the pill bar')
            verify(Math.abs(rect('.chat-composer-dock').height - dockHeight) <= 1, 'Tool popup inflated menu anchor/dock')
            verify(Math.abs(rect('.composer-tool-tray__bar').bottom - rect('.chat-composer').top - 11) <= 1,
              'Upper pill bar no longer underlaps the composer by 11px')
          }
          const topmost = (selector, menu) => {
            const r = rect(selector), m = menu.getBoundingClientRect()
            const left = Math.max(r.left, m.left), right = Math.min(r.right, m.right)
            const top = Math.max(r.top, m.top), bottom = Math.min(r.bottom, m.bottom)
            verify(right > left && bottom > top, 'Menu must overlap ' + selector + ' to exercise priority')
            const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2)
            verify(!!hit && menu.contains(hit), 'Menu was covered by ' + selector)
          }
          for (const launcher of [add, ...document.querySelectorAll('.chat-composer__sandbox')]) {
            launcher.click(); await pause()
            const menu = document.querySelector('.composer-add-panel, .composer-popover--access')
            verify(getComputedStyle(menu).boxShadow !== '', 'Menu failed to render its layered surface')
            const menuY = menu.getBoundingClientRect().top
            attached(); topmost('.composer-tool-tray__bar', menu)
            const toggles = [...document.querySelectorAll('.composer-tool-pill__item')]
            verify(toggles.length === 2, 'Both Todo and approval are needed for the regression')
            for (const toggle of toggles) {
              toggle.click(); await new Promise(done => setTimeout(done, 300))
              attached()
              verify(Math.abs(menu.getBoundingClientRect().top - menuY) <= 1, 'Tool popup pushed the open menu away')
              topmost('.composer-tool-tray__bar', menu)
            }
            for (const popup of document.querySelectorAll('.composer-tool-tray__popup[data-open="true"]')) {
              const r = popup.getBoundingClientRect(), m = menu.getBoundingClientRect()
              const left = Math.max(r.left, m.left), right = Math.min(r.right, m.right)
              const top = Math.max(r.top, m.top), bottom = Math.min(r.bottom, m.bottom)
              if (right > left && bottom > top) {
                const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2)
                verify(!!hit && menu.contains(hit), 'An open tool panel covered the menu')
              }
            }
            for (const toggle of toggles) toggle.click()
            await new Promise(done => setTimeout(done, 300))
            launcher.click(); await pause()
          }
          // The + and permission panel intentionally exclude each other.
          accessButton.click(); await pause()
          verify(accessButton.getAttribute('aria-expanded') === 'true', 'Permission picker did not open')
          add.click(); await pause()
          verify(!!document.querySelector('.composer-add-panel'), '+ panel did not open')
          verify(accessButton.getAttribute('aria-expanded') === 'false', 'Opening + must close permission panel')
          add.click(); await pause()
          verify(!document.querySelector('.composer-add-panel'), '+ panel did not close')
          verify(accessButton.getAttribute('aria-expanded') === 'false' && !document.querySelector('.composer-popover--access'),
            'Closing + must not reopen the permission panel')
          return { composer, plus, panels, overlayPriority: true, exclusiveMenus: true }
        })()`)
        assert.equal(results.panels.length, 3)
        assert.equal(results.exclusiveMenus, true)
        assert(results.panels.every(panel => panel.summary === 3 && panel.selectedTabs === 1
          && panel.dividers === 2 && panel.background === 'rgb(42, 42, 42)'),
          "Shared panel must match the composer surface and show three slash-separated live values")
        for (const panel of [results.plus, ...results.panels]) {
          assert(Math.abs(panel.left - results.composer.left) <= 1, "Left edge must align: " + JSON.stringify(results))
          assert(Math.abs(panel.right - results.composer.right) <= 1, "Right edge must align: " + JSON.stringify(results))
        }
        console.log("PERMISSION_PANEL_WIDTH", JSON.stringify({ viewport, container, ...results }))
      }
    } finally { win.destroy() }
    return true
  }
  run().then(() => app.exit(0), cause => { console.error(cause); app.exit(1) })
}
