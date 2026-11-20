import { createContext, useContext, type ComponentType } from "react"
import type { ResolveFileIcon } from "../presentation_contract.contract.js"

/**
 * @shared-leaf-reason: Chat container owns the injected icon-resolver context
 * while Read and Edit renderers consume the same instance for file icons.
 * @shared-leaf-alternatives: Per-tool contexts would lose Host injection;
 * moving icon rendering into either tool would couple unrelated tool views.
 */
/** Chat Workspace injects the same VS Code resolver as its folder explorer.
 * The UI SDK only consumes this callback; it owns no extension/icon mapping. */
export const ToolFileIconContext = createContext<ResolveFileIcon | undefined>(undefined)

export function ToolFileIcon({ name, directory, FallbackIcon }: {
  name: string; directory: boolean
  /** Read/Edit compose the canonical fallback Icon. The shared resolver
   * doesn't depend on another Shared Leaf implementation. */
  FallbackIcon: ComponentType<{ name: "folder-open" | "file"; size: number }>
}) {
  const resolveFileIcon = useContext(ToolFileIconContext)
  const url = resolveFileIcon?.(name, directory, false)

  return <span className="tool-file-icon" aria-hidden="true">
    {url ? <img src={url} className="tool-file-icon__original" alt="" draggable={false}/>
      : <FallbackIcon name={directory ? "folder-open" : "file"} size={15}/>}
  </span>
}
