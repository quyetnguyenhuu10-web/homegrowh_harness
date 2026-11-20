import { relative, isAbsolute, sep, join } from "node:path"
import { existsSync } from "node:fs"
import { exec, resolveEmbeddedGitDir, resolveGitBinary } from "dugite"
import type {
  ExplorerEntry, GitLineStats, GitChangeScope, GitChangeSet, GitChangedFile, GitComparisonRefs, GitCommit,
} from "../explorer/types.js"

function gitPath(path: string): string { return path.split(sep).join("/") }

function ensureSuccess(command: string, result: { exitCode: number; stderr: string }): void {
  if (result.exitCode !== 0) {
    throw new Error(`Bundled Git ${command} failed (exit ${result.exitCode}): ${result.stderr.trim()}`)
  }
}

function parseNumstat(output: string): Map<string, GitLineStats> {
  const result = new Map<string, GitLineStats>()
  const records = output.split("\0")
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!
    if (!record) continue
    const first = record.indexOf("\t")
    const second = record.indexOf("\t", first + 1)
    if (first < 0 || second < 0) throw new Error("Malformed Git --numstat -z result")
    const additions = Number(record.slice(0, first))
    const deletions = Number(record.slice(first + 1, second))
    // Git uses '-' for binary changes, which have no line counts.
    if (!Number.isSafeInteger(additions) || !Number.isSafeInteger(deletions)) continue
    let path = record.slice(second + 1)
    // --numstat -z prefixes renamed/no-index paths with a NUL, then old and new paths.
    if (!path) {
      const oldPath = records[++i]
      path = records[++i] ?? ""
      if (!oldPath || !path) throw new Error("Malformed Git --numstat -z path pair")
    }
    result.set(path, { additions, deletions })
  }
  return result
}

/** The npm dependency must supply Git; never fall back to a system Git executable. */
export async function openGitStatistics(directory: string) {
  const embedded = resolveEmbeddedGitDir()
  const binary = resolveGitBinary(embedded)
  if (!existsSync(binary)) throw new Error(`Dugite bundled Git binary is unavailable: ${binary}`)
  const options = { env: {
    LOCAL_GIT_DIRECTORY: embedded,
    GIT_EXEC_PATH: "",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
  } }
  const probe = await exec(["rev-parse", "--show-toplevel"], directory, options)
  if (probe.exitCode !== 0) {
    if (probe.stderr.includes("not a git repository")) return null
    ensureSuccess("rev-parse", probe)
  }
  const root = probe.stdout.trim()
  const gitDirectoryResult = await exec(["rev-parse", "--absolute-git-dir"], directory, options)
  ensureSuccess("rev-parse --absolute-git-dir", gitDirectoryResult)
  // Match the Git changes view: compare the working tree against the shared
  // base with the repository's mainline branch, not merely against HEAD.
  // A feature branch can have many committed file changes since main.
  const mainline = await exec([
    "for-each-ref", "--format=%(refname)",
    "refs/heads/main", "refs/heads/master",
    "refs/remotes/origin/main", "refs/remotes/origin/master",
  ], root, options)
  ensureSuccess("for-each-ref", mainline)
  const mainlineRefs = new Set(mainline.stdout.split(/\r?\n/).filter(Boolean))
  const primaryRef = [
    "refs/heads/main", "refs/heads/master",
    "refs/remotes/origin/main", "refs/remotes/origin/master",
  ].find(ref => mainlineRefs.has(ref))
  async function diffBase(): Promise<string | null> {
    const head = await exec(["rev-parse", "--verify", "HEAD"], root, options)
    if (head.exitCode !== 0) return null
    const base = primaryRef ? await exec(["merge-base", "HEAD", primaryRef], root, options) : null
    return base?.exitCode === 0 ? base.stdout.trim() : "HEAD"
  }

  async function comparisonRefs(): Promise<GitComparisonRefs> {
    const current = await exec(["symbolic-ref", "--quiet", "--short", "HEAD"], root, options)
    const branch = current.exitCode === 0 ? current.stdout.trim() : "HEAD"
    // Only actual local branches belong in the branch picker. Remote-tracking
    // refs are not extra branches and previously appeared as duplicates.
    const names = await exec(["for-each-ref", "--format=%(refname:short)%09%(symref)",
      "refs/heads", "refs/remotes"], root, options)
    ensureSuccess("for-each-ref branches", names)
    const entries = names.stdout.split(/\r?\n/u).filter(Boolean).map(line => {
      const [name, symbolic] = line.split("\t")
      return { name: name ?? "", symbolic: symbolic ?? "" }
    }).filter(entry => entry.name && !entry.symbolic && !entry.name.endsWith("/HEAD"))
    const local = new Set(entries.filter(entry => !entry.name.includes("/")).map(entry => entry.name))
    const defaultRemote = ["origin/main", "origin/master"].find(ref =>
      entries.some(entry => entry.name === ref))
    const candidates = [...new Set(entries.filter(entry =>
      entry.name !== branch &&
      (!entry.name.includes("/") ||
        entry.name === defaultRemote ||
        (!local.has(entry.name.split("/").slice(1).join("/")) &&
          entry.name.split("/").slice(1).join("/") !== branch)))
      .map(entry => entry.name))]
    const upstream = await exec(["rev-parse", "--abbrev-ref", "--symbolic-full-name",
      "@{upstream}"], root, options)
    const upstreamName = upstream.stdout.trim()
    const preferred = upstream.exitCode === 0 && candidates.includes(upstreamName)
      ? upstreamName : null
    return { branch, refs: candidates, defaultRef: preferred ??
      ["origin/main", "main", "origin/master", "master"].find(ref => candidates.includes(ref)) ??
      candidates[0] ?? null }
  }

  async function commits(base?: string): Promise<GitCommit[]> {
    const refs = await comparisonRefs()
    const { range: [mergeBase] } = await compareArgs("committed", base)
    const range = (base ?? refs.defaultRef) && mergeBase ? `${mergeBase}..HEAD` : "HEAD"
    const result = await exec(["log", "-z", "--max-count=50",
      "--format=%H%x1f%s%x1f%cs", range], root, options)
    ensureSuccess("log commits", result)
    return result.stdout.split("\0").filter(Boolean).map(record => {
      const [hash, subject, date] = record.split("\x1f")
      if (!hash || !subject || !date) throw new Error("Malformed Git commit history")
      return { hash, subject, date }
    })
  }

  async function compareArgs(scope: GitChangeScope, base?: string, commit?: string):
    Promise<{ command: "diff" | "diff-tree"; range: string[] }> {
    if (!["branch", "committed", "uncommitted", "unstaged", "staged"].includes(scope)) {
      throw new Error("Unsupported Git comparison scope")
    }
    if (commit && scope !== "committed") throw new Error("A commit may only be selected in Committed view")
    if (scope === "unstaged") return { command: "diff", range: [] }
    if (scope === "staged") return { command: "diff", range: ["--cached"] }
    if (scope === "uncommitted") return { command: "diff", range: ["HEAD"] }
    const available = await comparisonRefs()
    const target = base ?? available.defaultRef
    if (base && !available.refs.includes(base)) throw new Error("Comparison branch is not an available Git ref")
    // Branch selection compares the SELECTED ref tip to the current working
    // tree (including staged and unstaged tracked edits). Using merge-base
    // here silently gave identical numbers for different selected branches
    // whenever they shared an ancestor. Committed retains merge-base
    // semantics, as that scope describes commits since divergence.
    if (commit) {
      if (!(await commits(base)).some(item => item.hash === commit)) {
        throw new Error("Selected commit is not in the comparison history")
      }
      const parents = await exec(["rev-list", "--parents", "-n", "1", commit], root, options)
      ensureSuccess("rev-list commit parents", parents)
      const parent = parents.stdout.trim().split(" ")[1]
      return parent
        ? { command: "diff", range: [parent, commit] }
        : { command: "diff-tree", range: [commit] }
    }
    if (!target) return { command: "diff", range: scope === "committed" || scope === "branch"
      ? ["HEAD", "HEAD"] : ["HEAD"] }
    if (scope === "branch") return { command: "diff", range: [target] }
    const common = await exec(["merge-base", "HEAD", target], root, options)
    ensureSuccess("merge-base", common)
    return { command: "diff", range: [common.stdout.trim(), "HEAD"] }
  }

  function parseChangedFiles(output: string): Map<string, GitChangedFile> {
    const files = new Map<string, GitChangedFile>()
    const parts = output.split("\0")
    for (let i = 0; i < parts.length; i++) {
      const record = parts[i]!
      if (!record) continue
      if (record.startsWith(":")) {
        // --raw -z emits a path for ordinary changes and old/new paths
        // separately for renames. Use the destination to represent a rename.
        const status = record.trim().split(/\s+/u).at(-1) ?? ""
        const type = status[0]
        const source = parts[++i]
        const renamed = type === "R" || type === "C"
        const path = renamed ? parts[++i] : source
        if (!type || !source || !path) throw new Error("Malformed Git --raw -z entry")
        files.set(path, { path, status: type === "A" ? "added" : type === "D" ? "deleted" : "modified",
          additions: 0, deletions: 0, binary: false,
          ...(renamed ? { previousPath: source } : {}) })
        continue
      }
      // --numstat -z follows the raw entries in the SAME Git invocation.
      // Rename numstats have an empty path field followed by old/new paths.
      const fields = record.split("\t")
      if (fields.length < 3) throw new Error("Malformed Git --numstat entry")
      let path = fields.slice(2).join("\t")
      if (!path) {
        const source = parts[++i]
        path = parts[++i] ?? ""
        if (!source || !path) throw new Error("Malformed Git renamed numstat")
      }
      const item = files.get(path)
      if (!item) throw new Error("Git numstat lacks a corresponding raw file")
      if (fields[0] === "-" || fields[1] === "-") { item.binary = true; continue }
      const additions = Number(fields[0])
      const deletions = Number(fields[1])
      if (Number.isSafeInteger(additions) && Number.isSafeInteger(deletions)) {
        item.additions = additions
        item.deletions = deletions
      }
    }
    return files
  }

  async function checkedRef(ref: string): Promise<string> {
    const refs = await comparisonRefs()
    if (ref === "HEAD") return ref
    if (!refs.refs.includes(ref) && ref !== refs.branch) {
      throw new Error("Selected branch is not an available Git ref")
    }
    return ref
  }

  function relativeGitPath(file: string): string {
    const path = relative(root, file)
    if (path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) {
      throw new Error("Path is outside the repository")
    }
    return gitPath(path)
  }

  return {
    gitDirectory: gitDirectoryResult.stdout.trim(),
    comparisonRefs,
    commits,
    async branchDirectory(folder: string, ref: string) {
      const path = relativeGitPath(folder)
      const revision = await checkedRef(ref)
      const treeish = path ? `${revision}:${path}` : revision
      const result = await exec(["ls-tree", "-z", treeish], root, options)
      ensureSuccess("ls-tree", result)
      return result.stdout.split("\0").filter(Boolean).map(record => {
        const tab = record.indexOf("\t")
        if (tab < 0) throw new Error("Malformed Git ls-tree record")
        const metadata = record.slice(0, tab).split(" ")
        const name = record.slice(tab + 1)
        return { name, path: path ? `${folder}${sep}${name}` :
          `${root}${sep}${name}`,
          type: metadata[1] === "tree" ? "directory" as const :
            metadata[0] === "120000" ? "symlink" as const :
              metadata[1] === "blob" ? "file" as const : "other" as const }
      })
    },
    async branchFile(file: string, ref: string) {
      const path = relativeGitPath(file)
      if (!path) throw new Error("Expected a file inside the repository")
      const revision = await checkedRef(ref)
      const result = await exec(["show", `${revision}:${path}`], root, options)
      ensureSuccess("show branch file", result)
      return result.stdout
    },
    async changes(scope: GitChangeScope, base?: string, commit?: string,
      withStats = true): Promise<GitChangeSet> {
      const [available, selection] = await Promise.all([comparisonRefs(), compareArgs(scope, base, commit)])
      const prefix = ["-c", "core.fsmonitor=false", selection.command, "--no-ext-diff", "--no-textconv",
        "--find-renames", "--no-color", ...(selection.command === "diff-tree"
          ? ["--root", "-r", "--no-commit-id"] : [])]
      const response = await exec([...prefix, "--raw", ...(withStats ? ["--numstat"] : []),
        "-z", ...selection.range, "--"], root, options)
      ensureSuccess("diff --raw --numstat", response)
      const files = parseChangedFiles(response.stdout)
      // Uncommitted is git diff HEAD: staged + unstaged tracked edits.
      // Untracked paths have no HEAD/index diff and must not be injected.
      const output = [...files.values()].sort((a, b) => a.path.localeCompare(b.path, "en", { numeric: true }))
      return { branch: available.branch, base: base ?? available.defaultRef, scope,
        files: output,
        additions: output.reduce((total, file) => total + file.additions, 0),
        deletions: output.reduce((total, file) => total + file.deletions, 0),
        countsReady: withStats }
    },
    async changeDiff(file: string, scope: GitChangeScope, base?: string, commit?: string,
      previousPath?: string): Promise<string> {
      const path = relative(root, file)
      if (!path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) {
        throw new Error("File is outside the Git repository")
      }
      const literal = `:(literal)${gitPath(path)}`
      let previousSpec: string | undefined
      if (previousPath !== undefined) {
        const oldAbsolute = join(root, ...previousPath.split("/"))
        const oldPath = relative(root, oldAbsolute)
        if (!oldPath || oldPath === ".." || oldPath.startsWith(`..${sep}`) || isAbsolute(oldPath)) {
          throw new Error("Previous file path is outside the repository")
        }
        previousSpec = `:(literal)${gitPath(oldPath)}`
      }
      const selection = await compareArgs(scope, base, commit)
      const result = await exec([selection.command, "--no-ext-diff", "--no-textconv", "--find-renames",
        "--no-color", "--full-index", ...(selection.command === "diff-tree"
          ? ["--root", "-r", "--no-commit-id", "-p"] : []), ...selection.range, "--",
        ...(previousSpec ? [previousSpec] : []), literal], root, options)
      ensureSuccess("diff --patch", result)
      return result.stdout
    },
    async diffFile(file: string): Promise<string> {
      const path = relative(root, file)
      if (!path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) {
        throw new Error("File is outside the Git repository")
      }
      const literal = `:(literal)${gitPath(path)}`
      const untracked = await exec(["ls-files", "--others", "--exclude-standard", "-z", "--", literal], root, options)
      ensureSuccess("ls-files --others", untracked)
      if (untracked.stdout.split("\0").includes(gitPath(path))) {
        const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null"
        const result = await exec(["diff", "--no-ext-diff", "--no-textconv", "--no-index",
          "--no-color", "--", nullDevice, gitPath(path)], root, options)
        if (result.exitCode !== 0 && result.exitCode !== 1) ensureSuccess("diff --no-index", result)
        return result.stdout
      }
      const base = await diffBase()
      const result = await exec(["diff", "--no-ext-diff", "--no-textconv", "--no-renames",
        "--no-color", "--full-index", ...(base ? [base] : ["--cached"]), "--", literal], root, options)
      ensureSuccess("diff --patch", result)
      return result.stdout
    },
    async annotate(entries: readonly ExplorerEntry[], signal?: AbortSignal): Promise<Map<string, GitLineStats>> {
      const requestOptions = { ...options, signal }
      const candidates = entries.filter(entry => entry.type === "file").map(entry => {
        const path = relative(root, entry.path)
        if (path === "" || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) return null
        return gitPath(path)
      }).filter((path): path is string => path !== null)
      if (!candidates.length) return new Map()

      const pathspecs = candidates.map(path => `:(literal)${path}`)
      const head = await exec(["rev-parse", "--verify", "HEAD"], root, requestOptions)
      const args = ["-c", "core.fsmonitor=false", "diff", "--no-ext-diff", "--no-textconv",
        "--no-renames", "--numstat", "-z"]
      if (head.exitCode === 0) {
        // Git's merge-base automatically follows a moving mainline ref. A
        // single-branch repository still compares against its own HEAD.
        const base = primaryRef
          ? await exec(["merge-base", "HEAD", primaryRef], root, requestOptions)
          : null
        args.push(base?.exitCode === 0 ? base.stdout.trim() : "HEAD")
      } else args.push("--cached")
      const tracked = await exec([...args, "--", ...pathspecs], root, requestOptions)
      ensureSuccess("diff --numstat", tracked)
      const stats = parseNumstat(tracked.stdout)

      const untracked = await exec(["ls-files", "--others", "--exclude-standard", "-z", "--", ...pathspecs], root, requestOptions)
      ensureSuccess("ls-files --others", untracked)
      // Git's no-index diff is authoritative for added-file line counts.
      const paths = untracked.stdout.split("\0").filter(Boolean)
      let next = 0
      const workers = Array.from({ length: Math.min(4, paths.length) }, async () => {
        while (next < paths.length) {
          signal?.throwIfAborted()
          const path = paths[next++]!
          const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null"
          const result = await exec(["diff", "--no-ext-diff", "--no-textconv", "--no-index",
            "--numstat", "-z", "--", nullDevice, path], root, requestOptions)
          if (result.exitCode !== 0 && result.exitCode !== 1) ensureSuccess("diff --no-index", result)
          const counts = [...parseNumstat(result.stdout).values()][0]
          if (counts) stats.set(path, counts)
        }
      })
      await Promise.all(workers)
      const byAbsolutePath = new Map<string, GitLineStats>()
      for (const entry of entries) {
        const path = gitPath(relative(root, entry.path))
        const value = stats.get(path)
        if (value && (value.additions || value.deletions)) byAbsolutePath.set(entry.path, value)
      }
      return byAbsolutePath
    },
    close(): void { /* Each Dugite invocation owns its child process and exits. */ },
  }
}
