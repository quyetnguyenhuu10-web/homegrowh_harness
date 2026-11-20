import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createNativeFileLockClient, isFileLockContention } from "@hh/native-file-lock"
import { installedExecutable } from "../src/lib/runtime-install.shared_leaf.js"

const lockClient = createNativeFileLockClient({
  executable: installedExecutable(`homegrowth_harness${process.platform === "win32" ? ".exe" : ""}`),
  args: ["--", "file_lock"], source: "cli_file_lock",
})
const lockFile = (path: string) => lockClient.open(path)

test("native lock excludes other holders, restores and releases", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hh-native-lock-"))
  const path = join(dir, "repo.json")
  const original = '{"access":"full_access"}'
  await writeFile(path, original)
  let held: Awaited<ReturnType<typeof lockFile>> | null = null
  try {
    held = await lockFile(path)
    expect(await held.read()).toBe(original)
    expect(await readFile(path, "utf8")).toBe(original)
    await held.write('{"access":"pending"}')
    expect(JSON.parse(await readFile(path, "utf8")).access).toBe("pending")
    const attempt = lockFile(path)
    await expect(attempt).rejects.toMatchObject({ source: "file_lock", operation: "open", type: "system_error" })
    let contended: unknown
    try { await lockFile(path) } catch (error) { contended = error }
    expect(isFileLockContention(contended)).toBe(true)
    await held.close()
    held = null
    expect(await readFile(path, "utf8")).toBe(original)
    const next = await lockFile(path)
    await next.write("persistent")
    await next.commit()
    await next.write("pending again")
    await next.close()
    expect(await readFile(path, "utf8")).toBe("persistent")
  } finally {
    await held?.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 20000)
