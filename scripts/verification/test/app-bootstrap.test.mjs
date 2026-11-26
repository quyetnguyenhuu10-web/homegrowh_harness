import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { createServer } from "node:net"
import { fileURLToPath } from "node:url"
import { artifactHealth, availableRootPort, instanceEnvironment, needsSetup, requiredArtifacts } from "../../app.mjs"
import { buildLocalNative, generateLocalRuntime, portableModelSettings, portableRuntimeConfig, prepareManualLaunchRuntime, prepareDesktopConversationConfig } from "../../native-bootstrap.mjs"

const repository = fileURLToPath(new URL("../../../", import.meta.url))

test("each checkout runs its own native executable, runtime config and data profile", () => {
  const root = resolve(repository, "first-clone")
  const second = resolve(repository, "other-clone")
  const base = { LOCALAPPDATA: resolve(repository, "profile-fixture"), OWNER_TEST: "preserved" }
  const one = instanceEnvironment(root, base)
  const same = instanceEnvironment(root, base)
  const other = instanceEnvironment(second, base)
  assert.deepEqual(one, same)
  assert.equal(one.OWNER_TEST, "preserved")
  assert.equal(one.HH_EXECUTABLE_DIR, join(root, "executable"))
  assert.equal(one.HH_CHAT_NATIVE_EXECUTABLE, join(root, "executable", "homegrowth_harness.exe"))
  assert.equal(one.HH_ROOT_NATIVE_CONFIG, join(root, ".local", "runtime-root.toml"))
  assert.equal(one.HH_CHAT_RUNTIME_PATH, join(root, ".local", "runtime-chat.toml"))
  assert.equal(one.HH_RUNTIME_CONFIG_PATH, join(root, ".local", "runtimev2.toml"))
  assert.equal(one.HH_ROOT_INSTALLATION, join(root, "session-backend"))
  assert.equal(one.HH_CHAT_APP_ROOT, join(root, "workspace-backend", "standalone"))
  assert.equal(one.HH_CHAT_RENDERER_ASSETS, join(root, "plugins/chat-workspace/dist/desktop"))
  assert.equal(one.HH_ROOT_EXECUTABLE, join(root, "session-backend/build/release/hh-root-transport-g4.exe"))
  assert.equal(one.HH_CHAT_EXECUTABLE, join(root, "workspace-backend/build/release/hh-chat-backend.exe"))
  for (const field of ["HH_ROOT_DATABASE", "HH_CHAT_WORKSPACE_ROOT", "HH_DESKTOP_PROFILE"]) {
    assert.ok(one[field].startsWith(base.LOCALAPPDATA), `${field}: under instance-local data root`)
    assert.notEqual(one[field], other[field], `${field}: two checkouts must not share state`)
  }
  const explicit = instanceEnvironment(root, { ...base, HH_ROOT_DATABASE: "user-selected-database" })
  assert.equal(explicit.HH_ROOT_DATABASE, "user-selected-database")
  assert.equal(explicit.HH_EXECUTABLE_DIR, one.HH_EXECUTABLE_DIR)
  const custom = instanceEnvironment(root, { ...base, HH_ROOT_EXECUTABLE: "custom-root.exe" })
  assert.equal(custom.HH_ROOT_EXECUTABLE, "custom-root.exe")
  assert.equal(custom.HH_CHAT_EXECUTABLE, one.HH_CHAT_EXECUTABLE)
})

test("a second checkout selects its own Root port rather than taking over a running Root", async () => {
  const listener = createServer()
  await new Promise((resolveReady, rejectReady) => {
    listener.once("error", rejectReady)
    listener.listen(0, "127.0.0.1", resolveReady)
  })
  try {
    const occupied = listener.address().port
    const available = await availableRootPort(occupied)
    assert.ok(Number.isSafeInteger(available) && available > 0)
    assert.notEqual(available, occupied)
  } finally {
    await new Promise((resolveClosed, rejectClosed) =>
      listener.close(error => error ? rejectClosed(error) : resolveClosed()))
  }
})

test("native runtime configuration redirects legacy installed binary to checkout-local executable", () => {
  const bin = resolve(repository, "local-clone", "executable")
  const target = join(bin, "homegrowth_harness.exe").replaceAll("\\", "/")
  const previous = "D:/Users/Someone/AppData/Local/Programs/Homegrowh Harness/bin/homegrowth_harness.exe"
  const unrelated = "D:/Users/Someone/other-tool/bin/homegrowth_harness.exe"
  const template = `runtime = "${previous}"\nother = "${unrelated}"\n`
  const portable = portableRuntimeConfig(template, bin)
  assert.ok(portable.includes(target), "runtime points to local checkout")
  assert.ok(!portable.includes(previous), "installed runtime path is gone")
  assert.ok(portable.includes(unrelated), "unrelated paths are preserved")
  assert.throws(() => portableRuntimeConfig(`other = "${unrelated}"`, bin),
    /missing the native multi-call locator/)
})

test("native sandbox read-execute roots include a checkout on an arbitrary volume without widening that volume", () => {
  const binary = "E:/Projects/new-checkout/executable"
  const template = `read_execute_roots = ['C:/', 'D:/']\nruntime = "C:/Users/Someone/AppData/Local/Programs/Homegrowh Harness/bin/homegrowth_harness.exe"`
  const rewritten = portableRuntimeConfig(template, binary)
  assert.match(rewritten, /"E:\/Projects\/new-checkout"/)
  assert.doesNotMatch(rewritten, /"E:\/"/)
  assert.ok(rewritten.includes("C:/"))
  assert.ok(rewritten.includes("D:/"))
})

test("provider settings change only legacy checkout file paths", () => {
  const root = resolve(repository, "other-clone")
  const target = root.replaceAll("\\", "/")
  const source = 'fixture = "D:/homegrowh_harness/fixtures/sample.txt"\nmodel = "test-model"\nother = "D:/homegrowh_harness2/unrelated"'
  const portable = portableModelSettings(source, root)
  assert.ok(portable.includes(`${target}/fixtures/sample.txt`))
  assert.ok(portable.includes('model = "test-model"'))
  assert.ok(portable.includes("D:/homegrowh_harness2/unrelated"))
})

test("checkout-local model and provider selections survive later setup runs", async () => {
  const root = await mkdtemp(resolve(repository, ".app-bootstrap-test-"))
  try {
    const configs = join(root, "configs")
    await mkdir(configs, { recursive: true })
    await writeFile(join(configs, "runtimev2.toml"),
      'runtime = "C:/Users/Someone/AppData/Local/Programs/Homegrowh Harness/bin/homegrowth_harness.exe"')
    await writeFile(join(configs, "settings.toml"), 'model = "original"')
    await writeFile(join(configs, "providers.toml"), 'provider = "original"')
    const first = await generateLocalRuntime({ root })
    assert.ok((await readFile(first.runtimePath, "utf8")).includes(join(root, "executable").replaceAll("\\", "/")))
    assert.notEqual(first.rootRuntimePath, first.chatRuntimePath)
    assert.equal(await readFile(first.rootRuntimePath, "utf8"), await readFile(first.runtimePath, "utf8"))
    assert.ok((await readFile(first.chatRuntimePath, "utf8")).includes(join(root, "executable").replaceAll("\\", "/")))
    await writeFile(join(root, ".local", "settings.toml"), 'model = "user-choice"')
    await writeFile(join(root, ".local", "providers.toml"), 'provider = "user-choice"')
    await generateLocalRuntime({ root })
    assert.equal(await readFile(join(root, ".local", "settings.toml"), "utf8"), 'model = "user-choice"')
    assert.equal(await readFile(join(root, ".local", "providers.toml"), "utf8"), 'provider = "user-choice"')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("Native bootstrap targets a dedicated checkout CMake tree and never an installed tree",
  { skip: process.platform !== "win32" }, async () => {
    const root = await mkdtemp(resolve(repository, ".app-bootstrap-test-"))
    try {
      await mkdir(join(root, "configs"), { recursive: true })
      await writeFile(join(root, "configs", "runtimev2.toml"),
        'runtime = "C:/Users/Someone/AppData/Local/Programs/Homegrowh Harness/bin/homegrowth_harness.exe"')
      const bin = join(root, "executable")
      await mkdir(join(bin, "node"), { recursive: true })
      await mkdir(join(root, "build", "Debug"), { recursive: true })
      for (const filename of ["homegrowth_harness.exe", "node/node.exe"])
        await writeFile(join(bin, filename), "fixture")
      await writeFile(join(root, "build", "Debug", "job_owner.exe"), "fixture")
      const commands = []
      await buildLocalNative({ root, execute: async args => { commands.push(args) } })
      assert.equal(commands.length, 2)
      assert.deepEqual(commands[0].slice(0, 8), ["-S", root, "-B", join(root, "build", "checkout-vs2022"), "-G", "Visual Studio 17 2022", "-A", "x64"])
      assert.deepEqual(commands[1].slice(0, 2), ["--build", join(root, "build", "checkout-vs2022")])
      assert.equal(await readFile(join(bin, "job_owner_host.exe"), "utf8"), "fixture")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

test("setup marker is valid only while every checkout-owned artifact remains available", async () => {
  const root = await mkdtemp(resolve(repository, ".app-bootstrap-test-"))
  try {
    assert.deepEqual(await artifactHealth(root), [...requiredArtifacts])
    assert.equal(await needsSetup({ root, fingerprint: "same-revision" }), true)
    for (const artifact of requiredArtifacts) {
      const target = resolve(root, artifact)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, "fixture binary or bundle")
    }
    assert.deepEqual(await artifactHealth(root), [])
    const marker = resolve(root, ".local", "app-setup.json")
    await mkdir(dirname(marker), { recursive: true })
    await writeFile(marker, JSON.stringify({ version: 1, fingerprint: "same-revision" }))
    assert.equal(await needsSetup({ root, fingerprint: "same-revision" }), false)
    assert.equal(await needsSetup({ root, fingerprint: "new-revision" }), true)
    const broken = resolve(root, requiredArtifacts[requiredArtifacts.length - 1])
    await writeFile(broken, "")
    assert.deepEqual(await artifactHealth(root), [requiredArtifacts[requiredArtifacts.length - 1]])
    assert.equal(await needsSetup({ root, fingerprint: "same-revision" }), true)
    assert.equal(JSON.parse(await readFile(marker, "utf8")).fingerprint, "same-revision")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})


test("manual startup supplies explicit separate Native runtime configs without altering app bootstrap or existing selections", async () => {
  const root = await mkdtemp(resolve(repository, ".app-bootstrap-test-"))
  try {
    const bin = join(root, "native-bin")
    await mkdir(bin, { recursive: true })
    await mkdir(join(root, "configs"), { recursive: true })
    await mkdir(join(root, ".local"), { recursive: true })
    await writeFile(join(bin, "homegrowth_harness.exe"), "fixture")
    await writeFile(join(root, "configs/runtimev2.toml"), 'runtime = "C:/Users/Someone/AppData/Local/Programs/Homegrowh Harness/bin/homegrowth_harness.exe"\ntool = "../package/tools/src/tool_definitions.json"')
    await writeFile(join(root, "configs/settings.toml"), "original")
    await writeFile(join(root, ".local/settings.toml"), "user choice")
    await writeFile(join(root, ".local/runtimev2.toml"), "app runtime")
    const env = await prepareManualLaunchRuntime(root, {}, bin)
    assert.notEqual(env.HH_ROOT_NATIVE_CONFIG, env.HH_CHAT_RUNTIME_PATH)
    for (const key of ["HH_ROOT_NATIVE_CONFIG", "HH_CHAT_RUNTIME_PATH"])
      assert.ok((await readFile(env[key], "utf8")).includes(join(bin, "homegrowth_harness.exe").replaceAll("\\", "/")))
    assert.match(await readFile(env.HH_CHAT_RUNTIME_PATH, "utf8"), /workspace-backend\/standalone\/assets\/tools/)
    assert.equal(await readFile(join(root, ".local/settings.toml"), "utf8"), "user choice")
    assert.equal(await readFile(join(root, ".local/runtimev2.toml"), "utf8"), "app runtime")
    const explicit = { HH_ROOT_INSTALLATION: "external-root", HH_CHAT_RUNTIME_PATH: "external-chat.toml" }
    assert.deepEqual(await prepareManualLaunchRuntime(root, explicit, join(root, "missing")), explicit)
  } finally { await rm(root, { recursive: true, force: true }) }
})


test("Desktop extension config follows the selected Session database beside generated runtime only", async () => {
  const root = await mkdtemp(resolve(repository, ".app-bootstrap-test-"))
  try {
    const runtime = join(root, ".local/runtime-start-workspace.toml")
    const database = join(root, "selected-conversations")
    const file = await prepareDesktopConversationConfig(root, runtime, database)
    assert.equal(file, join(root, ".local/conversation.toml"))
    assert.equal(await readFile(file, "utf8"), `[storage]\nconversation_db_directory = ${JSON.stringify(database.replaceAll("\\", "/"))}\n`)
    const before = await readFile(file, "utf8")
    assert.equal(await prepareDesktopConversationConfig(root, join(root, "external/runtime.toml"), "other"), undefined)
    assert.equal(await readFile(file, "utf8"), before)
    const other = join(root, "other-conversations")
    await prepareDesktopConversationConfig(root, join(root, ".local/runtimev2.toml"), other)
    assert.ok((await readFile(file, "utf8")).includes(other.replaceAll("\\", "/")))
  } finally { await rm(root, { recursive: true, force: true }) }
})
