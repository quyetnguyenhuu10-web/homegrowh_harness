import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"

// CLI V2 reuses the V1 native repo.json lease to select network permissions
// without applying any V1 ACL or account sandbox operations.
test("CLI V2 takes network authority from locked repo.json, not TOML defaults", async () => {
  const source = await readFile(resolve(import.meta.dir,
    "../src/package/session-runner-local.ts"), "utf8")
  expect(source).toContain("open_persistent_runtime")
  expect(source).toContain("release_persistent_runtime")
  expect(source).toContain("register_session")
  expect(source).toContain("acquireNetworkAccess(config.repo_json_path, config.runtime.runtime_path)")
  expect(source).toContain("network_access: networkAccess")
  expect(source).toContain("await lease.close()")
  expect(source).not.toContain("apply_access")
  expect(source).not.toContain('session.call("open_runtime"')
  expect(source).not.toContain('session.call("close_runtime", runtimeId))\n        } finally')
  const manifest = JSON.parse(await readFile(resolve(import.meta.dir,
    "../../../plugins/session-api-v2/plugin.json"), "utf8")) as {
      id: string; apis: Array<{ name: string }>
    }
  expect(manifest.id).toBe("session-api-v2")
  expect(manifest.apis.map(api => api.name)).toContain("open_persistent_runtime")
  expect(manifest.apis.map(api => api.name)).toContain("release_persistent_runtime")
})
