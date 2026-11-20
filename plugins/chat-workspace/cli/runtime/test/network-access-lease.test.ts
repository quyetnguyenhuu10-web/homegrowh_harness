import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { RUNTIME_V2, readNetworkAccessOptions } from "../src/lib/access-api.js"
import { acquireNetworkAccess } from "../src/package/session-access-lease.js"
import { normalize_error } from "@hh/error-contract"
import { createNativeFileLockClient, isFileLockContention } from "@hh/native-file-lock"
import { installedExecutable } from "../src/lib/runtime-install.shared_leaf.js"

const lockClient = createNativeFileLockClient({
  executable: installedExecutable(`homegrowth_harness${process.platform === "win32" ? ".exe" : ""}`),
  args: ["--", "file_lock"], source: "cli_file_lock",
})
const lockPort = { open: (path: string) => lockClient.open(path), isContention: isFileLockContention }

async function repoFixture(network: "none" | "internet_client", work: (path: string) => Promise<void>) {
  const folder = await mkdtemp(join(tmpdir(), "hh-v2-network-"))
  const file = join(folder, "repo.json")
  const original = JSON.stringify({
    conversation_id: "native-v2-fixture",
    repository: {
      path: folder,
      access: network,
      filesystem_access: "read_write",
      network_access: network,
    },
  }, null, 2) + "\n"
  try {
    await writeFile(file, original)
    await work(file)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

test("runtimev2 only lists network choices; repo.json native lease selects actual permission", async () => {
  expect(await readNetworkAccessOptions()).toEqual(["none", "internet_client"])
  for (const mode of ["none", "internet_client"] as const) {
    await repoFixture(mode, async (file) => {
      const before = await readFile(file, "utf8")
      const lease = await acquireNetworkAccess(file, RUNTIME_V2, normalize_error, lockPort)
      expect(lease.network_access).toBe(mode)
      const during = JSON.parse(await readFile(file, "utf8"))
      expect(during.repository.access).toBe("pending")
      expect(during.repository.network_access).toBe(mode)
      await lease.close()
      expect(await readFile(file, "utf8")).toBe(before)
    })
  }
})

test("native lease rejects repo.json mismatched access/network and restores its file", async () => {
  await repoFixture("none", async (file) => {
    const root = JSON.parse(await readFile(file, "utf8"))
    root.repository.network_access = "internet_client"
    const original = JSON.stringify(root, null, 2) + "\n"
    await writeFile(file, original)
    let failure: unknown
    try { await acquireNetworkAccess(file, RUNTIME_V2, normalize_error, lockPort) } catch (cause) { failure = cause }
    expect(failure).toMatchObject({ type: "permission_denied",
      source: "cli_v2_access", causes: [] })
    expect(await readFile(file, "utf8")).toBe(original)
  })
})

test("orphaned pending state is recovered only after acquiring the native file lock", async () => {
  await repoFixture("none", async (file) => {
    const root = JSON.parse(await readFile(file, "utf8"))
    root.repository.access = "pending"
    await writeFile(file, `${JSON.stringify(root, null, 2)}\n`)
    const lease = await acquireNetworkAccess(file, RUNTIME_V2, normalize_error, lockPort)
    expect(lease.network_access).toBe("none")
    expect(JSON.parse(await readFile(file, "utf8")).repository.access).toBe("pending")
    await lease.close()
    const restored = JSON.parse(await readFile(file, "utf8"))
    expect(restored.repository.access).toBe("none")
    expect(restored.repository.network_access).toBe("none")
    expect(restored.repository.filesystem_access).toBe("read_write")
  })
})

test("Access menu and Session lease reject the same duplicate network allow-list", async () => {
  const folder = await mkdtemp(join(tmpdir(), "hh-v2-invalid-policy-"))
  const runtime = join(folder, "runtimev2.toml")
  try {
    await writeFile(runtime, 'version = 2\n[permissions]\nnetwork_access = ["none", "none"]\n')
    const failure = {
      source: "cli_access", operation: "read_network_options",
      type: "configuration_error", data: [{ path: runtime, field: "permissions.network_access" }],
      causes: [],
    }
    await expect(readNetworkAccessOptions(runtime)).rejects.toMatchObject(failure)
    // Policy validation precedes any attempt to acquire the native lock.
    await expect(acquireNetworkAccess(join(folder, "repo.json"), runtime, normalize_error, lockPort)).rejects.toMatchObject(failure)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})
