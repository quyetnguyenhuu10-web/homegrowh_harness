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
}

export interface ProcessRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  terminated: boolean;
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

  return new Promise((resolvePromise, reject) => {
    const child = spawn(request.executable, [...request.args], {
      cwd: request.cwd,
      env: request.env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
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
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(Buffer.from(chunk)));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(Buffer.from(chunk)));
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
      });
    });

    child.stdin?.end(request.stdin ?? "");
  });
}
