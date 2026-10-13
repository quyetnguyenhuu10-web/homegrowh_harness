/** @jsxImportSource @opentui/solid */
import { EmbeddedTerminalRenderable, type EmbeddedTerminalDataSource } from "@opentui/core"
import { extend } from "@opentui/solid"
import { onCleanup, onMount } from "solid-js"
import type { TerminalDisplayBuffer, TerminalRequestBuffer } from "./types.js"

declare module "@opentui/solid" {
  interface OpenTUIComponents {
    hh_embedded_terminal: typeof EmbeddedTerminalRenderable
  }
}

// The library-owned native Ghostty emulator, not a custom ANSI parser.
extend({ hh_embedded_terminal: EmbeddedTerminalRenderable })

export type TerminalEmulatorOptions = {
  terminalId: string
  requestBuffer: TerminalRequestBuffer
  displayBuffer: TerminalDisplayBuffer
}

/** A live view of the selected PTY. The Host never replays old output.
 * Detaching or remounting this view never stops the native terminal.
 */
export function TerminalEmulator(props: TerminalEmulatorOptions) {
  let emulator: EmbeddedTerminalRenderable | undefined
  const pending: Uint8Array[] = []

  const attach = (instance: EmbeddedTerminalRenderable) => {
    emulator = instance
    for (const bytes of pending) instance.write(bytes)
    pending.length = 0
  }
  const input = (bytes: Uint8Array, source: EmbeddedTerminalDataSource) => {
    props.requestBuffer.push({
      type: "input", terminalId: props.terminalId, bytes: Uint8Array.from(bytes), source,
    })
  }
  const resize = (columns: number, rows: number) => {
    if (!Number.isSafeInteger(columns) || !Number.isSafeInteger(rows)) return
    if (columns < 1 || rows < 1) return
    props.requestBuffer.push({ type: "resize", terminalId: props.terminalId, columns, rows })
  }

  onMount(() => {
    const unsubscribe = props.displayBuffer.subscribe(event => {
      if (event.type !== "output" || event.terminalId !== props.terminalId) return
      if (emulator) emulator.write(event.bytes)
      else pending.push(Uint8Array.from(event.bytes))
    })
    // Only subscribe to new live output for this existing ConPTY.
    props.requestBuffer.push({ type: "attach", terminalId: props.terminalId })
    onCleanup(() => {
      unsubscribe()
      props.requestBuffer.push({ type: "detach", terminalId: props.terminalId })
    })
  })

  return (
    <box width="100%" height="100%" flexGrow={1}
      onMouseUp={() => emulator?.focus()}>
      <hh_embedded_terminal
        id={`hh-terminal-${props.terminalId}`}
        ref={attach}
        width="100%" height="100%"
        onData={input}
        onTerminalResize={resize}
        onMouseDown={() => emulator?.focus()}
      />
    </box>
  )
}
