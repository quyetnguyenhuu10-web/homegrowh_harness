import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { spawn } from "node:child_process"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { splitConversationStorage } from "../../../scripts/migrations/split_conversations.mjs"
import { startIndependentBackendFixture } from "../scripts/independent-backend-fixture.mjs"
import { installedExecutable } from "../../../scripts/runtime-install.mjs"

const desktop = resolve(import.meta.dirname, "..")
const root = resolve(desktop, "../..")
const electron = createRequire(import.meta.url)("electron")

test("Electron loads the real Chat renderer with no gateway or additional backend", { timeout: 55000 }, async () => {
  const temp = await mkdtemp(join(tmpdir(), "hh-root-chat-electron-"))
  const repo = join(temp, "repo")
  const databaseRoot = join(temp, "data")
  const workspaceRoot = join(temp, "workspace")
  let fixture
  let child
  try {
    await mkdir(repo)
    await splitConversationStorage({ legacyRoot: join(temp, "empty"),
      conversationRoot: databaseRoot, workspaceRoot, apply: true })
    fixture = await startIndependentBackendFixture({ root, repository: repo, databaseRoot, workspaceRoot })
    const origin = new URL(fixture.chatModelUrl).origin
    const entry = join(temp, "main.cjs")
    const browserProof = String.raw`(async () => {
      const untilMounted = () => new Promise((resolve, reject) => {
        const root = document.getElementById("root");
        if (!root) return reject(Error("Chat mount node is absent"));
        if (root.childElementCount) return resolve();
        const observer = new MutationObserver(() => {
          if (!root.childElementCount) return;
          clearTimeout(deadline); observer.disconnect(); resolve();
        });
        const deadline = setTimeout(() => { observer.disconnect(); reject(Error("React renderer did not mount")); }, 7000);
        observer.observe(root, { childList: true });
      });
      await untilMounted();
      const result = await fetch(new URL("api", location.href), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request: { method: "bootstrap" } }),
      }).then(response => response.json());
      if (result.error || !Array.isArray(result.value?.conversations) || !result.value.conversations.length)
        throw Error(JSON.stringify(result));
      return true;
    })()`
    await writeFile(entry, [
      'const { app } = require("electron")',
      "app.setAppPath(" + JSON.stringify(desktop) + ")",
      "const origin = " + JSON.stringify(origin),
      "let started = false",
      'app.on("web-contents-created", (_, contents) => {',
      '  contents.on("did-finish-load", async () => {',
      '    if (started || !contents.getURL().startsWith(origin + "/")) return',
      '    started = true',
      '    try {',
      "      await contents.executeJavaScript(" + JSON.stringify(browserProof) + ")",
      '      process.stdout.write("Root–Chat Desktop renderer verified\\n")',
      '      app.quit()',
      '    } catch (cause) { console.error(cause); app.exit(3) }',
      '  })',
      '})',
      "require(" + JSON.stringify(join(desktop, "dist/main.cjs")) + ")",
    ].join("\n"), "utf8")
    const env = { ...process.env }
    delete env.HH_CHAT_HOST_GRANT
    delete env.HH_ROOT_API_TOKEN
    delete env.ELECTRON_RUN_AS_NODE
    child = spawn(installedExecutable("job_owner.exe"), ["--", electron, entry, "--hidden", "--profile", join(temp, "profile"),
      "--chat-model-url", fixture.chatModelUrl], {
      cwd: desktop, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    })
    let output = ""
    child.stdout.on("data", bytes => { output += String(bytes) })
    child.stderr.on("data", bytes => { output += String(bytes) })
    const exit = await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => { child.kill(); reject(Error("Electron renderer timed out: " + output)) }, 35000)
      child.once("error", cause => { clearTimeout(deadline); reject(cause) })
      child.once("exit", code => { clearTimeout(deadline); resolve(code) })
    })
    assert.equal(exit, 0, output)
    assert.match(output, /Root–Chat Desktop renderer verified/)
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill()
    await fixture?.close()
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
