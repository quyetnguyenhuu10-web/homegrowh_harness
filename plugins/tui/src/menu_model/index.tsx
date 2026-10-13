/** @jsxImportSource @opentui/solid */

import { TextAttributes, type InputRenderable, type KeyEvent, type MouseEvent } from "@opentui/core"
import { useKeyboard, useTerminalDimensions, type JSX } from "@opentui/solid"
import { For, Show, createMemo, createSignal, onMount } from "solid-js"

import { searchModels, type ModelMenuItem } from "./search.js"
import { tuiError } from "../error.js"

export type { ModelMenuItem } from "./search.js"
export { searchModels } from "./search.js"

export type ModelMenuProps = {
  models: readonly ModelMenuItem[]
  selectedModelId?: string
  onSelect(model: ModelMenuItem): void
  onClose?(): void
  maxVisibleModels?: number
}

const COLOR = {
  panel: "#202b3c",
  dark: "#111a29",
  highlighted: "#34445d",
  text: "#f0f1f2",
  muted: "#89909b",
  subtle: "#687d98",
  accent: "#b4c1ff",
  success: "#91cba7",
} as const

function contextLabel(tokens?: number): string {
  if (!tokens || tokens <= 0) return ""
  return tokens >= 1_000_000
    ? `${Number((tokens / 1_000_000).toFixed(1))}M ctx`
    : `${Math.round(tokens / 1000)}K ctx`
}

/** Standalone picker. Only accepts model data and emits selected model. */
export function ModelMenu(props: ModelMenuProps): JSX.Element {
  if (new Set(props.models.map((item) => item.model_id)).size !== props.models.length) {
    throw tuiError("create_model_menu", "menu_model requires unique model_id values")
  }

  const [query, setQuery] = createSignal("")
  const [cursor, setCursor] = createSignal(Math.max(
    0, props.models.findIndex((item) => item.model_id === props.selectedModelId),
  ))
  const dimensions = useTerminalDimensions()
  const matched = createMemo(() => searchModels(props.models, query()))
  // Reserve room for the composer and transcript, even in short terminals.
  const panelHeight = createMemo(() => Math.max(10, Math.min(18, dimensions().height - 10)))
  // Each result takes two lines plus an optional provider heading.
  const windowSize = createMemo(() => Math.max(1, Math.min(
    Math.floor(props.maxVisibleModels ?? 9),
    Math.floor((panelHeight() - 8) / 3),
  )))
  const offset = createMemo(() => Math.max(0, Math.min(
    cursor() - Math.floor(windowSize() / 2),
    matched().length - windowSize(),
  )))
  const visible = createMemo(() => matched().slice(offset(), offset() + windowSize()))
  let input: InputRenderable | undefined

  onMount(() => input?.focus())

  useKeyboard((key) => {
    if (key.name !== "escape") return
    key.preventDefault()
    props.onClose?.()
  })

  const handleKey = (key: KeyEvent) => {
    if (key.name !== "down" && key.name !== "up") return
    key.preventDefault()
    key.stopPropagation()
    const length = matched().length
    if (length === 0) return
    setCursor((old) => (old + (key.name === "down" ? 1 : -1) + length) % length)
  }

  return (
    <box id="menu-model-panel" width="100%" maxHeight={panelHeight()} flexDirection="column"
      backgroundColor={COLOR.panel} border={["left", "right"]} borderColor={COLOR.subtle}
      paddingTop={1} paddingBottom={1} paddingLeft={2} paddingRight={2}
    >
      <box flexDirection="row" width="100%" justifyContent="space-between">
        <text fg={COLOR.text} attributes={TextAttributes.BOLD}>Select model</text>
        <text fg={COLOR.muted}>{props.models.length} available</text>
      </box>
      <box flexDirection="row" backgroundColor={COLOR.dark}
        paddingLeft={1} paddingRight={1} marginTop={1} marginBottom={1}
      >
        <text fg={COLOR.accent}>⌕ </text>
        <input id="menu-model-search"
          ref={(value: InputRenderable) => { input = value }}
          width="100%" placeholder="Search name, provider or model ID..."
          textColor={COLOR.text} focusedTextColor={COLOR.text}
          backgroundColor={COLOR.dark} focusedBackgroundColor={COLOR.dark}
          placeholderColor={COLOR.subtle} cursorColor={COLOR.accent}
          onInput={(value) => { setQuery(value); setCursor(0) }}
          onKeyDown={handleKey}
          onSubmit={() => {
            const model = matched()[cursor()]
            if (model) props.onSelect(model)
          }}
        />
      </box>
      <box flexDirection="row" width="100%" justifyContent="space-between" marginBottom={1}>
        <text fg={COLOR.muted}>{matched().length} results</text>
        <Show when={query().length > 0}>
          <text fg={COLOR.subtle}>for "{query()}"</text>
        </Show>
      </box>

      <Show when={matched().length === 0}>
        <box id="menu-model-empty" paddingTop={2} paddingBottom={2}>
          <text fg={COLOR.muted}>No matching models. Try another search.</text>
        </box>
      </Show>
      <Show when={matched().length > 0}>
        <For each={visible()}>
          {(model, index) => {
            const position = () => offset() + index()
            const focused = () => cursor() === position()
            const current = () => props.selectedModelId === model.model_id
            const showProvider = () => index() === 0 || visible()[index() - 1]?.provider !== model.provider
            return (
              <box flexDirection="column" width="100%">
                <Show when={showProvider()}>
                  <text fg={COLOR.accent} attributes={TextAttributes.BOLD}
                    marginTop={index() === 0 ? 0 : 1}>{model.provider.toUpperCase()}</text>
                </Show>
                <box id={`menu-model-item-${model.model_id}`}
                  width="100%" flexDirection="row" gap={1} minHeight={2}
                  backgroundColor={focused() ? COLOR.highlighted : COLOR.panel}
                  paddingLeft={1} paddingRight={1}
                  onMouseUp={(event: MouseEvent) => {
                    if (event.button !== 0) return
                    event.preventDefault()
                    event.stopPropagation()
                    props.onSelect(model)
                  }}
                >
                  <box width={1} flexShrink={0}>
                    <text fg={focused() ? COLOR.accent : COLOR.subtle}>
                      {focused() ? "❯" : " "}
                    </text>
                  </box>
                  <box flexDirection="column" flexGrow={1}>
                    <box flexDirection="row" gap={1}>
                      <text fg={COLOR.text} attributes={focused() ? TextAttributes.BOLD : 0}>
                        {model.name}
                      </text>
                      <Show when={current()}><text fg={COLOR.success}>✓ Current</text></Show>
                    </box>
                    <text fg={COLOR.muted}>{model.model_id}</text>
                  </box>
                  <Show when={Boolean(model.context_limit)}>
                    <text fg={COLOR.muted}>{contextLabel(model.context_limit)}</text>
                  </Show>
                </box>
              </box>
            )
          }}
        </For>
      </Show>
      <Show when={matched().length > windowSize()}>
        <text fg={COLOR.subtle}>
          {`${offset() + 1}–${Math.min(offset() + windowSize(), matched().length)} of ${matched().length}`}
        </text>
      </Show>
      <box border={["top"]} borderColor={COLOR.subtle} paddingTop={1}>
        <text fg={COLOR.muted}>↑↓ Navigate   Enter Select   Esc Close   ·   Type to search</text>
      </box>
    </box>
  )
}
