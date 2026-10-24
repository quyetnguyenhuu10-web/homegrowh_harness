import type { ReactNode } from "react"

type ReviewIconName = "down" | "right" | "left" | "search" | "folder" |
  "branch" | "more" | "file-search" | "check" | "info"

export function ReviewIcon({ name, size = 15 }: { name: ReviewIconName; size?: number }) {
  const paths: Record<ReviewIconName, ReactNode> = {
    down: <path d="m6 9 6 6 6-6"/>,
    right: <path d="m9 18 6-6-6-6"/>,
    left: <path d="m15 18-6-6 6-6"/>,
    search: <><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></>,
    folder: <path d="M3 7V5a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Zm0 2h18"/>,
    branch: <><circle cx="6" cy="4" r="2"/><path d="M6 6v11a3 3 0 0 0 3 3h6"/><circle cx="17" cy="20" r="2"/><circle cx="17" cy="5" r="2"/><path d="M17 7v5a3 3 0 0 1-3 3H6"/></>,
    more: <><circle cx="5" cy="12" r="1" fill="currentColor" stroke="none"/>
      <circle cx="12" cy="12" r="1" fill="currentColor" stroke="none"/>
      <circle cx="19" cy="12" r="1" fill="currentColor" stroke="none"/></>,
    "file-search": <><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h6M14 2l6 6h-6V2Z"/>
      <circle cx="16" cy="16" r="4"/><path d="m19 19 3 3"/></>,
    check: <path d="m5 12 4 4L19 6"/>,
    info: <><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7h.01"/></>,
  }
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"
    aria-hidden="true" focusable="false">{paths[name]}</svg>
}
