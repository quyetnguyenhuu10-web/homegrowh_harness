import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { exec } from "dugite"
import { openRepository } from "../src/repository/directory.public.js"

async function git(root: string, args: string[]) {
  const result = await exec(args, root)
  if (result.exitCode !== 0) throw new Error(result.stderr)
}

test("selected branch drives directory entries and file contents without checkout", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-github-branch-tree-"))
  let repository: Awaited<ReturnType<typeof openRepository>> | undefined
  try {
    await git(root, ["init", "-b", "main"])
    await mkdir(join(root, "common"))
    await writeFile(join(root, "common", "source.ts"), "export const branch = 'main'\n")
    await writeFile(join(root, "only-main.ts"), "main-only\n")
    await git(root, ["add", "."])
    await git(root, ["-c", "user.name=Test", "-c", "user.email=test@invalid.local", "commit", "-m", "base"])
    await git(root, ["checkout", "-b", "feature"])
    await writeFile(join(root, "common", "source.ts"), "export const branch = 'feature'\n")
    await writeFile(join(root, "only-feature.ts"), "feature-only\n")
    await git(root, ["add", "."])
    await git(root, ["-c", "user.name=Test", "-c", "user.email=test@invalid.local", "commit", "-m", "feature"])
    await git(root, ["branch", "alternative"])
    repository = await openRepository(root)

    const mainRoot = await repository.branchDirectory(root, "main")
    expect(mainRoot.children.map(item => item.name)).toContain("only-main.ts")
    expect(mainRoot.children.map(item => item.name)).not.toContain("only-feature.ts")
    const featureRoot = await repository.branchDirectory(root, "feature")
    expect(featureRoot.children.map(item => item.name)).toContain("only-feature.ts")
    const mainChild = await repository.branchDirectory(join(root, "common"), "main")
    expect(mainChild.children).toEqual([{
      name: "source.ts", path: join(root, "common", "source.ts"), type: "file",
    }])
    const mainFile = await repository.readBranchFile(join(root, "common", "source.ts"), "main")
    const featureFile = await repository.readBranchFile(join(root, "common", "source.ts"), "feature")
    expect(mainFile).toEqual({ path: join(root, "common", "source.ts"), kind: "file",
      content: "export const branch = 'main'\n" })
    expect(featureFile).toEqual({ path: join(root, "common", "source.ts"), kind: "file",
      content: "export const branch = 'feature'\n" })
    const head = await exec(["branch", "--show-current"], root)
    expect(head.stdout.trim()).toBe("feature")
    await expect(repository.branchDirectory(root, "not-a-ref")).rejects.toThrow("not an available Git ref")
    await expect(repository.branchDirectory(join(root, ".."), "main")).rejects.toThrow()
  } finally {
    repository?.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30000)
