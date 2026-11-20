import { watch, type FSWatcher } from "node:fs"
import { lstat, open, readdir, realpath, stat } from "node:fs/promises"
import { basename, isAbsolute, join, relative, resolve, sep, posix } from "node:path"
import type { Changes, Directory, FileContent } from "./protocol.js"
/** The Public plugin owns HHError normalization; repository watches only
 * supply their original OS error and operation metadata to that capability. */
type RepositoryFailure = { source: string; operation: string; type: string; message: string;
  data: unknown[]; causes: RepositoryFailure[] }
type NormalizeRepositoryError = (reason: unknown, context: {
  source: string; operation: string; data?: unknown[]
}) => RepositoryFailure

export const MAX_FILE_BYTES = 2 * 1024 * 1024
const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" })
const isMissing = (cause: unknown): boolean => typeof cause === "object" && cause !== null
  && "code" in cause && cause.code === "ENOENT"

/** A few damaged bytes should not hide an otherwise readable source file.
 * Still reject files dominated by control bytes / invalid text (images, archives, executables).
 * The preview is deliberately lossy; original bytes on disk are never changed. */
function decodePreview(data: Uint8Array): { content: string; lossy: boolean } | null {
  const encoding = data[0] === 0xff && data[1] === 0xfe ? "utf-16le" :
    data[0] === 0xfe && data[1] === 0xff ? "utf-16be" : "utf-8"
  let content: string
  try { content = new TextDecoder(encoding).decode(data) }
  catch { return null }
  let damaged = 0
  let readable = 0
  const sanitized = Array.from(content, character => {
    const point = character.codePointAt(0)!
    if (point === 0xfffd || point === 0 || point === 0x7f ||
        point < 0x20 && point !== 9 && point !== 10 && point !== 13 && point !== 12) {
      damaged++
      return point === 0 ? "␀" : "�"
    }
    readable++
    return character
  })
  if (!damaged) return { content, lossy: false }
  // Tolerate isolated corruption, but not predominantly binary content.
  if (readable < 6 || damaged > Math.max(2, Math.floor((readable + damaged) * 0.04))) return null
  return { content: sanitized.join(""), lossy: true }
}

/** One repository owns lazy directory watches, selected-file watch, pending reads and change journal.
 * No Git commands, recursive enumeration, writes, or watchers for collapsed descendants. */
export async function openRepository(path: string, normalizeError: NormalizeRepositoryError) {
  const root = await realpath(resolve(path))
  if (!(await stat(root)).isDirectory()) throw Error("Repository must be a directory")
  let closed = false
  let revision = 0
  const selectedParents = new Map<number, string>()
  let watcherError: RepositoryFailure | null = null
  const watches = new Map<string, FSWatcher>()
  const expandedByTab = new Map<number, Set<string>>()
  // A disappearance is routine only for an entry previously seen in that
  // tab's tree. An arbitrary nonexistent API path must retain its HHError.
  const listedByTab = new Map<number, Set<string>>()
  const wasListed = (tabKey: number, key: string) => listedByTab.get(tabKey)?.has(key) === true
  const expandedFor = (tabKey: number) => {
    let folders = expandedByTab.get(tabKey)
    if (!folders) { folders = new Set(); expandedByTab.set(tabKey, folders) }
    return folders
  }
  const journal: { revision: number; path: string }[] = []
  const controllers = new Set<AbortController>()
  const changed = (path: string) => {
    if (closed) return
    journal.push({ revision: ++revision, path })
    if (journal.length > 256) journal.shift()
  }
  const alive = () => { if (closed) throw Error("Repository is closed") }
  const clean = (path: string) => {
    if (typeof path !== "string" || path.includes("\\") || path.includes("\0") || isAbsolute(path) ||
      path.split("/").some(part => part === ".." || part === "." || part.includes(":")))
      throw Error("Invalid repository-relative path")
    return path.replace(/\/+$/u, "")
  }
  const checked = async (path: string) => {
    alive()
    const key = clean(path)
    const target = resolve(root, key)
    const rel = relative(root, target)
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw Error("Path escapes repository")
    // Reject links in EVERY component, not just the final file (including in-root links).
    let current = root
    for (const part of key ? key.split("/") : []) {
      current = join(current, part)
      if ((await lstat(current)).isSymbolicLink()) throw Error("Symbolic links are not opened")
    }
    const canonical = await realpath(target)
    const actual = relative(root, canonical)
    if (actual === ".." || actual.startsWith(`..${sep}`) || isAbsolute(actual)) throw Error("Path escapes repository")
    alive()
    return { key, target }
  }
  const retain = (key: string, target: string) => {
    if (watches.has(key)) return
    const watcher = watch(target, () => changed(key))
    watcher.on("error", cause => {
      if (watches.get(key) === watcher) watches.delete(key)
      watcher.close()
      if (key && isMissing(cause)) { removeMissingDirectory(key); return }
      watcherError = normalizeError(cause, { source: "open-file", operation: "watch", data: [{ path: target }] })
      changed(key)
    })
    watches.set(key, watcher)
  }
  const prune = () => {
    for (const [key, watcher] of watches) {
      if (![...expandedByTab.values()].some(folders => folders.has(key)) &&
          ![...selectedParents.values()].includes(key)) {
        watcher.close(); watches.delete(key)
      }
    }
  }
  const removeMissingDirectory = (key: string) => {
    if (!key) return // Missing repository root is not a recoverable child deletion.
    for (const expanded of expandedByTab.values()) {
      for (const item of expanded) if (item === key || item.startsWith(key + "/")) expanded.delete(item)
    }
    for (const [tab, parent] of selectedParents)
      if (parent === key || parent.startsWith(key + "/")) selectedParents.delete(tab)
    prune()
    changed(posix.dirname(key) === "." ? "" : posix.dirname(key))
  }
  return {
    root: { name: basename(root) || root, path: root },
    async directory(path: string, tabKey = 0): Promise<Directory> {
      const key = clean(path)
      try {
        const { target } = await checked(key)
        if (!(await lstat(target)).isDirectory()) throw Error("Not a directory")
        alive()
        expandedFor(tabKey).add(key)
        // Watch before enumeration: a change while reading is retained in the journal.
        retain(key, target)
        const entries = await readdir(target, { withFileTypes: true })
        alive()
        entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || collator.compare(a.name, b.name))
        const children = entries.map(entry => ({ name: entry.name,
          path: key ? `${key}/${entry.name}` : entry.name,
          kind: entry.isSymbolicLink() ? "symlink" as const : entry.isDirectory() ? "directory" as const :
            entry.isFile() ? "file" as const : "other" as const }))
        const listed = listedByTab.get(tabKey) ?? new Set<string>()
        for (const entry of children) listed.add(entry.path)
        listedByTab.set(tabKey, listed)
        return { path: key, children }
      } catch (cause) {
        if (!key || !wasListed(tabKey, key) || !isMissing(cause)) throw cause
        removeMissingDirectory(key)
        return { path: key, children: [], missing: true }
      }
    },
    release(path: string, tabKey = 0) {
      alive()
      const key = clean(path)
      const expanded = expandedByTab.get(tabKey)
      for (const item of expanded ?? []) if (item === key || !key || item.startsWith(key + "/")) expanded!.delete(item)
      prune()
      return { released: true }
    },
    async file(path: string, tabKey = 0): Promise<FileContent> {
      const key = clean(path)
      try {
        const { target } = await checked(key)
        const info = await lstat(target)
        if (!info.isFile()) throw Error("Not a regular file")
        const parent = posix.dirname(key) === "." ? "" : posix.dirname(key)
        retain(parent, resolve(root, parent))
        selectedParents.set(tabKey, parent)
        prune()
        if (info.size > MAX_FILE_BYTES) return { path: key, kind: "large", size: info.size }
        const controller = new AbortController()
        controllers.add(controller)
        try {
          const handle = await open(target, "r")
          try {
            const opened = await handle.stat()
            if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) throw Error("File changed while opening")
            // Bounded read even when a file grows after stat.
            const bytes = Buffer.alloc(MAX_FILE_BYTES + 1)
            let length = 0
            while (length < bytes.length) {
              alive()
              if (controller.signal.aborted) throw Error("File read cancelled")
              const read = await handle.read(bytes, length, bytes.length - length, length)
              if (!read.bytesRead) break
              length += read.bytesRead
            }
            alive()
            if (length > MAX_FILE_BYTES) return { path: key, kind: "large", size: length }
            const data = bytes.subarray(0, length)
            const decoded = decodePreview(data)
            if (!decoded) return { path: key, kind: "binary", size: length }
            return { path: key, kind: "text", ...decoded, size: length }
          } finally { await handle.close() }
        } finally { controllers.delete(controller) }
      } catch (cause) {
        if (!key || !wasListed(tabKey, key) || !isMissing(cause)) throw cause
        selectedParents.delete(tabKey)
        prune()
        changed(posix.dirname(key) === "." ? "" : posix.dirname(key))
        return { path: key, kind: "missing", size: 0 }
      }
    },
    releaseTab(tabKey: number) {
      alive()
      expandedByTab.delete(tabKey)
      listedByTab.delete(tabKey)
      selectedParents.delete(tabKey)
      prune()
      return { released: true }
    },
    changes(since: number): Changes {
      alive()
      if (watcherError) throw watcherError
      return { revision, reset: since < (journal[0]?.revision ?? 1) - 1,
        directories: [...new Set(journal.filter(item => item.revision > since).map(item => item.path))] }
    },
    close() {
      if (closed) return
      closed = true
      for (const controller of controllers) controller.abort()
      for (const watcher of watches.values()) watcher.close()
      controllers.clear(); watches.clear(); expandedByTab.clear(); listedByTab.clear(); selectedParents.clear(); journal.length = 0
    },
    // Owner diagnostics; useful in resource/lazy regression tests, not a renderer API.
    watchCount: () => watches.size,
  }
}
