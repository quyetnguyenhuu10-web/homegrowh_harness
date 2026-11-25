import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { sourceRoot } from "./audit.mjs";

// Measures the actual computed size in the packaged Electron DOM, not merely
// the CSS source or an enlarged invisible click target.
const name = process.argv[process.argv.indexOf("--name") + 1];
if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name ?? ""))
  throw new Error("Pass --name <isolated release stage>");
const buttonSize = Number(process.argv.includes("--button-size")
  ? process.argv[process.argv.indexOf("--button-size") + 1] : 28);
const glyphSize = Number(process.argv.includes("--glyph-size")
  ? process.argv[process.argv.indexOf("--glyph-size") + 1] : 20);
if (![buttonSize, glyphSize].every(size => Number.isSafeInteger(size) && size > 0 && size <= 64))
  throw new Error("Invalid update icon dimensions");
const stage = resolve(sourceRoot, "build/release-dist", name);
const configRoot = join(stage, "resources", "app", "configs");
const previousConfigs = ["conversation.toml", "settings.toml", "runtimev2.toml", "COMPACTION.md"]
  .map(filename => { const path = join(configRoot, filename);
    return [path, existsSync(path) ? readFileSync(path) : null]; });
const isolatedLocal = await mkdtemp(join(sourceRoot, "build/release-dist", ".icon-size-"));
const probe = createServer();
await new Promise((yes, no) => probe.once("error", no).listen(0, "127.0.0.1", yes));
const port = probe.address().port;
await new Promise(done => probe.close(done));
const child = spawn(join(stage, "Homegrowh Harness.exe"),
  [`--remote-debugging-port=${port}`, "--hidden"], {
    cwd: stage, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HH_CLI_JOB_BOUND: "1", LOCALAPPDATA: isolatedLocal },
  });
let socket;
let stderr = "";
child.stderr.on("data", bytes => { stderr = (stderr + String(bytes)).slice(-5000); });
const sleep = ms => new Promise(done => setTimeout(done, ms));
async function evaluate(expression) {
  const id = 1;
  return new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error("CDP response timeout")), 10000);
    const listener = event => {
      const value = JSON.parse(event.data);
      if (value.id !== id) return;
      clearTimeout(timer);
      socket.removeEventListener("message", listener);
      if (value.error || value.result?.exceptionDetails) fail(new Error(JSON.stringify(value)));
      else done(value.result?.result?.value);
    };
    socket.addEventListener("message", listener);
    socket.send(JSON.stringify({ id, method: "Runtime.evaluate",
      params: { expression, returnByValue: true } }));
  });
}
try {
  let page, lastPages = [];
  const deadline = Date.now() + 40000;
  while (Date.now() < deadline && !page) {
    try {
      const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`,
        { signal: AbortSignal.timeout(1200) })).json();
      lastPages = pages.map(item => ({ title: item.title, url: item.url }));
      page = pages.find(item => item.type === "page" && item.webSocketDebuggerUrl
        && item.title === "Homegrowth Harness" && /^http:\/\/127\.0\.0\.1:\d+\//.test(item.url)
        && item.url.endsWith("/index.html"));
    } catch { /* Electron has not opened the debugger yet. */ }
    if (!page) await sleep(180);
  }
  if (!page) throw new Error("Packaged chat renderer not available: "
    + JSON.stringify({ lastPages, stderr }));
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((yes, no) => { socket.onopen = yes; socket.onerror = no; });
  let size;
  while (Date.now() < deadline) {
    try { size = await evaluate(`(() => {
      const button = document.getElementById('hh-host-update-button');
      if (!button) return null;
      const svg = button.querySelector('svg');
      const buttonStyle = getComputedStyle(button);
      const svgStyle = svg && getComputedStyle(svg);
      const rect = button.getBoundingClientRect();
      return { width:rect.width, height:rect.height, svgWidth:svgStyle?.width,
        svgHeight:svgStyle?.height, computedWidth:buttonStyle.width,
        computedHeight:buttonStyle.height };
    })()`); }
    catch (error) {
      // The page can be mid-navigation immediately after the debugger attaches.
      if (!/Inspected target navigated or closed|Execution context was destroyed/.test(String(error)))
        throw error;
    }
    if (size) break;
    await sleep(200);
  }
  assert.ok(size, "Host update button did not appear");
  assert.equal(size.width, buttonSize);
  assert.equal(size.height, buttonSize);
  assert.equal(size.svgWidth, `${glyphSize}px`);
  assert.equal(size.svgHeight, `${glyphSize}px`);
  console.log(JSON.stringify({ ok: true, stage: name, computed: size }, null, 2));
} finally {
  socket?.close();
  if (child.pid) spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"],
    { windowsHide: true });
  for (const [path, content] of previousConfigs) {
    if (content === null) await rm(path, { force: true });
    else await writeFile(path, content);
  }
  await rm(isolatedLocal, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
