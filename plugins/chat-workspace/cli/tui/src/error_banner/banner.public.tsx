/** @jsxImportSource @opentui/solid */
import type { JSX } from "@opentui/solid"
import { CHAT_THEME } from "../chat_container/theme.js"
import { copyClipboardText } from "./clipboard.js"
import { renderErrorBanner, type ErrorBannerProps } from "./banner.view.js"

/** Standalone TUI boundary owns theme and clipboard capabilities. */
export function ErrorBanner(props: ErrorBannerProps): JSX.Element {
  return renderErrorBanner(props, CHAT_THEME, copyClipboardText)
}
