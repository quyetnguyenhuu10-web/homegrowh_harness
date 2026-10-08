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

function validateComposerItems(items: readonly ChatComposerItem[]): void {
  const ids = new Set<string>()
  for (const item of items) {
    if (item.kind === "context_window") {
      const usage = item.usageBuffer.value()
      if (usage.used !== null && (!Number.isFinite(usage.used) || usage.used < 0)) {
        throw new Error("context window current must be a non-negative finite number")
      }
      if (!Number.isFinite(usage.limit) || usage.limit <= 0) {
        throw new Error("context window limit must be a non-negative finite number")
      }
      continue
    }
    if (item.id.length === 0) throw new Error("composer item id must not be empty")
    if (ids.has(item.id)) throw new Error(`duplicate composer item id: ${item.id}`)
    ids.add(item.id)
    if (item.options.length === 0) throw new Error(`composer item must contain options: ${item.id}`)
    const selected = item.selectedIndex ?? 0
    if (!Number.isInteger(selected) || selected < 0 || selected >= item.options.length) {
      throw new Error(`composer item selectedIndex is out of range: ${item.id}`)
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
}

/** Owns composer selection, menu interactions, key bindings and input emission. */
export function ChatComposer(options: ChatComposerProps): JSX.Element {
  const composerItems = options.composerItems ?? []
  validateComposerItems(composerItems)
  const [contextUsageVersion, setContextUsageVersion] = createSignal(0)
  const [selectedIndexes, setSelectedIndexes] = createSignal<number[]>(
    composerItems.map((item) => item.kind === "context_window" ? 0 : item.selectedIndex ?? 0),
  )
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
    const item = composerItems[itemIndex]!
    if (item.kind === "context_window") {
      throw new Error("context window item does not have a selected option")
    }
    return item.options[selectedIndexes()[itemIndex]!]!
  }

  const selectableIndexes = () => composerItems.flatMap((item, index) =>
    item.kind === "context_window" ? [] : [index]
  )

  const openMenu = (itemIndex: number) => {
    if (itemIndex < 0 || itemIndex >= composerItems.length) return
    if (composerItems[itemIndex]!.kind === "context_window") return
    setOpenItem(itemIndex)
    textarea?.blur()
  }

  const closeMenu = () => {
    setOpenItem(null)
    queueMicrotask(() => textarea?.focus())
  }

  const moveMenu = (direction: 1 | -1) => {
    const current = openItem()
    const selectable = selectableIndexes()
    if (current === null || selectable.length === 0) return
    const position = selectable.indexOf(current)
    if (position < 0) return
    const next = selectable[(position + direction + selectable.length) % selectable.length]!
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
      items[item.id] = item.options[indexes[index]!]!.value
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
    const item = composerItems[itemIndex]!
    if (item.kind === "context_window") return null
    const showDescription = item.options.some((option) => Boolean(option.description))
    const linesPerItem = showDescription ? 2 : 1

    const selectAt = (selectedIndex: number) => {
      if (selectedIndex < 0 || selectedIndex >= item.options.length) return
      setSelectedIndexes((current) => {
        const next = [...current]
        next[itemIndex] = selectedIndex
        return next
      })
      closeMenu()
    }

    return (
      <box
        width="100%"
        backgroundColor={CHAT_THEME.panel}
        paddingLeft={1}
        paddingRight={1}
        paddingBottom={1}
      >
        <select
          focused={true}
          width="100%"
          height={Math.min(10, Math.max(3, item.options.length * 2))}
          options={item.options.map((option) => ({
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
                Math.max(0, item.options.length - visibleItems),
              ),
            )
            const row = Math.floor((event.y - this.y) / linesPerItem)
            if (row < 0 || row >= visibleItems) return

            event.preventDefault()
            event.stopPropagation()
            selectAt(scrollOffset + row)
          }}
          onSelect={(selectedIndex) => {
            selectAt(selectedIndex)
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
                    <box
                      flexDirection="row"
                      onMouseUp={(event: MouseEvent) => {
                        if (item.kind !== "context_window") openMenu(itemIndex())
                        event.preventDefault()
                        event.stopPropagation()
                      }}
                    >
                      <Show when={itemIndex() > 0}>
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
                  )}
                </For>
              </box>
            </Show>
          </box>
        </box>
      </box>
  )
}
