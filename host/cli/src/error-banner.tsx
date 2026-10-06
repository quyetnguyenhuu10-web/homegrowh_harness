/** @jsxImportSource @opentui/solid */

import type { HHError } from "@hh/plugin-loader"

import { theme } from "./theme.js"

export type BannerKind = "error" | "success" | "warning"

export type BannerNotice = {
  id: number
  kind: BannerKind
  summary: string
  clipboard: string
}

export function bannerError(error: unknown): HHError {
  if (typeof error === "object" && error !== null) {
    const value = error as Partial<HHError>
    if (
      typeof value.source === "string"
      && typeof value.operation === "string"
      && typeof value.type === "string"
      && typeof value.message === "string"
      && Array.isArray(value.data)
      && Array.isArray(value.causes)
    ) {
      return value as HHError
    }
  }
  return {
    source: "host_cli",
    operation: "banner",
    type: "error",
    message: errorSummary(error),
    data: [],
    causes: [],
  }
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

function bannerKind(error: unknown): BannerKind {
  if (typeof error === "object" && error !== null) {
    const value = error as Record<string, unknown>
    if (value.type === "success") return "success"
    if (value.type === "warning") return "warning"
  }
  return "error"
}

export function bannerNotice(error: HHError, id: number): BannerNotice {
  return {
    id,
    kind: bannerKind(error),
    summary: errorSummary(error).replace(/\s+/g, " ").trim(),
    clipboard: serializeError(error),
  }
}

export async function copyBanner(value: BannerNotice) {
  if (process.platform !== "win32") return false

  try {
    const child = Bun.spawn([
      "powershell.exe",
      "-NoProfile",
      "-NonInteractive",
      "-STA",
      "-Command",
      "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); $text = [Console]::In.ReadToEnd(); Set-Clipboard -Value $text",
    ], {
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
      windowsHide: true,
    })
    child.stdin.write(new TextEncoder().encode(value.clipboard))
    child.stdin.end()
    return await child.exited === 0
  } catch {
    return false
  }
}

export function StatusBanner(props: {
  notice: BannerNotice
  width: number
  copied: boolean
  onCopy: () => void
}) {
  const accent = () => props.notice.kind === "success"
    ? theme.success
    : props.notice.kind === "warning" ? theme.warning : theme.error
  const background = () => props.notice.kind === "success"
    ? theme.successSoft
    : props.notice.kind === "warning" ? theme.warningSoft : theme.errorSoft
  const label = () => props.notice.kind === "success"
    ? "Success"
    : props.notice.kind === "warning" ? "Warning" : "Error"
  return (
    <box
      position="absolute"
      top={1}
      width={props.width}
      alignSelf="center"
      zIndex={100}
      flexDirection="row"
      alignItems="center"
      backgroundColor={background()}
      border={["left"]}
      borderColor={accent()}
      paddingLeft={2}
      paddingRight={1}
      paddingTop={1}
      paddingBottom={1}
      gap={2}
    >
      <box flexGrow={1} minWidth={0} flexDirection="row" gap={1}>
        <text fg={accent()}>{label()}</text>
        <text fg={theme.text} wrapMode="none">{props.notice.summary.slice(0, Math.max(1, props.width - 20))}</text>
      </box>
      <box
        flexShrink={0}
        backgroundColor={theme.panelFocus}
        paddingLeft={1}
        paddingRight={1}
        onMouseDown={props.onCopy}
      >
        <text fg={props.copied ? theme.success : theme.accent}>{props.copied ? "Copied" : "Copy"}</text>
      </box>
    </box>
  )
}
