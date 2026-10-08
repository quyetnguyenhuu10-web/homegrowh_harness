/** @jsxImportSource @opentui/solid */

import type { JSX } from "@opentui/solid"
import { Show, createMemo } from "solid-js"

export type GlobResult = {
  title: string
  metadata: {
    count: number
    truncated: boolean
  }
  output: string
}

const theme = {
  toolTitle: "#e8ecf4",
  toolOutput: "#9ca3b0",
  dim: "#6b7280",
  error: "#ff4757",
} as const

export function glob(
  pattern: string,
  path: string,
  success: boolean,
  result: GlobResult | null,
  failureMessage = "",
): JSX.Element {
  const count = createMemo(() => result?.metadata.count ?? 0)

  return (
    <box width="100%" flexShrink={0} flexDirection="column" paddingLeft={3} marginTop={1}>
      <box flexDirection="row" gap={1}>
        <text fg={success ? theme.toolTitle : theme.error}>
          {success ? "•" : "×"}
        </text>
        <text fg={success ? theme.toolOutput : theme.error}>Glob</text>
        <box flexDirection="row" gap={0}>
          <text fg={theme.toolOutput}>“</text>
          <text fg={theme.toolOutput} wrapMode="word">{pattern}</text>
          <text fg={theme.toolOutput}>”</text>
        </box>
        <Show when={path}>
          <text fg={theme.toolOutput} wrapMode="word">in {path}</text>
        </Show>
        <Show when={success && result}>
          <text fg={theme.dim}> ({count()} {count() === 1 ? "match" : "matches"})</text>
        </Show>
      </box>

      <Show when={!success}>
        <text paddingLeft={2} fg={theme.error} wrapMode="word">
          ⎿  {failureMessage || "glob failed"}
        </text>
      </Show>
    </box>
  )
}
