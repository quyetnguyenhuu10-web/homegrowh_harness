import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile, unlink, rename } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { exec } from "dugite"
import { openRepository } from "../src/panel/plugin.public.js"

async function git(path: string, args: string[]) {
  const result = await exec(args, path)
  if (result.exitCode !== 0) throw new Error(result.stderr)
}

test("Review scopes return tracked Git changes, selected refs and deleted files", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-github-changes-"))
  let repository: Awaited<ReturnType<typeof openRepository>> | undefined
  try {
    await git(root, ["init", "-b", "main"])
    await writeFile(join(root, "shared.ts"), "main\n")
    await writeFile(join(root, "deleted.ts"), "gone\n")
    await git(root, ["add", "."])
    await git(root, ["-c", "user.name=Test", "-c", "user.email=t@invalid.example", "commit", "-m", "base"])
    await git(root, ["checkout", "-b", "feature"])
    await writeFile(join(root, "shared.ts"), "feature\n")
    await git(root, ["add", "shared.ts"])
    await git(root, ["-c", "user.name=Test", "-c", "user.email=t@invalid.example", "commit", "-m", "feature"])
    await writeFile(join(root, "staged.ts"), "one\n")
    await git(root, ["add", "staged.ts"])
    await writeFile(join(root, "unstaged.ts"), "two\n")
    await writeFile(join(root, "untracked.ts"), "three\n")
    await unlink(join(root, "deleted.ts"))
    repository = await openRepository(root)
    const refs = await repository.comparisonRefs()
    expect(refs.branch).toBe("feature")
    expect(refs.refs).toContain("main")
    expect(refs.defaultRef).toBe("main")
    const history = await repository.commits("main")
    expect(history).toHaveLength(1)
    expect(history[0]?.subject).toBe("feature")
    const commit = history[0]!.hash
    const selectedCommit = await repository.changes("committed", "main", commit)
    expect(selectedCommit.files.map(file => file.path)).toEqual([join(root, "shared.ts")])
    expect(selectedCommit.additions).toBe(1)
    const commitDiff = await repository.readChangeDiff(join(root, "shared.ts"), "committed", "main", commit)
    expect(commitDiff.kind).toBe("diff")
    if (commitDiff.kind === "diff") expect(commitDiff.patch).toContain("+feature")
    await expect(repository.changes("committed", "main", "a".repeat(40))).rejects.toThrow("not in the comparison history")
    await expect(repository.changes("staged", "main", commit)).rejects.toThrow("only be selected in Committed")

    const committed = await repository.changes("committed", "main")
    expect(committed.files.map(f => f.path)).toEqual([join(root, "shared.ts")])
    expect(committed.additions).toBe(1)
    expect(committed.deletions).toBe(1)
    const staged = await repository.changes("staged")
    expect(staged.files.map(f => f.path)).toEqual([join(root, "staged.ts")])
    const unstaged = await repository.changes("unstaged")
    expect(unstaged.files.map(f => f.path)).toContain(join(root, "deleted.ts"))
    expect(unstaged.files.map(f => f.path)).not.toContain(join(root, "untracked.ts"))
    expect(unstaged.files.map(f => f.path)).not.toContain(join(root, "unstaged.ts"))
    expect(unstaged.files.find(f => f.path === join(root, "deleted.ts"))?.status).toBe("deleted")
    const uncommitted = await repository.changes("uncommitted")
    expect(uncommitted.files.map(f => f.path)).toContain(join(root, "staged.ts"))
    expect(uncommitted.files.map(f => f.path)).toContain(join(root, "deleted.ts"))
    expect(uncommitted.files.map(f => f.path)).not.toContain(join(root, "untracked.ts"))
    expect(uncommitted.files.map(f => f.path)).not.toContain(join(root, "unstaged.ts"))
    expect(uncommitted.additions).toBe(1)
    expect(uncommitted.deletions).toBe(1)
    expect(uncommitted.files.map(f => f.path)).not.toContain(join(root, "shared.ts"))
    const branch = await repository.changes("branch", "main")
    // Branch compares merge-base against the current tracked working tree.
    // Untracked files do not participate, but staged/unstaged edits do.
    expect(branch.files.map(file => file.path)).toEqual([
      join(root, "deleted.ts"), join(root, "shared.ts"), join(root, "staged.ts"),
    ])
    expect(branch.additions).toBe(2)
    expect(branch.deletions).toBe(2)
    const branchPatch = await repository.readChangeDiff(join(root, "shared.ts"), "branch", "main")
    expect(branchPatch.kind).toBe("diff")
    if (branchPatch.kind === "diff") {
      expect(branchPatch.patch).toContain("+feature")
      expect(branchPatch.patch).toContain("-main")
    }
    // The branch review follows the current working tree, not just HEAD.
    await writeFile(join(root, "shared.ts"), "feature\nworking tree\n")
    const liveBranch = await repository.changes("branch", "main")
    expect(liveBranch.additions).toBe(3)
    expect(liveBranch.deletions).toBe(2)
    const livePatch = await repository.readChangeDiff(join(root, "shared.ts"), "branch", "main")
    if (livePatch.kind === "diff") expect(livePatch.patch).toContain("+working tree")
    const stillCommitted = await repository.changes("committed", "main")
    expect(stillCommitted.additions).toBe(1)
    const removed = await repository.readChangeDiff(join(root, "deleted.ts"), "unstaged")
    expect(removed.kind).toBe("diff")
    if (removed.kind === "diff") expect(removed.patch).toContain("-gone")
    const added = await repository.readChangeDiff(join(root, "staged.ts"), "uncommitted")
    expect(added.kind).toBe("diff")
    if (added.kind === "diff") expect(added.patch).toContain("+one")
    await expect(repository.changes("branch", "not-a-ref")).rejects.toThrow("not an available Git ref")
    await expect(repository.readChangeDiff(join(root, "..", "private.txt"), "unstaged")).rejects.toThrow()
  } finally {
    repository?.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30000)

test("Branch selector diffs the selected ref tip, not the shared merge-base", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-github-selected-branch-"))
  let repository: Awaited<ReturnType<typeof openRepository>> | undefined
  try {
    await git(root, ["init", "-b", "main"])
    await writeFile(join(root, "shared.txt"), "base\n")
    await git(root, ["add", "."])
    const commit = async (message: string) =>
      git(root, ["-c", "user.name=Test", "-c", "user.email=t@invalid.example", "commit", "-m", message])
    await commit("base")
    await git(root, ["checkout", "-b", "alternate"])
    await writeFile(join(root, "shared.txt"), "alternate\nextra line\n")
    await git(root, ["add", "."])
    await commit("alternate change")
    await git(root, ["checkout", "main"])
    await git(root, ["checkout", "-b", "feature"])
    await writeFile(join(root, "shared.txt"), "feature\n")
    await git(root, ["add", "."])
    await commit("feature change")
    repository = await openRepository(root)
    const main = await repository.changes("branch", "main")
    const alternate = await repository.changes("branch", "alternate")
    expect(main).toMatchObject({ branch: "feature", base: "main", additions: 1, deletions: 1 })
    expect(alternate).toMatchObject({ branch: "feature", base: "alternate", additions: 1, deletions: 2 })
    expect(main.files).toHaveLength(1)
    expect(alternate.files).toHaveLength(1)
    const patch = await repository.readChangeDiff(join(root, "shared.txt"), "branch", "alternate")
    expect(patch.kind).toBe("diff")
    if (patch.kind === "diff") {
      expect(patch.patch).toContain("-alternate")
      expect(patch.patch).toContain("+feature")
    }
    // A real checkout is also reflected without reopening the repository.
    await git(root, ["checkout", "main"])
    expect((await repository.comparisonRefs()).branch).toBe("main")
    const againstAlternate = await repository.changes("branch", "alternate")
    expect(againstAlternate).toMatchObject({ branch: "main", additions: 1, deletions: 2 })
  } finally {
    repository?.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30000)

test("Unstaged and Uncommitted exclude untracked files and nested Git directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-github-untracked-directory-"))
  let repository: Awaited<ReturnType<typeof openRepository>> | undefined
  try {
    await git(root, ["init", "-b", "main"])
    await writeFile(join(root, "tracked.ts"), "const tracked = true\n")
    await git(root, ["add", "tracked.ts"])
    await git(root, ["-c", "user.name=Test", "-c", "user.email=test@invalid.local",
      "commit", "-m", "baseline"])

    const nested = join(root, "nested")
    await mkdir(nested)
    await git(nested, ["init"])
    await writeFile(join(nested, "inside.ts"), "inside\n")
    await writeFile(join(root, "untracked.ts"), "one\ntwo\n")
    repository = await openRepository(root)

    for (const scope of ["unstaged", "uncommitted"] as const) {
      for (const withStats of [false, true]) {
        const result = await repository.changes(scope, undefined, undefined, withStats)
        expect(result.files.map(file => file.path)).not.toContain(join(root, "untracked.ts"))
        expect(result.files.map(file => file.path)).not.toContain(nested)
        expect(result.files.every(file => !file.path.endsWith("\\") && !file.path.endsWith("/"))).toBe(true)
        expect(result.files).toHaveLength(0)
        expect(result.additions).toBe(0)
        expect(result.deletions).toBe(0)
      }
    }
  } finally {
    repository?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 })
  }
}, 30000)

test("renamed files retain Git's rename-aware counts and open the original-to-new patch", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-github-renames-"))
  let repository: Awaited<ReturnType<typeof openRepository>> | undefined
  try {
    await git(root, ["init", "-b", "main"])
    const body = Array.from({ length: 12 }, (_, i) => `const original${i} = ${i};\n`).join("")
    await writeFile(join(root, "old-name.ts"), body)
    await git(root, ["add", "."])
    await git(root, ["-c", "user.name=Test", "-c", "user.email=test@invalid.local",
      "commit", "-m", "baseline"])
    await git(root, ["checkout", "-b", "feature"])
    await rename(join(root, "old-name.ts"), join(root, "new-name.ts"))
    await writeFile(join(root, "new-name.ts"), body.replace("original5", "updated5"))
    await git(root, ["add", "-A"])
    await git(root, ["-c", "user.name=Test", "-c", "user.email=test@invalid.local",
      "commit", "-m", "rename"])

    repository = await openRepository(root)
    const changes = await repository.changes("branch", "main")
    expect(changes.files).toHaveLength(1)
    const renamed = changes.files[0]!
    expect(renamed.path).toBe(join(root, "new-name.ts"))
    expect(renamed.previousPath).toBe("old-name.ts")
    expect(renamed.additions).toBe(1)
    expect(renamed.deletions).toBe(1)
    expect(changes.additions).toBe(1)
    expect(changes.deletions).toBe(1)
    const view = await repository.readChangeDiff(renamed.path, "branch", "main",
      undefined, renamed.previousPath)
    expect(view.kind).toBe("diff")
    if (view.kind === "diff") {
      expect(view.patch).toContain("rename from old-name.ts")
      expect(view.patch).toContain("rename to new-name.ts")
      expect(view.patch).toContain("+const updated5")
    }
  } finally {
    repository?.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30000)
