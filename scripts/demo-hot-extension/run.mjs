// Live production UI + native Session V2 demo, using only a scripted model endpoint.
// node scripts/demo-hot-extension/run.mjs [--no-build] [--no-record]
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { mkdir, readFile, writeFile, stat } from "node:fs/promises";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setCredential } from "../../lib/session-runtime-v2/dist/credential.public.js";

const root = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const base = resolve(root, "scripts/demo-hot-extension");
const output = resolve(base, "out", new Date().toISOString().replaceAll(/[:.]/g, "-"));
const runtimeDir = join(base, "runtime");
const runtimePath = join(runtimeDir, "runtimev2.toml");
const options = new Set(process.argv.slice(2));
const extensionId = "agent-demo-spark";
const mock = "http://127.0.0.1:18083";
const sleep = ms => new Promise(done => setTimeout(done, ms));
const logs = [];
const begun = Date.now();
async function note(type, detail = {}) {
  logs.push({ t: +((Date.now() - begun) / 1000).toFixed(2), type, ...detail });
  console.log("[DEMO]", type, JSON.stringify(detail));
  await writeFile(join(output, "timeline.json"), JSON.stringify(logs, null, 2));
}
async function until(fn, check, label, max = 180, delay = 200) {
  let value;
  for (let i = 0; i < max; i++) {
    try { value = await fn(); if (check(value)) return value; }
    catch (cause) { value = String(cause); }
    await sleep(delay);
  }
  throw Error(label + " timeout: " + JSON.stringify(value)?.slice(0, 850));
}
async function availablePort() {
  const server = createServer();
  await new Promise((done, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", done); });
  const result = server.address().port;
  await new Promise(done => server.close(done));
  return result;
}
function child(command, args, file, env = process.env) {
  const processChild = spawn(command, args, { cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [processChild.stdout, processChild.stderr])
    stream.on("data", part => void writeFile(file, String(part), { flag: "a" }).catch(() => {}));
  return processChild;
}
async function prepare() {
  await mkdir(output, { recursive: true });
  await mkdir(runtimeDir, { recursive: true });
  // This is a private config directory. Every runtime locator still points to
  // the same production executable, not to mock tools or UI replacements.
  const runtime = await readFile(join(root, "configs/runtimev2.toml"), "utf8");
  await writeFile(runtimePath, runtime.replaceAll("../", "../../../"));
  const source = await readFile(join(root, "configs/settings.toml"), "utf8");
  const model = [
    "", "# Isolated deterministic video fixture", "[[model]]",
    'active_endpoint = "' + mock + '/v1/responses"',
    'model_id = "hh-demo-extension"',
    "include_thinking_in_history = true", "reasoning_efforts = []",
    'name = "Agent Extension Demo (mock)"',
    'credential_id = "hh-demo-extension/local"',
    "context_limit = 120000", "compact_threshold = 90000",
    'compaction_prompt_path = "' + join(root, "COMPACTION.md").replaceAll("\\", "/") + '"',
    ""
  ].join("\n");
  await writeFile(join(runtimeDir, "settings.toml"),
    source.replace(/^active_model\s*=.*$/m, 'active_model = "hh-demo-extension"') + "\n" + model);
  const credential = await setCredential(runtimePath, "hh-demo-extension/local", "demo-local-placeholder");
  if (credential.error) throw Error("Mock local credential: " + JSON.stringify(credential.error));
}
function cdpsession() {
  let socket, serial = 0;
  const pending = new Map();
  return {
    async open(url) {
      socket = new WebSocket(url);
      await new Promise((ok, fail) => { socket.onopen = ok; socket.onerror = fail; });
      socket.onmessage = event => {
        const answer = JSON.parse(event.data), item = pending.get(answer.id);
        if (!item) return;
        pending.delete(answer.id); clearTimeout(item.timer);
        if (answer.error || answer.result?.exceptionDetails) item.fail(Error(JSON.stringify(answer).slice(0, 1400)));
        else item.ok(answer.result);
      };
    },
    call(method, params = {}) {
      return new Promise((ok, fail) => {
        const id = ++serial;
        const timer = setTimeout(() => { pending.delete(id); fail(Error("CDP timeout " + method)); }, 16000);
        pending.set(id, { ok, fail, timer });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    async evaluate(source) {
      const result = await this.call("Runtime.evaluate", {
        expression: source, awaitPromise: true, returnByValue: true,
      });
      return result?.result?.value;
    },
    close() { socket?.close(); },
  };
}
async function run() {
  let provider, desktop, recorder;
  const browser = cdpsession();
  try {
    const existing = await stat(join(root, "plugins", extensionId)).catch(() => null);
    if (existing && !options.has("--allow-existing"))
      throw Error("plugins/" + extensionId + " already exists; refusing to overwrite.");
    if (!options.has("--no-build")) {
      console.log("[DEMO] Building actual production Electron Host and Chat Workspace");
      const built = spawnSync("node", ["host/desktop/scripts/build.mjs"], {
        cwd: root, stdio: "inherit", windowsHide: true, timeout: 240000,
      });
      if (built.status !== 0) throw Error("Production build failed " + built.status + ": " + built.error);
    }
    await prepare();
    provider = child(process.execPath, [join(base, "mock-provider.mjs"), "--port=18083"],
      join(output, "provider.log"));
    await until(() => fetch(mock + "/health").then(r => r.json()), r => r.ok, "mock health");
    await note("provider-ready");
    const debug = await availablePort();
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    desktop = child(join(root, "host/desktop/node_modules/electron/dist/electron.exe"), [
      join(root, "host/desktop"), "--remote-debugging-port=" + debug,
      "--workspace", root, "--conversation", "new",
      "--db-root", join(output, "db"), "--profile", join(output, "profile"),
      "--runtime-config", runtimePath,
    ], join(output, "desktop.log"), env);
    const page = await until(async () => {
      const all = await fetch("http://127.0.0.1:" + debug + "/json/list").then(r => r.json());
      return all.find(p => p.url.startsWith("http://127.0.0.1:") && p.url.includes("/index.html"));
    }, Boolean, "Electron page", 170);
    await browser.open(page.webSocketDebuggerUrl);
    const startup = await until(() => browser.evaluate(
      'JSON.stringify({ready:document.documentElement.dataset.desktopReady,textarea:!!document.querySelector(".chat-composer__input")})'
    ).then(JSON.parse), x => x?.ready === "true" && x.textarea, "real UI mounted", 200);
    const bootstrap = await browser.evaluate("window.desktop.request({method:'bootstrap'})");
    if (bootstrap.error || !bootstrap.value.models.some(m => m.model_id === "hh-demo-extension"))
      throw Error("Isolated mock model was not loaded: " + JSON.stringify(bootstrap).slice(0, 800));
    await note("real-production-ready", { activeModel: bootstrap.value.activeModelId,
      conversationId: bootstrap.value.selectedId, startup });
    if (!options.has("--no-record")) {
      recorder = child(process.execPath, [join(base, "record-desktop.cjs"),
        "--cdp-port=" + debug,
        "--out=" + join(output, "agent-creates-extension.mp4"),
        "--stop-file=" + join(output, "stop-recording"),
        "--ready-file=" + join(output, "recording-ready"),
      ], join(output, "recorder.log"));
      await until(async () => !!(await stat(join(output, "recording-ready")).catch(() => null)),
        Boolean, "recorder ready", 70);
      await note("recording-started");
    }
    await sleep(800);
    await browser.evaluate('document.querySelector(".chat-composer__input").focus(); true');
    await browser.call("Input.insertText", {
      text: "Hãy tự tạo extension Agent Spark mới, viết mã nguồn, build và đăng nóng extension.",
    });
    await sleep(1150);
    await browser.evaluate('document.querySelector(".chat-composer__send").click(); true');
    await note("sent-from-composer");
    let approved = false, opened = false;
    await until(async () => {
      if (!approved) {
        const prompt = await browser.evaluate('(() => { const b=document.querySelector("[data-panel=extension]");' +
          'if(b && b.getAttribute("aria-expanded") !== "true") b.click();' +
          'return !!document.querySelector("[data-tool-name=ExtensionDeploy] .workspace-access-prompt__allow") })()');
        if (prompt) {
          await note("real-extension-approval-visible");
          await sleep(1800);
          await browser.evaluate('document.querySelector("[data-tool-name=ExtensionDeploy] .workspace-access-prompt__allow").click();true');
          approved = true;
          await note("extension-approval-accepted-on-ui");
        }
      }
      if (approved && !opened) opened = await browser.evaluate('(() => {const b=document.querySelector("button[data-extension-id=agent-demo-spark]");if(!b || b.disabled)return false;b.click();return true})()');
      const status = await browser.evaluate('JSON.stringify({installed:!!document.querySelector("[data-extension-id=agent-demo-spark]"),' +
        'panel:document.querySelector("#hh-host-panel")?.textContent?.slice(0, 250)})').then(JSON.parse);
      return opened && status.installed && /Spark|SPARK|spark/.test(status.panel || "");
    }, Boolean, "hot deployed extension panel", 550, 250);
    await note("real-extension-panel-opened");
    await sleep(3200);
    await note("demo-complete");
  } catch (cause) {
    await note("demo-failed", { error: String(cause?.stack ?? cause) });
    throw cause;
  } finally {
    browser.close();
    if (recorder) {
      await writeFile(join(output, "stop-recording"), "stop\n");
      await Promise.race([new Promise(done => recorder.once("close", done)), sleep(11000)]);
      if (recorder.exitCode === null) recorder.kill();
    }
    if (desktop) desktop.kill();
    if (provider) provider.kill();
    console.log("[DEMO] Evidence folder:", output);
  }
}
run().catch(cause => { console.error(cause.stack ?? cause); process.exitCode = 1; });
