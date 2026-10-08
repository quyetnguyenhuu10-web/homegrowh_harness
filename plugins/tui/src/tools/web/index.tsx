/** @jsxImportSource @opentui/solid */

import type { BoxRenderable, MouseEvent, ScrollBoxRenderable } from "@opentui/core"
import type { JSX } from "@opentui/solid"
import { For, Show, createMemo, createSignal } from "solid-js"

export type WebSearchEngine = "auto" | "duckduckgo" | "bing" | "google"
export type ConcreteWebSearchEngine = Exclude<WebSearchEngine, "auto">
export type WebFetchFormat = "markdown" | "text" | "html"
export type WebAction = "search" | "fetch"

export type WebSearchResult = {
  title: string
  url: string
  snippet: string
  engine: ConcreteWebSearchEngine
}

export type WebSearchResponse = {
  action: "search"
  query: string
  engine: WebSearchEngine
  engines: ConcreteWebSearchEngine[]
  results: WebSearchResult[]
}

export type WebLink = {
  text: string
  url: string
}

export type WebFetchResponse = {
  action: "fetch"
  url: string
  finalUrl: string
  title: string | null
  mime: string
  bytes: number
  format: WebFetchFormat
  content: string
  links: WebLink[]
}

export type WebResult = WebSearchResponse | WebFetchResponse

const theme = {
  toolTitle: "#e8ecf4",
  toolOutput: "#9ca3b0",
  dim: "#6b7280",
  border: "#2a3038",
  accent: "#00b4ff",
  success: "#00ff88",
  error: "#ff4757",
} as const

const COLLAPSED_RESULTS = 5
const COLLAPSED_FETCH_CHARS = 900
const EXPANDED_FETCH_CHARS = 4_000

function engineLabel(engine: WebSearchEngine | ConcreteWebSearchEngine): string {
  if (engine === "duckduckgo") return "DuckDuckGo"
  if (engine === "bing") return "Bing"
  if (engine === "google") return "Google"
  return "Auto"
}

function cleanInline(value: string): string {
  return value.replace(/\s+/g, " ").trim()
}

function indexColumnWidth(total: number): number {
  return Math.max(2, String(Math.max(1, total)).length + 1)
}

function previewContent(content: string, maxChars: number): { text: string; truncated: boolean } {
  const normalized = content.replace(/\r/g, "").trim()
  if (normalized.length <= maxChars) return { text: normalized, truncated: false }

  const slice = normalized.slice(0, maxChars)
  const newline = slice.lastIndexOf("\n")
  const boundary = newline >= Math.floor(maxChars * 0.6) ? newline : slice.length
  return {
    text: slice.slice(0, boundary).trimEnd(),
    truncated: true,
  }
}

export function web(
  action: WebAction,
  target: string,
  success: boolean,
  result: WebResult | null,
  failureMessage = "",
): JSX.Element {
  const [expanded, setExpanded] = createSignal(action === "fetch")
  const [searchMoreExpanded, setSearchMoreExpanded] = createSignal(false)
  const [linksExpanded, setLinksExpanded] = createSignal(false)
  const [fetchContentScrollVersion, setFetchContentScrollVersion] = createSignal(0)
  const [fetchContentViewportHeight, setFetchContentViewportHeight] = createSignal(0)
  const [fetchContentScrollHeight, setFetchContentScrollHeight] = createSignal(0)
  let fetchContentScroll: ScrollBoxRenderable | undefined

  const searchResult = createMemo(() =>
    action === "search" && result?.action === "search" ? result : null,
  )
  const fetchResult = createMemo(() =>
    action === "fetch" && result?.action === "fetch" ? result : null,
  )

  const canExpand = createMemo(() => {
    if (!success) return false
    if (action === "search") return searchResult() !== null
    return fetchResult() !== null
  })

  const toggle = () => {
    if (!canExpand()) return
    if (action === "search" && expanded()) setSearchMoreExpanded(false)
    setExpanded((value) => !value)
  }

  const searchItems = createMemo(() => {
    const items = searchResult()?.results ?? []
    if (!expanded()) return []
    return searchMoreExpanded() ? items : items.slice(0, COLLAPSED_RESULTS)
  })

  const verticalIndicator = (
    target: ScrollBoxRenderable | undefined,
    viewportHeight: number,
    scrollHeight: number,
    version: () => number,
  ) => {
    version()
    if (viewportHeight <= 0) return [] as string[]

    const resolvedViewportHeight = Math.max(1, Math.floor(viewportHeight))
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

  const fetchContentWheel = (target: ScrollBoxRenderable | undefined, event: MouseEvent) => {
    if (!target || !event.scroll) return

    const amount = Math.max(1, Math.abs(event.scroll.delta))
    const direction = event.scroll.direction === "up" ? -1 : 1
    const maxScrollTop = Math.max(0, target.scrollHeight - target.viewport.height)
    target.scrollTop = Math.max(0, Math.min(maxScrollTop, target.scrollTop + direction * amount))
    setFetchContentScrollVersion((value) => value + 1)
    event.preventDefault()
    event.stopPropagation()
  }

  const fetchPreview = createMemo(() => {
    const content = fetchResult()?.content ?? ""
    return previewContent(
      content,
      expanded() ? EXPANDED_FETCH_CHARS : COLLAPSED_FETCH_CHARS,
    )
  })

  const headerMeta = createMemo(() => {
    if (!success) return ""
    if (action !== "search") return ""
    const current = searchResult()
    if (!current) return ""
    const count = current.results.length
    return `${count} ${count === 1 ? "result" : "results"}`
  })

  return (
    <box width="100%" flexShrink={0} flexDirection="column" paddingLeft={3} marginTop={1}>
      <box onMouseUp={toggle} flexDirection="row" gap={1}>
        <text fg={success ? theme.toolTitle : theme.error}>
          {success ? (canExpand() ? (expanded() ? "▾" : "▸") : "•") : "×"}
        </text>
        <text fg={success ? theme.toolOutput : theme.error}>
          {action === "search" ? "Web search" : "Web Fetch"}
        </text>
        <Show when={action === "search"}>
          <box flexDirection="row" gap={0}>
            <text fg={theme.toolOutput} wrapMode="word">
              <span>{target}</span>
            </text>
            <Show when={headerMeta()}>
              {(meta) => <text fg={theme.dim}> ({meta()})</text>}
            </Show>
          </box>
        </Show>
        <Show when={action === "fetch" && target}>
          <text fg={theme.accent} wrapMode="word">
            <a href={target}>{target}</a>
          </text>
        </Show>
      </box>

      <Show when={!success}>
        <text paddingLeft={2} fg={theme.error} wrapMode="word">
          ⎿  {failureMessage || "web tool failed"}
        </text>
      </Show>

      <Show when={action === "search" && success && canExpand() && expanded()}>
        <box width="100%" flexDirection="column">
          <Show when={searchResult()}>
            {(resolved) => (
              <box width="100%" flexDirection="column" marginTop={1}>
                <box width="100%" flexDirection="column" paddingLeft={2}>
                  <For each={searchItems()}>{(item, index) => {
                    return (
                      <box width="100%" flexDirection="column" marginBottom={index() + 1 < searchItems().length ? 1 : 0}>
                        <box width="100%" flexDirection="row" gap={1}>
                          <text
                            width={indexColumnWidth(searchItems().length)}
                            flexShrink={0}
                            fg={theme.dim}
                          >
                            {index() + 1}.
                          </text>
                          <text fg={theme.toolTitle} wrapMode="word">
                            {item.title || item.url}
                          </text>
                        </box>
                        <text fg={theme.accent} wrapMode="word">
                          <a href={item.url}>{item.url}</a>
                        </text>
                        <Show when={cleanInline(item.snippet)}>
                          <text paddingLeft={3} fg={theme.toolOutput} wrapMode="word">
                            {cleanInline(item.snippet)}
                          </text>
                        </Show>
                      </box>
                    )
                  }}</For>
                </box>

                <Show when={resolved().results.length > COLLAPSED_RESULTS}>
                  <box
                    flexDirection="row"
                    gap={1}
                    paddingLeft={2}
                    onMouseUp={() => setSearchMoreExpanded((value) => !value)}
                  >
                    <text fg={theme.dim}>{searchMoreExpanded() ? "▴" : "▸"}</text>
                    <text fg={theme.dim}>
                      {searchMoreExpanded()
                        ? "Show less"
                        : `${resolved().results.length - COLLAPSED_RESULTS} more ${resolved().results.length - COLLAPSED_RESULTS === 1 ? "result" : "results"}`}
                    </text>
                  </box>
                </Show>

                <Show when={resolved().results.length === 0}>
                  <text paddingLeft={2} fg={theme.dim}>No search results returned.</text>
                </Show>
              </box>
            )}
          </Show>
        </box>
      </Show>

      <Show when={action === "fetch" && success && canExpand() && expanded()}>
        <box width="100%" flexDirection="column" paddingLeft={2}>
          <Show when={fetchResult()}>
            {(resolved) => (
              <box width="100%" flexDirection="column" marginTop={1}>
                <Show when={resolved().title}>
                  {(title) => <text fg={theme.toolTitle} wrapMode="word">{title()}</text>}
                </Show>

                <Show when={resolved().finalUrl && resolved().finalUrl !== resolved().url}>
                  <text fg={theme.dim} wrapMode="word">
                    Final: <a href={resolved().finalUrl}>{resolved().finalUrl}</a>
                  </text>
                </Show>

                <Show when={fetchPreview().text}>
                  <box
                    width="100%"
                    flexDirection="column"
                    marginTop={1}
                    paddingLeft={1}
                    border={["left"]}
                    borderColor={theme.border}
                    position="relative"
                  >
                    <scrollbox
                      ref={(value: ScrollBoxRenderable) => {
                        fetchContentScroll = value
                        setFetchContentViewportHeight(value.viewport.height || value.height)
                        setFetchContentScrollVersion((version) => version + 1)
                      }}
                      width="100%"
                      maxHeight={12}
                      scrollX={false}
                      scrollY={true}
                      focusable={true}
                      onSizeChange={function(this: ScrollBoxRenderable) {
                        setFetchContentViewportHeight(this.viewport.height || this.height)
                        setFetchContentScrollVersion((version) => version + 1)
                      }}
                      onMouseScroll={(event) => fetchContentWheel(fetchContentScroll, event)}
                      verticalScrollbarOptions={{ visible: false }}
                      horizontalScrollbarOptions={{ visible: false }}
                      contentOptions={{ flexDirection: "column" }}
                    >
                      <box
                        width="100%"
                        flexDirection="column"
                        onSizeChange={function(this: BoxRenderable) {
                          setFetchContentScrollHeight(this.height)
                          setFetchContentScrollVersion((version) => version + 1)
                        }}
                      >
                        <text fg={theme.toolOutput} wrapMode="word">{fetchPreview().text}</text>
                        <Show when={fetchPreview().truncated}>
                          <text fg={theme.dim}>… preview truncated</text>
                        </Show>
                      </box>
                    </scrollbox>
                    <Show
                      when={verticalIndicator(
                        fetchContentScroll,
                        fetchContentViewportHeight(),
                        fetchContentScrollHeight(),
                        fetchContentScrollVersion,
                      )}
                    >
                      {(indicator) => (
                        <box
                          position="absolute"
                          top={0}
                          right={0}
                          width={1}
                          height={fetchContentViewportHeight()}
                          flexDirection="column"
                        >
                          <For each={indicator()}>
                            {(cell) => <text width={1} height={1} fg={theme.dim}>{cell}</text>}
                          </For>
                        </box>
                      )}
                    </Show>
                  </box>
                </Show>

                <Show when={resolved().links.length > 0}>
                  <box width="100%" flexDirection="column" marginTop={1}>
                    <box
                      flexDirection="row"
                      gap={1}
                      onMouseUp={() => setLinksExpanded((value) => !value)}
                    >
                      <text fg={theme.dim}>{linksExpanded() ? "▾" : "▸"}</text>
                      <text fg={theme.dim}>
                        {resolved().links.length} {resolved().links.length === 1 ? "link" : "links"} discovered
                      </text>
                    </box>

                    <Show when={linksExpanded()}>
                      <box width="100%" flexDirection="column" paddingLeft={2}>
                        <For each={resolved().links}>{(link, index) => (
                          <box width="100%" flexDirection="row" gap={1}>
                            <text
                              width={indexColumnWidth(resolved().links.length)}
                              flexShrink={0}
                              fg={theme.dim}
                            >
                              {index() + 1}.
                            </text>
                            <text fg={theme.accent} wrapMode="word">
                              <a href={link.url}>{link.url}</a>
                            </text>
                          </box>
                        )}</For>
                      </box>
                    </Show>
                  </box>
                </Show>
              </box>
            )}
          </Show>
        </box>
      </Show>
    </box>
  )
}
