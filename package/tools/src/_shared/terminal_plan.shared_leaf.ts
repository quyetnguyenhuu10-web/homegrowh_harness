// @shared-leaf-reason: Standalone Terminal Public entry, aggregate Tools Public entry and registry Public entry all need the identical five native terminal identities and fail-closed Session-only policy.
// @shared-leaf-alternatives: Having one Public module import another violates ownership; copying terminal names and native-sandbox denial into all three independently risks unauthorized process execution or divergent tool identities.
/** Declarative terminal identities. Native Session, not Node, is their owner. */
export const TERMINAL_TOOL_NAMES = [
  "TerminalRun", "TerminalInput", "TerminalManager", "TerminalList", "TerminalKill",
] as const;

/** The executable fallback never creates a process outside Session V2. */
export function terminalMissingSession(toolName: string) {
  return {
    ok: false,
    error: {
      source: toolName, operation: "invoke", type: "missing_session",
      message: "Terminal tools require Session to manage sandbox and terminal IPC",
      data: [], causes: [],
    },
  };
}
