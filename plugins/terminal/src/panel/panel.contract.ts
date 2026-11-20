import type { Terminal } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
export interface TerminalTab {
  terminal: Terminal; fit: FitAddon; viewport: HTMLDivElement; item: HTMLDivElement;
  button: HTMLButtonElement; controller: AbortController; messageUrl: string; queue: Promise<void>; queuedBytes: number; failed: boolean; ready: boolean; exited: boolean; closed: boolean; status: string;
}
