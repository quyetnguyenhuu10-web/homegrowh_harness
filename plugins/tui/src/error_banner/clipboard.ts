/**
 * Clipboard fallback for terminals that do not advertise OSC52 support.
 * Keep raw data off process arguments and shell command text: it is sent
 * exclusively over stdin to the Windows clipboard command.
 */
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
    const process = Bun.spawn([...WINDOWS_COPY_COMMAND], {
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
      windowsHide: true,
    })
    if (process.stdin === null || typeof process.stdin === "number") {
      await process.exited
      return false
    }
    await process.stdin.write(new TextEncoder().encode(raw))
    await process.stdin.end()
    return (await process.exited) === 0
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
