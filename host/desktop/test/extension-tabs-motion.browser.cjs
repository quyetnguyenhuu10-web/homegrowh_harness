/* Isolated Chromium geometry/hover regression for the Host tab strip.
 * This does not open a user session or load any extension backend. */
const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { resolve, join } = require("node:path")
const root = resolve(__dirname, "../../..")
if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require("electron"), [__filename],
    { cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 45000 })
  if (result.error) console.error(result.error)
  process.exit(result.status ?? 1)
}
const { app, BrowserWindow } = require("electron")
const { buildSync } = require("esbuild")
app.commandLine.appendSwitch("disable-gpu")
app.commandLine.appendSwitch("disable-background-timer-throttling")
const sleep = ms => new Promise(done => setTimeout(done, ms))
async function run() {
  await app.whenReady()
  const win = new BrowserWindow({ width: 1100, height: 700, show: false,
    paintWhenInitiallyHidden: true, webPreferences: { backgroundThrottling: false } })
  try {
    win.setPosition(-2000, -2000)
    win.showInactive()
    const css = ["host/desktop/src/desktop_shell.css",
      "host/desktop/src/extension_panel.css", "host/desktop/src/extension_tabs.css"]
      .map(path => readFileSync(join(root, path), "utf8")).join("\n")
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head>
      <body><div id="root"><div id="hh-host-shell"
        style="--hh-right-panel-visible-width:480px;--hh-right-panel-content-width:480px">
        <div id="hh-host-panel" class="hh-right-panel-slot"
          data-panel-phase="ready" data-shell-open="true">
          <div class="extension-workspace">
            <header class="hh-right-panel-header">
              <div id="hh-extension-tabs" class="hh-extension-tabs" role="tablist"></div>
              <button class="hh-right-panel-toggle">Right Panel</button>
            </header>
            <div id="hh-extension-content" class="extension-content">
              <section id="hh-extension-view"></section>
            </div>
          </div>
        </div>
      </div></div></body></html>`
    await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html))
    const code = buildSync({ stdin: {
      contents: `import {createExtensionTabs} from './host/desktop/src/extension_tabs.owner.ts';
        window.makeHostTabs = createExtensionTabs;`,
      resolveDir: root, sourcefile: "host-tab-test.ts", loader: "ts",
    }, platform: "browser", format: "iife", bundle: true, write: false }).outputFiles[0].text
    await win.webContents.executeJavaScript(code)
    const initial = await win.webContents.executeJavaScript(`(() => {
      const t=window.makeHostTabs({
        icon:()=>document.createElementNS('http://www.w3.org/2000/svg','svg'),
        open:id=>t.select(id), home:()=>t.select(null), refresh:()=>{}
      });
      window.testTabs=t;
      const long='A very long extension title that must fade and scroll completely on hover';
      t.update([{id:'long',name:long,description:'',icon:'git',installed:true,view:'right.panel'}]);
      document.querySelector('.hh-extension-tab-add').click();
      document.querySelector('.hh-extension-tab-add').click();
      t.select('long');
      const strip=document.querySelector('.hh-extension-tabs');
      const tabEls=[...strip.querySelectorAll('.hh-extension-tab')];
      const label=strip.querySelector('.hh-extension-tab[data-active="true"] .hh-extension-tab-title');
      const text=label.querySelector('.hh-extension-tab-title-text');
      const rect=label.getBoundingClientRect();
      const panelStyle=getComputedStyle(document.getElementById('hh-host-panel'));
      return {
        topBorderWidth:panelStyle.borderTopWidth,topBorderColor:panelStyle.borderTopColor,
        widths:tabEls.map(item=>item.getBoundingClientRect().width),
        labelWidth:label.clientWidth, textWidth:text.scrollWidth,
        overflowing:label.classList.contains('is-overflowing'),
        mask:getComputedStyle(label).maskImage,
        shift:label.style.getPropertyValue('--hh-tab-title-shift'),
        duration:label.style.getPropertyValue('--hh-tab-title-duration'),
        hoverX:rect.left+Math.max(2,rect.width/2), hoverY:rect.top+rect.height/2,
        fullWidth:strip.scrollWidth, viewportWidth:strip.clientWidth
      };
    })()`)
    // Chromium snaps a CSS 1px border to device pixels (0.8px at 125% scale).
    assert(Number.parseFloat(initial.topBorderWidth) > 0 && Number.parseFloat(initial.topBorderWidth) <= 1.25,
      "Right Panel must retain a visible top border")
    assert.equal(initial.topBorderColor, "rgb(38, 38, 38)", "Right Panel top border must match workspace chrome")
    assert(initial.widths.every(w => w >= 121.5 && w <= 156.5),
      "Tab width exceeded its fixed min/max bounds: " + JSON.stringify(initial))
    assert(initial.widths.some(w => w < 155),
      "Tabs did not divide the available width: " + JSON.stringify(initial))
    assert(initial.overflowing && initial.textWidth > initial.labelWidth,
      "Long title was not recognized as overflowing: " + JSON.stringify(initial))
    assert(initial.mask.includes("linear-gradient"),
      "Truncated title is missing the right fade: " + JSON.stringify(initial))
    assert(Number.parseFloat(initial.shift) < 0 && Number.parseFloat(initial.duration) > 1000,
      "Title motion is not based on measured overflow: " + JSON.stringify(initial))
    win.webContents.sendInputEvent({ type: "mouseMove", x: initial.hoverX, y: initial.hoverY })
    await sleep(220)
    const hovered = await win.webContents.executeJavaScript(`(() => {
      const tab=document.querySelector('.hh-extension-tab[data-active="true"]');
      const label=tab.querySelector('.hh-extension-tab-title');
      const text=label.querySelector('.hh-extension-tab-title-text');
      return { hovering:tab.matches(':hover'), mask:getComputedStyle(label).maskImage,
        animations:text.getAnimations().map(a=>a.animationName), transform:getComputedStyle(text).transform };
    })()`)
    assert(hovered.hovering && hovered.animations.includes("hh-extension-tab-title-reveal"),
      "Hover did not animate the overflowing title: " + JSON.stringify(hovered))
    assert(hovered.mask === "none",
      "Hover did not remove the fade mask: " + JSON.stringify(hovered))
    const overflow = await win.webContents.executeJavaScript(`(() => {
      for (let i=0;i<4;i++) document.querySelector('.hh-extension-tab-add').click();
      const strip=document.querySelector('.hh-extension-tabs');
      return { count:strip.querySelectorAll('.hh-extension-tab').length,
        minWidth:Math.min(...[...strip.querySelectorAll('.hh-extension-tab')].map(tab=>tab.getBoundingClientRect().width)),
        scroll:strip.scrollWidth, width:strip.clientWidth };
    })()`)
    assert(overflow.minWidth >= 121.5 && overflow.scroll > overflow.width,
      "Many tabs were squeezed below minimum instead of scrolling: " + JSON.stringify(overflow))
    console.log("PASS Chromium tabs: fixed 156px, 122px minimum, fade and hover reveal, overflow scroll")
  } finally { win.destroy() }
}
void run().then(() => app.quit(), cause => { console.error(cause); app.exit(1) })
