/** @jsxImportSource @opentui/solid */

import { EmbeddedTerminalRenderable, RGBA, type MouseEvent, type ScrollBoxRenderable } from "@opentui/core"
import { extend, type JSX } from "@opentui/solid"
import { For, Show, createEffect, createSignal } from "solid-js"

import { parseAnsiOutput, parseTerminalOutput } from "../_shared/ansi.shared_leaf.js"
import { softenAnsiStyle } from "../_shared/palette.shared_leaf.js"
export { parseTerminalOutput } from "../_shared/ansi.shared_leaf.js"
import type { TerminalAction, TerminalRenderPayload } from "./types.js"

declare module "@opentui/solid" {
  interface OpenTUIComponents {
    hh_command_output: typeof EmbeddedTerminalRenderable
  }
}
// Native Ghostty renderer handles ANSI/OSC, carriage returns, cursor redraws
// and full color. No custom spinner parser and no terminal input channel.
extend({ hh_command_output: EmbeddedTerminalRenderable })

function CommandOutput(props: { ansiBase64: string }) {
  let emulator: EmbeddedTerminalRenderable | undefined
  let applied: Uint8Array = new Uint8Array(0)
  const apply = (next: Buffer) => {
    if (!emulator || next.equals(applied)) return
    if (next.length >= applied.length && next.subarray(0, applied.length).equals(applied)) {
      emulator.write(next.subarray(applied.length))
    } else {
      // Database windows can discard older bytes. Reset Ghostty state before
      // replaying the current window; never append a stale view to another.
      emulator.write("\x1bc")
      emulator.write(next)
    }
    applied = next
  }
  const attach = (instance: EmbeddedTerminalRenderable) => {
    emulator = instance
    apply(Buffer.from(props.ansiBase64, "base64"))
  }
  createEffect(() => { apply(Buffer.from(props.ansiBase64, "base64")) })
  return <box width="100%" height={10} flexShrink={0}>
    <hh_command_output width="100%" height="100%" ref={attach}
      selectable={true} maxScrollback={2000} />
  </box>
}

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

const actions: readonly TerminalAction[] = ["run", "write", "manager", "status", "list", "resize", "kill"]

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
    case "manager":
      return `Manager · ${Array.isArray(result?.commands) ? result.commands.length : 0} commands`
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
  const hasBody = action === "run" || action === "write" || action === "manager" || action === "status"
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
          <Show when={action === "manager"}>
            <For each={Array.isArray(result?.commands) ? result.commands : []}>{(entry) => (
              <text fg={theme.text} wrapMode="word">{JSON.stringify(entry)}</text>
            )}</For>
          </Show>
          <Show when={(action === "run" || action === "write") && payload.stream !== undefined}>
            <Show when={payload.stream?.ansiBase64}>
              <CommandOutput ansiBase64={payload.stream?.ansiBase64 ?? ""}/>
            </Show>
            <text fg={theme.dim}>{payload.stream?.completed ? "Command completed" : "Streaming command output"}</text>
          </Show>
          <Show when={field(result?.logPath).length > 0}>
            {detail(field(result?.logPath), "command log")}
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
