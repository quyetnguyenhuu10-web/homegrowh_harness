import { execFileSync } from "node:child_process";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

// Credentials must NEVER be stored in plain text, in settings.toml or under the workspace.
// Windows-only for now; fail closed on platforms without an OS-encrypted store.
export function dpapi(action, contents = "") {
  if (process.platform !== "win32") throw new Error("ChatGPT credential encryption requires Windows DPAPI");
  const script = action === "protect" ? `
    $ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Security
    $value = [Console]::In.ReadToEnd()
    $bytes = [Text.Encoding]::UTF8.GetBytes($value)
    try {
      $encrypted = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
      [Console]::Out.Write([Convert]::ToBase64String($encrypted))
    } finally { [Array]::Clear($bytes, 0, $bytes.Length) }
  ` : `
    $ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Security
    $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
    $decrypted = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    try { [Console]::Out.Write([Text.Encoding]::UTF8.GetString($decrypted)) }
    finally { [Array]::Clear($decrypted, 0, $decrypted.Length) }
  `;
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    input: contents, encoding: "utf8", windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024,
  });
}

export function createStore(directory) {
  const file = join(directory, "oauth.dpapi");
  return {
    async load() {
      let serialized;
      try { serialized = await readFile(file, "utf8"); }
      catch (error) { if (error?.code === "ENOENT") return null; throw error; }
      const data = JSON.parse(dpapi("unprotect", serialized));
      if (data?.version !== 1 || !data?.hostId) throw new Error("Stored ChatGPT credential format is invalid");
      return data;
    },
    async save(data) {
      const encrypted = dpapi("protect", JSON.stringify({ ...data, version: 1 }));
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temp = file + "." + randomBytes(8).toString("hex") + ".tmp";
      await writeFile(temp, encrypted, { flag: "wx", mode: 0o600 });
      try { await rename(temp, file); }
      catch (error) { await rm(temp, { force: true }); throw error; }
    },
  };
}
