/* Chromium: Host-owned containment must not change layout geometry or place
 * plugin content under a new size/layout containing block. */
const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { resolve } = require("node:path")
const root = resolve(__dirname, "../../..")

if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require("electron"), [__filename], {
    cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 45000,
  })
  if (result.error) console.error(result.error)
  process.exit(result.status ?? 1)
}

const { app, BrowserWindow } = require("electron")
app.disableHardwareAcceleration()

void (async () => {
  await app.whenReady()
  const window = new BrowserWindow({
    show: false, width: 1140, height: 820,
    webPreferences: { backgroundThrottling: false, sandbox: true,
      nodeIntegration: false, contextIsolation: true },
  })
  try {
    const html = `<!doctype html><html><head><meta charset="utf-8"></head>
<body><div id="root"><div id="hh-host-shell" style="--hh-right-panel-visible-width:480px;--hh-right-panel-content-width:480px">
  <main id="hh-host-workspace" class="hh-workspace-outlet">
    <section class="hh-chat-container" style="position:relative;width:100%;height:100%">
      <div id="chat-sentinel" style="width:510px;height:180px">Chat content</div>
      <section class="hh-overview-panel" id="hh-overview-panel">
        <header>Overview</header><div class="hh-overview-items" id="overview-rows">
          <div class="hh-overview-row">One action</div>
        </div>
      </section>
    </section>
  </main>
  <aside id="hh-host-panel" class="hh-right-panel-slot" data-shell-open="true"
         data-panel-phase="ready" data-rail-visible="false">
    <div class="extension-workspace">
      <header class="hh-right-panel-header"><div class="hh-extension-tabs">Tab header</div></header>
      <div class="extension-content" id="hh-extension-content">
        <section class="extension-catalog" id="hh-extension-catalog">
          <header class="extension-catalog-header"><h2>Extensions</h2></header>
          <div class="extension-catalog-body" id="catalog-rows"><div>One</div></div>
        </section>
        <section class="extension-home" id="hh-extension-home" hidden></section>
        <section class="host-contributed-view" id="hh-extension-view" hidden></section>
      </div>
    </div>
  </aside>
</div></div></body></html>`
    await window.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html))
    for (const file of ["desktop_shell.css", "extension_panel.css",
      "extension_workspace.css", "extension_tabs.css", "overview_panel.css",
      "host_panel_render_isolation.css"]) {
      await window.webContents.insertCSS(readFileSync(resolve(root, "host/renderer/src", file), "utf8"))
    }
    const metrics = await window.webContents.executeJavaScript(`(() => {
      const by = id => document.getElementById(id)
      const contain = id => getComputedStyle(by(id)).contain
      const dimensions = id => {
        const r = by(id).getBoundingClientRect()
        return { width: r.width, height: r.height, x: r.x, y: r.y }
      }
      const initial = {
        right: dimensions("hh-host-panel"),
        header: dimensions("hh-extension-catalog"),
        chat: dimensions("chat-sentinel"),
        overview: dimensions("hh-overview-panel"),
      }
      const overviewRows = by("overview-rows")
      for (let i = 0; i < 8; i++) {
        const row = document.createElement("div")
        row.className = "hh-overview-row"
        row.textContent = "Added action " + i
        overviewRows.append(row)
      }
      const afterOverview = dimensions("hh-overview-panel")
      const catalogRows = by("catalog-rows")
      for (let i = 0; i < 80; i++) {
        const row = document.createElement("div")
        row.textContent = "Catalog action " + i
        catalogRows.append(row)
      }
      const afterCatalog = {
        right: dimensions("hh-host-panel"),
        catalog: dimensions("hh-extension-catalog"),
        chat: dimensions("chat-sentinel"),
      }
      return {
        hostContain: contain("hh-host-panel"),
        overviewContain: contain("hh-overview-panel"),
        catalogContain: contain("hh-extension-catalog"),
        homeContain: contain("hh-extension-home"),
        extensionContain: contain("hh-extension-view"),
        initial, afterOverview, afterCatalog,
      }
    })()`)
    // Chromium canonicalizes layout+style+paint to "content", and
    // size+layout+style+paint to "strict".
    assert.equal(metrics.hostContain, "style")
    assert.equal(metrics.overviewContain, "content")
    assert.equal(metrics.catalogContain, "strict")
    assert.equal(metrics.homeContain, "strict")
    assert.equal(metrics.extensionContain, "none",
      "Host must not introduce size/layout/paint containment for plugin content")
    assert.ok(metrics.initial.overview.height > 0)
    assert.ok(metrics.afterOverview.height > metrics.initial.overview.height + 30,
      "Overview must remain content-sized, not collapse due to size containment")
    assert.ok(metrics.initial.header.height > 100)
    assert.equal(metrics.initial.right.width, metrics.afterCatalog.right.width)
    assert.equal(metrics.initial.header.width, metrics.afterCatalog.catalog.width)
    assert.equal(metrics.initial.header.height, metrics.afterCatalog.catalog.height)
    assert.deepEqual(metrics.initial.chat, metrics.afterCatalog.chat,
      "Re-rendering the catalog must not move the sibling chat viewport")
    console.log("Chromium Host render boundaries PASS: style/layout/paint containment, " +
      "dynamic Overview height, stable catalog dimensions, unchanged chat geometry, " +
      "uncontained plugin outlet")
  } finally {
    window.destroy()
    app.quit()
  }
})().catch(reason => { console.error(reason); app.exit(1) })
