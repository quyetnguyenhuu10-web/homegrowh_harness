import type {
  MutableTerminalDisplayBuffer, TerminalDisplayEvent, TerminalInfo,
  TerminalRequest, TerminalRequestBuffer,
} from "./types.js"

/** For demos and tests. Production Host can supply its own buffer adapter. */
export function createTerminalRequestBuffer(
  listener?: (request: TerminalRequest) => void,
): TerminalRequestBuffer & { subscribe(callback: (request: TerminalRequest) => void): () => void } {
  const listeners = new Set<(request: TerminalRequest) => void>()
  if (listener) listeners.add(listener)
  return {
    push(request) {
      for (const callback of listeners) callback(request)
    },
    subscribe(callback) {
      listeners.add(callback)
      return () => listeners.delete(callback)
    },
  }
}

/** Only terminal metadata is retained. PTY bytes are never saved here:
 * the emulator owns the ephemeral screen for this attachment.
 */
export function createTerminalDisplayBuffer(initial: readonly TerminalInfo[] = []): MutableTerminalDisplayBuffer {
  let terminals = [...initial]
  const listeners = new Set<(event: TerminalDisplayEvent) => void>()
  return {
    snapshot: () => terminals,
    subscribe(callback) {
      listeners.add(callback)
      return () => listeners.delete(callback)
    },
    push(event) {
      if (event.type === "replace") terminals = [...event.terminals]
      else if (event.type === "upsert") {
        const index = terminals.findIndex(item => item.terminalId === event.terminal.terminalId)
        if (index === -1) terminals = [...terminals, event.terminal]
        else terminals = terminals.map(item => item.terminalId === event.terminal.terminalId ? event.terminal : item)
      } else if (event.type === "remove") terminals = terminals.filter(item => item.terminalId !== event.terminalId)
      for (const callback of listeners) callback(event)
    },
  }
}
