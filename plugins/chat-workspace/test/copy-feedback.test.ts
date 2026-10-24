import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

test("copy feedback resets and cleans its per-button timer across repeat/failure/unmount", () => {
  const result = spawnSync(process.execPath,
    [fileURLToPath(new URL("./copy_feedback/hook-fixture.ts", import.meta.url))],
    { encoding: "utf8", windowsHide: true, timeout: 10000 })
  expect(result.error).toBeUndefined()
  expect(result.stderr).toBe("")
  expect(result.status).toBe(0)
  expect(result.stdout).toContain("PASS copy feedback expiry")
})
