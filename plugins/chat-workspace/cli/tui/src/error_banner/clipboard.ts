/**
 * Clipboard fallback for terminals that do not advertise OSC52 support.
 * Keep raw data off process arguments and shell command text: it is sent
 * exclusively over stdin to the Windows clipboard command.
 */
import { spawn } from "node:child_process"
const WINDOWS_COPY_COMMAND = [
  "powershell.exe",
  "-NoProfile",
  "-NonInteractive",
  "-STA",
  "-Command",
  "$ErrorActionPreference = 'Stop'; [Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); Set-Clipboard -Value ([Console]::In.ReadToEnd())",
] as const

export async function copyWindowsClipboard(raw: string): Promise<boolean> {
  if (process.platform !== "win32") return false

  try {
    return await new Promise<boolean>(done => {
      const child = spawn(WINDOWS_COPY_COMMAND[0], [...WINDOWS_COPY_COMMAND.slice(1)], {
        stdio: ["pipe", "ignore", "ignore"], windowsHide: true,
      })
      child.once("error", () => done(false))
      child.once("close", code => done(code === 0))
      child.stdin?.once("error", () => done(false))
      child.stdin?.end(raw, "utf8")
    })
  } catch {
    return false
  }
}

export async function copyClipboardText(
  raw: string,
  osc52: (text: string) => boolean,
  nativeCopy: (text: string) => Promise<boolean> = copyWindowsClipboard,
): Promise<boolean> {
  try {
    if (osc52(raw)) return true
  } catch {
    // A terminal may reject OSC52; use a native clipboard when available.
  }
  try {
    return await nativeCopy(raw)
  } catch {
    return false
  }
}
