import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { resolve, join } from "node:path";
import { DEFAULT_HOME, CREDENTIAL_ID } from "./config.mjs";
import { installedExecutable } from "../../../scripts/runtime-install.mjs";

export function dpapi(mode, value) {
  if (process.platform !== "win32") throw new Error("Windows DPAPI required for local ChatGPT Web credential");
  const script = mode === "encrypt"
    ? `$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;$b=[Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd());try{$e=[Security.Cryptography.ProtectedData]::Protect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);[Console]::Write([Convert]::ToBase64String($e))}finally{[Array]::Clear($b,0,$b.Length)}`
    : `$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;$b=[Convert]::FromBase64String([Console]::In.ReadToEnd());$p=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);try{[Console]::Write([Text.Encoding]::UTF8.GetString($p))}finally{[Array]::Clear($p,0,$p.Length)}`;
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    input: value, encoding: "utf8", windowsHide: true, maxBuffer: 1024 * 1024,
  });
}

export function readProxyKey(home = DEFAULT_HOME) {
  const path = join(home, "local-key.dpapi");
  if (!existsSync(path)) return null;
  const key = dpapi("decrypt", readFileSync(path, "utf8"));
  if (!/^[A-Za-z0-9_-]{40,}$/.test(key)) throw new Error("Stored ChatGPT Web proxy key is invalid");
  return key;
}

export async function writeProxyKey(key, home = DEFAULT_HOME) {
  if (!/^[A-Za-z0-9_-]{40,}$/.test(key)) throw new TypeError("Invalid proxy key");
  await mkdir(home, { recursive: true, mode: 0o700 });
  const target = join(home, "local-key.dpapi");
  const tmp = target + "." + randomBytes(8).toString("hex") + ".tmp";
  await writeFile(tmp, dpapi("encrypt", key), { mode: 0o600, flag: "wx" });
  try { await rename(tmp, target); }
  catch (error) { await rm(tmp, { force: true }); throw error; }
}

function putHarnessCredential(key) {
  const executable = installedExecutable("homegrowth_harness.exe");
  if (!existsSync(executable)) throw new Error("Harness credential executable not found: " + executable);
  return new Promise((resolveSuccess, reject) => {
    const child = spawn(executable, ["--", "credential"], {
      windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    });
    let buffer = "";
    child.stdout.on("data", chunk => { buffer += chunk; });
    child.stderr.resume();
    child.once("error", reject);
    child.once("close", code => {
      try {
        const packet = JSON.parse(buffer);
        if (code !== 0 || packet?.value !== true || packet?.error?.type !== "success") {
          throw new Error("Harness credential storage rejected " + CREDENTIAL_ID);
        }
        resolveSuccess();
      } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify({ operation: "set", signature: CREDENTIAL_ID, value: key }));
  });
}

export async function setupCredential() {
  const key = readProxyKey() ?? randomBytes(32).toString("base64url");
  await writeProxyKey(key);
  if (readProxyKey() !== key) throw new Error("ChatGPT Web proxy key DPAPI round trip failed");
  await putHarnessCredential(key);
  return CREDENTIAL_ID;
}
