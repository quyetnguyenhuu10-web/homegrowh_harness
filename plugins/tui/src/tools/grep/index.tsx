/** @jsxImportSource @opentui/solid */

import type { JSX } from "@opentui/solid"
import { Show, createMemo } from "solid-js"

export type GrepResult = {
  title: string
  metadata: {
    matches: number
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

export function grep(
  pattern: string,
  path: string,
  include: string[],
  success: boolean,
  result: GrepResult | null,
  failureMessage = "",
): JSX.Element {
  const matches = createMemo(() => result?.metadata.matches ?? 0)

  return (
    <box width="100%" flexShrink={0} flexDirection="column" paddingLeft={3} marginTop={1}>
      <box flexDirection="row" gap={1}>
        <text fg={success ? theme.toolTitle : theme.error}>{success ? "•" : "×"}</text>
        <text fg={success ? theme.toolOutput : theme.error}>Grep</text>
        <box flexDirection="row" gap={0}>
          <text fg={theme.toolOutput}>“</text>
          <text fg={theme.toolOutput} wrapMode="word">{pattern}</text>
          <text fg={theme.toolOutput}>”</text>
        </box>
        <Show when={path}>
          <text fg={theme.toolOutput} wrapMode="word">in {path}</text>
        </Show>
        <Show when={success && result}>
          <text fg={theme.dim}> ({matches()} {matches() === 1 ? "match" : "matches"})</text>
        </Show>
      </box>

      <Show when={include.length > 0}>
        <box width="100%" paddingLeft={2}>
          <text fg={theme.toolOutput} wrapMode="word">
            include {include.join(", ")}
          </text>
        </box>
      </Show>

      <Show when={!success}>
        <text paddingLeft={2} fg={theme.error} wrapMode="word">
          ⎿  {failureMessage || "grep failed"}
        </text>
      </Show>
    </box>
  )
}
