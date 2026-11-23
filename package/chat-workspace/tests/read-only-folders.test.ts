import { expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { workspacePermissions } from "./fixtures/workspace_permissions.js"
import { isRequest } from "../../../package/desktop_protocol/src/protocol.public.js"

const { validateReadOnlyFolders } = workspacePermissions

test("read-only directories allow parent/child overlap and other repositories, but reject files", async () => {
  const root = resolve(import.meta.dir, "../../../.verify-audit")
  await mkdir(root, { recursive: true })
  const directory = await mkdtemp(join(root, "readonly-folders-"))
  try {
    const parent = join(directory, "repo-a")
    const child = join(parent, "nested")
    const external = join(directory, "repo-b")
    const file = join(external, "file.txt")
    await mkdir(child, { recursive: true })
    await mkdir(external)
    await writeFile(file, "test")
    const valid = await validateReadOnlyFolders([parent, child, external])
    expect(valid).toEqual(await Promise.all([parent, child, external].map(path => realpath(path))))
    await expect(validateReadOnlyFolders([parent, parent])).rejects.toMatchObject({
      type: "protocol_error", message: "Duplicate read-only directory",
    })
    await expect(validateReadOnlyFolders([file])).rejects.toThrow()
    await expect(validateReadOnlyFolders([join(directory, "missing")])).rejects.toThrow()
    expect(isRequest({ method: "set_read_only_folders", conversationId: "abc",
      paths: [parent, child, external] })).toBe(true)
    expect(isRequest({ method: "set_read_only_folders", conversationId: "abc",
      paths: [parent, 42] })).toBe(false)
  } finally { await rm(directory, { recursive: true, force: true }) }
})
