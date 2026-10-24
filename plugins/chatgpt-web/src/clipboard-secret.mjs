import { spawn } from "node:child_process";

// The explicit --from-clipboard command never places an API key on the
// command line, in console output, or in the spawned script. It reads Windows
// clipboard text once and transports it only through a private stdout pipe.
// The clipboard is NOT accessed unless the user explicitly selects this mode.
const READ_WINDOWS_CLIPBOARD = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$value = $null
for ($attempt = 0; $attempt -lt 5; $attempt++) {
  try {
    if ([System.Windows.Forms.Clipboard]::ContainsText()) {
      $value = [System.Windows.Forms.Clipboard]::GetText()
    }
    break
  } catch [System.Runtime.InteropServices.ExternalException] {
    Start-Sleep -Milliseconds 150
  }
}
if ([string]::IsNullOrWhiteSpace($value) -or $value.Length -gt 4096) { exit 13 }
$encoded = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($value))
[Console]::Out.WriteLine($encoded)
`;

export function readSecretFromClipboard({
  spawnProcess = spawn, platform = process.platform, timeoutMs = 12_000,
} = {}) {
  if (platform !== "win32")
    throw Error("Đọc API key từ clipboard chỉ hỗ trợ Windows.");
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnProcess("powershell.exe", [
        "-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand",
        Buffer.from(READ_WINDOWS_CLIPBOARD, "utf16le").toString("base64"),
      ], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    } catch {
      reject(Error("Không chạy được PowerShell để đọc clipboard Windows."));
      return;
    }
    let output = "", settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill?.();
      finish(Error("Đọc clipboard quá thời gian; hãy sao chép lại API key và thử lại."));
    }, timeoutMs);
    child.stdout?.on("data", chunk => {
      output += chunk.toString("utf8");
      if (output.length > 8192) {
        child.kill?.();
        finish(Error("Nội dung clipboard quá dài, không hợp lệ."));
      }
    });
    child.once("error", () => finish(Error("Không thể đọc clipboard Windows.")));
    child.once("close", code => {
      if (settled) return;
      if (code !== 0) {
        finish(Error("Clipboard không chứa API key hợp lệ hoặc đang bị ứng dụng khác khóa."));
        return;
      }
      const encoded = output.trim();
      if (!encoded || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) ||
          encoded.length % 4 !== 0) {
        finish(Error("Clipboard trả về dữ liệu không hợp lệ."));
        return;
      }
      finish(null, Buffer.from(encoded, "base64").toString("utf8"));
    });
  });
}
