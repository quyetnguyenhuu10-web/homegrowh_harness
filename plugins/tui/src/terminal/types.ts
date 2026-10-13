/** UI-only contract. Host translates these requests to its runtime IPC. */
export type TerminalInfo = {
  terminalId: string
  pid?: number
  status: "starting" | "running" | "exited" | "failed" | "killed"
}

export type TerminalRequest =
  | { type: "attach"; terminalId: string }
  | { type: "detach"; terminalId: string }
  | { type: "input"; terminalId: string; bytes: Uint8Array; source: "input" | "response" }
  | { type: "resize"; terminalId: string; columns: number; rows: number }

/** Independent from ChatInputBuffer / Send, and deliberately fire-and-forget. */
export type TerminalRequestBuffer = {
  push(request: TerminalRequest): void
}

export type TerminalDisplayEvent =
  | { type: "replace"; terminals: readonly TerminalInfo[] }
  | { type: "upsert"; terminal: TerminalInfo }
  | { type: "remove"; terminalId: string }
  | { type: "output"; terminalId: string; bytes: Uint8Array }

export type TerminalDisplayBuffer = {
  snapshot(): readonly TerminalInfo[]
  subscribe(listener: (event: TerminalDisplayEvent) => void): () => void
}

export type MutableTerminalDisplayBuffer = TerminalDisplayBuffer & {
  push(event: TerminalDisplayEvent): void
}

export type TerminalPanelOptions = {
  requestBuffer: TerminalRequestBuffer
  displayBuffer: TerminalDisplayBuffer
  /** Expanded by default. Panel layout state is local to this UI. */
  initiallyExpanded?: boolean
}
