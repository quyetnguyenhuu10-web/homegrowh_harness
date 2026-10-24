import { realpath, stat } from "node:fs/promises"
import { isAbsolute, parse, relative, resolve } from "node:path"

/** Reject file paths, drive roots, current workspace and its ancestors/children.
 * Realpath is only an early UX check; native Account Sandbox validates again
 * at the moment of granting (including Windows reparse/security rules).
 */
export async function externalWorkspaceDirectory(path: unknown, currentWorkspace: string): Promise<string | null> {
  if (typeof path !== "string" || !path.trim() || path !== path.trim()
    || path.includes("\0") || !isAbsolute(path) || !isAbsolute(currentWorkspace)) return null
  try {
    const [candidate, workspace] = await Promise.all([
      realpath(resolve(path)), realpath(resolve(currentWorkspace)),
    ])
    const canonical = resolve(candidate)
    if (canonical === parse(canonical).root || !(await stat(canonical)).isDirectory()) return null
    const rel = (from: string, to: string) => relative(from, to)
    const nested = (from: string, to: string) => {
      const distance = rel(from, to)
      return distance === "" || distance !== ".." && !distance.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)
        && !isAbsolute(distance)
    }
    if (nested(canonical, workspace) || nested(workspace, canonical)) return null
    return canonical
  } catch { return null }
}
