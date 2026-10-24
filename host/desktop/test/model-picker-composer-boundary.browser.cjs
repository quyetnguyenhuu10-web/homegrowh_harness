/* Electron DOM regression: model/reasoning stay open through selection and
 * clicks inside the composer. Only the model trigger or outside-composer
 * pointerdown may dismiss the model panel.
 */
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const root = path.resolve(__dirname, "../../..")

if (!process.versions.electron) {
  // Share the exact React instance used by ChatComposer; a fixture under the
  // repo root would resolve a second React copy through root/node_modules.
  const directory = fs.mkdtempSync(path.join(root, "package/chat-workspace/.verify-audit-model-picker-"))
  const source = path.join(root, "package/chat-workspace/src/presentation/chat_container").replaceAll("\\", "/")
  try {
    fs.writeFileSync(path.join(directory, "fixture.tsx"), `
import { createElement } from "react"
import { createRoot } from "react-dom/client"
import { ChatComposer } from "${source}/composer.public.tsx"
const models = [
  { model_id: "alpha", name: "Model Alpha", provider: "A", context_limit: 32000 },
  { model_id: "beta", name: "Model Beta", provider: "B", context_limit: 64000 },
]
window.modelChanges = []
window.fixtureLoading = () => {}
function Fixture() {
  const [loading, setLoading] = React.useState(false)
  window.fixtureLoading = setLoading
  return createElement(ChatComposer, {
    composerItems: [
      { kind: "model", id: "model_id", label: "Model", models },
      { id: "reasoning_effort", label: "Reasoning", options: [
        { label: "Low", value: "low" }, { label: "High", value: "high" },
      ] },
      { id: "filesystem_mode", label: "Tệp", placement: "permission",
        options: [{ label: "Trong thư mục", value: "workspace" }] },
    ],
    inputBuffer: { push() {} }, pinToBottom() {}, loading,
    onModelSelectionChange: value => window.modelChanges.push(value),
    addPanelItems: [{ id: "attachment", label: "Attach", icon: "plus" }],
    onAddPanelSelect() {},
  })
}
import * as React from "react"
createRoot(document.getElementById("root")).render(createElement(Fixture))
`)
    const { spawnSync } = require("node:child_process")
    const build = spawnSync("bun", ["build", path.join(directory, "fixture.tsx"),
      "--target=browser", "--outdir", directory],
    { cwd: root, encoding: "utf8", windowsHide: true })
    if (build.error) throw build.error
    assert.equal(build.status, 0, build.stdout + build.stderr)
    fs.writeFileSync(path.join(directory, "index.html"),
      '<!doctype html><meta charset="utf-8">' +
      '<link rel="stylesheet" href="./fixture.css">' +
      '<style>html,body{margin:0;height:100%;background:#101010}' +
      '#root{height:700px;display:flex;flex-direction:column;justify-content:end}' +
      '#outside{height:60px;background:#303030}</style>' +
      '<div id="outside">Outside composer</div>' +
      '<div id="root" class="hh-chat-container"></div>' +
      '<script type="module" src="./fixture.js"></script>')
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const test = spawnSync(require("electron"), [__filename, directory],
      { cwd: root, env, stdio: "inherit", windowsHide: true, timeout: 45000 })
    if (test.error) throw test.error
    process.exitCode = test.status ?? 1
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
} else {
  const { app, BrowserWindow } = require("electron")
  app.disableHardwareAcceleration()
  async function run() {
    await app.whenReady()
    const win = new BrowserWindow({ show: false, width: 1100, height: 800,
      webPreferences: { sandbox: true, contextIsolation: true,
        nodeIntegration: false, backgroundThrottling: false } })
    try {
      await win.loadFile(path.join(process.argv[2], "index.html"))
      const result = await win.webContents.executeJavaScript(`(async () => {
        const wait = ms => new Promise(done => setTimeout(done, ms))
        const until = async (predicate, text) => {
          for (let n = 0; n < 100; n++) {
            if (predicate()) return
            await wait(40)
          }
          throw Error('Timeout ' + text + ' ' + JSON.stringify({ root: document.getElementById('root')?.innerHTML?.slice(0, 500), scripts: [...document.scripts].map(s => s.src) }))
        }
        await until(() => document.querySelector('.chat-composer__model'), 'composer')
        const model = () => document.querySelector('.chat-composer__model')
        const panel = () => document.querySelector('.model-dropup')
        const isOpen = () => panel() && !panel().hidden
        const pointer = element => element.dispatchEvent(new PointerEvent('pointerdown',
          { bubbles: true, composed: true, pointerType: 'mouse' }))
        const click = element => { pointer(element); element.click() }
        click(model())
        await until(() => isOpen() && panel().querySelectorAll('.model-dropup__option').length === 2,
          'initial model options')
        const originalPanel = panel()
        const beta = panel().querySelector('[data-model-id="beta"]')
        click(beta)
        await until(() => model().textContent.includes('Model Beta'), 'selected model label')
        const afterModel = isOpen() && panel() === originalPanel
        const reasoning = panel().querySelector('[aria-label="Mức suy luận: High"]')
        click(reasoning)
        await until(() => model().textContent.includes('High'), 'selected reasoning label')
        const afterReasoning = isOpen() && panel() === originalPanel
        click(document.querySelector('.chat-composer__input'))
        const afterInsideInput = isOpen()
        click(document.querySelector('.chat-composer__sandbox'))
        await wait(40)
        const afterInsidePermission = isOpen()
          && !!document.querySelector('.composer-popover--access')
        click(document.querySelector('.chat-composer__add'))
        await wait(40)
        const afterInsidePlus = isOpen()
          && !!document.querySelector('.composer-add-panel')
        const selected = panel().querySelector('.model-dropup__selected-model')
        click(selected)
        const afterInternalModelToggle = isOpen()
        click(selected)
        document.querySelector('.model-dropup').dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        const afterEscape = isOpen()
        window.fixtureLoading(true)
        await wait(50)
        const afterLoading = isOpen()
        window.fixtureLoading(false)
        await wait(50)
        click(document.getElementById('outside'))
        await until(() => !isOpen(), 'outside close')
        const afterOutside = !isOpen()
        click(model())
        await until(() => isOpen(), 'reopen')
        click(model())
        await until(() => !isOpen(), 'own selection close')
        return {
          afterModel, afterReasoning, afterInsideInput,
          afterInsidePermission, afterInsidePlus, afterInternalModelToggle,
          afterEscape, afterLoading, afterOutside, afterOwnToggle: !isOpen(),
          selections: window.modelChanges,
        }
      })()`)
      for (const key of ["afterModel", "afterReasoning", "afterInsideInput",
        "afterInsidePermission", "afterInsidePlus", "afterInternalModelToggle",
        "afterEscape", "afterLoading", "afterOutside", "afterOwnToggle"])
        assert.equal(result[key], true, key + " " + JSON.stringify(result))
      assert.deepEqual(result.selections, [
        { model_id: "beta", reasoning_effort: "low" },
        { model_id: "beta", reasoning_effort: "high" },
      ])
      console.log("PASS model/reasoning persist inside composer, close only on outside click or own model trigger")
    } finally {
      win.destroy()
    }
  }
  run().then(() => app.quit(), err => { console.error(err); app.exit(1) })
}
