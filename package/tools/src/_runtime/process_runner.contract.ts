/** Declaration-only contract extracted from process_runner.ts. Runtime APIs remain in their original owner. */

export interface ProcessRunRequest {
  executable: string;
  args: readonly string[];
  cwd: string;
  timeoutMs: number;
  stdin?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Optional bounded tail capture for commands with potentially unbounded output. */
  maxOutputBytes?: number;
}

export interface ProcessRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  terminated: boolean;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
}

export interface ProcessFailure {
  code: "process_timeout";
  message: string;
}
