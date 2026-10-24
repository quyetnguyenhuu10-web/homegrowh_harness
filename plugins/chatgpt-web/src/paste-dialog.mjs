import { spawn } from "node:child_process";

// This script is passed as UTF-16LE code, NOT as a password argument. Only a
// deliberate click of Paste (or Ctrl+V) reads the Windows clipboard. The key
// is masked, and its base64 transport travels through a private stdout pipe to
// the parent process, never through a visible terminal, log or command line.
const WINDOWS_KEY_DIALOG = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$form = New-Object System.Windows.Forms.Form
$form.Text = 'Homegrowh - OpenAI API key'
$form.ClientSize = New-Object System.Drawing.Size(520, 165)
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$form.ShowInTaskbar = $true
$form.TopMost = $true
$label = New-Object System.Windows.Forms.Label
$label.Text = 'Dan API key bang Ctrl+V hoac nut Dan. Noi dung duoc che.'
$label.Location = New-Object System.Drawing.Point(16, 14)
$label.AutoSize = $true
$form.Controls.Add($label)
$key = New-Object System.Windows.Forms.TextBox
$key.Location = New-Object System.Drawing.Point(16, 43)
$key.Size = New-Object System.Drawing.Size(486, 24)
$key.UseSystemPasswordChar = $true
$key.ShortcutsEnabled = $true
$form.Controls.Add($key)
$paste = New-Object System.Windows.Forms.Button
$paste.Text = 'Dan tu clipboard'
$paste.Location = New-Object System.Drawing.Point(16, 84)
$paste.Size = New-Object System.Drawing.Size(145, 31)
$paste.Add_Click({
  if ([System.Windows.Forms.Clipboard]::ContainsText()) {
    $key.Text = [System.Windows.Forms.Clipboard]::GetText()
    $key.SelectionStart = $key.Text.Length
    $key.Focus()
  }
})
$form.Controls.Add($paste)
$ok = New-Object System.Windows.Forms.Button
$ok.Text = 'Ket noi'
$ok.Location = New-Object System.Drawing.Point(331, 84)
$ok.Size = New-Object System.Drawing.Size(81, 31)
$ok.DialogResult = [System.Windows.Forms.DialogResult]::OK
$form.Controls.Add($ok)
$cancel = New-Object System.Windows.Forms.Button
$cancel.Text = 'Huy'
$cancel.Location = New-Object System.Drawing.Point(421, 84)
$cancel.Size = New-Object System.Drawing.Size(81, 31)
$cancel.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
$form.Controls.Add($cancel)
$form.AcceptButton = $ok
$form.CancelButton = $cancel
$form.Add_Shown({
  [void]$form.Activate()
  [void]$key.Focus()
})
try {
  if ($form.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) { exit 12 }
  $secret = $key.Text
  $encoded = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($secret))
  [Console]::Out.WriteLine($encoded)
} finally {
  $key.Clear()
  $form.Dispose()
}
`;

/** Windows paste dialog: usable even when the shell's stdin is not a TTY.
 * Return the key only to the calling setup process. The caller stores it using
 * lib/secrets; neither stdout nor the process argument vector contains it. */
export function promptPasteDialog({
  spawnProcess = spawn, platform = process.platform,
} = {}) {
  if (platform !== "win32")
    throw Error("Hộp thoại dán API key hiện chỉ hỗ trợ Windows.");
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnProcess("powershell.exe",
        ["-NoLogo", "-NoProfile", "-STA", "-EncodedCommand",
          Buffer.from(WINDOWS_KEY_DIALOG, "utf16le").toString("base64")],
        { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    } catch {
      reject(Error("Không mở được hộp thoại nhập API key trên Windows."));
      return;
    }
    let response = "", settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(value);
    };
    child.stdout?.on("data", chunk => {
      response += chunk.toString("utf8");
      if (response.length > 8192) {
        child.kill();
        finish(Error("API key vượt quá kích thước cho phép."));
      }
    });
    child.once("error", () =>
      finish(Error("Không mở được hộp thoại nhập API key trên Windows.")));
    child.once("close", code => {
      if (settled) return;
      if (code !== 0) {
        finish(Error("Đã hủy nhập API key hoặc không thể mở hộp thoại Windows."));
        return;
      }
      const encoded = response.trim();
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 !== 0) {
        finish(Error("Hộp thoại trả về dữ liệu không hợp lệ."));
        return;
      }
      finish(null, Buffer.from(encoded, "base64").toString("utf8"));
    });
  });
}
