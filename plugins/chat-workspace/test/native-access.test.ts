import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises"
import { resolve, join } from "node:path"
import { acquireAccess, saveAccess, saveHostLoopback } from "../../../package/chat-workspace/src/backend/access.js"
import { isFileLockContention, lockFile } from "../../../package/chat-workspace/src/backend/file_lock.js"

test("native repo.json lease holds the OS lock through Session and restores the committed selection", async () => {
  const root = resolve(import.meta.dir, "../../.."), audit = join(root, ".verify-audit")
  await mkdir(audit, { recursive: true })
  const directory = await mkdtemp(join(audit, "desktop-access-")), file = join(directory, "repo.json")
  const executable = join(root, "executable/homegrowth_harness.exe")
  const choice = { id: "internet_client", filesystem_access: "read_write" as const, network_access: "internet_client" as const }
  await writeFile(file, JSON.stringify({ conversation_id: "a", repository: { path: root, access: "none",
    filesystem_access: "read_write", network_access: "none" } }))
  try {
    await saveAccess(file, root, choice, executable)
    const committed = await readFile(file, "utf8")
    const lease = await acquireAccess(file, root, choice, executable)
    try {
      expect(await readFile(file, "utf8")).toContain('"access": "pending"')
      try { const other = await lockFile(file, executable); await other.close(); throw Error("competing native lock succeeded") }
      catch (cause) { expect(isFileLockContention(cause)).toBe(true) }
    } finally { await lease.close() }
    expect(await readFile(file, "utf8")).toBe(committed)
    await expect(acquireAccess(file, root, { ...choice, id: "none", network_access: "none" }, executable)).rejects.toMatchObject({ operation: "acquire_access" })
    // A forged / stale Send may not widen its localhost right between UI save
    // and native Session start. The same locked metadata proves this choice.
    await expect(acquireAccess(file, root, choice, executable, true))
      .rejects.toMatchObject({ operation: "acquire_access" })
    await saveHostLoopback(file, root, true, executable)
    const loopbackLease = await acquireAccess(file, root, choice, executable, true)
    expect(loopbackLease.host_loopback).toBe(true)
    await loopbackLease.close()
    await expect(acquireAccess(file, root, choice, executable, false))
      .rejects.toMatchObject({ operation: "acquire_access" })
    const reopened = await lockFile(file, executable); await reopened.close()
  } finally { await rm(directory, { recursive: true, force: true }) }
})
