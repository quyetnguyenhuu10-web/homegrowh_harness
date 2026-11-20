import { randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { parse } from "smol-toml";

export const DATA_DIR = process.env.ANTIGRAVITY_GATEWAY_DATA_DIR || join(homedir(), ".homegrowh", "antigravity");
export const CREDENTIAL_ID = "antigravity/local";
const KEY_FILE = "local_key.dpapi";

function dpapi(script: string, directory: string, input?: string): string {
  if (process.platform !== "win32") throw new Error("Antigravity local key requires Windows DPAPI");
  try {
    return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      env: { ...process.env, HH_ANTIGRAVITY_KEY_DIR: directory },
      input, encoding: "utf8", windowsHide: true, timeout: 15000, maxBuffer: 4096,
    });
  } catch (cause: any) {
    // stdout, stderr and the raw exception can contain decrypted material.
    throw { source: "antigravity", operation: "dpapi_local_key", type: "system_error",
      message: "Windows DPAPI could not protect or read the local gateway key",
      data: [{ api: "powershell.exe", file: join(directory, KEY_FILE), code: cause.code ?? null,
        exit_code: cause.status ?? null, redacted_fields: ["stdout", "stderr", "output", "message"] }], causes: [] };
  }
}

export function readLocalKey(directory = DATA_DIR) {
  if (!existsSync(join(directory, KEY_FILE))) return null;
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $bytes = [IO.File]::ReadAllBytes((Join-Path $env:HH_ANTIGRAVITY_KEY_DIR 'local_key.dpapi'))
    $plain = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    try { [Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain)) }
    finally { [Array]::Clear($plain, 0, $plain.Length) }
  `;
  const key = dpapi(script, directory);
  if (key.length < 32) throw new Error("Invalid Antigravity local gateway key");
  return key;
}

async function saveLocalKey(key: string, directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $plain = [Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd())
    try {
      $sealed = [Security.Cryptography.ProtectedData]::Protect($plain, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
      [IO.File]::WriteAllBytes((Join-Path $env:HH_ANTIGRAVITY_KEY_DIR 'local_key.dpapi'), $sealed)
    } finally { [Array]::Clear($plain, 0, $plain.Length) }
  `;
  dpapi(script, directory, key);
}

function nativeCredentialCommand() {
  const config = process.env.HH_RUNTIME_CONFIG_PATH;
  if (!config || !isAbsolute(config))
    throw new Error("Host runtime configuration (HH_RUNTIME_CONFIG_PATH) is unavailable");
  const runtime = parse(readFileSync(config, "utf8")).runtime as {
    credential_executable?: { path?: string; arguments?: unknown[] };
  } | undefined;
  const value = runtime?.credential_executable;
  if (!value || typeof value.path !== "string" || !value.path.trim() ||
      !Array.isArray(value.arguments) || !value.arguments.every((arg: unknown) => typeof arg === "string"))
    throw new Error("runtimev2.toml has no credential executable");
  return { executable: resolve(dirname(config), value.path), args: value.arguments };
}

export async function syncHostCredential(key: string): Promise<void> {
  const { executable, args } = nativeCredentialCommand();
  await new Promise<void>((done, reject) => {
    const child = spawn(executable, args, {
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true, timeout: 20000,
    });
    let output = "", stderrPresent = false;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => { output += chunk; if (output.length > 100000) child.kill(); });
    child.stderr.on("data", () => { stderrPresent = true; });
    child.on("error", (cause: NodeJS.ErrnoException) => reject({ source: "antigravity", operation: "store_harness_credential",
      type: "system_error", message: "Native credential process failed",
      data: [{ api: "spawn", executable, code: cause.code ?? null }], causes: [] }));
    child.stdin.on("error", () => {});
    child.once("close", code => {
      let result;
      try { result = JSON.parse(output); } catch { /* Never expose malformed stdout. */ }
      if (code === 0 && result?.value === true && result?.error?.type === "success") done();
      else reject({ source: "antigravity", operation: "store_harness_credential", type: "protocol_error",
        message: "Native credential store rejected antigravity/local",
        data: [{ api: "credential", executable, exit_code: code, stderr_present: stderrPresent,
          redacted_fields: ["stdout", "stderr"] }], causes: [] });
    });
    child.stdin.end(JSON.stringify({ operation: "set", signature: CREDENTIAL_ID, value: key }));
  });
}

export async function ensureLocalCredential(directory = DATA_DIR) {
  let key = readLocalKey(directory);
  const created = !key;
  if (!key) {
    key = randomBytes(32).toString("base64url");
    await saveLocalKey(key, directory);
  }
  // Also repair missing/stale Credential Manager entries after reinstall.
  await syncHostCredential(key);
  if (readLocalKey(directory) !== key) throw new Error("DPAPI gateway key round-trip mismatch");
  return { created, credential_id: CREDENTIAL_ID };
}

export function hasLocalKey(directory = DATA_DIR) {
  return existsSync(join(directory, KEY_FILE));
}
