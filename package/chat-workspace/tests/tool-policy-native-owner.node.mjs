import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { createNativeFileLockClient, isFileLockContention } from
  "../../native-file-lock/dist/index.js"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const runtimeConfigPath = join(root, "configs/runtimev2.toml")
const executable = /tool_runtime_executable\s*=\s*\{\s*path\s*=\s*'([^']+)'/
  .exec(await readFile(runtimeConfigPath, "utf8"))?.[1]

test("Workspace and Dispatcher share one real native repo.json lease", {
  skip: !executable || !existsSync(executable),
}, async () => {
  const require = createRequire(join(root, "host/desktop/package.json"))
  const { build } = require("esbuild")
  const bundle = await mkdtemp(join(tmpdir(), "hh-lock-owner-bundle-"))
  let directory
  try {
    await build({ entryPoints: {
      repository: join(root, "package/chat-workspace/src/backend/repository.public.ts"),
      policy: join(root, "package/chat-workspace/src/backend/tool_dispatch_policy.public.ts"),
    }, outdir: bundle, bundle: true, platform: "node", format: "esm", target: "node24",
    outExtension: { ".js": ".mjs" }, logLevel: "silent",
    nodePaths: [join(root, "host/desktop/node_modules"), join(root, "package/chat-workspace/node_modules")],
    alias: { "@hh/error-contract": join(root, "package/error_contract/error.mjs"),
      "@hh/desktop-protocol": join(root, "package/desktop_protocol/src/protocol.public.ts") },
    })
    const { openWorkspaceRepositoryStore, readWorkspaceRepositoryConfig } =
      await import(pathToFileURL(join(bundle, "repository.mjs")).href)
    const { createWorkspaceToolPolicyOwner } =
      await import(pathToFileURL(join(bundle, "policy.mjs")).href)
    directory = await mkdtemp(join(tmpdir(), "hh-shared-native-repo-"))
    const workspaceRoot = join(directory, "metadata")
    const source = join(directory, "repository")
    const configPath = join(directory, "workspace.toml")
    await mkdir(source)
    await writeFile(configPath, '[storage]\nworkspace_db_directory = "./metadata"\n')
    const store = await openWorkspaceRepositoryStore({ workspaceRoot, nativeExecutable: executable })
    try {
      const link = await store.link("conversation", source)
      const policy = await createWorkspaceToolPolicyOwner({ workspaceConfigPath: configPath,
        runtimeConfigPath, nativeExecutable: executable }, { readWorkspaceRepositoryConfig, repository: store })
      try {
        const choice = { id: "none", network_access: "none", filesystem_access: "read_write" }
        // Reader starts before preparation; acquisition must wait for it instead of
        // spawning a competing file_lock process from a second repository owner.
        const read = store.readAccess("conversation", [choice])
        const preparation = policy.resolvePolicy("conversation", "send-one")
        const [selected, lease] = await Promise.all([read, preparation])
        assert.deepEqual(selected, choice)
        try {
          assert.deepEqual(await Promise.all([
            store.readAccess("conversation", [choice]),
            store.readFilesystemMode("conversation"),
            store.readHostLoopback("conversation"),
            store.readReadOnlyFolders("conversation"),
          ]), [choice, "workspace_rw_deny", false, []])
          const competitor = createNativeFileLockClient({ executable, args: ["--", "file_lock"] })
          await assert.rejects(competitor.open(link.repositoryFile), isFileLockContention)
        } finally { await lease.release() }
      } finally { await policy.close() }
      assert.equal(JSON.parse(await readFile(link.repositoryFile, "utf8")).repository.access, "none")
    } finally { store.close() }
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true })
    await rm(bundle, { recursive: true, force: true })
  }
})
