const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { createServer } = require("node:http")
const { resolve } = require("node:path")
const root = resolve(__dirname, "../../..")
if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawnSync(require("electron"), [__filename], {
    cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 40000,
  })
  if (child.error) console.error(child.error)
  process.exit(child.status ?? 1)
}

const { buildSync } = require("esbuild")
const { app, BrowserWindow } = require("electron")
app.commandLine.appendSwitch("disable-gpu")

async function run() {
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    response.end('<!doctype html><div id="panel"><span id="title">Đọc tệp</span>' +
      '<pre id="raw">Read stays raw in native result</pre>' +
      '<button id="action" aria-label="Sao chép">Sao chép</button></div>')
  })
  await new Promise(done => server.listen(0, "127.0.0.1", done))
  let win
  try {
    await app.whenReady()
    win = new BrowserWindow({ show: false, width: 420, height: 280 })
    await win.loadURL("http://127.0.0.1:" + server.address().port)
    const bundle = buildSync({ stdin: {
      contents: 'import {createPluginLanguage} from "./package/desktop_protocol/src/plugin_language.public.ts"; ' +
        'import {createHostLanguageOwner} from "./host/renderer/src/language_owner.ts"; ' +
        'window.createHostLanguageOwner = createHostLanguageOwner; window.createPluginLanguage = createPluginLanguage;',
      resolveDir: root, sourcefile: "plugin-language-test.ts", loader: "ts",
    }, bundle: true, format: "iife", platform: "browser", write: false,
    target: "chrome130" }).outputFiles[0].text
    await win.webContents.executeJavaScript(bundle)
    const script = [
      "(async () => {",
      "const host = window.createHostLanguageOwner();",
      'const plugin = window.createPluginLanguage({ vi: { title: "Đọc tệp", copy: "Sao chép", done: "Đã xong" }, en: { title: "Read", copy: "Copy", done: "Done" } });',
      'const dispose = plugin.attach(document.getElementById("panel"));',
      "const stop = host.subscribe(plugin.language.setLocale);",
      'host.set("en");',
      'const en = document.getElementById("title").textContent === "Read" && document.getElementById("action").getAttribute("aria-label") === "Copy";',
      'const raw = document.getElementById("raw").textContent === "Read stays raw in native result";',
      'const fresh = document.createElement("span"); fresh.id = "dynamic"; fresh.textContent = "Đã xong";',
      'document.getElementById("panel").append(fresh);',
      'await new Promise(done => setTimeout(done, 0));',
      'const dynamic = fresh.textContent === "Done";',
      'host.set("vi");',
      'const vi = document.getElementById("title").textContent === "Đọc tệp" && fresh.textContent === "Đã xong";',
      'stop(); dispose(); return { en, raw, dynamic, vi };',
      "})()",
    ].join("\n")
    const outcome = await win.webContents.executeJavaScript(script)
    assert.deepEqual(outcome, { en: true, raw: true, dynamic: true, vi: true })
    // The plain JavaScript plugin build embeds its own locale JSON rather than
    // importing any Host language strings. Exercise that actual browser build.
    await win.webContents.executeJavaScript(
      'window.hostViewRegistry = { register(contribution) { window.testSpark = contribution } }; null;')
    const sparkBundle = readFileSync(resolve(root, "plugins/agent-demo-spark/dist/embedded.js"), "utf8")
    await win.webContents.executeJavaScript(sparkBundle)
    const sparkOutcome = await win.webContents.executeJavaScript([
      "(async () => {",
      'const dispose = window.testSpark.mount({ runtimeId: "panel" });',
      'window.testSpark.language.setLocale("en");',
      'const heading = document.querySelector(".spark-copy").textContent;',
      'const button = document.querySelector(".spark-action");',
      'const en = heading.includes("The agent created source code") && button.textContent.includes("Create a spark");',
      'button.click();',
      'const count = document.querySelector(".spark-count").textContent;',
      'window.testSpark.language.setLocale("vi");',
      'const vi = document.querySelector(".spark-copy").textContent.includes("Agent đã viết source");',
      'dispose(); return { en, count, vi };',
      "})()",
    ].join("\n"))
    assert.deepEqual(sparkOutcome, { en: true, count: "1 sparks created in this panel", vi: true })
    console.log("PASS Host language refreshes mounted labels and new DOM; native result unchanged")
  } finally {
    win?.destroy()
    await new Promise(done => server.close(done))
  }
}
void run().then(() => app.quit(), cause => { console.error(cause); app.exit(1) })
