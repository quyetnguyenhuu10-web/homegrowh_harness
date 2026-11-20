import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createLibraryRegistry } from "../../../backend/src/runtime.public.js"

async function removeBusyDirectory(directory: string): Promise<void> {
  // Windows can retain SQLite handles briefly after terminating the worker.
  for (let attempt = 0; attempt < 20; attempt++) {
    try { await rm(directory, { recursive: true, force: true }); return }
    catch (cause) {
      if (!cause || typeof cause !== "object" || !("code" in cause)
        || cause.code !== "EBUSY" || attempt === 19) throw cause
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
}

test("SQLite lock cannot freeze Chat Workspace control lane or backend event loop", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-db-worker-isolation-"))
  const file = "blocked.db"
  const owner = new Database(join(directory, file), { create: true })
  owner.exec("CREATE TABLE IF NOT EXISTS busy (id INTEGER PRIMARY KEY)")
  owner.exec("BEGIN EXCLUSIVE")
  const registry = createLibraryRegistry()
  let saving: Promise<unknown> | undefined
  try {
    const database = await registry.resolve("database.events")
    const model = await registry.resolve("session.model")
    if (database.error || model.error) throw Error("Cannot resolve independent capabilities")
    // The Store worker must wait for the same file lock, but MUST NOT block
    // the backend thread that handles an active native Session's commands.
    saving = database.value.invoke("append", { directory, file, event: {
      kind: "event", sequence: 1n, timestamp_ms: 1n, source: "provider",
      level: 2, type: "finished", references: [], data: {},
    } })
    await new Promise(resolve => setTimeout(resolve, 30))
    const alive = await Promise.race([
      Promise.all([
        model.value.invoke("unsupported_api", {}),
        new Promise(resolve => setTimeout(() => resolve("clock"), 35)),
      ]).then(([result, timer]) => ({ result, timer })),
      new Promise(resolve => setTimeout(() => resolve("backend_event_loop_hung"), 500)),
    ])
    expect(alive).not.toBe("backend_event_loop_hung")
    if (typeof alive !== "object" || alive === null || !("result" in alive)) throw Error("Backend stalled")
    expect(alive.result.error).toMatchObject({ type: "validation_error" })
    expect(alive.timer).toBe("clock")
    // A blocked DB worker need not recover for an active Session's control
    // plane to remain usable. Do not wait for SQLite's busy timeout.
  } finally {
    try { owner.exec("ROLLBACK") } catch { /* lock was already released */ }
    owner.close()
    registry.close()
    await saving
    // Windows releases SQLite's native file handle asynchronously after the
    // worker termination request. This test-only cleanup does not drive any
    // Session or persistence lifecycle decision.
    await removeBusyDirectory(directory)
  }
})
