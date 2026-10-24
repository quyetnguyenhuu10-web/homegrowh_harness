/* Browser check of production-web 3094: independent localhost permission + Send payload. */
const assert = require("node:assert/strict")
const path = require("node:path")

if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require("electron"), [__filename], {
    cwd: path.resolve(__dirname, "../../.."), env, windowsHide: true,
    stdio: "inherit", timeout: 45000,
  })
  if (result.error) console.error(result.error)
  process.exit(result.status ?? 1)
}

const { app, BrowserWindow } = require("electron")
app.commandLine.appendSwitch("disable-gpu")

async function run() {
  await app.whenReady()
  const win = new BrowserWindow({ width: 1050, height: 780, show: false,
    webPreferences: { backgroundThrottling: false } })
  try {
    await win.loadURL("http://127.0.0.1:3094/")
    const result = await win.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
      for (let i = 0; i < 70 && !document.querySelector('.chat-composer__sandbox'); i++) await sleep(80)
      const buttons = () => [...document.querySelectorAll('.chat-composer__sandbox')]
      const labels = () => [...document.querySelectorAll('.composer-permission__summary-value')]
        .map(value => value.textContent.trim())
      const button = () => buttons()[0]
      const reveal = async () => {
        if (!document.querySelector('.composer-popover--access')) { button().click(); await sleep(65) }
        if (!document.querySelector('.composer-popover--access')) throw Error('Shared permission panel did not open')
      }
      const initial = { triggers: buttons().length, label: button()?.textContent.trim(), disabled: buttons().map(button => button.disabled),
        startupError: document.documentElement.dataset.desktopStartupError,
        banner: document.querySelector('[role="alert"]')?.innerText?.slice(0, 280) }
      const choose = async (id, label) => {
        await reveal()
        const menu = document.querySelector('.composer-popover--access')
        const tab = [...menu.querySelectorAll('.composer-permission__tab')]
          .find(item => item.textContent.includes(id))
        if (!tab) throw Error('Missing permission tab ' + id)
        tab.click(); await sleep(45)
        const choice = [...(menu?.querySelectorAll('.composer-permission__choice') ?? [])]
          .find(item => item.querySelector('strong')?.textContent.trim() === label)
        if (!choice) throw Error('Missing option ' + label)
        choice.click()
        await sleep(65)
        return labels()
      }
      const output = { initial }
      if (buttons().length !== 1 || buttons().some(button => button.disabled)) return output
      await reveal()
      output.tabs = [...document.querySelectorAll('.composer-permission__tab')].map(tab => tab.textContent.trim())
      output.initialLabels = labels()
      output.loopbackOn = await choose('Máy cục bộ', 'Cho phép')
      output.internetOn = await choose('Mạng', 'Cho phép')
      output.loopbackOff = await choose('Máy cục bộ', 'Tắt')
      output.fileChanged = await choose('Tệp', 'Hỏi trước khi sửa')
      output.loopbackOnAgain = await choose('Máy cục bộ', 'Cho phép')
      const requests = []
      const originalRequest = window.desktop.request.bind(window.desktop)
      window.desktop.request = request => {
        if (request.method === 'send') requests.push(request)
        return originalRequest(request)
      }
      const send = async (text) => {
        const textarea = document.querySelector('.chat-composer__input')
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
        setter.call(textarea, text)
        textarea.dispatchEvent(new Event('input', { bubbles: true }))
        for (let i = 0; i < 30 && document.querySelector('.chat-composer__send')?.disabled; i++) await sleep(30)
        document.querySelector('.chat-composer__send')?.click()
        for (let i = 0; i < 30 && requests.length === 0; i++) await sleep(30)
      }
      await send('Kiểm thử bật localhost')
      output.sendOn = requests.at(-1)?.input?.items
      for (let i = 0; i < 80 && document.querySelector('.chat-composer__send')?.getAttribute('aria-label') !== 'Send message'; i++)
        await sleep(50)
      output.loopbackOffAgain = await choose('Máy cục bộ', 'Tắt')
      requests.length = 0
      await send('Kiểm thử tắt localhost')
      output.sendOff = requests.at(-1)?.input?.items
      const measure = () => {
        const composer = document.querySelector('.chat-composer')
        const footer = document.querySelector('.chat-composer__footer')
        const elements = [...footer.querySelectorAll(':scope > button, :scope > .chat-composer__model-cluster')]
        const range = composer.getBoundingClientRect()
        return { viewport: window.innerWidth, composer: [range.left, range.right],
          footer: footer.getBoundingClientRect().toJSON(), documentOverflow: document.documentElement.scrollWidth - window.innerWidth,
          controls: elements.map(el => ({ kind: el.className, label: el.textContent.trim(),
            x: el.getBoundingClientRect().left, right: el.getBoundingClientRect().right,
            width: el.getBoundingClientRect().width })) }
      }
      output.wide = measure()
      return output
    })()`)
    console.log("HOST_LOOPBACK_UI", JSON.stringify(result, null, 2))
    assert.equal(result.initial.triggers, 1, "Production Composer must use one shared trigger")
    assert.deepEqual(result.initial.disabled, [false], "Production preview must allow opening permissions")
    assert.deepEqual(result.tabs, ["Quyền truy cập tệp", "Quyền mạng", "Quyền máy cục bộ"])
    assert.deepEqual(result.initialLabels, ["Chỉ trong thư mục", "Tắt", "Tắt"])
    assert.deepEqual(result.loopbackOn, ["Chỉ trong thư mục", "Tắt", "Cho phép"])
    assert.deepEqual(result.internetOn, ["Chỉ trong thư mục", "Cho phép", "Cho phép"])
    assert.deepEqual(result.loopbackOff, ["Chỉ trong thư mục", "Cho phép", "Tắt"])
    assert.deepEqual(result.fileChanged, ["Hỏi trước khi sửa", "Cho phép", "Tắt"])
    assert.equal(result.sendOn?.host_loopback, true)
    assert.equal(result.sendOff?.host_loopback, false)
    for (const key of ["sendOn", "sendOff"]) {
      assert.equal(result[key]?.access, "internet_client")
      assert.equal(result[key]?.filesystem_mode, "workspace_rw_ask")
    }
    // Narrow width measurements are collected in the same real browser context.
    await win.setBounds({ width: 650, height: 780 })
    const narrow = await win.webContents.executeJavaScript(`(() => {
      const composer = document.querySelector('.chat-composer')
      const footer = composer.querySelector('.chat-composer__footer')
      const rect = composer.getBoundingClientRect()
      return { viewport: innerWidth, composerLeft: rect.left, composerRight: rect.right,
        docOverflow: document.documentElement.scrollWidth - innerWidth,
        controls: [...footer.querySelectorAll(':scope > button, :scope > .chat-composer__model-cluster')]
          .map(node => { const r = node.getBoundingClientRect(); return {
            text: node.textContent.trim(), x: r.left, right: r.right, width: r.width,
            top: r.top, bottom: r.bottom, clippedText: node.matches('.chat-composer__sandbox')
              && node.querySelector('.chat-composer__sandbox-label').scrollWidth >
                node.querySelector('.chat-composer__sandbox-label').clientWidth + 1 } }) }
    })()`)
    console.log("HOST_LOOPBACK_NARROW", JSON.stringify(narrow, null, 2))
    assert(narrow.docOverflow <= 1, "Narrow viewport should not scroll sideways")
    assert(narrow.controls.every(item => item.x >= narrow.composerLeft - 1 && item.right <= narrow.composerRight + 1),
      "Every selector and Send must stay inside the narrow composer")
    assert(narrow.controls.every((item, index) => index === 0 ||
      narrow.controls[index - 1].right <= item.x + 1 ||
      narrow.controls[index - 1].bottom <= item.top + 1), "Narrow composer controls must not overlap")
    assert(narrow.controls.filter(item => item.clippedText !== undefined).every(item => item.clippedText === false),
      "The shared permission trigger must remain readable in the narrow composer")
    console.log("PASS localhost selector independence, request values, and narrow browser geometry")
  } finally { win.destroy(); app.quit() }
}

run().catch(err => { console.error(err); app.exit(1) })
