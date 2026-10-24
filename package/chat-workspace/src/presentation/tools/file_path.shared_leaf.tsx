import { createContext, useContext } from "react"

/** Optional UI-only workspace context; tool render APIs remain unchanged. */
export const ToolWorkspaceContext = createContext<string | undefined>(undefined)

export function resolveToolFilePath(path: string, workspacePath?: string): string {
  const normalized = path.replace(/\\/g, "/")
  if (/^(?:[a-zA-Z]:\/|\/|\/\/)/.test(normalized) || !workspacePath) return normalized
  return workspacePath.replace(/\\/g, "/").replace(/\/+$/, "") + "/" + normalized.replace(/^\.\//, "")
}

export function fileName(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "")
  return normalized.split("/").at(-1) || normalized || "file"
}

export function useToolFilePath(path: string) {
  const workspacePath = useContext(ToolWorkspaceContext)
  return { fullPath: resolveToolFilePath(path, workspacePath), filename: fileName(path) }
}
