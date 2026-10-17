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
  const sanitized = value.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim()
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
    const value = payload as ComputerUsePayload
    return `${short(value.action, 60)} · ${short(value.target, 54)} · HWND ${short(value.window, 24)}`
  }
  switch (name) {
    case "ComputerRegisterSession":
    case "ComputerCancelSession": return payload.success
      ? (payload as ComputerSessionPayload).active ? "Session active" : "Session inactive"
      : "Session operation failed"
    case "ComputerScreenshotWindow": {
      const value = payload as ComputerScreenshotPayload
      return `HWND ${short(value.window, 24)}${value.image ? ` · ${value.image.width}×${value.image.height} PNG` : ""}`
    }
    case "ComputerGetWindow": {
      const value = payload as ComputerGetWindowPayload
      return `${value.info ? short(value.info.title || value.info.className, 52) : "HWND " + short(value.window, 24)}`
        + (value.info ? ` · ${value.info.width}×${value.info.height}` : "")
    }
    case "ComputerScanWindows": return `${(payload as ComputerScanWindowsPayload).windows.length} windows`
    case "ComputerListElements": return `${(payload as ComputerListElementsPayload).elements.length} elements`
  }
  return ""
}

function details(name: Kind, payload: Payload): string[] {
  if (name.endsWith("Point") || (name.endsWith("Element") && name !== "ComputerListElements")) return []
  switch (name) {
    case "ComputerRegisterSession":
    case "ComputerCancelSession": return []
    case "ComputerListElements": {
      const value = payload as ComputerListElementsPayload
      return [
        ...value.elements.slice(0, 12).map(item =>
          `#${item.index} ${short(item.name || "Control", 54)} · ${item.controlType}${item.offscreen ? " · offscreen" : ""}`),
        ...(value.elements.length > 12 ? [`… and ${value.elements.length - 12} more elements`] : []),
        ...(value.truncated ? ["Scan truncated"] : []),
      ]
    }
    case "ComputerScreenshotWindow": return [
      "Screenshot is attached to the model tool result (not duplicated in the TUI)",
    ]
    case "ComputerGetWindow": {
      const value = payload as ComputerGetWindowPayload
      if (!value.info) return []
      const { info } = value
      return [
        `HWND ${short(value.window)} · PID ${info.processId} · ${short(info.className)}`,
        `Bounds ${info.x},${info.y} · ${info.width}×${info.height} · ${info.foreground ? "foreground" : "background"}`,
        `Window ${info.minimized ? "minimized" : info.maximized ? "maximized" : "normal"}`,
        ...(value.elements.length ? [
          `${value.elements.length} UIA elements${value.truncated ? " (truncated)" : ""}`,
          ...value.elements.slice(0, 12).map((item) =>
            `#${item.index} ${short(item.name || "Control", 54)} · ${item.controlType}${item.offscreen ? " · offscreen" : ""}${!item.enabled ? " · disabled" : ""}`),
          ...(value.elements.length > 12 ? [`… and ${value.elements.length - 12} more elements`] : []),
        ] : []),
      ]
    }
    case "ComputerScanWindows": {
      const value = payload as ComputerScanWindowsPayload
      return [
        ...value.windows.slice(0, 16).map((item) =>
          `${item.foreground ? "●" : "○"} ${short(item.title || "Untitled window", 55)} · HWND ${short(item.window, 22)} · PID ${item.processId}`),
        ...(value.windows.length > 16 ? [`… and ${value.windows.length - 16} more windows`] : []),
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
