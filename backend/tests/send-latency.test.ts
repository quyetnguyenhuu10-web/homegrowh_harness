import { is_hh_error, normalize_error } from "@hh/error-contract"
import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { createCatalog } from "../../package/chat-workspace/src/backend/legacy_catalog.public.js"
import { error, object, filesystemModes } from "../../package/chat-workspace/src/protocol.public.js"
import { createNativeFileLockClient, isFileLockContention } from "@hh/native-file-lock"
import { createSessionRowRam } from "../src/backend/session_row_ram.js"
import { runOwnedSend } from "../src/backend/send_lifecycle_owner.js"

const { saveAccess, saveFilesystemMode, saveHostLoopback, saveReadOnlyFolders,
  saveSendPermissions, acquireAccess } = createCatalog({ error, object, filesystemModes,
    normalizeError: normalize_error, createNativeFileLockClient, isFileLockContention })
const root = resolve(import.meta.dir, "../..")
const executable = join(root, "executable", "homegrowth_harness" + (process.platform === "win32" ? ".exe" : ""))
const access = { id: "internet_client", filesystem_access: "read_write" as const, network_access: "internet_client" as const }
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!

async function fixture() {
  await mkdir(join(root, ".verify-audit"), { recursive: true })
  const directory = await mkdtemp(join(root, ".verify-audit", "send-latency-"))
  const file = join(directory, "repo.json")
  await writeFile(file, JSON.stringify({ keep: "unrelated", repository: {
    path: directory, access: "none", filesystem_access: "read_write", network_access: "none", marker: 42,
  } }))
  return { directory, file }
}

test("Send commits all permissions under one real native lock, then native lease revalidates the persisted snapshot", async () => {
  const { directory, file } = await fixture()
  try {
    const result = await saveSendPermissions(file, directory, { access,
      filesystemMode: "workspace_ro_ask", hostLoopback: true, readOnlyFolders: [directory] }, executable)
    expect(result).toEqual({ mode: "workspace_ro_ask", hostLoopback: true, readOnlyFolders: [directory] })
    const saved = JSON.parse(await readFile(file, "utf8"))
    expect(saved).toMatchObject({ keep: "unrelated", repository: { marker: 42,
      access: access.id, network_access: access.network_access, filesystem_access: access.filesystem_access,
      filesystem_mode: "workspace_ro_ask", host_loopback: true, read_only_folders: [directory] } })
    const lease = await acquireAccess(file, directory, access, executable, true)
    expect(JSON.parse(await readFile(file, "utf8")).repository.access).toBe("pending")
    await lease.close()
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(saved)
    await expect(acquireAccess(file, directory, access, executable, false)).rejects.toMatchObject({ operation: "acquire_access" })
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("omitted Send permissions use the locked document, and invalid fields cannot produce a partial commit", async () => {
  const { directory, file } = await fixture()
  try {
    expect(await saveSendPermissions(file, directory, { access }, executable)).toEqual({
      mode: "workspace_rw_deny", hostLoopback: false, readOnlyFolders: [],
    })
    await saveSendPermissions(file, directory, { access, filesystemMode: "workspace_rw_auto",
      hostLoopback: true, readOnlyFolders: [directory] }, executable)
    expect(await saveSendPermissions(file, directory, { access }, executable)).toEqual({
      mode: "workspace_rw_auto", hostLoopback: true, readOnlyFolders: [directory],
    })
    const before = await readFile(file, "utf8")
    await expect(saveSendPermissions(file, directory, { access,
      readOnlyFolders: [join(directory, "missing")] }, executable)).rejects.toMatchObject({ code: "ENOENT" })
    expect(await readFile(file, "utf8")).toBe(before)
    for (const field of ["filesystem_mode", "host_loopback", "read_only_folders"]) {
      const malformed = JSON.parse(before)
      malformed.repository[field] = null
      const text = JSON.stringify(malformed)
      await writeFile(file, text)
      await expect(saveSendPermissions(file, directory, { access }, executable)).rejects.toMatchObject({ source: "desktop" })
      expect(await readFile(file, "utf8")).toBe(text)
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("real permission-commit benchmark compares the previous four lock processes with one, without weakening ACKs", async () => {
  const { directory, file } = await fixture()
  try {
    const before: number[] = [], after: number[] = []
    for (let sample = 0; sample < 3; sample++) {
      let start = performance.now()
      await saveAccess(file, directory, access, executable)
      await saveFilesystemMode(file, directory, "workspace_rw_ask", executable)
      await saveHostLoopback(file, directory, true, executable)
      await saveReadOnlyFolders(file, directory, [], executable)
      before.push(performance.now() - start)
      const expected = JSON.parse(await readFile(file, "utf8"))
      start = performance.now()
      await saveSendPermissions(file, directory, { access, filesystemMode: "workspace_rw_ask",
        hostLoopback: true, readOnlyFolders: [] }, executable)
      after.push(performance.now() - start)
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual(expected)
    }
    // Timings are evidence, not a flaky wall-clock assertion on CI load.
    console.info("SEND_PERMISSION_BENCH", JSON.stringify({ samples: 3,
      sequentialMedianMs: median(before), batchedMedianMs: median(after), before, after }))
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 20000)

test("handoff returns only an ACK; idle waits for that proof and no rows cross back to the parent", async () => {
  const ram = createSessionRowRam({ isError: is_hh_error, normalizeError: normalize_error })
  const payload = "x".repeat(8192)
  const count = 500
  try {
    await ram.begin("owner", "native")
    await Promise.all(Array.from({ length: count }, (_, index) => ram.remember("owner", {
      type: "reply", id: `row-${index}`, content: payload,
    })))
    const readStart = performance.now()
    const all = await ram.activeRows("owner")
    const readbackMs = performance.now() - readStart
    const steps: string[] = []
    let delivered: unknown = "not acknowledged"
    let release!: () => void
    const gate = new Promise<void>(done => { release = done })
    let ackMs = 0
    const run = runOwnedSend({ conversationId: "owner", sendId: "native",
      normalize: (cause, operation) => normalize_error(cause, { source: "chat_workspace", operation }),
      runtimeId: () => undefined, closeRuntime: async () => { throw Error("already released") },
      execute: async () => {}, closing() {}, cancelledBeforeNative: () => false,
      handoff: async () => {
        await gate
        const start = performance.now()
        delivered = await ram.handoff("owner", "native")
        ackMs = performance.now() - start
        steps.push("worker_ack")
      }, report: cause => { throw cause }, unresolved: () => { throw Error("unexpected unresolved") },
      activity: status => { steps.push(status) }, finalize() {},
    })
    await Promise.resolve()
    expect(steps).toEqual([])
    expect(ram.isActive("owner")).toBe(true)
    release()
    await run
    expect(steps).toEqual(["worker_ack", "completed"])
    expect(delivered).toBeUndefined()
    expect(ram.isActive("owner")).toBe(false)
    const resident = await ram.rows("owner")
    expect(resident).toHaveLength(count)
    expect(resident.every(row => row.activeSessionId === undefined && row.content === payload)).toBe(true)
    expect(await ram.activeRows("owner")).toEqual([])
    console.info("SEND_HANDOFF_BENCH", JSON.stringify({ readbackMs, ackMs,
      previousRows: all.length, returnedRows: 0,
      previousPayloadBytes: Buffer.byteLength(JSON.stringify(all)), returnedPayloadBytes: 0 }))
    await ram.begin("owner", "unaccepted")
    await ram.remember("owner", { type: "user", id: "unaccepted", inputId: "unaccepted", content: "draft" })
    await ram.remember("owner", { type: "tool", id: "diagnostic", name: "read", payload: { status: "failed" } })
    expect(await ram.handoff("owner", "unaccepted", true)).toBeUndefined()
    expect(await ram.get("owner", "unaccepted")).toBeUndefined()
    expect(await ram.get("owner", "diagnostic")).toMatchObject({ sendId: "unaccepted" })
    expect((await ram.get("owner", "diagnostic"))?.activeSessionId).toBeUndefined()
    expect(await ram.rows("owner")).toHaveLength(count + 1)
  } finally { await ram.dispose() }
}, 15000)
