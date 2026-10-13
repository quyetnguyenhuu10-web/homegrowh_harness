import { createElement } from "react"
import { lucideIconNodes } from "./lucide_icon_nodes.js"

/** Actual Lucide SVG nodes, vendored for a standalone Electron renderer. */
export type IconName = keyof typeof lucideIconNodes
export function Icon({
  name, size = 18, className = "",
}: { name: IconName; size?: number; className?: string }) {
  return <svg className={className} width={size} height={size} viewBox="0 0 24 24"
    fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"
    strokeLinejoin="round" aria-hidden="true">
    {lucideIconNodes[name].map(([tag, attrs], index) =>
      createElement(tag, { ...attrs, key: index }))}
  </svg>
}
