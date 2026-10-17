/** @jsxImportSource @opentui/solid */

import { RGBA, type MouseEvent, type ScrollBoxRenderable } from "@opentui/core"
import type { JSX } from "@opentui/solid"
import { For, Show, createSignal } from "solid-js"
import { parseAnsiOutput } from "../_shared/ansi.shared_leaf.js"
import { softenAnsiStyle } from "../_shared/palette.shared_leaf.js"

const theme = {
  toolTitle: "#e8ecf4",
  toolOutput: "#9ca3b0",
  dim: "#6b7280",
  border: "#2a3038",
  surface: "#0b0d10",
} as const

const horizontalBorder = {
  topLeft: "─",
  topRight: "─",
  bottomLeft: "─",
  bottomRight: "─",
  horizontal: "─",
  vertical: " ",
  topT: "─",
  bottomT: "─",
  leftT: "─",
  rightT: "─",
  cross: "─",
} as const

/** Display command, ANSI-colored output and description; execution is owned by the caller. */
export function shell(command: string, output: string, description: string): JSX.Element {
  const [expanded, setExpanded] = createSignal(true)
  const [scrollVersion, setScrollVersion] = createSignal(0)
  const [viewportWidth, setViewportWidth] = createSignal(0)
  const [commandScrollVersion, setCommandScrollVersion] = createSignal(0)
  const [commandViewportWidth, setCommandViewportWidth] = createSignal(0)
  let commandScroll: ScrollBoxRenderable | undefined
  let outputScroll: ScrollBoxRenderable | undefined

  const commandRows = command.replace(/\r\n/g, "\n").split("\n")
  const commandWidth = Math.max(1, ...commandRows.map((line) => line.length))
  const commandViewportHeight = Math.min(3, commandRows.length)
  const defaultForeground = RGBA.fromHex(theme.toolOutput)
  const surface = RGBA.fromHex(theme.surface)
  const rows = parseAnsiOutput(output, theme.toolOutput).map((line) => ({
    ...line,
    chunks: line.chunks.map((chunk) => ({
      ...chunk,
      ...softenAnsiStyle(chunk.fg, chunk.bg, defaultForeground, surface),
    })),
  }))
  const contentWidth = rows.reduce((max, line) => Math.max(max, line.width), 1)
  const viewportHeight = Math.min(12, Math.max(1, rows.length))

  const horizontalIndicator = (
    target: ScrollBoxRenderable | undefined,
    viewport: number,
    content: number,
    version: () => number,
  ) => {
    version()
    if (!target || viewport <= 0) return ""
    const width = Math.max(1, Math.floor(viewport))
    const maxScrollLeft = Math.max(0, content - width)
    if (maxScrollLeft === 0) return ""
    const thumbWidth = Math.max(2, Math.min(6, Math.round((width * width / Math.max(width, content)) * 0.3)))
    const start = Math.round((target.scrollLeft / maxScrollLeft) * Math.max(0, width - thumbWidth))
    return " ".repeat(start) + "▁".repeat(thumbWidth)
  }

  const verticalIndicator = () => {
    scrollVersion()
    if (!outputScroll || rows.length <= viewportHeight) return [] as string[]
    const maxScrollTop = Math.max(1, outputScroll.scrollHeight - viewportHeight)
    const thumbHeight = Math.max(1, Math.min(3, Math.round(viewportHeight * viewportHeight / rows.length * 0.3)))
    const start = Math.round((outputScroll.scrollTop / maxScrollTop) * (viewportHeight - thumbHeight))
    return Array.from({ length: viewportHeight }, (_, index) =>
      index >= start && index < start + thumbHeight ? "▏" : " ",
    )
  }

  const onScrollWheel = (
    target: ScrollBoxRenderable | undefined,
    event: MouseEvent,
    updateVersion: (updater: (value: number) => number) => void,
  ) => {
    if (!target || !event.scroll) return
    const direction = event.scroll.direction
    if (event.modifiers.shift || direction === "left" || direction === "right") {
      const sign = direction === "up" || direction === "left" ? -1 : 1
      const max = Math.max(0, target.scrollWidth - target.viewport.width)
      target.scrollLeft = Math.max(0, Math.min(max, target.scrollLeft + sign * Math.max(1, Math.abs(event.scroll.delta)) * 4))
    } else {
      const sign = direction === "up" ? -1 : 1
      const max = Math.max(0, target.scrollHeight - target.viewport.height)
      target.scrollTop = Math.max(0, Math.min(max, target.scrollTop + sign * Math.max(1, Math.abs(event.scroll.delta))))
    }
    updateVersion((value) => value + 1)
    event.preventDefault()
    event.stopPropagation()
  }

  return (
    <box width="100%" flexShrink={0} flexDirection="column" paddingLeft={3} marginTop={1}>
      <box onMouseUp={() => setExpanded((value) => !value)} flexDirection="row" gap={1}>
        <text fg={theme.toolTitle}>{expanded() ? "▾" : "▸"}</text>
        <text fg={theme.toolOutput}>Shell</text>
        <text fg={theme.toolOutput} wrapMode="none">{description}</text>
      </box>

      <box width="100%" paddingLeft={2} flexDirection="column">
        <scrollbox
          ref={(value: ScrollBoxRenderable) => {
            commandScroll = value
            setCommandViewportWidth(value.viewport.width || value.width)
            setCommandScrollVersion((version) => version + 1)
          }}
          width="100%"
          height={commandViewportHeight}
          scrollX={true}
          scrollY={commandRows.length > commandViewportHeight}
          focusable={true}
          onSizeChange={function(this: ScrollBoxRenderable) {
            setCommandViewportWidth(this.viewport.width || this.width)
            setCommandScrollVersion((version) => version + 1)
          }}
          onMouseScroll={(event) => onScrollWheel(commandScroll, event, setCommandScrollVersion)}
          horizontalScrollbarOptions={{ visible: false }}
          verticalScrollbarOptions={{ visible: false }}
          contentOptions={{
            width: commandWidth,
            minWidth: commandWidth,
            flexShrink: 0,
            flexDirection: "column",
          }}
        >
          <For each={commandRows}>{(line) => (
            <text width={commandWidth} wrapMode="none" fg={theme.toolTitle}>{line || " "}</text>
          )}</For>
        </scrollbox>
        <Show when={horizontalIndicator(commandScroll, commandViewportWidth(), commandWidth, commandScrollVersion)}>
          {(indicator) => <text height={1} wrapMode="none" fg={theme.dim}>{indicator()}</text>}
        </Show>
      </box>

      <Show when={expanded()}>
        <box width="100%" paddingLeft={2} flexDirection="column">
          <box width="100%" height={1} border={["top"]} borderColor={theme.border} customBorderChars={horizontalBorder} />
          <Show when={rows.length === 0}>
            <text fg={theme.dim}>(no output)</text>
          </Show>
          <Show when={rows.length > 0}>
            <box width="100%" height={viewportHeight} position="relative">
              <scrollbox
                ref={(value: ScrollBoxRenderable) => {
                  outputScroll = value
                  setViewportWidth(value.viewport.width || value.width)
                  setScrollVersion((version) => version + 1)
                }}
                width="100%"
                height={viewportHeight}
                scrollX={true}
                scrollY={true}
                focusable={true}
                onSizeChange={function(this: ScrollBoxRenderable) {
                  setViewportWidth(this.viewport.width || this.width)
                  setScrollVersion((version) => version + 1)
                }}
                onMouseScroll={(event) => onScrollWheel(outputScroll, event, setScrollVersion)}
                horizontalScrollbarOptions={{ visible: false }}
                verticalScrollbarOptions={{ visible: false }}
                contentOptions={{
                  width: contentWidth,
                  minWidth: contentWidth,
                  flexShrink: 0,
                  flexDirection: "column",
                }}
              >
                <For each={rows}>{(line) => (
                  <text width={contentWidth} wrapMode="none" fg={theme.toolOutput}>
                    <Show when={line.text.length > 0} fallback=" ">
                      <For each={line.chunks}>{(chunk) => (
                        <span style={{ fg: chunk.fg, bg: chunk.bg, bold: chunk.bold, dim: chunk.dim,
                          italic: chunk.italic, underline: chunk.underline, inverse: chunk.inverse,
                          strikethrough: chunk.strikethrough }}>{chunk.text}</span>
                      )}</For>
                    </Show>
                  </text>
                )}</For>
              </scrollbox>
              <Show when={verticalIndicator().length > 0}>
                <box position="absolute" top={0} right={0} width={1} height={viewportHeight} flexDirection="column">
                  <For each={verticalIndicator()}>{(cell) => (
                    <text width={1} height={1} fg={theme.dim}>{cell}</text>
                  )}</For>
                </box>
              </Show>
            </box>
            <Show when={horizontalIndicator(outputScroll, viewportWidth(), contentWidth, scrollVersion)}>
              {(indicator) => <text height={1} wrapMode="none" fg={theme.dim}>{indicator()}</text>}
            </Show>
          </Show>
          <box width="100%" height={1} border={["bottom"]} borderColor={theme.border} customBorderChars={horizontalBorder} />
        </box>
      </Show>
    </box>
  )
}
