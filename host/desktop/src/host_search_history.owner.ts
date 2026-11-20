import { randomUUID } from "node:crypto"
import { readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

/** Host-owned search history. Never reads or writes extension-owned profiles. */
export function createHostSearchHistory(profile: string) {
  const file = join(profile, "host-search-history.json")
  const limit = 10
  const maxLength = 256
  let writes = Promise.resolve()

  const read = async (): Promise<string[]> => {
    let source: string
    try { source = await readFile(file, "utf8") }
    catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return []
      throw cause
    }
    const state: unknown = JSON.parse(source)
    if (!state || typeof state !== "object" || Array.isArray(state) ||
      !("version" in state) || state.version !== 1 ||
      !("recent" in state) || !Array.isArray(state.recent) ||
      state.recent.length > limit || !state.recent.every(item =>
        typeof item === "string" && item.trim() === item &&
        !!item && item.length <= maxLength) ||
      new Set(state.recent.map((item: string) => item.toLocaleLowerCase())).size !== state.recent.length)
      throw Error("Invalid Host search history")
    return state.recent as string[]
  }

  return {
    async list(): Promise<string[]> {
      await writes
      return read()
    },
    remember(query: string): Promise<string[]> {
      const value = query.trim()
      if (!value || value.length > maxLength)
        return Promise.reject(Error("Invalid Host search query"))
      const task = writes.then(async () => {
        const recent = [value, ...(await read()).filter(item =>
          item.toLocaleLowerCase() !== value.toLocaleLowerCase())].slice(0, limit)
        const temporary = file + "." + randomUUID() + ".tmp"
        try {
          await writeFile(temporary, JSON.stringify({ version: 1, recent }), {
            encoding: "utf8", flag: "wx",
          })
          await rename(temporary, file)
        } finally {
          await rm(temporary, { force: true })
        }
        return recent
      })
      writes = task.then(() => undefined, () => undefined)
      return task
    },
  }
}
