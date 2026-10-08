/** @jsxImportSource @opentui/solid */

import { TextAttributes, type MouseEvent } from "@opentui/core"
import { useRenderer, useTerminalDimensions } from "@opentui/solid"
import type { JSX } from "@opentui/solid"
import { Show, createSignal, onCleanup } from "solid-js"
import { CHAT_THEME } from "../chat_container/theme.js"
import { copyClipboardText } from "./clipboard.js"

export type BannerStatus = "warning" | "waring" | "success" | "error"

export type BannerNotice = {
  id: number
  summary: string
  raw: string
  status: BannerStatus
}

export type ErrorBannerApi = {
  show(summary: string, raw: string, status: BannerStatus): void
  current(): BannerNotice | null
  subscribe(listener: (notice: BannerNotice | null) => void): () => void
  dismiss(): void
  dispose(): void
}

const BANNER_DURATION_MS = 10_000
const COPY_FEEDBACK_MS = 2_000

type BannerTimer = {
  set(callback: () => void, ms: number): ReturnType<typeof setTimeout>
  clear(timer: ReturnType<typeof setTimeout>): void
}

const realTimer: BannerTimer = {
  set: (callback, ms) => setTimeout(callback, ms),
  clear: (timer) => clearTimeout(timer),
}

/** One active notice; each new call to show replaces it and restarts the 10s clock. */
export function createErrorBanner(timer: BannerTimer = realTimer): ErrorBannerApi {
  let current: BannerNotice | null = null
  let timeout: ReturnType<typeof setTimeout> | null = null
  let nextId = 1
  const listeners = new Set<(notice: BannerNotice | null) => void>()

  const emit = () => {
    for (const listener of listeners) listener(current)
  }
  const cancelTimeout = () => {
    if (timeout === null) return
    timer.clear(timeout)
    timeout = null
  }
  const dismiss = () => {
    cancelTimeout()
    if (current === null) return
    current = null
    emit()
  }

  return {
    show(summary, raw, status) {
      cancelTimeout()
      current = { id: nextId++, summary, raw, status }
      emit()
      timeout = timer.set(dismiss, BANNER_DURATION_MS)
      timeout.unref?.()
    },
    current: () => current,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    dismiss,
    dispose() {
      dismiss()
      listeners.clear()
    },
  }
}

const PALETTE = {
  error: { accent: "#ff7f90", label: "Error" },
  warning: { accent: "#f4c66a", label: "Warning" },
  success: { accent: "#69d7a4", label: "Success" },
} as const

// Matches OpenCode's SplitBorder: only two colored vertical strokes.
const SPLIT_BORDER = {
  topLeft: "",
  bottomLeft: "",
  vertical: "┃",
  topRight: "",
  bottomRight: "",
  horizontal: " ",
  bottomT: "",
  topT: "",
  cross: "",
  leftT: "",
  rightT: "",
} as const

/** Mount once inside the terminal root; show notices through the separate API. */
export function ErrorBanner(props: {
  banner: ErrorBannerApi
  /** Injectable for testing clipboard behavior without changing the OS clipboard. */
  copyToClipboard?: (raw: string) => Promise<boolean>
}): JSX.Element {
  const renderer = useRenderer()
  const dimensions = useTerminalDimensions()
  const [notice, setNotice] = createSignal(props.banner.current())
  const [copyState, setCopyState] = createSignal<"idle" | "copying" | "copied" | "unavailable">("idle")
  let copyResetTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  const clearCopyResetTimer = () => {
    if (copyResetTimer === null) return
    clearTimeout(copyResetTimer)
    copyResetTimer = null
  }

  const unsubscribe = props.banner.subscribe((next) => {
    clearCopyResetTimer()
    setNotice(next)
    setCopyState("idle")
  })
  onCleanup(() => {
    disposed = true
    unsubscribe()
    clearCopyResetTimer()
  })

  const copyRaw = async () => {
    const value = notice()
    if (value === null || copyState() === "copied" || copyState() === "copying") return
    setCopyState("copying")
    let copied = false
    try {
      copied = await (props.copyToClipboard
        ? props.copyToClipboard(value.raw)
        : copyClipboardText(value.raw, (raw) => renderer.copyToClipboardOSC52(raw)))
    } catch {
      // No clipboard transport is guaranteed; never reject into the TUI event handler.
    }
    // A newer banner must not inherit the outcome of a previous copy.
    if (disposed || notice()?.id !== value.id) return
    if (!copied) {
      setCopyState("unavailable")
      return
    }
    setCopyState("copied")
    copyResetTimer = setTimeout(() => {
      copyResetTimer = null
      setCopyState("idle")
    }, COPY_FEEDBACK_MS)
    copyResetTimer.unref?.()
  }

  return (
    <Show when={notice()}>
      {(active) => {
        const color = () => {
          const status = active().status
          return PALETTE[status === "waring" ? "warning" : status]
        }
        return (
          <box
            id="chat-error-banner"
            position="absolute"
            top={2}
            right={2}
            maxWidth={Math.max(1, Math.min(60, dimensions().width - 6))}
            zIndex={1000}
            flexDirection="column"
            justifyContent="center"
            alignItems="flex-start"
            backgroundColor={CHAT_THEME.panel}
            border={["left", "right"]}
            customBorderChars={SPLIT_BORDER}
            borderColor={color().accent}
            paddingLeft={2}
            paddingRight={2}
            paddingTop={1}
            paddingBottom={1}
          >
            <text attributes={TextAttributes.BOLD} fg={CHAT_THEME.text} marginBottom={1}>
              {color().label}
            </text>
            <text fg={CHAT_THEME.text} width="100%" wrapMode="word">
              {active().summary}
            </text>
            <box
              id="chat-error-banner-copy"
              marginTop={1}
              focusable={true}
              onMouseUp={(event: MouseEvent) => {
                if (event.button !== 0) return
                event.preventDefault()
                event.stopPropagation()
                copyRaw()
              }}
              onKeyDown={(key) => {
                if (key.name !== "return" && key.name !== "space") return
                key.preventDefault()
                copyRaw()
              }}
            >
              <text fg={CHAT_THEME.muted} wrapMode="none">
                {copyState() === "copying" ? "Copying…" : copyState() === "copied" ? "✓ Copied" : copyState() === "unavailable" ? "Copy unavailable" : "⧉ Copy raw"}
              </text>
            </box>
          </box>
        )
      }}
    </Show>
  )
}
