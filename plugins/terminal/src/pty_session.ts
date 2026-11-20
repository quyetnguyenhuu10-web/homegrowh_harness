import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as ptyImport from "node-pty";
import nodePtyPackageMetadata from "node-pty/package.json" with { type: "json" };
import type {
  PtyModule, PtyProcess, PtySubscription, TerminalSessionOptions,
  TerminalSessionState, WindowsLifecycle, WindowsPtyAgent,
} from "./pty.contract.js";
export type { TerminalSessionOptions, TerminalSessionState, TerminalSessionExitEvent } from "./pty.contract.js";

const pty: unknown = ptyImport;


const SUPPORTED_NODE_PTY_VERSION = "1.1.0";
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const DEFAULT_NAME = "xterm-256color";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function assertPtyModule(value: unknown): asserts value is PtyModule {
  if (!record(value) || typeof value.spawn !== "function") {
    throw new TypeError("node-pty module must provide spawn().");
  }
}

function assertSupportedNodePtyVersion(): void {
  const version = record(nodePtyPackageMetadata) ? nodePtyPackageMetadata.version : undefined;
  if (version !== SUPPORTED_NODE_PTY_VERSION) {
    throw new Error(`Unsupported node-pty version ${String(version)}; expected ${SUPPORTED_NODE_PTY_VERSION}.`);
  }
}

function assertPositiveInteger(value: unknown, fieldName: string): asserts value is number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${fieldName} must be a positive integer.`);
  }
}

function normalizeEnvironment(environment: Record<string, unknown>): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [name, value] of Object.entries(environment)) {
    if (value === undefined) continue;
    if (value === null) normalized[name] = "null";
    else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
      normalized[name] = String(value);
    } else throw new TypeError(`Terminal environment value for ${name} must be a scalar.`);
  }
  return normalized;
}

function resolvePowerShellExecutable(): string {
  const lookup = spawnSync("where.exe", ["pwsh.exe"], { encoding: "utf8", windowsHide: true });
  if (lookup.error) {
    throw new Error("Unable to resolve PowerShell 7 with where.exe.", { cause: lookup.error });
  }
  const executable = lookup.stdout.split(/\r?\n/u).map(entry => entry.trim())
    .find(entry => entry.length > 0 && fs.existsSync(entry));
  if (lookup.status !== 0 || !executable) {
    throw Object.assign(new Error("PowerShell 7 (pwsh.exe) is required for the integrated terminal."), {
      api: "where.exe", status: lookup.status, signal: lookup.signal,
      stdout: lookup.stdout, stderr: lookup.stderr,
    });
  }
  return executable;
}

function assertWindowsAgent(value: unknown): asserts value is WindowsPtyAgent {
  if (!record(value) || typeof value["_innerPid"] !== "number" ||
      !Number.isInteger(value["_innerPid"]) || value["_innerPid"] <= 0) {
    throw new Error("node-pty Windows lifecycle contract is missing _agent._innerPid.");
  }
  if (typeof value["_getConsoleProcessList"] !== "function") {
    throw new Error("node-pty Windows lifecycle contract is missing _agent._getConsoleProcessList().");
  }
  const worker = value["_conoutSocketWorker"];
  if (!record(worker) || typeof worker.dispose !== "function") {
    throw new Error("node-pty Windows lifecycle contract is missing _agent._conoutSocketWorker.dispose().");
  }
}

function isProcessAlive(processId: number): boolean {
  try { process.kill(processId, 0); return true; }
  catch (error) {
    if (record(error) && error.code === "ESRCH") return false;
    throw error;
  }
}

function createWindowsLifecycle(terminal: PtyProcess): WindowsLifecycle | null {
  if (process.platform !== "win32") return null;
  const agent: unknown = Reflect.get(terminal, "_agent");
  assertWindowsAgent(agent);
  return {
    disposeConoutAfterExit(): void { agent["_conoutSocketWorker"].dispose(); },
    killProcessTree(): void {
      const taskkill = spawnSync("taskkill.exe", ["/PID", String(agent["_innerPid"]), "/T", "/F"], {
        encoding: "utf8", windowsHide: true,
      });
      if (taskkill.error) {
        throw new Error("Failed to start taskkill.exe for the terminal process tree.", { cause: taskkill.error });
      }
      if (taskkill.status !== 0 && isProcessAlive(agent["_innerPid"])) {
        throw Object.assign(new Error(`taskkill.exe failed for terminal PID ${agent["_innerPid"]} ` +
          `with status ${String(taskkill.status)}. stdout: ${taskkill.stdout.trim()} stderr: ${taskkill.stderr.trim()}`), {
          api: "taskkill.exe", pid: agent["_innerPid"], status: taskkill.status,
          signal: taskkill.signal, stdout: taskkill.stdout, stderr: taskkill.stderr,
        });
      }
      const originalGetConsoleProcessList = agent["_getConsoleProcessList"];
      agent["_getConsoleProcessList"] = () => Promise.resolve([]);
      const failures: unknown[] = [];
      try { terminal.kill(); }
      catch (cause) { failures.push(cause); }
      finally { agent["_getConsoleProcessList"] = originalGetConsoleProcessList; }
      try { agent["_conoutSocketWorker"].dispose(); }
      catch (cause) { failures.push(cause); }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, "Terminal native close and output-worker cleanup failed.");
    },
  };
}

export class TerminalSession {
  state: TerminalSessionState;
  readonly executable: string;
  private readonly ptyProcess: PtyProcess;
  private readonly windowsLifecycle: WindowsLifecycle | null;
  private dataSubscription!: PtySubscription;
  private exitSubscription!: PtySubscription;

  constructor(options: TerminalSessionOptions) {
    const cols = options.cols ?? DEFAULT_COLS;
    const rows = options.rows ?? DEFAULT_ROWS;
    assertPositiveInteger(cols, "cols");
    assertPositiveInteger(rows, "rows");
    assertSupportedNodePtyVersion();
    assertPtyModule(pty);
    this.state = "running";
    this.executable = resolvePowerShellExecutable();
    this.ptyProcess = pty.spawn(this.executable, ["-NoLogo"], {
      name: DEFAULT_NAME, cols, rows, cwd: options.cwd,
      env: normalizeEnvironment(options.env ?? process.env), useConpty: process.platform === "win32",
    });
    try { this.windowsLifecycle = createWindowsLifecycle(this.ptyProcess); }
    catch (cause) {
      const cleanupFailures: unknown[] = [];
      try { this.ptyProcess.kill(); }
      catch (cleanup) { cleanupFailures.push(cleanup); }
      if (cleanupFailures.length > 0) {
        throw new AggregateError(cleanupFailures, "Terminal startup and cleanup failed.", { cause });
      }
      throw cause;
    }
    this.dataSubscription = this.ptyProcess.onData(data => options.onData(data));
    this.exitSubscription = this.ptyProcess.onExit(event => {
      this.state = "exited";
      try {
        this.windowsLifecycle?.disposeConoutAfterExit();
        options.onExit({ exitCode: event.exitCode, signal: event.signal });
      } finally {
        queueMicrotask(() => { this.dataSubscription.dispose(); this.exitSubscription.dispose(); });
      }
    });
  }

  get processId(): number { return this.ptyProcess.pid; }
  get cols(): number { return this.ptyProcess.cols; }
  get rows(): number { return this.ptyProcess.rows; }
  write(data: string): void { if (this.state === "running") this.ptyProcess.write(data); }
  resize(cols: number, rows: number): void {
    if (this.state !== "running") return;
    assertPositiveInteger(cols, "cols"); assertPositiveInteger(rows, "rows");
    this.ptyProcess.resize(cols, rows);
  }
  pause(): void { if (this.state === "running") this.ptyProcess.pause(); }
  resume(): void { if (this.state === "running") this.ptyProcess.resume(); }
  kill(): void {
    if (this.state !== "running") return;
    this.state = "terminating";
    try {
      if (this.windowsLifecycle) this.windowsLifecycle.killProcessTree();
      else this.ptyProcess.kill();
    } catch (error) { this.state = "running"; throw error; }
  }
  dispose(): void {
    if (this.state === "running") { this.kill(); return; }
    if (this.state === "exited") {
      this.windowsLifecycle?.disposeConoutAfterExit();
      this.dataSubscription.dispose(); this.exitSubscription.dispose();
    }
  }
}
