/** @jsxImportSource @opentui/solid */
import type { JSX } from "@opentui/solid"
import { For, Show, createMemo, createSignal, onCleanup } from "solid-js"
import { TerminalEmulator } from "./emulator.js"
import type { TerminalInfo, TerminalPanelOptions } from "./types.js"

const color = {
  background: "#101318",
  surface: "#171c23",
  selected: "#28313d",
  border: "#353e49",
  text: "#dce4ed",
  muted: "#8995a6",
  green: "#78d59a",
  red: "#f38892",
} as const

/** Right-side panel; independent of ChatContainer, Session V2, and IPC. */
export function TerminalPanel(props: TerminalPanelOptions): JSX.Element {
  const [expanded, setExpanded] = createSignal(props.initiallyExpanded ?? true)
  const [terminals, setTerminals] = createSignal<readonly TerminalInfo[]>(props.displayBuffer.snapshot())
  const [selectedId, setSelectedId] = createSignal<string | null>(null)
  const ids = createMemo(() => terminals().map(item => item.terminalId))
  const current = createMemo(() => {
    const selected = selectedId()
    return selected && ids().includes(selected) ? selected : ids()[0] ?? null
  })

  const unsubscribe = props.displayBuffer.subscribe(event => {
    if (event.type === "output") return
    setTerminals([...props.displayBuffer.snapshot()])
  })
  onCleanup(unsubscribe)

  return (
    <box
      id="hh-terminal-panel"
      width={expanded() ? "43%" : 4}
      minWidth={expanded() ? 36 : 4}
      flexShrink={0}
      height="100%"
      flexDirection="column"
      backgroundColor={color.background}
      border={["left"]}
      borderColor={color.border}
    >
      <box height={2} width="100%" flexDirection="row" alignItems="center" backgroundColor={color.surface}>
        <box id="hh-terminal-toggle" width={4} flexShrink={0} onMouseUp={() => setExpanded(v => !v)}>
          <text fg={color.text}>{expanded() ? " ◀" : " ▶"}</text>
        </box>
        <Show when={expanded()}>
          <text fg={color.text}>Terminal</text>
          <text fg={color.muted}> · {ids().length}</text>
        </Show>
      </box>
      {/* Tabs are scrollable; terminalId is shown unmodified. */}
      <box visible={expanded()} width="100%" height={3} flexShrink={0}>
        <Show when={ids().length > 0}>
          <scrollbox width="100%" height={3} scrollX={true} scrollY={false}
            horizontalScrollbarOptions={{ visible: false }}
            contentOptions={{ flexDirection: "row", flexShrink: 0 }}>
            <For each={terminals()}>{term => (
              <box id={`hh-terminal-tab-${term.terminalId}`} flexShrink={0} paddingX={1} paddingY={1}
                backgroundColor={current() === term.terminalId ? color.selected : color.surface}
                onMouseUp={() => setSelectedId(term.terminalId)}>
                <text fg={term.status === "running" ? color.green
                  : term.status === "failed" ? color.red : color.muted}>
                  {term.status === "running" ? "● " : "○ "}
                </text>
                <text fg={color.text}>{term.terminalId}</text>
              </box>
            )}</For>
          </scrollbox>
        </Show>
      </box>
      <Show when={expanded() && ids().length === 0}>
        <box flexGrow={1} width="100%" alignItems="center" justifyContent="center">
          <text fg={color.muted}>Không có terminal</text>
        </box>
      </Show>
      {/* Only one emulator paints in the panel. View detach does not stop
          ConPTY and a later attach starts a fresh live screen (no replay). */}
      <box width="100%" flexGrow={1} backgroundColor={color.background}>
        <Show keyed when={expanded() ? current() : null}>
          {terminalId => (
            <TerminalEmulator
              terminalId={terminalId}
              requestBuffer={props.requestBuffer}
              displayBuffer={props.displayBuffer}
            />
          )}
        </Show>
      </box>
    </box>
  )
}

/** Only UI composition. Host supplies its own chat element and both buffers. */
export function TerminalWorkspace(props: TerminalPanelOptions & { chat: JSX.Element }): JSX.Element {
  return (
    <box width="100%" height="100%" flexDirection="row">
      <box flexGrow={1} flexShrink={1} minWidth={1} height="100%">{props.chat}</box>
      <TerminalPanel {...props} />
    </box>
  )
}
