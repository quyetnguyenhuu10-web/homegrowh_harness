import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_DATA_DIR } from "./config.mjs";

const FILENAME = "local_key.dpapi";

function windowsPowerShell(script, directory, input) {
  if (process.platform !== "win32") {
    throw new Error("Persistent local gateway key currently requires Windows DPAPI");
  }
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, HH_GATEWAY_KEY_DIR: directory },
    input,
    encoding: "utf8",
    windowsHide: true,
    timeout: 15000,
    maxBuffer: 4096,
  });
}

export function readLocalApiKey(directory = process.env.CODEX_GATEWAY_DATA_DIR || DEFAULT_DATA_DIR) {
  if (!existsSync(join(directory, FILENAME))) return null;
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $path = Join-Path $env:HH_GATEWAY_KEY_DIR 'local_key.dpapi'
    $bytes = [IO.File]::ReadAllBytes($path)
    $plain = [System.Security.Cryptography.ProtectedData]::Unprotect(
      $bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
    try { [Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain)) }
    finally { [Array]::Clear($plain, 0, $plain.Length) }
  `;
  const key = windowsPowerShell(script, directory);
  if (key.length < 32) throw new Error("Stored Codex gateway API key is invalid");
  return key;
}

export async function writeLocalApiKey(apiKey, directory = process.env.CODEX_GATEWAY_DATA_DIR || DEFAULT_DATA_DIR) {
  if (typeof apiKey !== "string" || apiKey.length < 32) {
    throw new Error("Codex gateway API key must have at least 32 characters");
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // The secret is supplied on stdin, never in process arguments, shell
  // history, environment variables or a plaintext file.
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $key = [Console]::In.ReadToEnd()
    $plain = [Text.Encoding]::UTF8.GetBytes($key)
    try {
      $sealed = [System.Security.Cryptography.ProtectedData]::Protect(
        $plain, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
      $path = Join-Path $env:HH_GATEWAY_KEY_DIR 'local_key.dpapi'
      [IO.File]::WriteAllBytes($path, $sealed)
    } finally { [Array]::Clear($plain, 0, $plain.Length) }
  `;
  windowsPowerShell(script, directory, apiKey);
}
