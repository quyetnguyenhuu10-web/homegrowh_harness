import { expect, test } from "bun:test"
import { join, resolve } from "node:path"
import { createWorkspaceToolPolicyOwner } from "../src/backend/tool_dispatch_policy.public.js"

const root = resolve(import.meta.dir, "../../..")
const choice = { id: "none", filesystem_access: "read_write" as const,
  network_access: "none" as const }

test("Tool Dispatcher reuses the Workspace repository owner and its native repo.json lease", async () => {
  let acquisitions = 0, releases = 0, storeCloses = 0
  const repository = {
    workspaceRoot: root,
    get: (id: string) => id === "conversation" ? { repositoryPath: root } : null,
    readAccess: async () => choice,
    readFilesystemMode: async () => "workspace_rw_deny",
    readHostLoopback: async () => false,
    readReadOnlyFolders: async () => [] as string[],
    inspectReadOnlyFolders: async () => ({ paths: [] as string[], changed: false }),
    async acquireAccess() {
      acquisitions++
      return { network_access: "none" as const, host_loopback: false,
        async close() { releases++ } }
    },
    close() { storeCloses++ },
  }
  const options = { workspaceConfigPath: join(root, "configs/chat-workspace.toml"),
    runtimeConfigPath: join(root, "configs/runtimev2.toml"),
    nativeExecutable: join(root, "executable/homegrowth_harness.exe") }
  const policy = await createWorkspaceToolPolicyOwner(options, {
    readWorkspaceRepositoryConfig: async () => ({ workspaceRoot: root }), repository,
  })
  const leased = await policy.resolvePolicy("conversation", "send-1")
  expect(leased.policy.workspace_path).toBe(root)
  expect(acquisitions).toBe(1)
  // A simultaneous metadata read must use this exact same repository owner.
  expect(await policy.readActiveRepository("conversation", "readAccess"))
    .toEqual({ active: true, value: choice })
  // Different Send IDs must not attempt a second native CreateFileW on this lease.
  await expect(policy.resolvePolicy("conversation", "send-2"))
    .rejects.toMatchObject({ operation: "tool_policy", type: "configuration_error" })
  expect(acquisitions).toBe(1)
  await leased.release()
  expect(releases).toBe(1)
  expect(await policy.readActiveRepository("conversation", "readAccess"))
    .toEqual({ active: false })
  await policy.close()
  // The bootstrapped Workspace service, not the policy, closes its repository.
  expect(storeCloses).toBe(0)
  repository.close()
  expect(storeCloses).toBe(1)
})

test("Tool Dispatcher refuses a repository owner from another Workspace root", async () => {
  const repository = {
    workspaceRoot: root,
    get: () => null,
    readAccess: async () => choice,
    readFilesystemMode: async () => "workspace_rw_deny",
    readHostLoopback: async () => false,
    readReadOnlyFolders: async () => [] as string[],
    inspectReadOnlyFolders: async () => ({ paths: [] as string[], changed: false }),
    acquireAccess: async () => ({ network_access: "none" as const,
      host_loopback: false, close: async () => {} }),
  }
  await expect(createWorkspaceToolPolicyOwner({
    workspaceConfigPath: join(root, "configs/chat-workspace.toml"),
    runtimeConfigPath: join(root, "configs/runtimev2.toml"),
    nativeExecutable: join(root, "executable/homegrowth_harness.exe"),
  }, { readWorkspaceRepositoryConfig: async () => ({ workspaceRoot: join(root, "foreign") }),
    repository })).rejects.toMatchObject({ operation: "tool_policy" })
})
