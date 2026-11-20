/* Actual Desktop composer geometry: permission and image menus must match the
 * primary input edges, never the inset width of the upper four-pill bar. */
const assert = require("node:assert/strict")
const path = require("node:path")

if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require("electron"), [__filename], {
    cwd: path.resolve(__dirname, "../../.."), env, windowsHide: true,
    stdio: "inherit", timeout: 35000,
  })
  if (result.error) console.error(result.error)
  process.exit(result.status ?? 1)
}

const { app, BrowserWindow } = require("electron")
app.commandLine.appendSwitch("disable-gpu")

async function run() {
  await app.whenReady()
  const win = new BrowserWindow({ width: 1100, height: 720, show: false,
    webPreferences: { backgroundThrottling: false } })
  try {
    await win.loadFile(path.resolve(__dirname,
      "../../../plugins/chat-workspace/dist/production-web/index.html"),
    { query: { preview: "sandbox" } })
    for (const viewport of [1100, 740, 420]) {
      win.setContentSize(viewport, 720)
      // The desktop shell may enforce a minimum split-pane width; explicitly
      // resize the composer's own layout container to cover compact layouts.
      const composerWidth = Math.max(340, viewport - 240)
      const geometry = await win.webContents.executeJavaScript(`(async () => {
        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
        const until = async selector => {
          for (let i = 0; i < 90; i++) {
            const node = document.querySelector(selector)
            if (node) return node
            await sleep(40)
          }
          throw Error('Missing expected composer control: '+selector)
        }
        const bounds = element => {
          const r = element.getBoundingClientRect()
          return {left:r.left, right:r.right, top:r.top, bottom:r.bottom, width:r.width}
        }
        const composer = await until('.chat-composer')
        const area = await until('.composer-area')
        area.style.width = '${composerWidth}px'
        const main = await until('.chat-composer-main')
        const pill = await until('.composer-tool-tray__bar')
        // The preview may not offer file upload or filesystem selector controls.
        // Mount their exact production popup class names at their real DOM owner
        // and measure the production stylesheet in Chromium instead of guessing.
        const fixture = (selector, classes) => {
          const existing = main.querySelector(selector)
          if (existing) return existing
          const node = document.createElement('div')
          node.className = classes
          node.textContent = 'Production popup geometry probe'
          main.append(node)
          return node
        }
        const imagePanel = fixture('.composer-add-panel', 'composer-add-panel')
        const permissionPanel = fixture('.composer-popover--access', 'composer-popover composer-popover--access')
        const image = bounds(imagePanel)
        const permission = bounds(permissionPanel)
        return { main:bounds(composer), pill:bounds(pill), image, permission,
          colors: {
            main:getComputedStyle(composer).backgroundColor,
            image:getComputedStyle(imagePanel).backgroundColor,
            permission:getComputedStyle(permissionPanel).backgroundColor,
          },
          sessionStrip:!!document.querySelector('.composer-session-status'),
          layer: {
            main:Number(getComputedStyle(document.querySelector('.chat-composer-main')).zIndex),
            pills:Number(getComputedStyle(document.querySelector('.composer-tool-tray')).zIndex),
          },
        }
      })()`)
      for (const name of ["image", "permission"]) {
        assert(Math.abs(geometry[name].left - geometry.main.left) <= 1 &&
          Math.abs(geometry[name].right - geometry.main.right) <= 1,
        `${name} must align exactly with MAIN composer at viewport ${viewport}: ${JSON.stringify(geometry)}`)
      }
      assert(geometry.main.width <= composerWidth + 1,
        `Compact composer width should shrink at viewport ${viewport}: ${JSON.stringify(geometry)}`)
      assert(geometry.pill.left >= geometry.main.left + 13 &&
        geometry.pill.right <= geometry.main.right - 13,
        "Only four-pill bar should be narrower than main composer")
      assert.equal(geometry.sessionStrip, false)
      assert(geometry.layer.main > geometry.layer.pills)
      assert.deepEqual(Object.values(geometry.colors), Array(3).fill("rgb(42, 42, 42)"))
      console.log("PASS_COMPOSER_PANEL_EDGES", JSON.stringify({ viewport, ...geometry }))
    }
  } finally { win.destroy() }
}
run().then(() => app.quit(), error => { console.error(error); app.exit(1) })
