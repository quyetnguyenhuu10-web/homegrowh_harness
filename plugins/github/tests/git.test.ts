import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { exec, resolveGitBinary } from "dugite"
import { openRepository } from "../src/repository/directory.public.js"

async function runGit(root: string, args: string[]): Promise<void> {
  const result = await exec(args, root)
  if (result.exitCode !== 0) throw new Error(`Git ${args.join(" ")} failed: ${result.stderr}`)
}

async function removeFixture(root: string): Promise<void> {
  // On Windows, Git subprocess teardown and antivirus scanning can briefly
  // hold a file handle after the command has completed.
  await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 })
}

test("bundled Git reports tracked and untracked counts by loaded directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-github-dugite-"))
  let explorer: Awaited<ReturnType<typeof openRepository>> | undefined
  try {
    expect(resolveGitBinary().toLowerCase()).toContain("dugite")
    await runGit(root, ["init"])
    await mkdir(join(root, "src"))
    await mkdir(join(root, "closed"))
    await writeFile(join(root, "first.txt"), "before\nold\n")
    await writeFile(join(root, "src", "nested.txt"), "unchanged\n")
    await writeFile(join(root, "closed", "hidden.txt"), "hidden\n")
    await writeFile(join(root, ".gitignore"), "ignored.txt\n")
    await runGit(root, ["add", "--", "first.txt", "src/nested.txt", "closed/hidden.txt", ".gitignore"])
    await runGit(root, ["-c", "user.name=Demo", "-c", "user.email=demo@example.invalid", "commit", "-m", "baseline"])

    await writeFile(join(root, "first.txt"), "before\nnew\nextra\n")
    await writeFile(join(root, "src", "nested.txt"), "unchanged\nmore\n")
    await writeFile(join(root, "closed", "hidden.txt"), "hidden\nextra\n")
    await writeFile(join(root, "ignored.txt"), "ignored\n")
    await writeFile(join(root, "new.txt"), "one\ntwo\n")
    explorer = await openRepository(root)
    const firstLevel = await explorer.loadDirectory(root)
    expect(firstLevel.children.find(entry => entry.name === "first.txt")?.git).toBeUndefined()
    const changes = await explorer.loadStats(root, [
      join(root, "first.txt"), join(root, "new.txt"), join(root, "ignored.txt"),
    ])
    expect(changes.changes.find(entry => entry.path === join(root, "first.txt")))
      .toEqual({ path: join(root, "first.txt"), additions: 2, deletions: 1 })
    expect(changes.changes.find(entry => entry.path === join(root, "new.txt")))
      .toEqual({ path: join(root, "new.txt"), additions: 2, deletions: 0 })
    expect(changes.changes.find(entry => entry.path === join(root, "ignored.txt"))).toBeUndefined()
    expect(changes.changes.find(entry => entry.path === join(root, "closed", "hidden.txt"))).toBeUndefined()
    expect(changes.requested).toEqual([
      join(root, "first.txt"), join(root, "new.txt"), join(root, "ignored.txt"),
    ])
    expect((await explorer.loadStats(root, [join(root, "first.txt")])).changes)
      .toEqual([{ path: join(root, "first.txt"), additions: 2, deletions: 1 }])
    expect((await explorer.loadStats(root, [])).changes).toEqual([])
    await expect(explorer.loadStats(root, [join(root, "closed", "hidden.txt")]))
      .rejects.toThrow("not a loaded file")

    await explorer.loadDirectory(join(root, "src"))
    expect((await explorer.loadStats(join(root, "src"), [join(root, "src", "nested.txt")])).changes[0])
      .toEqual({ path: join(root, "src", "nested.txt"), additions: 1, deletions: 0 })
    explorer.releaseDirectory(join(root, "src"))
    await writeFile(join(root, "src", "nested.txt"), "unchanged\nmore\nnewer\n")
    await explorer.loadDirectory(join(root, "src"))
    expect((await explorer.loadStats(join(root, "src"), [join(root, "src", "nested.txt")])).changes[0]?.additions).toBe(2)
  } finally {
    explorer?.close()
    await removeFixture(root)
  }
}, 30000)

test("bundled Git normalizes line endings, includes staged changes and handles Vietnamese names", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-github-dugite-eol-"))
  let explorer: Awaited<ReturnType<typeof openRepository>> | undefined
  try {
    await runGit(root, ["init"])
    await writeFile(join(root, ".gitattributes"), "*.txt text\n")
    await writeFile(join(root, "lines.txt"), "one\r\ntwo\r\nthree\r\n")
    await writeFile(join(root, "Tiếng Việt.txt"), "original\n")
    await runGit(root, ["add", "--", ".gitattributes", "lines.txt", "Tiếng Việt.txt"])
    await runGit(root, ["-c", "user.name=Demo", "-c", "user.email=demo@example.invalid", "commit", "-m", "baseline"])
    explorer = await openRepository(root)
    await explorer.loadDirectory(root)
    expect((await explorer.loadStats(root, [join(root, "lines.txt"), join(root, "Tiếng Việt.txt")])).changes)
      .toEqual([])
    await writeFile(join(root, "lines.txt"), "one\r\nchanged\r\nthree\r\n")
    await writeFile(join(root, "Tiếng Việt.txt"), "original\nnew\n")
    await runGit(root, ["add", "--", "lines.txt"])
    const changes = (await explorer.loadStats(root, [join(root, "lines.txt"), join(root, "Tiếng Việt.txt")])).changes
    expect(changes.find(x => x.path === join(root, "lines.txt")))
      .toEqual({ path: join(root, "lines.txt"), additions: 1, deletions: 1 })
    expect(changes.find(x => x.path === join(root, "Tiếng Việt.txt")))
      .toEqual({ path: join(root, "Tiếng Việt.txt"), additions: 1, deletions: 0 })
  } finally {
    explorer?.close()
    await removeFixture(root)
  }
})

test("releasing a directory returns a stale result without IPC-style exceptions", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-github-dugite-abort-"))
  let explorer: Awaited<ReturnType<typeof openRepository>> | undefined
  try {
    await runGit(root, ["init"])
    await writeFile(join(root, "new.txt"), "a\nb\n")
    explorer = await openRepository(root)
    await explorer.loadDirectory(root)
    const pending = explorer.loadStats(root, [join(root, "new.txt")])
    explorer.releaseDirectory(root)
    expect((await pending).status).toBe("stale")
    await explorer.loadDirectory(root)
    const fresh = await explorer.loadStats(root, [join(root, "new.txt")])
    expect(fresh.status).toBe("ready")
    expect(fresh.changes[0]?.additions).toBe(2)
  } finally {
    explorer?.close()
    await removeFixture(root)
  }
})

test("watcher reloads with unchanged entries keep concurrent Git statistics valid", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-github-git-reload-"))
  let explorer: Awaited<ReturnType<typeof openRepository>> | undefined
  try {
    await runGit(root, ["init"])
    await writeFile(join(root, "visible.txt"), "line\n")
    explorer = await openRepository(root)
    await explorer.loadDirectory(root)
    const pending = explorer.loadStats(root, [join(root, "visible.txt")])
    for (let i = 0; i < 5; i++) await explorer.loadDirectory(root)
    const result = await pending
    expect(result.status).toBe("ready")
    expect(result.changes).toEqual([{ path: join(root, "visible.txt"), additions: 1, deletions: 0 }])
  } finally {
    explorer?.close()
    await removeFixture(root)
  }
})

test("changed directory entries supersede old Git requests without throwing", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-github-git-stale-"))
  let explorer: Awaited<ReturnType<typeof openRepository>> | undefined
  try {
    await runGit(root, ["init"])
    await writeFile(join(root, "first.txt"), "one\n")
    explorer = await openRepository(root)
    await explorer.loadDirectory(root)
    const pending = explorer.loadStats(root, [join(root, "first.txt")])
    await writeFile(join(root, "second.txt"), "two\n")
    await explorer.loadDirectory(root)
    const stale = await pending
    expect(stale).toEqual({ path: root, status: "stale", requested: [], changes: [] })
    const fresh = await explorer.loadStats(root, [join(root, "first.txt"), join(root, "second.txt")])
    expect(fresh.status).toBe("ready")
    expect(fresh.changes).toHaveLength(2)
    await expect(explorer.loadStats(root, [join(root, "missing.txt")])).rejects.toThrow("not a loaded file")
  } finally {
    explorer?.close()
    await removeFixture(root)
  }
})

test("feature branch statistics use the mainline merge-base, not the feature HEAD", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-github-dugite-mainline-"))
  let explorer: Awaited<ReturnType<typeof openRepository>> | undefined
  try {
    await runGit(root, ["init", "-b", "main"])
    await writeFile(join(root, "existing.txt"), "original\n")
    await runGit(root, ["add", "--", "existing.txt"])
    await runGit(root, ["-c", "user.name=Demo", "-c", "user.email=demo@example.invalid", "commit", "-m", "main baseline"])
    await runGit(root, ["checkout", "-b", "feature"])
    await writeFile(join(root, "existing.txt"), "modified\ncommitted\n")
    await writeFile(join(root, "committed.txt"), "first\nsecond\n")
    await runGit(root, ["add", "--", "existing.txt", "committed.txt"])
    await runGit(root, ["-c", "user.name=Demo", "-c", "user.email=demo@example.invalid", "commit", "-m", "feature changes"])
    await writeFile(join(root, "existing.txt"), "modified\ncommitted\nworking\n")
    await writeFile(join(root, "untracked.txt"), "new\n")

    explorer = await openRepository(root)
    await explorer.loadDirectory(root)
    const stats = (await explorer.loadStats(root, [
      join(root, "existing.txt"), join(root, "committed.txt"), join(root, "untracked.txt"),
    ])).changes
    expect(stats.find(item => item.path === join(root, "existing.txt")))
      .toEqual({ path: join(root, "existing.txt"), additions: 3, deletions: 1 })
    expect(stats.find(item => item.path === join(root, "committed.txt")))
      .toEqual({ path: join(root, "committed.txt"), additions: 2, deletions: 0 })
    expect(stats.find(item => item.path === join(root, "untracked.txt")))
      .toEqual({ path: join(root, "untracked.txt"), additions: 1, deletions: 0 })
  } finally {
    explorer?.close()
    await removeFixture(root)
  }
})
