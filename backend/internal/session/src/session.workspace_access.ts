import { realpath, stat } from "node:fs/promises"
import { isAbsolute, parse, resolve } from "node:path"

/** Validate an existing directory without inferring or limiting grants by its
 * position relative to the current workspace or any read-only ancestor.
 * Realpath is only an early UX check; native Account Sandbox validates again
 * at the moment of granting (including Windows reparse/security rules).
 */
export async function externalWorkspaceDirectory(path: unknown, currentWorkspace: string,
  normalizeError: (cause: unknown, context: {source: string; operation: string; data: unknown[]}) => unknown
): Promise<string | null> {
  if (typeof path !== "string" || !path.trim() || path !== path.trim()
    || path.includes("\0") || !isAbsolute(path) || !isAbsolute(currentWorkspace)) return null
  try {
    const [candidate] = await Promise.all([
      realpath(resolve(path)), realpath(resolve(currentWorkspace)),
    ])
    const canonical = resolve(candidate)
    if (canonical === parse(canonical).root || !(await stat(canonical)).isDirectory()) return null
    return canonical
  } catch (cause) {
    // A missing candidate is an invalid selection. Other OS failures are not
    // a user denial and must reach the Session owner with native diagnostics.
    if (typeof cause === "object" && cause !== null && "code" in cause
      && (cause.code === "ENOENT" || cause.code === "ENOTDIR")
      && "path" in cause && cause.path === resolve(path)) return null
    throw normalizeError(cause, { source: "desktop_session", operation: "workspace_access",
      data: [{ path, workspace: currentWorkspace }] })
  }
}
