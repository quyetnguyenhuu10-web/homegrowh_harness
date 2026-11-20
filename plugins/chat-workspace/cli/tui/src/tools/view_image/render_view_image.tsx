/** @jsxImportSource @opentui/solid */

import type { JSX } from "@opentui/solid"
import { Show, createSignal } from "solid-js"

import type { ViewImageRenderPayload } from "./types.js"
export type { ViewImageRenderPayload } from "./types.js";

const colors = {
  title: "#e8ecf4", text: "#9ca3b0", dim: "#6b7280", error: "#ff4757",
} as const

function short(value: string, limit = 76): string {
  const clean = Array.from(value, char => {
    const point = char.codePointAt(0) ?? 0
    return point < 32 || point === 127 ? " " : char
  }).join("").trim()
  return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean
}

function size(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0) return "unknown size"
  return value < 1024 ? `${value} B` : value < 1024 * 1024
    ? `${(value / 1024).toFixed(1)} KiB` : `${(value / (1024 * 1024)).toFixed(2)} MiB`
}

/** Data-only Image tool row; binary image stays in the Session tool result. */
export function viewImage(payload: ViewImageRenderPayload): JSX.Element {
  const [expanded, setExpanded] = createSignal(false)
  const image = payload.image
  const canExpand = payload.success && image !== null
  return (
    <box width="100%" flexShrink={0} flexDirection="column" paddingLeft={3} marginTop={1}>
      <box flexDirection="row" gap={1} onMouseUp={() => { if (canExpand) setExpanded(value => !value) }}>
        <text fg={payload.success ? colors.title : colors.error}>
          {payload.success ? (expanded() ? "▾" : "▸") : "×"}
        </text>
        <text fg={payload.success ? colors.text : colors.error}>View Image</text>
        <text fg={colors.text} wrapMode="none">{short(payload.source) || "(unknown source)"}</text>
      </box>
      <Show when={!payload.success}>
        <text paddingLeft={2} fg={colors.error} wrapMode="word">⎿  {payload.failureMessage || "Image could not be read"}</text>
      </Show>
      <Show when={canExpand && expanded()}>
        <box paddingLeft={2} flexDirection="column">
          <text fg={colors.text}>{payload.sourceKind === "url" ? "Remote image" : "Local image"} · {image?.mime_type ?? "image"} · {size(image?.size_bytes ?? -1)}</text>
          <Show when={image?.asset_id}>
            <text fg={colors.dim} wrapMode="none">Asset {short(image?.asset_id ?? "", 70)}</text>
          </Show>
          <text fg={colors.dim}>Image attached to the model tool result</text>
        </box>
      </Show>
    </box>
  )
}
