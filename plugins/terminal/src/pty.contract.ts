export type TerminalSessionState = "running" | "terminating" | "exited";

export type TerminalSessionExitEvent = {
  exitCode: number;
  signal?: number;
};

export type TerminalSessionOptions = {
  cwd?: string;
  cols?: number;
  rows?: number;
  env?: Record<string, unknown>;
  onData(data: string): void;
  onExit(event: TerminalSessionExitEvent): void;
};

export type PtySubscription = { dispose(): void };

export type PtyProcess = {
  readonly pid: number;
  readonly cols: number;
  readonly rows: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  pause(): void;
  resume(): void;
  kill(): void;
  onData(listener: (data: string) => void): PtySubscription;
  onExit(listener: (event: TerminalSessionExitEvent) => void): PtySubscription;
};

export type PtyModule = {
  spawn(executable: string, args: string[], options: {
    name: string;
    cols: number;
    rows: number;
    cwd?: string;
    env: Record<string, string>;
    useConpty: boolean;
  }): PtyProcess;
};

/** Pinned node-pty 1.1.0 private Windows lifecycle contract. */
export type WindowsPtyAgent = {
  _innerPid: number;
  _getConsoleProcessList(): Promise<number[]>;
  _conoutSocketWorker: { dispose(): void };
};

export type WindowsLifecycle = {
  disposeConoutAfterExit(): void;
  killProcessTree(): void;
};
