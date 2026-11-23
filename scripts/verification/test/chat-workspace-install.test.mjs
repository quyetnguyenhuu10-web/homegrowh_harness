import { test } from "node:test"
import assert from "node:assert/strict"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { detachLegacyModules, installChatWorkspace, installOwners, builtBeforeConsumers, lockMatchesManifest } from "../../chat-workspace/install.mjs"

const root = fileURLToPath(new URL("../../../", import.meta.url))
test("SDK owns its standard npm build/test lifecycle; root has no SDK install wrapper", () => {
  const scripts = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).scripts
  for (const obsolete of ["sdk:install", "sdk:build", "sdk:check"])
    assert.equal(scripts[obsolete], undefined, obsolete)
  const manifest = JSON.parse(readFileSync(resolve(root, "package/chat-ui-react/package.json"), "utf8"))
  assert.ok(manifest.scripts.build && manifest.scripts.typecheck && manifest.scripts.test)
  assert.ok(Object.keys(manifest.dependencies).every(name => !name.startsWith("@hh/")))
  assert.ok(Object.values(manifest.dependencies).every(value => !value.startsWith("file:")))
  for (const forbidden of ["install", "preinstall", "postinstall"])
    assert.equal(manifest.scripts[forbidden], undefined, forbidden)
})
test("Chat installer plan performs no install and enumerates dependency owners before consumers", () => {
  const result = spawnSync(process.execPath, [resolve(root, "scripts/chat-workspace/install.mjs"), "--plan"],
    { cwd: root, encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Plan only: no writes/)
  assert.equal(result.stdout.match(/npm (?:ci|install) --prefix/g).length, installOwners.length)
  assert.ok(installOwners.indexOf("package/chat-ui-react") < installOwners.indexOf("package/chat-workspace"))
  assert.ok(installOwners.indexOf("lib/mcp-workspace") < installOwners.indexOf("plugins/chat-workspace"))
  assert.ok(installOwners.indexOf("lib/session-runtime-v2") < installOwners.indexOf("plugins/chat-workspace"))
  assert.ok(builtBeforeConsumers.has("lib/session-runtime-v2"))
  assert.match(result.stdout, /npm ci --prefix lib\/session-runtime-v2 /)
  assert.match(result.stdout, /npm run build --prefix lib\/session-runtime-v2/)
  for (const consumer of ["package/chat-workspace", "plugins/chat-workspace"])
    assert.ok(installOwners.indexOf("lib/parse-token") < installOwners.indexOf(consumer))
  assert.ok(builtBeforeConsumers.has("lib/parse-token"))
  assert.ok(builtBeforeConsumers.has("lib/tool-status"))
  assert.ok(builtBeforeConsumers.has("package/chat-workspace/internal/tool_presentation"))
  for (const owner of ["package/chat-workspace/internal/tool_presentation", "package/chat-workspace", "plugins/chat-workspace"])
    assert.ok(installOwners.indexOf("lib/tool-status") < installOwners.indexOf(owner))
  assert.match(result.stdout, /--install-links=true/)
  assert.ok(!result.stdout.includes("--install-links=false"))
  for (const cli of ["plugins/chat-workspace/cli/runtime", "plugins/chat-workspace/cli/tui"]) {
    assert.ok(installOwners.indexOf(cli) > installOwners.indexOf("plugins/chat-workspace"))
    assert.equal(JSON.parse(readFileSync(resolve(root, cli, "package.json"), "utf8"))
      .dependencies["@hh/message-hub"], "file:../../../../lib/message_hub")
  }
  for (const owner of builtBeforeConsumers) assert.ok(result.stdout.includes(`npm run build --prefix ${owner}`))
})
test("Chat installer installs Session Runtime V2's pinned CBOR dependencies before its build", async () => {
  const calls = []
  await installChatWorkspace({ root, npmCli: resolve(root, "npm-cli-fixture.js"), detach: async () => false,
    run: (_command, args) => { calls.push(args.slice(1)); return { status: 0 } } })
  const sdk = resolve(root, "lib/session-runtime-v2")
  const installed = calls.findIndex(args => args[1] === "--prefix" && args[2] === sdk)
  const built = calls.findIndex(args => args[0] === "run" && args[3] === sdk)
  assert.ok(installed >= 0 && built > installed)
  assert.equal(calls[installed][0], "ci")
  const manifest = JSON.parse(readFileSync(resolve(sdk, "package.json"), "utf8"))
  assert.equal(manifest.dependencies["cbor-x"], "^1.6.6")
  assert.equal(manifest.dependencies["smol-toml"], "^1.9.0")
})
test("consumer lock matching selects a deliberate install for dependency migrations, not a ci retry", () => {
  const manifest = { name: "consumer", version: "1.0.0", dependencies: { a: "1", "@hh/parse-token": "file:../../lib/parse-token" } }
  const lock = { lockfileVersion: 3, packages: { "": structuredClone(manifest) } }
  assert.equal(lockMatchesManifest(manifest, lock), true)
  assert.equal(lockMatchesManifest(manifest, { ...lock, packages: { "": { ...manifest,
    dependencies: { "@hh/parse-token": "file:../../lib/parse-token", a: "1" } } } }), true)
  assert.equal(lockMatchesManifest(manifest, {}), false)
  for (const changed of [
    { ...manifest, dependencies: { a: "1" } },
    { ...manifest, dependencies: { ...manifest.dependencies, a: "2" } },
    { ...manifest, dependencies: { ...manifest.dependencies, extra: "1" } },
    { ...manifest, devDependencies: { typescript: "7" } },
    { ...manifest, version: "2.0.0" },
  ]) assert.equal(lockMatchesManifest(changed, lock), false)
})

test("installer builds parser before packing either declared consumer and never installs it as a junction", async () => {
  const calls = []
  await installChatWorkspace({ root, npmCli: resolve(root, "npm-cli-fixture.js"), detach: async () => false,
    run: (_command, args) => { calls.push(args.slice(1)); return { status: 0 } } })
  const parserBuild = calls.findIndex(args => args[0] === "run" && args[3] === resolve(root, "lib/parse-token"))
  assert.ok(parserBuild >= 0)
  for (const owner of ["package/chat-workspace", "plugins/chat-workspace"]) {
    const consumerInstall = calls.findIndex(args => args[1] === "--prefix" && args[2] === resolve(root, owner))
    assert.ok(consumerInstall > parserBuild, owner)
    assert.ok(calls[consumerInstall].includes("--install-links=true"))
    const manifest = JSON.parse(readFileSync(resolve(root, owner, "package.json"), "utf8"))
    assert.equal(manifest.dependencies["@hh/parse-token"], "file:../../lib/parse-token")
  }
})

test("tool-status is built and installed before dispatcher build and application consumers", async () => {
  const calls = []
  await installChatWorkspace({ root, npmCli: resolve(root, "npm-cli-fixture.js"), detach: async () => false,
    run: (_command, args) => { calls.push(args.slice(1)); return { status: 0 } } })
  const built = owner => calls.findIndex(args => args[0] === "run" && args[3] === resolve(root, owner))
  const installed = owner => calls.findIndex(args => args[1] === "--prefix" && args[2] === resolve(root, owner))
  const dispatcher = "package/chat-workspace/internal/tool_presentation"
  assert.ok(built("lib/tool-status") < installed(dispatcher))
  assert.ok(installed(dispatcher) < built(dispatcher))
  for (const consumer of ["package/chat-workspace", "plugins/chat-workspace"])
    assert.ok(built(dispatcher) < installed(consumer))
  for (const owner of [dispatcher, "package/chat-workspace", "plugins/chat-workspace"]) {
    assert.ok(calls[installed(owner)].includes("--install-links=true"))
    const manifest = JSON.parse(readFileSync(resolve(root, owner, "package.json"), "utf8"))
    assert.equal(manifest.dependencies["@hh/tool-status"], owner === dispatcher
      ? "file:../../../../lib/tool-status" : "file:../../lib/tool-status")
  }
})

test("Chat installer unlinks only the known legacy junction and never recursively deletes its target", async () => {
  const unlinked = []
  const modules = resolve(root, "package/chat-workspace/node_modules")
  const target = resolve(root, "plugins/chat-workspace/node_modules")
  const io = { lstat: async () => ({ isSymbolicLink: () => true }),
    realpath: async () => target, unlink: async path => { unlinked.push(path) } }
  assert.equal(await detachLegacyModules(root, io), true)
  assert.deepEqual(unlinked, [modules])
  unlinked.length = 0
  assert.equal(await detachLegacyModules(root, { ...io,
    lstat: async () => ({ isSymbolicLink: () => false }) }), false)
  assert.equal(await detachLegacyModules(root, { ...io,
    lstat: async () => { throw Object.assign(Error("missing"), { code: "ENOENT" }) } }), false)
  await assert.rejects(detachLegacyModules(root, { ...io, realpath: async () => resolve(root, "other-modules") }),
    /Refusing to unlink unexpected/)
  assert.deepEqual(unlinked, [])
})
test("Chat installer preserves filesystem denial rather than trying another cleanup strategy", async () => {
  const denial = Object.assign(Error("permission denied"), { code: "EACCES" })
  await assert.rejects(detachLegacyModules(root, { lstat: async () => { throw denial } }), cause => cause === denial)
})
test("Chat installer packs local SDKs rather than linking source and stops on first failed owner", async () => {
  const calls = []
  const builds = []
  const npmCli = resolve(root, "npm-cli-fixture.js")
  let detached = false
  await assert.rejects(installChatWorkspace({ root, npmCli,
    detach: async () => { detached = true; return false },
    run: (command, args, options) => {
      assert.ok(detached)
      assert.equal(command, process.execPath)
      assert.equal(args[0], npmCli)
      assert.ok(!args.includes("--force") && !args.includes("--legacy-peer-deps"))
      assert.equal(options.cwd, root)
      if (args[1] === "run") {
        assert.equal(args[2], "build")
        builds.push(args[4])
        return { status: 0 }
      }
      assert.ok(args.includes("--install-links=true"))
      assert.ok(args.includes("--include=dev"))
      calls.push(args[3])
      return { status: calls.length === 2 ? 17 : 0 }
    },
  }), /file-explorer-icons.*exit 17/)
  assert.deepEqual(calls, installOwners.slice(0, 2).map(owner => resolve(root, owner)))
  assert.deepEqual(builds, [resolve(root, "package/desktop_protocol")])
})


test("headless Client SDK builds before its packed composition consumer and has no platform dependencies", async () => {
  const calls = []
  await installChatWorkspace({ root, npmCli: resolve(root, "npm-cli-fixture.js"), detach: async () => false,
    run: (_command, args) => { calls.push(args.slice(1)); return { status: 0 } } })
  const sdk = "package/chat-client", consumer = "package/chat-workspace"
  assert.ok(installOwners.indexOf(sdk) < installOwners.indexOf(consumer))
  assert.ok(builtBeforeConsumers.has(sdk))
  const build = calls.findIndex(args => args[0] === "run" && args[3] === resolve(root, sdk))
  const install = calls.findIndex(args => args[1] === "--prefix" && args[2] === resolve(root, consumer))
  assert.ok(build >= 0 && build < install)
  const manifest = JSON.parse(readFileSync(resolve(root, sdk, "package.json"), "utf8"))
  assert.deepEqual(manifest.dependencies ?? {}, {})
  assert.deepEqual(manifest.peerDependencies ?? {}, {})
  assert.equal(JSON.parse(readFileSync(resolve(root, consumer, "package.json"), "utf8"))
    .dependencies["@hh/chat-client"], "file:../chat-client")
  const adapter = readFileSync(resolve(root, consumer, "src/ui/state.ts"), "utf8")
  // UI implementation accepts the injected Client-state constructor; the
  // canonical Public owner supplies the single real SDK implementation.
  assert.match(adapter, /ports\.createClientState\(/)
  assert.match(adapter, /from "@hh\/chat-client\/types"/)
  assert.match(adapter, /maxRenderRows: MAX_RENDER_ROWS/)
  const publicOwner = readFileSync(resolve(root, consumer, "src/ui/state.public.ts"), "utf8")
  assert.match(publicOwner, /import \{ createChatClientState \} from "@hh\/chat-client\/state"/)
  assert.match(publicOwner, /createClientState: createChatClientState/)
  assert.doesNotMatch(adapter, /new Map|function withUnconfirmedSends/)
  const hostAdapter = readFileSync(resolve(root, consumer, "src/ui/runtime.public.tsx"), "utf8")
  assert.match(hostAdapter, /window\.desktopNative/)
  const transport = readFileSync(resolve(root, consumer, "src/ui/transport.ts"), "utf8")
  assert.match(transport, /const nativeHost = \(\): NativeBridge/)
  assert.match(transport, /if \(!window\.desktopNative\) throw error\("desktop_native"/)
  assert.doesNotMatch(transport, /from ["'][^"']*host\/desktop/)
})
