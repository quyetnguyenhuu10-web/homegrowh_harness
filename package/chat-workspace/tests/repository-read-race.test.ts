import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { createCatalog } from "../src/backend/legacy_catalog.public.js"
import { error, object, filesystemModes } from "../src/protocol.public.js"
import { normalize_error } from "@hh/error-contract"
import { createNativeFileLockClient, isFileLockContention } from "@hh/native-file-lock"

const { lockFile, readLockedFile, inspectReadOnlyFolders, readAccess, readFilesystemMode,
  readHostLoopback, readReadOnlyFolders, saveSendPermissions } = createCatalog({
    error, object, filesystemModes, normalizeError: normalize_error,
    createNativeFileLockClient, isFileLockContention })

const root = resolve(import.meta.dir, "../../..")
const executable = join(root, "executable", "homegrowth_harness" + (process.platform === "win32" ? ".exe" : ""))
const choice = { id: "none", filesystem_access: "read_write" as const, network_access: "none" as const }
async function fixture() {
  await mkdir(join(root, ".verify-audit"), { recursive: true })
  const directory = await mkdtemp(join(root, ".verify-audit", "repository-read-"))
  const file = join(directory, "repo.json")
  const document = (padding = "") => JSON.stringify({ conversation_id: "conversation", padding,
    repository: { path: directory, access: choice.id, filesystem_access: choice.filesystem_access,
      network_access: choice.network_access, filesystem_mode: "workspace_rw_ask", host_loopback: true,
      read_only_folders: [directory] } })
  await writeFile(file, document())
  return { directory, file, document }
}

test("repository readers share the opening/live native lease FIFO, including large writes and close rollback", async () => {
  const { directory, file, document } = await fixture()
  let locked: Awaited<ReturnType<typeof lockFile>> | undefined
  try {
    const opening = lockFile(file, executable)
    // A read racing native open joins the registered owner instead of opening
    // a competing handle or reading transient bytes directly from fs.
    const initial = inspectReadOnlyFolders(file, directory, executable)
    locked = await opening
    expect(await initial).toEqual({ paths: [directory], changed: false })
    for (let index = 0; index < 12; index++) {
      const text = document(index % 2 ? "" : "x".repeat(512 * 1024))
      const writing = locked.write(text)
      const reading = readLockedFile(file, executable)
      const inspections = Promise.all([
        inspectReadOnlyFolders(file, directory, executable), readAccess(file, directory, [choice], executable),
        readFilesystemMode(file, directory, executable), readHostLoopback(file, directory, executable),
        readReadOnlyFolders(file, directory, executable),
      ])
      await writing
      expect(await reading).toBe(text)
      expect(await inspections).toEqual([{ paths: [directory], changed: false }, choice,
        "workspace_rw_ask", true, [directory]])
    }
    await locked.write(document("last provisional write"))
    const closing = locked.close()
    const afterClose = readLockedFile(file, executable)
    locked = undefined
    await closing
    expect(await afterClose).toBe(document())
    expect(await readFile(file, "utf8")).toBe(document())
  } finally { await locked?.close(); await rm(directory, { recursive: true, force: true }) }
}, 20000)

test("a short synchronized reader cannot cause native contention for a subsequent permission writer", async () => {
  const { directory, file } = await fixture()
  try {
    const reading = inspectReadOnlyFolders(file, directory, executable)
    const writing = saveSendPermissions(file, directory, { access: choice,
      filesystemMode: "workspace_ro_ask", hostLoopback: false, readOnlyFolders: [] }, executable)
    expect(await reading).toEqual({ paths: [directory], changed: false })
    expect(await writing).toEqual({ mode: "workspace_ro_ask", hostLoopback: false, readOnlyFolders: [] })
    expect(await inspectReadOnlyFolders(file, directory, executable)).toEqual({ paths: [], changed: false })
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 10000)

test("actually truncated JSON fails with path, original payload and SyntaxError cause; no default, retry or repair", async () => {
  const { directory, file, document } = await fixture()
  try {
    for (const payload of ["", '{"repository":']) {
      await writeFile(file, payload)
      let failure: unknown
      try { await inspectReadOnlyFolders(file, directory, executable) } catch (cause) { failure = cause }
      const serialized = JSON.stringify(failure)
      expect(serialized).toContain("SyntaxError")
      expect(failure).toMatchObject({ source: "desktop", operation: "read_repository", type: "protocol_error",
        data: [{ path: file, payload }], causes: [{ operation: "JSON.parse", type: "protocol_error",
          message: expect.stringContaining("JSON"), data: expect.any(Array), causes: [] }] })
      expect(await readFile(file, "utf8")).toBe(payload)
    }
    await writeFile(file, document())
    expect(await inspectReadOnlyFolders(file, directory, executable)).toEqual({ paths: [directory], changed: false })
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 10000)

test("a failed opening releases its reader route and preserves the same native error", async () => {
  const { directory, file } = await fixture()
  try {
    const opening = lockFile(file, join(directory, "missing-executable.exe")).catch(cause => cause as unknown)
    const reading = readLockedFile(file, executable).catch(cause => cause as unknown)
    const [original, readFailure] = await Promise.all([opening, reading])
    expect(original).toBe(readFailure)
    expect(original).toMatchObject({ source: "desktop_file_lock", operation: "spawn" })
    expect(await readLockedFile(file, executable)).toBe(await readFile(file, "utf8"))
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 10000)
