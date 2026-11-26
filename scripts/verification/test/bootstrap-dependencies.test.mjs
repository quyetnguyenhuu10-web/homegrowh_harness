import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { dirname, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { installOwners, sdkBuildOwners, prepareDependencies, syncRendererSdkCopies } from "../../bootstrap-dependencies.mjs"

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

test("Desktop renderer consumes public SDKs; neither retired TS backend is installed", () => {
  const renderer = "workspace-frontend"
  assert.ok(installOwners.includes(renderer))
  assert.ok(!sdkBuildOwners.includes(renderer))
  for (const owner of [...installOwners, ...sdkBuildOwners])
    assert.ok(owner !== "backend" && !owner.startsWith("backend/")
      && owner !== "package/chat-workspace" && !owner.startsWith("package/chat-workspace/"))
  const dependencies = manifest(renderer).dependencies
  assert.equal(dependencies["@hh/chat-client"], "file:../package/chat-client")
  assert.equal(dependencies["@hh/desktop-protocol"], "file:../package/desktop_protocol")
  assert.equal(dependencies["@hh/chat-ui-react"], "file:../package/chat-ui-react")
  for (const name of ["@hh/desktop-session", "@hh/root-session", "@hh/tool-presentation-dispatcher"])
    assert.equal(Object.hasOwn(dependencies, name), false, name)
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

test("Desktop renderer receives the freshly built public Client SDK", async () => {
  const client = "package/chat-client"
  await fixture(async root => {
    const packaged = resolve(root, "workspace-frontend/node_modules/@hh/chat-client/dist/state.public.js")
    await mkdir(dirname(packaged), { recursive: true })
    await writeFile(packaged, "stale-client")
    await prepareDependencies({ root, env: { npm_execpath: process.execPath }, log: () => {},
      execute: async (_command, args) => {
        if (args[1] !== "run" || args[2] !== "build" || args[4] !== resolve(root, client)) return
        const output = resolve(root, client, "dist/state.public.js")
        await mkdir(dirname(output), { recursive: true })
        await writeFile(output, "fresh-client")
      } })
    assert.equal(await readFile(packaged, "utf8"), "fresh-client")
  }, {
    "workspace-frontend": { dependencies: {
      "@hh/chat-client": "file:../package/chat-client",
    } },
  })
})

test("developer SDK sync refreshes the public export map and dist in both renderer consumers", async () => {
  const owners = ["workspace-frontend", "plugins/chat-workspace"]
  const name = "@hh/chat-client"
  const producer = "package/chat-client"
  await fixture(async root => {
    const fresh = { name, version: "0.0.0", exports: { "./receipts": "./dist/receipts.public.js" } }
    await writeFile(resolve(root, producer, "package.json"), JSON.stringify(fresh))
    await mkdir(resolve(root, producer, "dist"), { recursive: true })
    await writeFile(resolve(root, producer, "dist/receipts.public.js"), "fresh receipts")
    for (const owner of owners) {
      const installed = resolve(root, owner, "node_modules", name)
      await mkdir(resolve(installed, "dist"), { recursive: true })
      await writeFile(resolve(installed, "package.json"), JSON.stringify({ name, version: "0.0.0" }))
    }
    await syncRendererSdkCopies({ root })
    for (const owner of owners) {
      const installed = resolve(root, owner, "node_modules", name)
      assert.deepEqual(JSON.parse(await readFile(resolve(installed, "package.json"), "utf8")), fresh)
      assert.equal(await readFile(resolve(installed, "dist/receipts.public.js"), "utf8"), "fresh receipts")
    }
  }, {
    [owners[0]]: { dependencies: { [name]: "file:../package/chat-client" } },
    [owners[1]]: { dependencies: { [name]: "file:../../package/chat-client" } },
  })
})

test("developer SDK sync leaves source junctions intact and rejects unrelated targets", async () => {
  const name = "@hh/chat-client"
  const owner = "workspace-frontend"
  await fixture(async root => {
    const producer = resolve(root, "package/chat-client")
    const installed = resolve(root, owner, "node_modules", name)
    await mkdir(resolve(producer, "dist"), { recursive: true })
    await writeFile(resolve(producer, "dist/index.js"), "producer")
    await mkdir(dirname(installed), { recursive: true })
    await symlink(producer, installed, process.platform === "win32" ? "junction" : "dir")
    await syncRendererSdkCopies({ root })
    assert.equal(await readFile(resolve(installed, "dist/index.js"), "utf8"), "producer")
    const foreign = resolve(root, "foreign")
    await mkdir(resolve(foreign, "dist"), { recursive: true })
    await writeFile(resolve(foreign, "dist/index.js"), "foreign")
    await rm(installed, { force: true })
    await symlink(foreign, installed, process.platform === "win32" ? "junction" : "dir")
    await assert.rejects(syncRendererSdkCopies({ root }), /unexpected SDK link/)
    assert.equal(await readFile(resolve(foreign, "dist/index.js"), "utf8"), "foreign")
  }, {
    [owner]: { dependencies: { [name]: "file:../package/chat-client" } },
  })
})
