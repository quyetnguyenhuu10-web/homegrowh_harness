import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"

// Store's public SQLite driver is node:sqlite. Run the real integration fixture
// in Node, not Bun's unsupported node:sqlite shim; no DB or parser is mocked.
test("view_image live-to-durable history and stale derived-cache regressions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-image-history-runner-"))
  try {
    const output = join(directory, "fixture.mjs")
    const build = await Bun.build({ entrypoints: [join(import.meta.dir, "view-image-history.fixture.ts")],
      target: "node", outdir: directory, naming: "fixture.mjs" })
    expect(build.success).toBe(true)
    const result = spawnSync("node", ["--test", output], { encoding: "utf8", timeout: 30000,
      env: { ...process.env, HH_IMAGE_TEST_PROTOCOL: join(import.meta.dir, "../../../configs/model_protocol.json") } })
    expect({ status: result.status, error: result.error, stderr: result.stderr,
      // Preserve the Node TAP/error details in a failed assertion.
      ...(result.status === 0 ? {} : { stdout: result.stdout }) }).toEqual({ status: 0,
        error: undefined, stderr: "" })
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 45000)
