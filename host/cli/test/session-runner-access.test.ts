import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { acquireAccess, restoreAccess } from "../src/package/session-runner-local.js"

test("pending remains readable; next session waits without timeout and then owns pending", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-session-access-"))
  const path = join(directory, "repo.json")
  const original = `${JSON.stringify({
    conversation_id: "test",
    repository: {
      path: directory,
      access: "full_access",
      filesystem_access: "read_write",
      network_access: "internet_client",
    },
  }, null, 2)}\n`
  await writeFile(path, original)

  let first: Awaited<ReturnType<typeof acquireAccess>> | null = null
  let second: Awaited<ReturnType<typeof acquireAccess>> | null = null
  try {
    first = await acquireAccess(path)
    expect(first.id).toBe("full_access")
    expect(JSON.parse(await readFile(path, "utf8")).repository.access).toBe("pending")

    let secondAcquired = false
    const waiting = acquireAccess(path).then((lease) => {
      secondAcquired = true
      second = lease
      return lease
    })
    // Still waiting while the first native process owns the writer handle.
    await Bun.sleep(150)
    expect(secondAcquired).toBe(false)
    expect(JSON.parse(await readFile(path, "utf8")).repository.access).toBe("pending")

    await restoreAccess(first)
    first = null
    const acquired = await waiting
    expect(acquired.id).toBe("full_access")
    expect(JSON.parse(await readFile(path, "utf8")).repository.access).toBe("pending")

    await restoreAccess(acquired)
    second = null
    expect(await readFile(path, "utf8")).toBe(original)
  } finally {
    if (first) await restoreAccess(first)
    if (second) await restoreAccess(second)
    await rm(directory, { recursive: true, force: true })
  }
}, 20000)

test("pending without a current lock is awaited until it returns to normal", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-pending-state-"))
  const path = join(directory, "repo.json")
  const state = {
    conversation_id: "test",
    repository: {
      path: directory,
      access: "pending",
      filesystem_access: "read_write",
      network_access: "internet_client",
    },
  }
  await writeFile(path, JSON.stringify(state))
  let lease: Awaited<ReturnType<typeof acquireAccess>> | null = null
  try {
    let acquired = false
    const waiting = acquireAccess(path).then((result) => {
      acquired = true
      lease = result
      return result
    })
    await Bun.sleep(150)
    expect(acquired).toBe(false)
    await writeFile(path, JSON.stringify({
      ...state,
      repository: { ...state.repository, access: "read_only" },
    }))
    const result = await waiting
    expect(result.id).toBe("read_only")
    expect(JSON.parse(await readFile(path, "utf8")).repository.access).toBe("pending")
    await restoreAccess(result)
    lease = null
    expect(JSON.parse(await readFile(path, "utf8")).repository.access).toBe("read_only")
  } finally {
    if (lease) await restoreAccess(lease)
    await rm(directory, { recursive: true, force: true })
  }
}, 20000)
