/** @jsxImportSource @opentui/solid */

import type { JSX } from "@opentui/solid"
import { For, Show, createSignal } from "solid-js"
import type {
  ComputerGetWindowPayload, ComputerListElementsPayload, ComputerScanWindowsPayload,
  ComputerScreenshotPayload, ComputerUsePayload, ComputerSessionPayload,
} from "./types.js"

const palette = {
  title: "#e8ecf4", text: "#9ca3b0", dim: "#6b7280", error: "#ff4757",
} as const

type ActionKind =
  | "ComputerMovePoint" | "ComputerLeftClickPoint" | "ComputerRightClickPoint"
  | "ComputerDoubleClickPoint" | "ComputerScrollPoint" | "ComputerTypeTextPoint"
  | "ComputerPressKeyPoint" | "ComputerDragPoint"
  | "ComputerMoveElement" | "ComputerLeftClickElement" | "ComputerRightClickElement"
  | "ComputerDoubleClickElement" | "ComputerScrollElement" | "ComputerTypeTextElement"
  | "ComputerPressKeyElement" | "ComputerDragElement"
type Kind = ActionKind | "ComputerScreenshotWindow"
  | "ComputerGetWindow" | "ComputerScanWindows" | "ComputerListElements"
  | "ComputerRegisterSession" | "ComputerCancelSession"
type Payload = ComputerUsePayload | ComputerScreenshotPayload | ComputerGetWindowPayload
  | ComputerScanWindowsPayload | ComputerListElementsPayload | ComputerSessionPayload

function short(value: string, max = 90): string {
  const sanitized = Array.from(value, character => {
    const code = character.charCodeAt(0)
    return code < 32 || code === 127 ? " " : character
  }).join("").replace(/\s+/g, " ").trim()
  return sanitized.length > max ? `${sanitized.slice(0, max - 1)}…` : sanitized
}

function label(name: Kind): string {
  if (name.endsWith("Point") || (name.endsWith("Element") && name !== "ComputerListElements"))
    return name.replace(/^Computer/, "").replace(/(Point|Element)$/, " · $1")
      .replace(/([a-z])([A-Z])/g, "$1 $2")
  switch (name) {
    case "ComputerRegisterSession": return "Register Computer Use"
    case "ComputerCancelSession": return "Cancel Computer Use"
    case "ComputerListElements": return "List Elements"
    case "ComputerScreenshotWindow": return "Screenshot Window"
    case "ComputerGetWindow": return "Get Window"
    case "ComputerScanWindows": return "Scan Windows"
  }
  return name
}

function summary(name: Kind, payload: Payload): string {
  if (name.endsWith("Point") || (name.endsWith("Element") && name !== "ComputerListElements")) {
    if (!("action" in payload)) return ""
    return `${short(payload.action, 60)} · ${short(payload.target, 54)} · HWND ${short(payload.window, 24)}`
  }
  switch (name) {
    case "ComputerRegisterSession":
    case "ComputerCancelSession": return payload.success && "active" in payload
      ? payload.active ? "Session active" : "Session inactive"
      : "Session operation failed"
    case "ComputerScreenshotWindow": {
      if (!("image" in payload)) return ""
      return `HWND ${short(payload.window, 24)}${payload.image ? ` · ${payload.image.width}×${payload.image.height} PNG` : ""}`
    }
    case "ComputerGetWindow": {
      if (!("info" in payload)) return ""
      return (payload.info ? short(payload.info.title || payload.info.className, 52) : "HWND " + short(payload.window, 24))
        + (payload.info ? ` · ${payload.info.width}×${payload.info.height}` : "")
    }
    case "ComputerScanWindows": return "windows" in payload ? `${payload.windows.length} windows` : ""
    case "ComputerListElements": return "elements" in payload && !("info" in payload)
      ? `${payload.elements.length} elements` : ""
  }
  return ""
}

function details(name: Kind, payload: Payload): string[] {
  if (name.endsWith("Point") || (name.endsWith("Element") && name !== "ComputerListElements")) return []
  switch (name) {
    case "ComputerRegisterSession":
    case "ComputerCancelSession": return []
    case "ComputerListElements": {
      if (!("elements" in payload) || "info" in payload) return []
      return [
        ...payload.elements.slice(0, 12).map(item =>
          `#${item.index} ${short(item.name || "Control", 54)} · ${item.controlType}${item.offscreen ? " · offscreen" : ""}`),
        ...(payload.elements.length > 12 ? [`… and ${payload.elements.length - 12} more elements`] : []),
        ...(payload.truncated ? ["Scan truncated"] : []),
      ]
    }
    case "ComputerScreenshotWindow": return [
      "Screenshot is attached to the model tool result (not duplicated in the TUI)",
    ]
    case "ComputerGetWindow": {
      if (!("info" in payload) || !payload.info) return []
      const { info } = payload
      return [
        `HWND ${short(payload.window)} · PID ${info.processId} · ${short(info.className)}`,
        `Bounds ${info.x},${info.y} · ${info.width}×${info.height} · ${info.foreground ? "foreground" : "background"}`,
        `Window ${info.minimized ? "minimized" : info.maximized ? "maximized" : "normal"}`,
        ...(payload.elements.length ? [
          `${payload.elements.length} UIA elements${payload.truncated ? " (truncated)" : ""}`,
          ...payload.elements.slice(0, 12).map((item) =>
            `#${item.index} ${short(item.name || "Control", 54)} · ${item.controlType}${item.offscreen ? " · offscreen" : ""}${!item.enabled ? " · disabled" : ""}`),
          ...(payload.elements.length > 12 ? [`… and ${payload.elements.length - 12} more elements`] : []),
        ] : []),
      ]
    }
    case "ComputerScanWindows": {
      if (!("windows" in payload)) return []
      return [
        ...payload.windows.slice(0, 16).map((item) =>
          `${item.foreground ? "●" : "○"} ${short(item.title || "Untitled window", 55)} · HWND ${short(item.window, 22)} · PID ${item.processId}`),
        ...(payload.windows.length > 16 ? [`… and ${payload.windows.length - 16} more windows`] : []),
      ]
    }
  }
  return []
}

/** Data-only renderer. Never send native screenshot PNG/data URLs into the TUI. */
export function computerUseTool(name: Kind, payload: Payload): JSX.Element {
  const [expanded, setExpanded] = createSignal(false)
  const items = details(name, payload)
  const expandable = payload.success && items.length > 0
  return (
    <box width="100%" flexShrink={0} flexDirection="column" paddingLeft={3} marginTop={1}>
      <box flexDirection="row" gap={1} onMouseUp={() => { if (expandable) setExpanded((value) => !value) }}>
        <text fg={payload.success ? palette.title : palette.error}>
          {payload.success ? expandable ? expanded() ? "▾" : "▸" : "•" : "×"}
        </text>
        <text fg={payload.success ? palette.text : palette.error}>{label(name)}</text>
        <text fg={palette.text} wrapMode="none">{summary(name, payload)}</text>
      </box>
      <Show when={!payload.success}>
        <text paddingLeft={2} fg={palette.error} wrapMode="word">⎿  {short(payload.failureMessage || payload.error?.message || "Computer Use failed", 180)}</text>
      </Show>
      <Show when={expandable && expanded()}>
        <box flexDirection="column" paddingLeft={2}>
          <For each={items}>{(item) => <text fg={palette.dim} wrapMode="word">{item}</text>}</For>
        </box>
      </Show>
    </box>
  )
}
