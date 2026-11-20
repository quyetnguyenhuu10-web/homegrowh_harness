import { readFile, writeFile, rename, rm, realpath, stat } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { isAbsolute, parse as parsePath, resolve } from "node:path"

export type RepoProfile = { id: string; name: string; path: string }
type State = { version: 1; activeId: string | null; repositories: RepoProfile[] }
type RuntimeStatus = { connected: boolean; nativeMcpRunning?: boolean; installed?: boolean; chatgptWebRunning?: boolean }
type Ports = {
  stateFile: string; initial(): Promise<{ path: string }>
  status(): RuntimeStatus; start(profile: RepoProfile): Promise<void>; stop(): void
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const text = (v: unknown, label: string): string => {
  if (typeof v !== "string" || !v.trim() || v.length > 4096 || /[\0\r\n]/.test(v)) throw new TypeError("Invalid " + label)
  return v.trim()
}
async function directory(value: unknown) {
  const path = text(value, "repository path")
  if (!isAbsolute(path)) throw new TypeError("Repository path must be absolute")
  const canonical = await realpath(path)
  if (!(await stat(canonical)).isDirectory() || canonical === parsePath(canonical).root) throw new TypeError("Repository must be an existing non-root directory")
  return canonical
}
async function atomic(file: string, value: unknown) {
  const temporary = file + "." + randomUUID() + ".tmp"
  try { await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 }); await rename(temporary, file) }
  finally { await rm(temporary, { force: true }) }
}
/** Owns persisted profiles and serialized user commands. No automatic startup,
 * reconnect, permission broadening or retry. Runtime operations are explicit ports. */
export function createRepositoryManager(ports: Ports) {
  let state: State | undefined
  let queue: Promise<unknown> = Promise.resolve()
  const clone = <T>(value: T): T => structuredClone(value)
  async function load(): Promise<State> {
    if (state) return state
    let raw: unknown
    try { raw = JSON.parse(await readFile(ports.stateFile, "utf8")) }
    catch (cause) {
      if (!object(cause) || cause.code !== "ENOENT") throw cause
      const initial = await ports.initial()
      const id = randomUUID()
      state = { version: 1, activeId: id, repositories: [{ id, name: "Repository hiện tại", path: await directory(initial.path) }] }
      return state
    }
    if (!object(raw) || raw.version !== 1 || !Array.isArray(raw.repositories) || raw.repositories.length > 100 ||
      !(raw.activeId === null || typeof raw.activeId === "string")) throw new TypeError("Invalid saved repository state")
    const repositories: RepoProfile[] = []
    for (const entry of raw.repositories) {
      if (!object(entry)) throw new TypeError("Invalid saved repository")
      const path = text(entry.path, "saved repository path")
      if (!isAbsolute(path) || resolve(path) === parsePath(resolve(path)).root) throw new TypeError("Invalid saved repository path")
      const id = text(entry.id, "repository id")
      if (repositories.some(other => other.id === id || other.path.toLowerCase() === path.toLowerCase())) throw new TypeError("Duplicate saved repository")
      repositories.push({ id, path, name: text(entry.name, "repository name") })
    }
    if (raw.activeId !== null && !repositories.some(repo => repo.id === raw.activeId)) throw new TypeError("Active repository is missing")
    state = { version: 1, activeId: raw.activeId as string | null, repositories }
    return state
  }
  async function execute(action: string, input: Record<string, unknown>) {
    const allowed = action === "add" ? ["name", "path"] : ["select", "remove"].includes(action) ? ["id"] : []
    if (Object.keys(input).some(key => !allowed.includes(key))) throw new TypeError("Unsupported command input field")
    const current = await load()
    const runtime = ports.status() // A status failure is not interpreted as stopped.
    const running = runtime.nativeMcpRunning === true || runtime.connected
    if (action === "status") return { ...clone(current), runtime }
    if (action === "disable") { ports.stop(); return { ...clone(current), runtime: ports.status() } }
    const next = clone(current)
    const find = () => {
      const repo = next.repositories.find(candidate => candidate.id === input.id)
      if (!repo) throw new TypeError("Repository not found")
      return repo
    }
    if (action === "enable") {
      const selected = next.repositories.find(repo => repo.id === next.activeId)
      if (!selected) throw new TypeError("Add and select a repository first")
      // Never adopt an already running standalone runtime with unknown policy.
      if (running) throw new Error("Native MCP đang chạy. Tắt kết nối trước khi bật với cấu hình extension.")
      await directory(selected.path)
      await ports.start(clone(selected))
      return { ...clone(current), runtime: ports.status() }
    }
    if (action === "add") {
      if (next.repositories.length >= 100) throw new RangeError("Maximum 100 repositories")
      const path = await directory(input.path)
      if (next.repositories.some(repo => repo.path.toLowerCase() === path.toLowerCase())) throw new TypeError("Repository already exists")
      const repo = { id: randomUUID(), name: text(input.name, "repository name"), path }
      next.repositories.push(repo)
      if (!next.activeId) next.activeId = repo.id
    } else if (action === "select") {
      if (running) throw new Error("Tắt Native MCP trước khi chuyển repository.")
      await directory(find().path)
      next.activeId = find().id
    } else if (action === "remove") {
      const repo = find()
      if (repo.id === next.activeId && running) throw new Error("Tắt Native MCP trước khi xóa repo đang dùng.")
      next.repositories = next.repositories.filter(item => item.id !== repo.id)
      if (next.activeId === repo.id) next.activeId = next.repositories[0]?.id ?? null
    } else throw new TypeError("Unknown manager operation")
    await atomic(ports.stateFile, next)
    state = next
    return { ...clone(next), runtime: ports.status() }
  }
  return {
    command(action: string, input: Record<string, unknown> = {}) {
      const result = queue.then(() => execute(action, input))
      queue = result.then(() => undefined, () => undefined) // Failure is returned to its caller; next explicit command remains usable.
      return result
    },
  }
}
