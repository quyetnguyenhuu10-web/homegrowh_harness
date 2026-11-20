/** @jsxImportSource @opentui/solid */
import { TextAttributes, type MouseEvent } from "@opentui/core"
import { useRenderer, useTerminalDimensions, type JSX } from "@opentui/solid"
import { Show, createSignal, onCleanup } from "solid-js"
import type { ErrorBannerApi } from "./store.contract.js"

export type ErrorBannerProps = {
  banner: ErrorBannerApi
  /** Injectable for testing clipboard behavior without changing the OS clipboard. */
  copyToClipboard?: (raw: string) => Promise<boolean>
}

const COPY_FEEDBACK_MS = 2_000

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
export function renderErrorBanner(
  props: ErrorBannerProps,
  theme: { panel: string; text: string; muted: string },
  copyClipboard: (raw: string, osc52: (text: string) => boolean) => Promise<boolean>,
): JSX.Element {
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
        : copyClipboard(value.raw, (raw) => renderer.copyToClipboardOSC52(raw)))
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
            backgroundColor={theme.panel}
            border={["left", "right"]}
            customBorderChars={SPLIT_BORDER}
            borderColor={color().accent}
            paddingLeft={2}
            paddingRight={2}
            paddingTop={1}
            paddingBottom={1}
          >
            <text attributes={TextAttributes.BOLD} fg={theme.text} marginBottom={1}>
              {color().label}
            </text>
            <text fg={theme.text} width="100%" wrapMode="word">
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
                void copyRaw()
              }}
              onKeyDown={(key) => {
                if (key.name !== "return" && key.name !== "space") return
                key.preventDefault()
                void copyRaw()
              }}
            >
              <text fg={theme.muted} wrapMode="none">
                {copyState() === "copying" ? "Copying…" : copyState() === "copied" ? "✓ Copied" : copyState() === "unavailable" ? "Copy unavailable" : "⧉ Copy raw"}
              </text>
            </box>
          </box>
        )
      }}
    </Show>
  )
}
