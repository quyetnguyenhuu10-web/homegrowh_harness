import { afterEach, expect, test } from "bun:test"
import { mkdtemp, mkdir, writeFile, rm, symlink, truncate } from "node:fs/promises"
import { join } from "node:path"
import { openRepository, MAX_FILE_BYTES } from "../src/repository.js"
import { normalize_error } from "@hh/error-contract"
const roots: string[] = []
const repositories: Awaited<ReturnType<typeof openRepository>>[] = []
afterEach(async () => { for (const repo of repositories.splice(0)) repo.close(); for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true }) })
async function fixture() {
  const root = await mkdtemp(join(import.meta.dir, ".repo-")); roots.push(root)
  await mkdir(join(root, "folder/deep"), { recursive: true }); await writeFile(join(root, "README.md"), "# Hello")
  await writeFile(join(root, "folder/a.ts"), "export const a = 1")
  const repo = await openRepository(root, normalize_error); repositories.push(repo)
  return { root, repo }
}
async function until(predicate: () => boolean) { for (let n = 0; n < 150; n++) { if (predicate()) return; await Bun.sleep(20) }; throw Error("Watcher did not deliver change") }
test("lazy sorted directory data and watches; collapse releases descendants, selected file retains only parent", async () => {
  const { repo } = await fixture()
  expect(repo.watchCount()).toBe(0)
  const root = await repo.directory("")
  expect(root.children.map(item => item.name)).toEqual(["folder", "README.md"])
  expect(repo.watchCount()).toBe(1)
  await repo.directory("folder"); await repo.directory("folder/deep")
  expect(repo.watchCount()).toBe(3)
  await repo.file("folder/a.ts")
  repo.release("folder")
  expect(repo.watchCount()).toBe(2)
  await repo.file("README.md")
  expect(repo.watchCount()).toBe(1)
  repo.close(); repo.close()
  expect(repo.watchCount()).toBe(0)
  await expect(repo.directory("")).rejects.toThrow("closed")
})
test("watcher journal identifies affected loaded parent and changed selected file", async () => {
  const { root, repo } = await fixture()
  await repo.directory(""); await repo.file("folder/a.ts")
  const before = repo.changes(0).revision
  await writeFile(join(root, "folder/a.ts"), "export const a = 2")
  await until(() => repo.changes(before).directories.includes("folder"))
  expect((await repo.file("folder/a.ts")).content).toBe("export const a = 2")
  const revision = repo.changes(0).revision
  expect(repo.changes(revision).directories).toEqual([])
})
test("two independent tab owners retain their own selected-file and expanded-directory watches", async () => {
  const { root, repo } = await fixture()
  await repo.directory("", 11)
  await repo.directory("folder", 11)
  await repo.file("folder/a.ts", 11)
  await repo.directory("", 12)
  await repo.file("README.md", 12)
  expect(repo.watchCount()).toBe(2)
  repo.release("folder", 11)
  expect(repo.watchCount()).toBe(2) // Tab 11 still has a selected file in folder.
  repo.releaseTab(11)
  expect(repo.watchCount()).toBe(1) // Tab 12 still owns the root watcher.
  const at = repo.changes(0).revision
  await writeFile(join(root, "README.md"), "# Tab 12 watcher retained")
  await until(() => repo.changes(at).directories.includes(""))
  repo.releaseTab(12)
  expect(repo.watchCount()).toBe(0)
})
test("a folder listed before deletion is a missing tree entry, not an ENOENT transport error", async () => {
  const { root, repo } = await fixture()
  await repo.directory("", 11)
  await repo.directory("folder", 11)
  await repo.directory("", 12)
  await repo.directory("folder", 12)
  expect(repo.watchCount()).toBe(2)
  const before = repo.changes(0).revision
  await rm(join(root, "folder"), { recursive: true })
  expect(await repo.directory("folder", 11)).toEqual({ path: "folder", children: [], missing: true })
  expect(repo.watchCount()).toBe(1)
  expect((await repo.directory("", 12)).children.some(entry => entry.path === "folder")).toBe(false)
  expect(repo.changes(before).directories).toContain("")
  await expect(repo.directory("not-listed", 11)).rejects.toMatchObject({ code: "ENOENT" })
})
test("a listed file removed before opening becomes missing; an unknown path remains an error", async () => {
  const { root, repo } = await fixture()
  await repo.directory("", 17)
  await rm(join(root, "README.md"))
  expect(await repo.file("README.md", 17)).toEqual({ path: "README.md", kind: "missing", size: 0 })
  await expect(repo.file("unknown.md", 17)).rejects.toMatchObject({ code: "ENOENT" })
  expect(repo.watchCount()).toBe(1)
})
test("traversal/absolute paths and symlink ancestors are rejected", async () => {
  const { root, repo } = await fixture()
  for (const path of ["../README.md", root, "folder/../../README.md", "folder\\a.ts", "C:/Windows", "file\0x"]) {
    await expect(repo.file(path)).rejects.toThrow()
  }
  await symlink(join(root, "folder"), join(root, "linked"), process.platform === "win32" ? "junction" : "dir")
  expect((await repo.directory("")).children.find(item => item.name === "linked")?.kind).toBe("symlink")
  await expect(repo.file("linked/a.ts")).rejects.toThrow("Symbolic")
  await expect(repo.directory("linked")).rejects.toThrow("Symbolic")
})
test("binary detection, UTF-8/16, empty and bounded large files", async () => {
  const { root, repo } = await fixture()
  await writeFile(join(root, "binary"), Buffer.from([0, 1, 2, 255]))
  await writeFile(join(root, "utf16"), Buffer.concat([Buffer.from([255, 254]), Buffer.from("Xin chào", "utf16le")]))
  await writeFile(join(root, "empty"), "")
  await writeFile(join(root, "huge"), ""); await truncate(join(root, "huge"), MAX_FILE_BYTES + 1)
  expect((await repo.file("binary")).kind).toBe("binary")
  expect((await repo.file("utf16")).content).toBe("Xin chào")
  expect((await repo.file("empty")).content).toBe("")
  expect((await repo.file("huge")).kind).toBe("large")
  await expect(repo.file("folder")).rejects.toThrow("regular")
})

test("isolated NUL / invalid UTF-8 bytes still permit a clearly readable text preview", async () => {
  const { root, repo } = await fixture()
  await writeFile(join(root, "mixed.ts"), Buffer.concat([
    Buffer.from("export const before = true;\n"), Buffer.from([0, 0xff]),
    Buffer.from("\nexport const after = true;\n"),
  ]))
  const file = await repo.file("mixed.ts")
  expect(file.kind).toBe("text")
  expect(file.lossy).toBe(true)
  expect(file.content).toBe("export const before = true;\n␀�\nexport const after = true;\n")

  await writeFile(join(root, "mostly-binary"), Buffer.concat([
    Buffer.from("readable header"), Buffer.alloc(256, 0), Buffer.from("readable footer"),
  ]))
  expect((await repo.file("mostly-binary")).kind).toBe("binary")

  await writeFile(join(root, "utf16-damaged"), Buffer.concat([
    Buffer.from([255, 254]), Buffer.from("hello world\0continued", "utf16le"),
  ]))
  expect(await repo.file("utf16-damaged")).toMatchObject({
    kind: "text", lossy: true, content: "hello world␀continued",
  })

  expect((await repo.file("README.md")).lossy).toBe(false)
})
