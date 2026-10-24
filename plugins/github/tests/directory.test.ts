import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openRepository } from "../src/repository/directory.public.js"
import { applyDirectory, applyGitStats, inDirectory, releaseDirectory, visibleDirectories } from "../src/explorer/tree_state.js"
import type { ExplorerEntry } from "../src/explorer/types.js"

test("filesystem is enumerated one level at a time and cannot browse outside the selected root", async () => {
  const home = await mkdtemp(join(tmpdir(), "hh-github-explorer-"))
  const repository = join(home, "repo")
  const outside = join(home, "outside")
  try {
    await mkdir(join(repository, "first", "nested"), { recursive: true })
    await mkdir(outside)
    await writeFile(join(repository, "first", "nested", "deep.txt"), "deep")
    await writeFile(join(repository, "root.txt"), "root")
    const explorer = await openRepository(repository)
    expect(explorer.root().name).toBe("repo")
    await expect(explorer.loadDirectory(join(repository, "first"))).rejects.toThrow("not part of")
    const root = await explorer.loadDirectory(explorer.root().path)
    expect(explorer.isEnumerated(explorer.root().path)).toBe(true)
    expect(root.children.map(entry => entry.name)).toEqual(["first", "root.txt"])
    const first = root.children[0]!
    expect(first.type).toBe("directory")
    expect(first.enumerated).toBe(false)
    expect(first.children).toEqual([])
    expect(root.children.some(entry => entry.name === "deep.txt")).toBe(false)
    const firstLevel = await explorer.loadDirectory(first.path)
    expect(explorer.isEnumerated(first.path)).toBe(true)
    expect(firstLevel.children.map(entry => entry.name)).toEqual(["nested"])
    const secondLevel = await explorer.loadDirectory(firstLevel.children[0]!.path)
    expect(secondLevel.children[0]!.name).toBe("deep.txt")
    explorer.releaseDirectory(first.path)
    expect(explorer.isEnumerated(first.path)).toBe(false)
    expect(explorer.isEnumerated(explorer.root().path)).toBe(true)
    await expect(explorer.loadDirectory(firstLevel.children[0]!.path)).rejects.toThrow("not part of")
    const firstReopened = await explorer.loadDirectory(first.path)
    expect(firstReopened.children.map(entry => entry.name)).toEqual(["nested"])
    await explorer.loadDirectory(firstReopened.children[0]!.path)
    explorer.releaseDirectory(explorer.root().path)
    expect(explorer.isEnumerated(explorer.root().path)).toBe(false)
    await expect(explorer.loadDirectory(first.path)).rejects.toThrow("not part of")
    expect((await explorer.loadDirectory(explorer.root().path)).children[0]?.name).toBe("first")
    await expect(explorer.loadDirectory(outside)).rejects.toThrow("not part of")
    try {
      await symlink(outside, join(repository, "link"), "junction")
      const updated = await explorer.loadDirectory(explorer.root().path)
      expect(updated.children.find(entry => entry.name === "link")?.type).toBe("symlink")
      await expect(explorer.loadDirectory(join(repository, "link"))).rejects.toThrow("not part of")
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EPERM") return
      throw error
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("directories come first A-Z, then files A-Z, regardless of case", async () => {
  const repo = await mkdtemp(join(tmpdir(), "hh-github-sort-"))
  try {
    await mkdir(join(repo, "zeta"))
    await mkdir(join(repo, "Beta"))
    await mkdir(join(repo, "alpha"))
    await writeFile(join(repo, "z.txt"), "z")
    await writeFile(join(repo, "B.txt"), "b")
    await writeFile(join(repo, "a.txt"), "a")
    const explorer = await openRepository(repo)
    const first = await explorer.loadDirectory(repo)
    expect(first.children.map(entry => entry.name)).toEqual([
      "alpha", "Beta", "zeta", "a.txt", "B.txt", "z.txt",
    ])

    await mkdir(join(repo, "Aardvark"))
    await writeFile(join(repo, "C.txt"), "c")
    const refreshed = await explorer.loadDirectory(repo)
    expect(refreshed.children.map(entry => entry.name)).toEqual([
      "Aardvark", "alpha", "Beta", "zeta", "a.txt", "B.txt", "C.txt", "z.txt",
    ])
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

test("collapsing releases descendants and resets enumeration while preserving sibling nodes", () => {
  const root: ExplorerEntry = {
    name: "repo", path: "repo", type: "directory", enumerated: true,
    children: [
      { name: "src", path: "repo/src", type: "directory", enumerated: true, children: [
        { name: "lib", path: "repo/src/lib", type: "directory", enumerated: true, children: [
          { name: "index.ts", path: "repo/src/lib/index.ts", type: "file" },
        ] },
      ] },
      { name: "tests", path: "repo/tests", type: "directory", enumerated: true, children: [
        { name: "test.ts", path: "repo/tests/test.ts", type: "file" },
      ] },
    ],
  }
  const collapsed = releaseDirectory(root, "repo/src")
  expect(collapsed.children?.[0]?.enumerated).toBe(false)
  expect(collapsed.children?.[0]?.children).toEqual([])
  expect(collapsed.children?.[1]).toBe(root.children?.[1])
  expect(root.children?.[0]?.children?.[0]?.children?.[0]?.name).toBe("index.ts")
  const reopened = applyDirectory(collapsed, "repo/src", [
    { name: "new.ts", path: "repo/src/new.ts", type: "file" },
  ])
  expect(reopened.children?.[0]?.enumerated).toBe(true)
  expect(reopened.children?.[0]?.children?.map(child => child.name)).toEqual(["new.ts"])
  expect(inDirectory("repo/src/lib", "repo/src")).toBe(true)
  expect(inDirectory("repo/src-old", "repo/src")).toBe(false)
  expect(inDirectory("D:\\repo\\src\\lib", "D:\\repo\\src")).toBe(true)
})

test("a release invalidates an outstanding lazy read rather than rematerializing children", async () => {
  const home = await mkdtemp(join(tmpdir(), "hh-github-collapse-"))
  try {
    await mkdir(join(home, "inner"))
    const explorer = await openRepository(home)
    await explorer.loadDirectory(home)
    const stale = explorer.loadDirectory(join(home, "inner"))
    explorer.releaseDirectory(join(home, "inner"))
    await expect(stale).rejects.toThrow("released")
    expect((await explorer.loadDirectory(join(home, "inner"))).children).toEqual([])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("lazy directory updates retain already enumerated descendants", () => {
  const root: ExplorerEntry = {
    name: "repo", path: "repo", type: "directory", enumerated: true,
    children: [{ name: "src", path: "repo/src", type: "directory", enumerated: false, children: [] }],
  }
  const loaded = applyDirectory(root, "repo/src", [{ name: "main.ts", path: "repo/src/main.ts", type: "file" }])
  expect(loaded.children?.[0]?.children?.[0]?.name).toBe("main.ts")
  const refreshed = applyDirectory(loaded, "repo", [{ name: "src", path: "repo/src", type: "directory", enumerated: false }])
  expect(refreshed.children?.[0]?.enumerated).toBe(true)
  expect(refreshed.children?.[0]?.children?.[0]?.name).toBe("main.ts")
})

test("an unchanged refresh preserves file nodes and Git counts without an intermediate blank state", () => {
  const directory: ExplorerEntry = {
    name: "src", path: "repo/src", type: "directory", enumerated: true,
    children: [
      { name: "alpha.ts", path: "repo/src/alpha.ts", type: "file", git: { additions: 8, deletions: 2 } },
      { name: "beta.ts", path: "repo/src/beta.ts", type: "file" },
    ],
  }
  const fresh = directory.children!.map(({ name, path, type }) => ({ name, path, type }))
  const same = applyDirectory(directory, directory.path, fresh)
  expect(same).toBe(directory)
  const newChild = applyDirectory(directory, directory.path, [
    ...fresh,
    { name: "gamma.ts", path: "repo/src/gamma.ts", type: "file" },
  ])
  expect(newChild.children?.[0]).toBe(directory.children?.[0])
  expect(newChild.children?.[0]?.git).toEqual({ additions: 8, deletions: 2 })
  expect(newChild.children?.map(item => item.name)).toEqual(["alpha.ts", "beta.ts", "gamma.ts"])

  const stats = {
    path: directory.path, status: "ready" as const, requested: ["repo/src/alpha.ts"],
    changes: [{ path: "repo/src/alpha.ts", additions: 8, deletions: 2 }],
  }
  expect(applyGitStats(newChild, stats)).toBe(newChild)
  const updated = applyGitStats(newChild, {
    ...stats, changes: [{ path: "repo/src/alpha.ts", additions: 9, deletions: 2 }],
  })
  expect(updated.children?.[0]?.git).toEqual({ additions: 9, deletions: 2 })
  expect(updated.children?.[1]).toBe(newChild.children?.[1])
})

test("partial Git results update only requested files, never directories", () => {
  const root: ExplorerEntry = {
    name: "repo", path: "repo", type: "directory", enumerated: true,
    children: [
      { name: "src", path: "repo/src", type: "directory", enumerated: true, children: [
        { name: "child.ts", path: "repo/src/child.ts", type: "file", git: { additions: 5, deletions: 2 } },
      ] },
      { name: "first.ts", path: "repo/first.ts", type: "file", git: { additions: 3, deletions: 1 } },
      { name: "second.ts", path: "repo/second.ts", type: "file" },
    ],
  }
  const next = applyGitStats(root, {
    path: "repo", status: "ready", requested: ["repo/second.ts"],
    changes: [{ path: "repo/second.ts", additions: 2, deletions: 0 }],
  })
  expect(next.children?.[0]).toBe(root.children?.[0])
  expect(next.children?.[0]?.git).toBeUndefined()
  expect(next.children?.[1]?.git).toEqual({ additions: 3, deletions: 1 })
  expect(next.children?.[2]?.git).toEqual({ additions: 2, deletions: 0 })
  const cleared = applyGitStats(next, {
    path: "repo", status: "ready", requested: ["repo/second.ts"], changes: [],
  })
  expect(cleared.children?.[2]?.git).toBeUndefined()
  expect(cleared.children?.[1]?.git).toEqual({ additions: 3, deletions: 1 })
})

test("watcher refresh targets only materialized, expanded nodes", () => {
  const root: ExplorerEntry = {
    name: "repo", path: "repo", type: "directory", enumerated: true,
    children: [
      { name: "src", path: "repo/src", type: "directory", enumerated: true, children: [
        { name: "leaf", path: "repo/src/leaf", type: "directory", enumerated: false, children: [] },
      ] },
      { name: "tests", path: "repo/tests", type: "directory", enumerated: true, children: [] },
    ],
  }
  expect(visibleDirectories(root, new Set(["repo", "repo/src"]))).toEqual(["repo", "repo/src"])
  expect(visibleDirectories(root, new Set(["repo", "repo/tests"]))).toEqual(["repo", "repo/tests"])
  expect(visibleDirectories(root, new Set(["repo/src"]))).toEqual([])
  expect(visibleDirectories(releaseDirectory(root, "repo/src"), new Set(["repo", "repo/src"])))
    .toEqual(["repo"])
})
