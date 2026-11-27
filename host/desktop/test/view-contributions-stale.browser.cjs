/* Real Chromium + localhost asset regression: stale Git loads must not own a
 * later mount of the SAME extension id against another repository.
 * Run: node host/desktop/test/view-contributions-stale.browser.cjs
 */
const assert = require("node:assert/strict")
const { createServer } = require("node:http")
const { resolve } = require("node:path")
const root = resolve(__dirname, "../../..")

if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require("electron"), [__filename], {
    cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 45000,
  })
  if (result.error) console.error(result.error)
  process.exit(result.status ?? 1)
}

const { buildSync } = require("esbuild")
const { app, BrowserWindow } = require("electron")
app.commandLine.appendSwitch("disable-gpu")

const css = "body { background: #101010; }"
const scriptFor = repo => `
  window.__scriptExecutions.push({ repo: ${JSON.stringify(repo)},
    source: document.currentScript?.src ?? null });
  window.__owner.register({ extensionId: ${JSON.stringify(repo === "other" ? "other" : "github")},
    switchLifecycle: ${JSON.stringify(repo === "new-repo" ? "retain" : "dispose")},
    viewIds: ['git'],
    mount({ runtimeId, assetBase }) {
      window.__mounts.push({ repo: ${JSON.stringify(repo)}, assetBase });
      const view = document.getElementById(runtimeId);
      const input = document.createElement('input');
      input.dataset.repository = ${JSON.stringify(repo)};
      input.value = 'draft-' + ${JSON.stringify(repo)};
      view.append(input);
      return () => { window.__disposals.push(${JSON.stringify(repo)}); view.replaceChildren(); };
    },
  });`

async function run() {
  const holds = new Set([
    "/slow-css/embedded.css", "/slow-script/embedded.js", "/new-repo/embedded.js",
  ])
  const waiting = new Map()
  const watchers = new Map()
  const server = createServer((req, res) => {
    const pathname = new URL(req.url, "http://127.0.0.1").pathname
    if (pathname === "/host.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end('<!doctype html><meta charset="utf-8"><div id="hh-extension-view"></div>')
      return
    }
    const send = () => {
      if (res.destroyed || res.writableEnded) return
      if (pathname.endsWith(".css")) {
        res.writeHead(200, { "Content-Type": "text/css" }); res.end(css)
      } else if (pathname.endsWith("/embedded.js")) {
        const repo = pathname.split("/")[1]
        res.writeHead(200, { "Content-Type": "application/javascript" })
        res.end(scriptFor(repo))
      } else if (pathname === "/slow-script/forged.js") {
        res.writeHead(200, { "Content-Type": "application/javascript" })
        res.end(`
          window.__forgedHadCurrentScript = !!document.currentScript;
          const attempt = () => {
            try {
              window.__owner.register({ extensionId: 'github', viewIds: ['git'],
                mount() { window.__forgedMounted = true; return () => {}; } });
              window.__forgedFailures.push('accepted');
            } catch (error) { window.__forgedFailures.push(String(error.message ?? error)); }
          };
          attempt(); // A foreign HTTP script has currentScript, but is not the owned one.
          setTimeout(() => {
            window.__forgedAsyncHadCurrentScript = !!document.currentScript;
            attempt(); // A stale async callback has no currentScript at all.
          }, 0);
        `)
      } else { res.writeHead(404); res.end() }
    }
    if (holds.has(pathname)) {
      waiting.set(pathname, send)
      watchers.get(pathname)?.()
      watchers.delete(pathname)
    } else send()
  })
  const held = path => waiting.has(path) ? Promise.resolve() :
    new Promise(done => watchers.set(path, done))
  const release = path => {
    const send = waiting.get(path)
    assert(send, `No held HTTP response for ${path}`)
    waiting.delete(path)
    send()
  }
  await new Promise(done => server.listen(0, "127.0.0.1", done))
  const address = server.address()
  const base = `http://127.0.0.1:${address.port}`
  let win
  try {
    await app.whenReady()
    win = new BrowserWindow({ width: 640, height: 460, show: false,
      webPreferences: { backgroundThrottling: false } })
    await win.loadURL(`${base}/host.html`)
    const bundle = buildSync({ stdin: {
      contents: 'import { createViewContributionOwner } from "./host/renderer/src/view_contributions.owner.ts"; window.createViewContributionOwner = createViewContributionOwner;',
      resolveDir: root, sourcefile: "view-contributions-test.ts", loader: "ts",
    }, bundle: true, format: "iife", platform: "browser", write: false,
    target: "chrome130" }).outputFiles[0].text
    await win.webContents.executeJavaScript(bundle)
    await win.webContents.executeJavaScript(`(() => {
      window.__mounts = []; window.__disposals = []; window.__scriptExecutions = [];
      window.__forgedFailures = []; window.__forgedMounted = false;
      window.__owner = window.createViewContributionOwner();
      window.__pending = {};
      window.__start = repo => {
        const state = { settled: false, ok: null, error: null };
        window.__pending[repo] = state;
        window.__owner.mount('github', '${base}/' + repo + '/panel.html',
          'embedded.js', 'embedded.css').then(() => {
            state.settled = true; state.ok = true;
          }, cause => {
            state.settled = true; state.ok = false;
            state.error = JSON.stringify(cause);
          });
      };
    })()`)
    const inspect = expression => win.webContents.executeJavaScript(expression)
    const waitBrowser = async (expression, label) => {
      for (let i = 0; i < 120; i++) {
        if (await inspect(expression)) return
        await new Promise(done => setTimeout(done, 12))
      }
      throw Error(`Timed out awaiting ${label}`)
    }

    // Old stylesheet remains in flight while a different repository mounts.
    await inspect("window.__start('slow-css')")
    await held("/slow-css/embedded.css")
    await inspect("window.__start('first-repo')")
    await waitBrowser("window.__pending['first-repo'].ok === true", "first repository")
    await waitBrowser("window.__pending['slow-css'].settled", "old CSS abort")
    assert.equal(await inspect("window.__pending['slow-css'].ok"), false)
    assert.deepEqual(await inspect("window.__mounts.map(x => x.repo)"), ["first-repo"])
    release("/slow-css/embedded.css")

    // Old SCRIPT remains in flight; new Git SAME-ID script remains in flight
    // while a forged old entry tries to register through document.currentScript.
    await inspect("window.__start('slow-script')")
    await held("/slow-script/embedded.js")
    await inspect("window.__start('new-repo')")
    await held("/new-repo/embedded.js")
    await waitBrowser("window.__pending['slow-script'].settled", "old JS abort")
    assert.equal(await inspect("window.__pending['slow-script'].ok"), false)
    assert.equal(await inspect("window.__owner.current()"), null)
    await inspect(`new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = '${base}/slow-script/forged.js';
      s.onload = resolve; s.onerror = reject; document.head.append(s);
    })`)
    await waitBrowser("window.__forgedFailures.length === 2", "sync and async unauthorized registration")
    const forged = await inspect(`({
      syncHadCurrentScript: window.__forgedHadCurrentScript,
      asyncHadCurrentScript: window.__forgedAsyncHadCurrentScript,
      failures: window.__forgedFailures, mounted: window.__forgedMounted,
      current: window.__owner.current(),
    })`)
    assert.equal(forged.syncHadCurrentScript, true)
    assert.equal(forged.asyncHadCurrentScript, false)
    assert(forged.failures.every(value => value.includes("current authorized entry")),
      `Stale Git script was not rejected via currentScript: ${JSON.stringify(forged)}`)
    assert.equal(forged.mounted, false)
    assert.equal(forged.current, null)

    release("/new-repo/embedded.js")
    await waitBrowser("window.__pending['new-repo'].settled", "new repository mount response")
    assert.equal(await inspect("window.__pending['new-repo'].ok"), true,
      "New repository mount failed: " + JSON.stringify(await inspect("({pending:window.__pending['new-repo'], scripts:window.__scriptExecutions, forged: window.__forgedFailures})")))
    await inspect("document.querySelector('#hh-extension-view input').value = 'unsaved fresh edit'")
    const beforeLate = await inspect(`({
      current: window.__owner.current(),
      mounted: window.__mounts.map(x => x.repo),
      disposed: window.__disposals,
      draft: document.querySelector('#hh-extension-view input')?.value,
      authorizedScript: window.__scriptExecutions.at(-1)?.source,
    })`)
    assert.equal(beforeLate.current, "github")
    assert.deepEqual(beforeLate.mounted, ["first-repo", "new-repo"])
    assert.deepEqual(beforeLate.disposed, ["first-repo"])
    assert.equal(beforeLate.draft, "unsaved fresh edit")
    assert.equal(beforeLate.authorizedScript, `${base}/new-repo/embedded.js`)

    // A late server response for the cancelled script may not clear the new
    // contribution, execute its old registration, or touch its saved draft.
    release("/slow-script/embedded.js")
    await new Promise(done => setTimeout(done, 100))
    const afterLate = await inspect(`({
      current: window.__owner.current(),
      mounted: window.__mounts.map(x => x.repo),
      disposed: window.__disposals,
      draft: document.querySelector('#hh-extension-view input')?.value,
      newScriptStillOwned: !!document.querySelector('script[src="${base}/new-repo/embedded.js"]'),
    })`)
    assert.deepEqual(afterLate, {
      current: "github", mounted: ["first-repo", "new-repo"],
      disposed: ["first-repo"], draft: "unsaved fresh edit", newScriptStillOwned: true,
    })
    // Switching away from a retained extension parks its exact DOM and assets.
    // Restoring it later must not recreate React state or the original input.
    const originalInput = await inspect("window.__retainedInput = document.querySelector('#hh-extension-view input'); !!window.__retainedInput")
    assert.equal(originalInput, true)
    const parked = await inspect(`(() => {
      const retained = window.__owner.park();
      const holder = document.createElement('section');
      holder.id = 'hh-extension-view';
      document.body.append(holder);
      return { retained, noDispose: window.__disposals.length === 1,
        hidden: window.__retainedInput.closest('[hidden]') !== null,
        stillConnected: window.__retainedInput.isConnected };
    })()`)
    assert.deepEqual(parked, { retained: true, noDispose: true,
      hidden: true, stillConnected: true })
    await inspect(`window.__other = { ready: false, error: null };
      window.__owner.mount('other', '${base}/other/panel.html', 'embedded.js', 'embedded.css')
        .then(() => { window.__other.ready = true },
          error => { window.__other.error = String(error?.message ?? error) })`)
    await waitBrowser("window.__other.ready || window.__other.error", "other extension mount")
    assert.equal(await inspect("window.__other.error"), null)
    const restored = await inspect(`(() => {
      const placeholder = document.getElementById('hh-extension-view');
      const outlet = window.__owner.restore('github', placeholder);
      return { restored: !!outlet, originalInput: window.__retainedInput ===
          document.querySelector('#hh-extension-view input'),
        draft: document.querySelector('#hh-extension-view input')?.value,
        mounted: window.__mounts.map(x => x.repo),
        disposed: window.__disposals };
    })()`)
    assert.deepEqual(restored, { restored: true, originalInput: true,
      draft: "unsaved fresh edit",
      mounted: ["first-repo", "new-repo", "other"],
      disposed: ["first-repo", "other"] })
    console.log("PASS cancelled Git CSS/JS cannot register, dispose, or erase new same-ID repository panel; document.currentScript ownership enforced")
    console.log("PASS Git retained DOM and draft across another extension mount without remounting")
  } finally {
    win?.destroy()
    for (const send of waiting.values()) send()
    await new Promise(done => server.close(done))
  }
}
void run().then(() => app.quit(), cause => { console.error(cause); app.exit(1) })
