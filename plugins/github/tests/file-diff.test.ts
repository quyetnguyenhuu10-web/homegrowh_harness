import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { processPatch } from "@pierre/diffs"
import { exec } from "dugite"
import { openRepository } from "../src/repository/directory.public.js"

async function git(root: string, args: string[]): Promise<void> {
  const result = await exec(args, root)
  if (result.exitCode !== 0) throw new Error(result.stderr)
}

test("Git patch opens modified committed files, new files and unchanged source", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-github-file-diff-"))
  let repository: Awaited<ReturnType<typeof openRepository>> | undefined
  try {
    await git(root, ["init", "-b", "main"])
    await writeFile(join(root, "modified.ts"), "const value = 1\n")
    await writeFile(join(root, "unchanged.ts"), "const stable = true\n")
    await git(root, ["add", "--", "."])
    await git(root, ["-c", "user.name=Tester", "-c", "user.email=test@example.invalid",
      "commit", "-m", "baseline"])
    await git(root, ["checkout", "-b", "feature"])
    await writeFile(join(root, "modified.ts"), "const value = 2\nconst another = 3\n")
    await git(root, ["add", "--", "modified.ts"])
    await git(root, ["-c", "user.name=Tester", "-c", "user.email=test@example.invalid",
      "commit", "-m", "change"])
    await writeFile(join(root, "new-file.ts"), "export const added = true\n")
    repository = await openRepository(root)

    const modified = await repository.readFileDiff(join(root, "modified.ts"))
    expect(modified.kind).toBe("diff")
    if (modified.kind !== "diff") throw new Error("Expected diff")
    expect(modified.patch).toContain("+const value = 2")
    expect(modified.patch).toContain("-const value = 1")
    expect(processPatch(modified.patch, "modified", true).files).toHaveLength(1)

    const added = await repository.readFileDiff(join(root, "new-file.ts"))
    expect(added.kind).toBe("diff")
    if (added.kind !== "diff") throw new Error("Expected new file diff")
    expect(added.patch).toContain("+export const added = true")
    expect(processPatch(added.patch, "added", true).files).toHaveLength(1)

    const unchanged = await repository.readFileDiff(join(root, "unchanged.ts"))
    expect(unchanged).toEqual({
      kind: "file", path: join(root, "unchanged.ts"), content: "const stable = true\n",
    })
    await expect(repository.readFileDiff(join(root, "..", "outside.ts"))).rejects.toThrow()
  } finally {
    repository?.close()
    await rm(root, { recursive: true, force: true })
  }
})
