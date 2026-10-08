/** @jsxImportSource @opentui/solid */

import type { MouseEvent, ScrollBoxRenderable } from "@opentui/core"
import type { JSX } from "@opentui/solid"
import { For, Show, createSignal } from "solid-js"

const theme = {
  toolTitle: "#e8ecf4",
  toolOutput: "#9ca3b0",
  dim: "#6b7280",
  border: "#2a3038",
  success: "#00ff88",
  error: "#ff4757",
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

type WriteRow = {
  line: number
  content: string
}

function contentLines(content: string): string[] {
  const lines = content.replace(/\r/g, "").split("\n")
  if (lines.at(-1) === "") lines.pop()
  return lines
}

export function write(
  content: string,
  path: string,
  success: boolean,
  failureMessage = "",
): JSX.Element {
  const [expanded, setExpanded] = createSignal(true)
  const [headerScrollVersion, setHeaderScrollVersion] = createSignal(0)
  const [contentScrollVersion, setContentScrollVersion] = createSignal(0)
  const [headerViewportWidth, setHeaderViewportWidth] = createSignal(0)
  const [contentViewportWidth, setContentViewportWidth] = createSignal(0)
  let headerScroll: ScrollBoxRenderable | undefined
  let contentScroll: ScrollBoxRenderable | undefined

  const rows: WriteRow[] = success
    ? contentLines(content).map((lineContent, index) => ({
        line: index + 1,
        content: lineContent,
      }))
    : []
  const canExpand = success && rows.length > 0
  const filePath = path.replace(/\\/g, "/") || "file"
  const lineNumberWidth = Math.max(2, String(Math.max(1, rows.length)).length)
  const addedCount = rows.length
  const headerText = filePath + " · lines 1-" + Math.max(1, rows.length)
  const contentWidth = Math.max(
    1,
    ...rows.map((row) => lineNumberWidth + 3 + row.content.length),
  )
  const maxVisibleRows = 12
  const viewportHeight = Math.min(maxVisibleRows, Math.max(1, rows.length))

  const toggle = () => {
    if (canExpand) setExpanded((value) => !value)
  }

  const horizontalIndicator = (
    target: ScrollBoxRenderable | undefined,
    viewportWidth: number,
    scrollWidth: number,
    version: () => number,
  ) => {
    version()
    if (!target || viewportWidth <= 0) return ""

    const resolvedViewportWidth = Math.max(1, Math.floor(viewportWidth))
    const resolvedScrollWidth = Math.max(resolvedViewportWidth, Math.floor(scrollWidth))
    const maxScrollLeft = resolvedScrollWidth - resolvedViewportWidth
    if (maxScrollLeft <= 0) return ""

    const proportionalThumbWidth = Math.round(
      (resolvedViewportWidth / resolvedScrollWidth) * resolvedViewportWidth,
    )
    const thumbWidth = Math.max(
      2,
      Math.min(6, Math.round(proportionalThumbWidth * 0.3)),
    )
    const maxThumbStart = Math.max(0, resolvedViewportWidth - thumbWidth)
    const thumbStart = Math.round((target.scrollLeft / maxScrollLeft) * maxThumbStart)
    return " ".repeat(thumbStart) + "▁".repeat(thumbWidth)
  }

  const verticalIndicator = (
    target: ScrollBoxRenderable | undefined,
    viewportHeightValue: number,
    scrollHeight: number,
    version: () => number,
  ) => {
    version()
    if (viewportHeightValue <= 0) return [] as string[]

    const resolvedViewportHeight = Math.max(1, Math.floor(viewportHeightValue))
    const resolvedScrollHeight = Math.max(resolvedViewportHeight, Math.floor(scrollHeight))
    const maxScrollTop = resolvedScrollHeight - resolvedViewportHeight
    if (maxScrollTop <= 0) return [] as string[]

    const proportionalThumbHeight = Math.round(
      (resolvedViewportHeight / resolvedScrollHeight) * resolvedViewportHeight,
    )
    const thumbHeight = Math.max(
      1,
      Math.min(3, Math.round(proportionalThumbHeight * 0.3)),
    )
    const maxThumbStart = Math.max(0, resolvedViewportHeight - thumbHeight)
    const scrollTop = target?.scrollTop ?? 0
    const thumbStart = Math.round((scrollTop / maxScrollTop) * maxThumbStart)

    return Array.from(
      { length: resolvedViewportHeight },
      (_, index) => index >= thumbStart && index < thumbStart + thumbHeight ? "▏" : " ",
    )
  }

  const horizontalWheel = (
    target: ScrollBoxRenderable | undefined,
    event: MouseEvent,
    onScroll?: () => void,
  ) => {
    if (!target || !event.scroll) return

    const amount = Math.max(1, Math.abs(event.scroll.delta)) * 4
    const direction =
      event.scroll.direction === "up" || event.scroll.direction === "left"
        ? -1
        : 1
    const maxScrollLeft = Math.max(0, target.scrollWidth - target.viewport.width)
    target.scrollLeft = Math.max(0, Math.min(maxScrollLeft, target.scrollLeft + direction * amount))
    onScroll?.()
    event.preventDefault()
    event.stopPropagation()
  }

  const contentWheel = (target: ScrollBoxRenderable | undefined, event: MouseEvent) => {
    if (!target || !event.scroll) return

    const direction = event.scroll.direction
    if (event.modifiers.shift || direction === "left" || direction === "right") {
      horizontalWheel(target, event, () => setContentScrollVersion((value) => value + 1))
      return
    }

    const amount = Math.max(1, Math.abs(event.scroll.delta))
    const verticalDirection = direction === "up" ? -1 : 1
    const maxScrollTop = Math.max(0, target.scrollHeight - target.viewport.height)
    target.scrollTop = Math.max(0, Math.min(maxScrollTop, target.scrollTop + verticalDirection * amount))
    setContentScrollVersion((value) => value + 1)
    event.preventDefault()
    event.stopPropagation()
  }

  return (
    <box width="100%" flexShrink={0} flexDirection="column" paddingLeft={3} marginTop={1}>
      <box onMouseUp={toggle} flexDirection="row" gap={1}>
        <text fg={success ? theme.toolTitle : theme.error}>
          {success ? (canExpand ? (expanded() ? "▾" : "▸") : "•") : "×"}
        </text>
        <box flexDirection="row" gap={0}>
          <text fg={success ? theme.toolOutput : theme.error}>Write (</text>
          <text fg={theme.success}>+{addedCount}</text>
          <text fg={success ? theme.toolOutput : theme.error}>)</text>
        </box>
      </box>

      <Show when={!success}>
        <text paddingLeft={2} fg={theme.error}>⎿  {failureMessage}</text>
      </Show>

      <Show when={canExpand && expanded()}>
        <box width="100%" paddingLeft={2}>
          <box width="100%" flexDirection="column">
            <scrollbox
              ref={(value: ScrollBoxRenderable) => {
                headerScroll = value
                setHeaderViewportWidth(value.viewport.width || value.width)
                setHeaderScrollVersion((version) => version + 1)
              }}
              width="100%"
              height={1}
              scrollX={true}
              scrollY={false}
              focusable={true}
              onSizeChange={function(this: ScrollBoxRenderable) {
                setHeaderViewportWidth(this.viewport.width || this.width)
                setHeaderScrollVersion((version) => version + 1)
              }}
              onMouseScroll={(event) =>
                horizontalWheel(
                  headerScroll,
                  event,
                  () => setHeaderScrollVersion((value) => value + 1),
                )
              }
              horizontalScrollbarOptions={{ visible: false }}
              contentOptions={{
                width: headerText.length,
                minWidth: headerText.length,
                flexShrink: 0,
                flexDirection: "row",
              }}
            >
              <text width={headerText.length} wrapMode="none" fg={theme.toolOutput}>
                {headerText}
              </text>
            </scrollbox>
            <Show
              when={horizontalIndicator(
                headerScroll,
                headerViewportWidth(),
                headerText.length,
                headerScrollVersion,
              )}
            >
              {(indicator) => (
                <text height={1} wrapMode="none" fg={theme.dim}>
                  {indicator()}
                </text>
              )}
            </Show>
            <box
              width="100%"
              height={1}
              border={["top"]}
              borderColor={theme.border}
              customBorderChars={horizontalBorder}
            />
            <box width="100%" height={viewportHeight} position="relative">
              <scrollbox
                ref={(value: ScrollBoxRenderable) => {
                  contentScroll = value
                  setContentViewportWidth(value.viewport.width || value.width)
                  setContentScrollVersion((version) => version + 1)
                }}
                width="100%"
                height={viewportHeight}
                scrollX={true}
                scrollY={true}
                focusable={true}
                onSizeChange={function(this: ScrollBoxRenderable) {
                  setContentViewportWidth(this.viewport.width || this.width)
                  setContentScrollVersion((version) => version + 1)
                }}
                onMouseScroll={(event) => contentWheel(contentScroll, event)}
                horizontalScrollbarOptions={{ visible: false }}
                verticalScrollbarOptions={{ visible: false }}
                contentOptions={{
                  width: contentWidth,
                  minWidth: contentWidth,
                  flexShrink: 0,
                  flexDirection: "column",
                }}
              >
                <For each={rows}>{(row) => (
                  <box width={contentWidth} flexDirection="row">
                    <text width={lineNumberWidth + 1} flexShrink={0} wrapMode="none" fg={theme.success}>
                      {String(row.line)}
                    </text>
                    <text width={2} flexShrink={0} wrapMode="none" fg={theme.success}>
                      +
                    </text>
                    <text width={Math.max(1, contentWidth - lineNumberWidth - 3)} wrapMode="none" fg={theme.success}>
                      {row.content || " "}
                    </text>
                  </box>
                )}</For>
              </scrollbox>
              <Show
                when={verticalIndicator(
                  contentScroll,
                  viewportHeight,
                  rows.length,
                  contentScrollVersion,
                )}
              >
                {(indicator) => (
                  <box
                    position="absolute"
                    top={0}
                    right={0}
                    width={1}
                    height={viewportHeight}
                    flexDirection="column"
                  >
                    <For each={indicator()}>
                      {(cell) => <text width={1} height={1} fg={theme.dim}>{cell}</text>}
                    </For>
                  </box>
                )}
              </Show>
            </box>
            <Show
              when={horizontalIndicator(
                contentScroll,
                contentViewportWidth(),
                contentWidth,
                contentScrollVersion,
              )}
            >
              {(indicator) => (
                <text height={1} wrapMode="none" fg={theme.dim}>
                  {indicator()}
                </text>
              )}
            </Show>
            <box
              width="100%"
              height={1}
              border={["bottom"]}
              borderColor={theme.border}
              customBorderChars={horizontalBorder}
            />
          </box>
        </box>
      </Show>
    </box>
  )
}
