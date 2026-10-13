import { spawn } from "node:child_process";

export const DEFAULT_TOOL_PROCESS_TIMEOUT_MS = 120_000;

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

export function processFailure(result: ProcessRunResult): ProcessFailure | null {
  return result.timedOut
    ? {
        code: "process_timeout",
        message: "Tool process timed out.",
      }
    : null;
}

/** Starts the requested tool process directly. Sandbox ownership belongs to the
 * caller/runtime layer; this adapter does not discover or invoke a broker. */
export function runProcess(request: ProcessRunRequest): Promise<ProcessRunResult> {
  if (!Number.isInteger(request.timeoutMs) || request.timeoutMs <= 0) {
    return Promise.reject(new Error("timeoutMs must be a positive integer"));
  }
  if (request.signal?.aborted) {
    return Promise.reject(new Error("Tool process aborted"));
  }
  if (request.maxOutputBytes !== undefined && (!Number.isInteger(request.maxOutputBytes) || request.maxOutputBytes <= 0)) {
    return Promise.reject(new Error("maxOutputBytes must be a positive integer"));
  }

  return new Promise((resolvePromise, reject) => {
    const child = spawn(request.executable, [...request.args], {
      cwd: request.cwd,
      env: request.env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    const collect = (chunks: Buffer[], chunk: Buffer, stdoutChannel: boolean): void => {
      const max = request.maxOutputBytes;
      chunks.push(Buffer.from(chunk));
      let length = (stdoutChannel ? stdoutBytes : stderrBytes) + chunk.length;
      if (max !== undefined && length > max) {
        if (stdoutChannel) stdoutTruncated = true;
        else stderrTruncated = true;
        while (length > max && chunks.length > 0) {
          const first = chunks[0];
          const excess = length - max;
          if (first.length <= excess) {
            chunks.shift();
            length -= first.length;
          } else {
            chunks[0] = first.subarray(excess);
            length = max;
          }
        }
      }
      if (stdoutChannel) stdoutBytes = length;
      else stderrBytes = length;
    };
    let timedOut = false;
    let terminated = false;
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
    };

    const finishReject = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const onAbort = (): void => {
      terminated = child.kill();
      finishReject(new Error("Tool process aborted"));
    };

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      terminated = child.kill();
    }, request.timeoutMs);

    request.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => collect(stdout, chunk, true));
    child.stderr?.on("data", (chunk: Buffer) => collect(stderr, chunk, false));
    child.once("error", (error) => finishReject(error));
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise({
        code,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        timedOut,
        terminated,
        stdoutTruncated,
        stderrTruncated,
      });
    });

    child.stdin?.end(request.stdin ?? "");
  });
}
