/** Root dependency boundary regression: the application still ships Chat. */
import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join, resolve, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)))
const chatOwned = ["package/chat-workspace", "plugins/chat-workspace"]
const read = path => readFileSync(join(root, path), "utf8")

function productionSources(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(item => {
    const file = join(directory, item.name)
    if (item.isDirectory() && ["node_modules", "dist", "build"].includes(item.name)) return []
    return item.isDirectory() ? productionSources(file)
      : item.isFile() && /\.(ts|mjs)$/.test(item.name) ? [file] : []
  })
}

test("the integration branch retains both independent Chat Workspace trees", () => {
  assert.deepEqual(chatOwned.filter(path => existsSync(join(root, path))), chatOwned)
})

test("Root package manifest does not depend on independently present Chat owners", () => {
  const manifest = JSON.parse(read("backend/package.json"))
  const dependents = Object.entries({
    ...manifest.dependencies, ...manifest.devDependencies, ...manifest.optionalDependencies,
  }).filter(([, spec]) => typeof spec === "string" && spec.startsWith("file:"))
    .map(([name, spec]) => ({ name,
      path: resolve(root, "backend", spec.slice(5)) }))
    .filter(({ path }) => chatOwned.some(owner => {
      const prefix = join(root, owner)
      return path === prefix || path.startsWith(prefix + sep)
    }))
    .map(({ name }) => name)
  assert.deepEqual(dependents, [], "Root cannot depend on a Chat-owned package")
})

test("Root and Chat package identities stay separate rather than aliasing Desktop names", () => {
  const backend = JSON.parse(read("backend/package.json"))
  const rootSession = JSON.parse(read("backend/internal/session/package.json"))
  const chatSession = JSON.parse(read("package/chat-workspace/internal/session/package.json"))
  assert.equal(backend.name, "@hh/root-backend")
  assert.equal(rootSession.name, "@hh/root-session")
  assert.equal(chatSession.name, "@hh/desktop-session")
  assert.equal(backend.dependencies["@hh/root-session"], "file:./internal/session")
  assert.equal(Object.hasOwn(backend.dependencies, "@hh/desktop-session"), false)
  assert.equal(Object.hasOwn(backend.dependencies, "@hh/chat-workspace-backend"), false)
  assert.doesNotMatch(read("backend/src/root_backend.public.ts"), /@hh\/desktop-session/)
  assert.doesNotMatch(read("backend/scripts/build.mjs"), /@hh\/desktop-session/)
  assert.doesNotMatch(read("backend/tsconfig.json"), /@hh\/desktop-session/)
  const lock = JSON.parse(read("backend/package-lock.json"))
  assert.equal(lock.name, backend.name)
  assert.equal(lock.packages[""].name, backend.name)
  assert.equal(lock.packages["internal/session"].name, rootSession.name)
  assert.ok(Object.hasOwn(lock.packages, "node_modules/@hh/root-session"))
  assert.equal(Object.hasOwn(lock.packages, "node_modules/@hh/desktop-session"), false)
})

test("Root's production imports do not rely on Chat-owned packages", () => {
  const offenders = []
  const sources = ["backend/src", "backend/internal"]
    .flatMap(path => productionSources(join(root, path)))
  for (const file of sources) {
    const content = readFileSync(file, "utf8")
    for (const path of chatOwned)
      if (content.includes(path))
        offenders.push(relative(root, file).replaceAll("\\", "/") + ": " + path)
    // Unlike former Chat-private packages that have moved into Root, the
    // desktop event dispatcher must stay a Chat consumer-only dependency.
    if (/(?:from|import\(|require\()\s*["']@hh\/desktop-event-dispatcher(?:\/|["'])/.test(content))
      offenders.push(relative(root, file).replaceAll("\\", "/") + ": @hh/desktop-event-dispatcher")
  }
  assert.deepEqual(offenders, [], "Runtime imports cross the Root -> Chat ownership boundary")
})

test("Root build does not copy outputs from Chat Workspace", () => {
  const buildFiles = ["backend/scripts/build.mjs", "backend/scripts/build-tests.mjs"]
  const violations = buildFiles.flatMap(file => chatOwned.filter(path => read(file).includes(path))
    .map(path => `${file}: ${path}`))
  assert.deepEqual(violations, [], "Root build recipes must not read Chat-owned assets or modules")
})

test("Root owns its build toolchain without relying on Desktop installation", () => {
  const manifest = JSON.parse(read("backend/package.json"))
  assert.equal(typeof manifest.devDependencies?.esbuild, "string",
    "Root must declare esbuild instead of borrowing Desktop's installation")
  for (const file of ["backend/scripts/setup.mjs", "backend/scripts/build.mjs",
    "backend/scripts/build-tests.mjs",
    "backend/internal/session_persistence/scripts/build.mjs"]) {
    assert.doesNotMatch(read(file), /host[\\/](?:desktop|web_pc|web-mobile|cliV2)(?:[\\/]|\b)/,
      `${file} cannot require any Host package or toolchain to be installed`)
  }
})

test("Root's test command never starts Chat-owned build or test suites", () => {
  const manifest = JSON.parse(read("backend/package.json"))
  const commands = Object.entries(manifest.scripts ?? {})
    .filter(([name]) => name === "test" || name.startsWith("test:"))
  const violations = commands.filter(([, script]) =>
    chatOwned.some(owner => script.includes(owner)))
  assert.deepEqual(violations, [], "Root test scripts must work with Chat removed")
})

test("Root lockfile contains no Chat-owned file dependencies", () => {
  const lock = read("backend/package-lock.json")
  assert.deepEqual(chatOwned.filter(owner => lock.includes(owner)), [],
    "Lockfile must reflect Root-owned dependencies, even when Chat is installed separately")
})

test("Root package does not install Chat projection, composer, or other dead Host dependencies", () => {
  const { dependencies } = JSON.parse(read("backend/package.json"))
  for (const name of ["@hh/chat-client", "@hh/chat-presentation-core", "@hh/conversation-list",
    "@hh/conversation-history-pager", "@hh/conversation-timeline", "@hh/desktop-protocol",
    "@hh/file-change-ledger", "@hh/native-file-lock", "@hh/parse-token", "@hh/tool-status"])
    assert.equal(Object.hasOwn(dependencies, name), false, `Root must not own ${name}`)
})

test("Root source has no former Host/Workspace server or unused worker entrypoints", () => {
  for (const file of ["backend/src/backend/host.public.ts", "backend/src/server.public.ts",
    "backend/src/server.shared_leaf.ts", "backend/src/runtime.public.ts",
    "backend/src/database_service.worker.public.ts", "backend/src/backend/session_row_ram.worker.public.ts",
    "backend/src/backend/root_storage_ready.public.ts", "backend/src/prompt/WORKSPACE_ACTIVE.md"])
    assert.equal(existsSync(join(root, file)), false, `Dead Chat/Host source still in Root: ${file}`)
  assert.doesNotMatch(read("backend/src/backend/config.ts"), /\bDesktopConfig\b|\breadConfig\s*\(/)
})
