/** @jsxImportSource @opentui/solid */

import type { KeyEvent, MouseEvent, SelectRenderable, TextareaRenderable } from "@opentui/core"
import type { JSX } from "@opentui/solid"
import { For, Show, createSignal, onCleanup, onMount } from "solid-js"

import type {
  ChatComposerContextWindowItem,
  ChatComposerItem,
  ChatComposerOption,
  ChatContextUsage,
  ChatInputBuffer,
} from "./types.js"
import { CHAT_THEME } from "./theme.js"
import { tuiError } from "../error.js"

function validateComposerItems(items: readonly ChatComposerItem[]): void {
  const ids = new Set<string>()
  for (const item of items) {
    if (item.kind === "context_window") {
      const usage = item.usageBuffer.value()
      if (usage.used !== null && (!Number.isFinite(usage.used) || usage.used < 0)) {
        throw tuiError("validate_composer", "context window current must be a non-negative finite number", [{ used: usage.used }])
      }
      if (!Number.isFinite(usage.limit) || usage.limit <= 0) {
        throw tuiError("validate_composer", "context window limit must be a non-negative finite number", [{ limit: usage.limit }])
      }
      continue
    }
    if (item.id.length === 0) throw tuiError("validate_composer", "composer item id must not be empty")
    if (ids.has(item.id)) throw tuiError("validate_composer", "duplicate composer item id", [{ id: item.id }])
    ids.add(item.id)
    if (item.kind === "model") {
      if (item.models.length === 0) throw tuiError("validate_composer", "composer model item must contain models", [{ id: item.id }])
      if (new Set(item.models.map((model) => model.model_id)).size !== item.models.length) {
        throw tuiError("validate_composer", "duplicate composer model id", [{ id: item.id }])
      }
    } else if (!item.dependsOn && item.options.length === 0) {
      throw tuiError("validate_composer", "composer item must contain options", [{ id: item.id }])
    }
    if (item.dependsOn) {
      if (!ids.has(item.dependsOn.id)) throw tuiError("validate_composer", "dependent composer item requires an earlier select", [{ id: item.id, dependsOn: item.dependsOn.id }])
      for (const [value, choices] of Object.entries(item.dependsOn.optionsByValue)) {
        if (!Array.isArray(choices) || choices.length === 0) {
          throw tuiError("validate_composer", "dependent composer options must not be empty", [{ id: item.id, value }])
        }
        const selected = item.dependsOn.selectedIndexByValue?.[value] ?? 0
        if (!Number.isInteger(selected) || selected < 0 || selected >= choices.length) {
          throw tuiError("validate_composer", "dependent composer selectedIndex is out of range", [{ id: item.id, value, selected }])
        }
      }
    }
    const selected = item.selectedIndex ?? 0
    if (!Number.isInteger(selected) || selected < 0
      || (!item.dependsOn && selected >= (item.kind === "model" ? item.models.length : item.options.length))) {
      throw tuiError("validate_composer", "composer item selectedIndex is out of range", [{ id: item.id, selected }])
    }
  }
}

export type ChatComposerProps = {
  composerItems?: readonly ChatComposerItem[]
  placeholder?: string
  inputBuffer: ChatInputBuffer
  pinToBottom(): void
  onPageUp(): boolean
  onPageDown(): boolean
  onModelMenuChange(menu: ChatComposerModelMenuRequest | null): void
}

/** The composer owns the selection; ChatContainer owns the floating picker. */
export type ChatComposerModelMenuRequest = {
  models: readonly import("../menu_model/search.js").ModelMenuItem[]
  selectedModelId: string
  select(modelId: string): void
  close(): void
}

/** Owns composer selection, menu interactions, key bindings and input emission. */
export function ChatComposer(options: ChatComposerProps): JSX.Element {
  const composerItems = options.composerItems ?? []
  validateComposerItems(composerItems)
  const resolvedOptions = (itemIndex: number, indexes: readonly number[]): readonly ChatComposerOption[] => {
    const item = composerItems[itemIndex]
    if (item.kind === "context_window") return []
    if (item.kind === "model") {
      return item.models.map((model) => ({ label: model.name, value: model.model_id }))
    }
    if (!item.dependsOn) return item.options
    const parentIndex = composerItems.findIndex((candidate) =>
      candidate.kind !== "context_window" && candidate.id === item.dependsOn!.id)
    if (parentIndex < 0) return []
    const parent = composerItems[parentIndex]
    if (parent.kind === "context_window") return []
    const parentOptions = resolvedOptions(parentIndex, indexes)
    const selectedParent = parentOptions[indexes[parentIndex] ?? 0]
    const key = String(selectedParent?.value)
    return Object.hasOwn(item.dependsOn.optionsByValue, key)
      ? item.dependsOn.optionsByValue[key] : []
  }
  const defaultIndex = (itemIndex: number, indexes: readonly number[]): number => {
    const item = composerItems[itemIndex]!
    if (item.kind === "context_window") return 0
    if (!item.dependsOn) return item.selectedIndex ?? 0
    const parentIndex = composerItems.findIndex((candidate) =>
      candidate.kind !== "context_window" && candidate.id === item.dependsOn!.id)
    const parentOptions = resolvedOptions(parentIndex, indexes)
    const parentValue = parentOptions[indexes[parentIndex] ?? 0]?.value
    const defaults = item.dependsOn.selectedIndexByValue
    const key = String(parentValue)
    return defaults !== undefined && Object.hasOwn(defaults, key) ? defaults[key] : 0
  }
  const initialIndexes: number[] = []
  for (let index = 0; index < composerItems.length; index++) {
    initialIndexes.push(defaultIndex(index, initialIndexes))
  }
  const [contextUsageVersion, setContextUsageVersion] = createSignal(0)
  const [selectedIndexes, setSelectedIndexes] = createSignal<number[]>(initialIndexes)
  const [openItem, setOpenItem] = createSignal<number | null>(null)
  let textarea: TextareaRenderable | undefined
  let nextInputId = 1

  const unsubscribeContextUsage = composerItems.flatMap((item) => item.kind === "context_window"
    ? [item.usageBuffer.subscribe(() => setContextUsageVersion((version) => version + 1))]
    : [])
  onCleanup(() => {
    for (const unsubscribe of unsubscribeContextUsage) unsubscribe()
  })

  const contextUsage = (item: ChatComposerContextWindowItem): ChatContextUsage => {
    contextUsageVersion()
    return item.usageBuffer.value()
  }

  onMount(() => textarea?.focus())

  const selectedOption = (itemIndex: number): ChatComposerOption => {
    const selected = resolvedOptions(itemIndex, selectedIndexes())[selectedIndexes()[itemIndex] ?? 0]
    if (!selected) throw tuiError("select_composer_option", "composer item has no selected option", [{ itemIndex }])
    return selected
  }

  const selectableIndexes = () => composerItems.flatMap((item, index) =>
    item.kind === "context_window" || resolvedOptions(index, selectedIndexes()).length === 0 ? [] : [index]
  )

  const openMenu = (itemIndex: number) => {
    if (itemIndex < 0 || itemIndex >= composerItems.length) return
    if (!selectableIndexes().includes(itemIndex)) return
    const item = composerItems[itemIndex]
    setOpenItem(itemIndex)
    textarea?.blur()
    if (item.kind === "model") {
      options.onModelMenuChange({
        models: item.models,
        selectedModelId: String(selectedOption(itemIndex).value),
        select: (modelId) => selectAt(itemIndex, item.models.findIndex((model) => model.model_id === modelId)),
        close: closeMenu,
      })
    } else {
      options.onModelMenuChange(null)
    }
  }

  const closeMenu = () => {
    setOpenItem(null)
    options.onModelMenuChange(null)
    queueMicrotask(() => textarea?.focus())
  }

  const selectAt = (itemIndex: number, selectedIndex: number) => {
    const item = composerItems[itemIndex]
    const choices = resolvedOptions(itemIndex, selectedIndexes())
    if (item.kind === "context_window" || selectedIndex < 0 || selectedIndex >= choices.length) return
    setSelectedIndexes((current) => {
      const next = [...current]
      next[itemIndex] = selectedIndex
      for (let index = itemIndex + 1; index < composerItems.length; index++) {
        const dependent = composerItems[index]
        if (dependent.kind !== "context_window" && dependent.dependsOn?.id === item.id) {
          next[index] = defaultIndex(index, next)
        }
      }
      return next
    })
    closeMenu()
  }

  const moveMenu = (direction: 1 | -1) => {
    const current = openItem()
    const selectable = selectableIndexes()
    if (current === null || selectable.length === 0) return
    const position = selectable.indexOf(current)
    if (position < 0) return
    const next = selectable[(position + direction + selectable.length) % selectable.length]
    openMenu(next)
  }

  const submit = () => {
    const text = textarea?.plainText ?? ""
    if (text.trim().length === 0) return

    const items: Record<string, unknown> = {}
    const indexes = selectedIndexes()
    for (let index = 0; index < composerItems.length; index++) {
      const item = composerItems[index]!
      if (item.kind === "context_window") continue
      const choices = resolvedOptions(index, indexes)
      if (choices.length === 0) continue
      items[item.id] = choices[indexes[index] ?? 0].value
    }

    options.pinToBottom()
    options.inputBuffer.push({
      type: "send",
      id: `chat-input-${nextInputId++}`,
      text,
      items,
    })
    textarea?.clear()
    queueMicrotask(() => textarea?.focus())
  }

  const renderMenu = (): JSX.Element => {
    const itemIndex = openItem()
    if (itemIndex === null) return null
    const item = composerItems[itemIndex]
    if (item.kind === "context_window" || item.kind === "model") return null
    const menuOptions = resolvedOptions(itemIndex, selectedIndexes())
    if (menuOptions.length === 0) return null
    const showDescription = menuOptions.some((option) => Boolean(option.description))
    const linesPerItem = showDescription ? 2 : 1

    return (
      <box
        id="chat-composer-menu"
        width="100%"
        backgroundColor={CHAT_THEME.panel}
        paddingLeft={1}
        paddingRight={1}
        paddingBottom={1}
      >
        <select
          focused={true}
          width="100%"
          height={Math.min(10, Math.max(3, menuOptions.length * 2))}
          options={menuOptions.map((option) => ({
            name: option.label,
            description: option.description ?? "",
            value: option.value,
          }))}
          selectedIndex={selectedIndexes()[itemIndex]}
          showDescription={showDescription}
          wrapSelection={true}
          backgroundColor={CHAT_THEME.panel}
          focusedBackgroundColor={CHAT_THEME.panel}
          textColor={CHAT_THEME.text}
          selectedTextColor={CHAT_THEME.text}
          selectedBackgroundColor={CHAT_THEME.panelFocus}
          descriptionColor={CHAT_THEME.muted}
          selectedDescriptionColor={CHAT_THEME.muted}
          onKeyDown={menuKey}
          onMouseUp={function(this: SelectRenderable, event: MouseEvent) {
            if (event.button !== 0) return

            const visibleItems = Math.max(1, Math.floor(this.height / linesPerItem))
            const selected = selectedIndexes()[itemIndex]!
            const halfVisible = Math.floor(visibleItems / 2)
            const scrollOffset = Math.max(
              0,
              Math.min(
                selected - halfVisible,
                Math.max(0, menuOptions.length - visibleItems),
              ),
            )
            const row = Math.floor((event.y - this.y) / linesPerItem)
            if (row < 0 || row >= visibleItems) return

            event.preventDefault()
            event.stopPropagation()
            selectAt(itemIndex, scrollOffset + row)
          }}
          onSelect={(selectedIndex) => {
            selectAt(itemIndex, selectedIndex)
          }}
        />
      </box>
    )
  }

  const composerKey = (key: KeyEvent) => {
    const selectable = selectableIndexes()
    if (key.name === "tab" && selectable.length > 0) {
      key.preventDefault()
      key.stopPropagation()
      openMenu(key.shift ? selectable.at(-1)! : selectable[0]!)
      return
    }

    if (key.name === "pageup" && options.onPageUp()) {
      key.preventDefault()
      return
    }

    if (key.name === "pagedown" && options.onPageDown()) {
      key.preventDefault()
    }
  }

  const menuKey = (key: KeyEvent) => {
    if (key.name === "escape") {
      key.preventDefault()
      closeMenu()
      return
    }
    if (key.name === "tab") {
      key.preventDefault()
      moveMenu(key.shift ? -1 : 1)
    }
  }

  return (
      <box flexDirection="column" width="100%" flexShrink={0}>
        {renderMenu()}
        <box width="100%" height={6} flexShrink={0} flexDirection="row">
          <box width={1} height="100%" backgroundColor={CHAT_THEME.accent} />
          <box
            flexGrow={1}
            height="100%"
            backgroundColor={CHAT_THEME.panel}
            paddingLeft={2}
            paddingRight={2}
            paddingTop={1}
            paddingBottom={1}
            flexDirection="column"
          >
            <textarea
              ref={(value: TextareaRenderable) => {
                textarea = value
              }}
              focused={openItem() === null}
              width="100%"
              height={3}
              wrapMode="char"
              placeholder={options.placeholder ?? "Nhập tin nhắn..."}
              keyBindings={[
                { name: "return", action: "submit" },
                { name: "kpenter", action: "submit" },
                { name: "linefeed", action: "submit" },
                { name: "return", ctrl: true, action: "newline" },
                { name: "kpenter", ctrl: true, action: "newline" },
              ]}
              textColor={CHAT_THEME.text}
              focusedTextColor={CHAT_THEME.text}
              backgroundColor={CHAT_THEME.panel}
              focusedBackgroundColor={CHAT_THEME.panel}
              cursorColor={CHAT_THEME.text}
              onKeyDown={composerKey}
              onSubmit={submit}
            />

            <Show when={composerItems.length > 0}>
              <box flexDirection="row" width="100%" gap={1}>
                <For each={composerItems}>
                  {(item, itemIndex) => (
                    <Show when={item.kind === "context_window" || selectableIndexes().includes(itemIndex())}>
                    <box
                      id={item.kind === "context_window" ? "chat-composer-context" : `chat-composer-item-${item.id}`}
                      flexDirection="row"
                      onMouseUp={(event: MouseEvent) => {
                        if (item.kind !== "context_window") openMenu(itemIndex())
                        event.preventDefault()
                        event.stopPropagation()
                      }}
                    >
                      <Show when={selectableIndexes().indexOf(itemIndex()) > 0 || (item.kind === "context_window" && itemIndex() > 0)}>
                        <text fg={CHAT_THEME.muted}>· </text>
                      </Show>
                      <Show
                        when={item.kind === "context_window"}
                        fallback={
                          <text fg={CHAT_THEME.muted}>
                            {item.kind === "context_window"
                              ? ""
                              : `${item.label}: ${selectedOption(itemIndex()).label}`}
                          </text>
                        }
                      >
                        <text fg={CHAT_THEME.muted}>
                          {item.kind === "context_window"
                            ? `Context window ${contextUsage(item).used ?? "—"}/${contextUsage(item).limit}`
                            : ""}
                        </text>
                      </Show>
                    </box>
                    </Show>
                  )}
                </For>
              </box>
            </Show>
          </box>
        </box>
      </box>
  )
}
