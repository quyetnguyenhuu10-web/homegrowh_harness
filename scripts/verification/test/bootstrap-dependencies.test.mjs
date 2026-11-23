import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { installOwners, sdkBuildOwners, prepareDependencies } from "../../bootstrap-dependencies.mjs"

const repository = fileURLToPath(new URL("../../../", import.meta.url))
const key = path => path.replaceAll("\\", "/")
const manifest = owner => JSON.parse(readFileSync(resolve(repository, owner, "package.json"), "utf8"))

function localDependencies(owner) {
  const source = manifest(owner)
  const fields = ["dependencies", "devDependencies", "optionalDependencies"]
  return fields.flatMap(field => Object.entries(source[field] ?? {}))
    .filter(([, version]) => typeof version === "string" && version.startsWith("file:"))
    .map(([name, version]) => ({ name,
      owner: key(relative(repository, resolve(repository, owner, version.slice(5)))) }))
}

test("fresh-checkout dependency seed covers every local file: package without cycles or duplicate owners", () => {
  assert.equal(new Set(installOwners).size, installOwners.length)
  assert.equal(new Set(sdkBuildOwners).size, sdkBuildOwners.length)
  for (const owner of installOwners) {
    const declaredName = manifest(owner).name
    assert.ok(declaredName, `${owner} must have a package name`)
    for (const dependency of localDependencies(owner)) {
      assert.ok(dependency.owner && !dependency.owner.startsWith(".."),
        `${owner}: ${dependency.name} must stay within the checkout`)
      assert.ok(installOwners.includes(dependency.owner),
        `${owner}: ${dependency.name} requires install owner ${dependency.owner}`)
      assert.equal(manifest(dependency.owner).name, dependency.name,
        `${owner}: file: dependency ${dependency.name} points to the wrong package`)
    }
  }
})

test("SDK build sequence follows local file: dependencies and includes transport artifacts", () => {
  const buildIndex = new Map(sdkBuildOwners.map((owner, index) => [owner, index]))
  for (const owner of sdkBuildOwners) {
    assert.ok(installOwners.includes(owner), `${owner}: must be installed before build`)
    assert.ok(manifest(owner).scripts?.build, `${owner}: missing build script`)
    for (const dependency of localDependencies(owner)) {
      if (!buildIndex.has(dependency.owner)) continue
      assert.ok(buildIndex.get(dependency.owner) < buildIndex.get(owner),
        `${owner}: SDK ${dependency.owner} must be built earlier`)
    }
  }
  for (const owner of ["lib/priority-transport", "lib/sequence-journal",
    "lib/sequence-replay", "package/harness-gateway"]) {
    assert.ok(installOwners.includes(owner), `${owner}: missing dependency install`)
    assert.ok(buildIndex.has(owner), `${owner}: missing SDK build`)
  }
})

test("Root and Chat use distinct named Session packages and build owners", () => {
  const rootSession = "backend/internal/session"
  const chatSession = "package/chat-workspace/internal/session"
  assert.equal(manifest(rootSession).name, "@hh/root-session")
  assert.equal(manifest(chatSession).name, "@hh/desktop-session")
  assert.equal(manifest("backend").name, "@hh/root-backend")
  for (const owner of [rootSession, chatSession]) {
    assert.ok(installOwners.includes(owner), `${owner}: missing install`)
    assert.ok(sdkBuildOwners.includes(owner), `${owner}: missing build`)
    assert.ok(sdkBuildOwners.indexOf("lib/session-runtime-v2") < sdkBuildOwners.indexOf(owner),
      `${owner}: Session Runtime V2 must be built first`)
  }
  assert.equal(manifest("backend").dependencies["@hh/root-session"],
    "file:./internal/session")
  assert.equal(manifest("package/chat-workspace").dependencies["@hh/desktop-session"],
    "file:./internal/session")
  assert.equal(Object.hasOwn(manifest("backend").dependencies, "@hh/desktop-session"), false)
  assert.equal(Object.hasOwn(manifest("package/chat-workspace").dependencies, "@hh/root-session"), false)
  assert.ok(installOwners.indexOf(rootSession) < installOwners.indexOf("backend"))
  assert.ok(installOwners.indexOf(chatSession) < installOwners.indexOf("package/chat-workspace"))
})

async function fixture(run, manifests = {}) {
  const root = await mkdtemp(resolve(repository, ".bootstrap-dependencies-test-"))
  try {
    for (const owner of installOwners) {
      const target = resolve(root, owner, "package.json")
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, JSON.stringify({ name: manifest(owner).name, version: "0.0.0",
        ...manifests[owner] }))
    }
    // `prepareDependencies` uses the installed Electron executable as its
    // completion guard. The fixture never invokes npm or installs Electron.
    const electron = resolve(root, "host/desktop/node_modules/electron/dist/electron.exe")
    await mkdir(dirname(electron), { recursive: true })
    await writeFile(electron, "fixture")
    await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test("bootstrap installs all owners before SDK builds and never consults/writes package locks", async () => {
  await fixture(async root => {
    const commands = []
    const environment = { npm_execpath: process.execPath }
    await prepareDependencies({ root, env: environment, log: () => {},
      execute: async (command, args, cwd, env) => {
        commands.push({ command, args, cwd, env })
      } })
    assert.equal(commands.length, installOwners.length + sdkBuildOwners.length)
    for (const [index, owner] of installOwners.entries()) {
      const call = commands[index]
      assert.equal(call.command, process.execPath)
      assert.deepEqual(call.args.slice(0, 4), [process.execPath, "install", "--prefix", resolve(root, owner)])
      assert.equal(call.cwd, root)
      assert.equal(call.env.npm_execpath, process.execPath)
      for (const flag of ["--package-lock=false", "--ignore-scripts", "--install-links=true", "--include=dev"])
        assert.ok(call.args.includes(flag), `${owner}: expected ${flag}`)
      assert.ok(!call.args.includes("ci") && !call.args.includes("--force"))
    }
    for (const [index, owner] of sdkBuildOwners.entries()) {
      assert.deepEqual(commands[installOwners.length + index].args,
        [process.execPath, "run", "build", "--prefix", resolve(root, owner)])
    }
    assert.equal(await readFile(resolve(root, "package.json"), "utf8").then(s => JSON.parse(s).name),
      manifest(".").name)
  })
})

test("bootstrap aborts on the first failed install without starting a build", async () => {
  await fixture(async root => {
    const calls = []
    const failure = new Error("npm seed failed")
    await assert.rejects(prepareDependencies({ root, env: { npm_execpath: process.execPath },
      log: () => {}, execute: async (_command, args) => {
        calls.push(args)
        if (calls.length === 2) throw failure
      } }), error => error === failure)
    assert.equal(calls.length, 2)
    assert.ok(calls.every(args => args[1] === "install"))
  })
})

test("freshly built local SDK dist replaces old packaged artifacts in its independent consumer", async () => {
  await fixture(async root => {
    const producer = resolve(root, "package/error_contract")
    const packaged = resolve(root, "host/desktop/node_modules/@hh/error-contract/dist/error.public.js")
    await mkdir(dirname(packaged), { recursive: true })
    await writeFile(packaged, "stale-version")
    await prepareDependencies({ root, env: { npm_execpath: process.execPath }, log: () => {},
      execute: async (_command, args) => {
        if (args[1] !== "run" || args[2] !== "build" || args[4] !== producer) return
        const output = resolve(producer, "dist/error.public.js")
        await mkdir(dirname(output), { recursive: true })
        await writeFile(output, "freshly-built-version")
      } })
    assert.equal(await readFile(packaged, "utf8"), "freshly-built-version")
    assert.equal(await readFile(resolve(producer, "dist/error.public.js"), "utf8"),
      "freshly-built-version")
  }, { "host/desktop": { dependencies: {
    "@hh/error-contract": "file:../../package/error_contract",
  } } })
})

test("Root and Chat consumers receive their own Session builds", async () => {
  const rootSession = "backend/internal/session"
  const chatSession = "package/chat-workspace/internal/session"
  await fixture(async root => {
    const signatures = new Map([[rootSession, "root-session"], [chatSession, "chat-session"]])
    const packaged = owner => resolve(root, owner, "node_modules",
      owner === "backend" ? "@hh/root-session" : "@hh/desktop-session",
      "dist/session.public.js")
    for (const owner of ["backend", "package/chat-workspace"]) {
      await mkdir(dirname(packaged(owner)), { recursive: true })
      await writeFile(packaged(owner), "stale-session")
    }
    await prepareDependencies({ root, env: { npm_execpath: process.execPath }, log: () => {},
      execute: async (_command, args) => {
        if (args[1] !== "run" || args[2] !== "build") return
        for (const [owner, signature] of signatures) {
          if (args[4] !== resolve(root, owner)) continue
          const output = resolve(root, owner, "dist/session.public.js")
          await mkdir(dirname(output), { recursive: true })
          await writeFile(output, signature)
        }
      } })
    assert.equal(await readFile(packaged("backend"), "utf8"), "root-session")
    assert.equal(await readFile(packaged("package/chat-workspace"), "utf8"), "chat-session")
  }, {
    backend: { dependencies: { "@hh/root-session": "file:./internal/session" } },
    "package/chat-workspace": { dependencies: {
      "@hh/desktop-session": "file:./internal/session",
    } },
  })
})
