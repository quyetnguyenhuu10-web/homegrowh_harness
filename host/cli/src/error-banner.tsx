/** @jsxImportSource @opentui/solid */

import type { CliRenderer } from "@opentui/core"

import { theme } from "./theme.js"

export type ErrorNotice = {
  id: number
  summary: string
  clipboard: string
}

function errorSummary(error: unknown) {
  if (error instanceof Error) return error.message || error.name
  if (typeof error === "string") return error
  if (typeof error === "object" && error !== null) {
    const value = error as Record<string, unknown>
    if (typeof value.message === "string" && value.message.length > 0) return value.message
    if (typeof value.type === "string" && value.type.length > 0) return value.type
  }
  return String(error)
}

function serializeError(error: unknown) {
  if (typeof error === "string") return error
  const seen = new WeakSet<object>()
  try {
    const serialized = JSON.stringify(error, (_key, value: unknown) => {
      if (typeof value === "bigint") return value.toString()
      if (value instanceof Error) {
        if (seen.has(value)) return "[Circular]"
        seen.add(value)
        const record: Record<string, unknown> = {}
        for (const key of new Set([...Object.getOwnPropertyNames(value), ...Object.keys(value)])) {
          record[key] = (value as unknown as Record<string, unknown>)[key]
        }
        return record
      }
      if (typeof value === "object" && value !== null) {
        if (seen.has(value)) return "[Circular]"
        seen.add(value)
      }
      return value
    }, 2)
    if (serialized !== undefined) return serialized
  } catch {
  }
  return String(error)
}

export function errorNotice(error: unknown, id: number): ErrorNotice {
  return {
    id,
    summary: errorSummary(error).replace(/\s+/g, " ").trim(),
    clipboard: serializeError(error),
  }
}

export async function copyError(renderer: CliRenderer, value: ErrorNotice) {
  if (renderer.copyToClipboardOSC52(value.clipboard)) return true
  if (process.platform !== "win32") return false

  try {
    const child = Bun.spawn(["clip.exe"], {
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
    })
    child.stdin.write(value.clipboard)
    child.stdin.end()
    return await child.exited === 0
  } catch {
    return false
  }
}

export function ErrorBanner(props: {
  error: ErrorNotice
  width: number
  copied: boolean
  onCopy: () => void
}) {
  return (
    <box
      position="absolute"
      top={1}
      width={props.width}
      alignSelf="center"
      zIndex={100}
      flexDirection="row"
      alignItems="center"
      backgroundColor={theme.panel}
      border={["left"]}
      borderColor={theme.error}
      paddingLeft={2}
      paddingRight={1}
      paddingTop={1}
      paddingBottom={1}
      gap={2}
    >
      <box flexGrow={1} minWidth={0} flexDirection="row" gap={1}>
        <text fg={theme.error}>Error</text>
        <text fg={theme.text} wrapMode="none">{props.error.summary.slice(0, Math.max(1, props.width - 18))}</text>
      </box>
      <box
        flexShrink={0}
        backgroundColor={theme.panelFocus}
        paddingLeft={1}
        paddingRight={1}
        onMouseUp={props.onCopy}
      >
        <text fg={props.copied ? theme.success : theme.accent}>{props.copied ? "Copied" : "Copy"}</text>
      </box>
    </box>
  )
}
