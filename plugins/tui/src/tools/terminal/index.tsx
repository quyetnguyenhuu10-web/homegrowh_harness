/** @jsxImportSource @opentui/solid */

import { RGBA, type MouseEvent, type ScrollBoxRenderable } from "@opentui/core"
import type { JSX } from "@opentui/solid"
import { For, Show, createSignal } from "solid-js"

import { parseAnsiOutput } from "../shell/ansi.js"
import { softenAnsiStyle } from "../shell/palette.js"
import { parseTerminalOutput } from "./ansi-screen.js"
import type { TerminalAction, TerminalRenderPayload } from "./types.js"

const theme = {
  title: "#e8ecf4",
  text: "#9ca3b0",
  dim: "#6b7280",
  warning: "#d6ad60",
  error: "#ff4757",
  border: "#2a3038",
  surface: "#0b0d10",
} as const

const divider = {
  topLeft: "─", topRight: "─", bottomLeft: "─", bottomRight: "─",
  horizontal: "─", vertical: " ", topT: "─", bottomT: "─",
  leftT: "─", rightT: "─", cross: "─",
} as const

const actions: readonly TerminalAction[] = ["run", "write", "read", "status", "list", "resize", "kill"]

function field(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function integer(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function identifier(value: unknown): string {
  const id = field(value)
  return id.length > 22 ? `${id.slice(0, 18)}…` : id
}

function displayInput(text: string): string {
  return text.replace(/\r/g, "\\r").replace(/\0/g, "\\0").split(String.fromCharCode(27)).join("\\x1b")
}

function preview(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim()
  return oneLine.length > 55 ? `${oneLine.slice(0, 55)}…` : oneLine
}

function detail(value: string, label: string): JSX.Element {
  return <text fg={theme.text} wrapMode="word">{label}: {value}</text>
}

/** Scrollable, ANSI-aware snapshot; does not consume output or talk to IPC. */
function contentPane(value: string, interpretAnsi: boolean): JSX.Element {
  const [scrollVersion, setScrollVersion] = createSignal(0)
  let scroller: ScrollBoxRenderable | undefined
  const content = interpretAnsi ? value : displayInput(value)
  const neutral = RGBA.fromHex(theme.text)
  const surface = RGBA.fromHex(theme.surface)
  const lines = (interpretAnsi
    ? parseTerminalOutput(content, theme.text)
    : parseAnsiOutput(content, theme.text)).map((line) => ({
    ...line,
    chunks: line.chunks.map((chunk) => ({
      ...chunk,
      ...softenAnsiStyle(chunk.fg, chunk.bg, neutral, surface),
    })),
  }))
  const width = Math.max(1, ...lines.map((line) => line.width))
  const height = Math.min(12, Math.max(1, lines.length))
  const wheel = (event: MouseEvent) => {
    if (!scroller || !event.scroll) return
    const direction = event.scroll.direction
    if (event.modifiers.shift || direction === "left" || direction === "right") {
      const step = direction === "up" || direction === "left" ? -4 : 4
      scroller.scrollLeft = Math.max(0, Math.min(scroller.scrollWidth - scroller.viewport.width, scroller.scrollLeft + step))
    } else {
      const step = direction === "up" ? -1 : 1
      scroller.scrollTop = Math.max(0, Math.min(scroller.scrollHeight - scroller.viewport.height, scroller.scrollTop + step))
    }
    setScrollVersion((current) => current + 1)
    event.preventDefault()
    event.stopPropagation()
  }

  return (
    <box width="100%" flexDirection="column">
      <box width="100%" height={1} border={["top"]} borderColor={theme.border} customBorderChars={divider} />
      <Show when={lines.length === 0}><text fg={theme.dim}>(empty)</text></Show>
      <Show when={lines.length > 0}>
        <scrollbox
          ref={(instance: ScrollBoxRenderable) => { scroller = instance }}
          width="100%"
          height={height}
          scrollX={true}
          scrollY={true}
          focusable={true}
          onMouseScroll={wheel}
          horizontalScrollbarOptions={{ visible: false }}
          verticalScrollbarOptions={{ visible: false }}
          contentOptions={{ width, minWidth: width, flexShrink: 0, flexDirection: "column" }}
        >
          <For each={lines}>{(line) => (
            <text width={width} fg={theme.text} wrapMode="none">
              <For each={line.chunks}>{(chunk) => (
                <span style={{ fg: chunk.fg, bg: chunk.bg, bold: chunk.bold, dim: chunk.dim,
                  italic: chunk.italic, underline: chunk.underline, inverse: chunk.inverse,
                  strikethrough: chunk.strikethrough }}>{chunk.text}</span>
              )}</For>
            </text>
          )}</For>
        </scrollbox>
      </Show>
      <Show when={scrollVersion() > 0 && lines.length > height}>
        <text fg={theme.dim}>scroll output</text>
      </Show>
      <box width="100%" height={1} border={["bottom"]} borderColor={theme.border} customBorderChars={divider} />
    </box>
  )
}

function actionDescription(payload: TerminalRenderPayload): string {
  const args = payload.arguments
  const result = payload.result
  switch (payload.action) {
    case "run":
      return `Run · ${preview(field(args.command))} · ${identifier(result?.terminalId) || "new session"}`
    case "write":
      return `Write${args.stopBefore !== false ? " (Ctrl+C)" : ""} · ${preview(field(args.command)) || "command"}`
    case "read": {
      const before = integer(args.cursor) ?? 0
      const after = integer(result?.cursor)
      return `Read · cursor ${before}${after === null ? "" : ` → ${after}`}`
    }
    case "status":
      return `Status · ${result?.running === true ? "running" : result?.running === false ? "exited" : "unknown"}`
    case "list":
      return `List · ${Array.isArray(result?.terminals) ? result.terminals.length : "?"} terminals`
    case "resize":
      return `Resize · ${integer(args.columns) ?? "?"} × ${integer(args.rows) ?? "?"}`
    case "kill":
      return "Kill · terminal process"
    default:
      return `Unknown action · ${payload.action || "(missing)"}`
  }
}

/** One visual language, six distinct action bodies; all values come from persisted tool events. */
export function terminal(payload: TerminalRenderPayload): JSX.Element {
  const [expanded, setExpanded] = createSignal(true)
  const args = payload.arguments
  const result = payload.result
  const action = payload.action
  const valid = actions.some((item) => item === action)
  const terminalId = field(args.terminalId) || field(result?.terminalId)
  const output = field(result?.ansiOutput) || field(result?.output)
  const hasBody = action === "run" || action === "write" || action === "read" || action === "status"
    || action === "list" || action === "resize" || action === "kill"
  const listed = Array.isArray(result?.terminals)
    ? result.terminals.filter((entry): entry is Record<string, unknown> =>
        entry !== null && typeof entry === "object" && !Array.isArray(entry))
    : []
  const toggle = () => { if (hasBody && payload.success) setExpanded((before) => !before) }

  return (
    <box width="100%" flexShrink={0} flexDirection="column" paddingLeft={3} marginTop={1}>
      <box flexDirection="row" gap={1} onMouseUp={toggle}>
        <text fg={payload.success ? theme.title : theme.error}>
          {payload.success ? (hasBody ? (expanded() ? "▾" : "▸") : "•") : "×"}
        </text>
        <text fg={payload.success ? theme.text : theme.error}>Terminal</text>
        <text fg={payload.success ? theme.text : theme.error} wrapMode="none">{actionDescription(payload)}</text>
      </box>
      <Show when={!payload.success}>
        <text paddingLeft={2} fg={theme.error}>⎿  {payload.failureMessage || "Terminal operation failed"}</text>
      </Show>
      <Show when={payload.success && !valid}>
        <text paddingLeft={2} fg={theme.error}>Unsupported Terminal action</text>
      </Show>
      <Show when={payload.success && hasBody && expanded()}>
        <box width="100%" paddingLeft={2} flexDirection="column">
          <Show when={terminalId.length > 0}>{detail(terminalId, "terminalId")}</Show>
          <Show when={action === "run"}>
            {detail(field(result?.status) || "starting", "state")}
            {detail(field(args.shell) || "auto", "requested shell")}
            <Show when={integer(result?.pid) !== null}>{detail(String(result?.pid), "PID")}</Show>
            <Show when={field(args.workdir).length > 0}>{detail(field(args.workdir), "workdir")}</Show>
            <Show when={integer(args.columns) !== null || integer(args.rows) !== null}>
              {detail(`${integer(args.columns) ?? 120} × ${integer(args.rows) ?? 30}`, "dimensions")}
            </Show>
            <Show when={Array.isArray(args.argv)}>
              {detail(Array.isArray(args.argv) ? args.argv.filter((item): item is string => typeof item === "string").join(" ") || "(empty)" : "", "argv")}
            </Show>
            <Show when={field(args.command).length > 0}>{detail(field(args.command), "initial command")}</Show>
          </Show>
          <Show when={action === "write"}>
            <Show when={args.stopBefore !== false}>{detail("send Ctrl+C before command", "stopBefore")}</Show>
            <Show when={integer(result?.bytes) !== null}>{detail(String(result?.bytes), "bytes sent")}</Show>
            <Show when={field(args.command).length > 0}>
              <text fg={theme.dim}>command</text>
              {contentPane(field(args.command), false)}
            </Show>
          </Show>
          <Show when={action === "read"}>
            {detail(`${integer(args.cursor) ?? 0} · limit ${integer(args.limit) ?? 32768} bytes`, "request")}
            {detail(`${integer(result?.cursor) ?? "?"} · base ${integer(result?.baseCursor) ?? "?"}`, "cursor")}
            <Show when={result?.truncated === true}>
              <text fg={theme.warning}>⚠ Output truncated before requested cursor</text>
            </Show>
            <Show when={output.length === 0}><text fg={theme.dim}>(no new output)</text></Show>
            <Show when={output.length > 0}>
              {contentPane(output, true)}
            </Show>
          </Show>
          <Show when={action === "status"}>
            {detail(result?.running === true ? "running" : result?.running === false ? "exited" : "unknown", "process")}
            <Show when={integer(result?.pid) !== null}>{detail(String(result?.pid), "PID")}</Show>
            <Show when={integer(result?.exitCode) !== null}>{detail(String(result?.exitCode), "exit code")}</Show>
          </Show>
          <Show when={action === "list"}>
            <Show when={listed.length === 0}><text fg={theme.dim}>(no terminals in this conversation)</text></Show>
            <For each={listed}>{(entry) => (
              <text fg={theme.text} wrapMode="word">
                {field(entry.terminalId)} · {field(entry.status) || "unknown"} · PID {integer(entry.pid) ?? "?"}
              </text>
            )}</For>
          </Show>
          <Show when={action === "resize"}>
            {detail(`${integer(result?.columns) ?? integer(args.columns) ?? "?"} × ${integer(result?.rows) ?? integer(args.rows) ?? "?"}`, "dimensions")}
          </Show>
          <Show when={action === "kill"}>
            {detail(result?.killed === true ? "terminated" : "no confirmation", "process")}
          </Show>
        </box>
      </Show>
    </box>
  )
}
