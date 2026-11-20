param(
  [Parameter(Mandatory = $true)][string]$LanIp,
  [ValidateRange(1024, 65535)][int]$Port = 28997
)

# Starts the existing Harness Desktop and its existing Chat Workspace backend.
# Does not create any additional session engine, runtime or database.
$ErrorActionPreference = "Stop"
$root = (Resolve-Path (Join-Path $PSScriptRoot "../../..")).Path
$assigned = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop |
  Where-Object { $_.IPAddress -eq $LanIp -and $_.AddressState -eq "Preferred" }
if (!$assigned) { throw "IP $LanIp không được gán cho máy tính Windows này." }
if (!(Test-Path (Join-Path $root "host/mobile/dist/index.html"))) {
  throw "Thiếu bản mobile production. Chạy npm run build --prefix host/mobile trước."
}
if (!(Test-Path (Join-Path $root "plugins/chat-workspace/dist/backend/runtime.mjs"))) {
  throw "Thiếu Chat Workspace backend đã build."
}
$env:HH_CHAT_REMOTE_LAN_IP = $LanIp
$env:HH_CHAT_REMOTE_PORT = "$Port"
Push-Location $root
try {
  Write-Output "Đang khởi động Harness Desktop với Remote LAN tại $LanIp $Port"
  Write-Output "Nhấn nút iPhone ở thanh tiêu đề Desktop để sao chép liên kết bảo vệ bằng token."
  & npm run start --prefix host/desktop
  if ($LASTEXITCODE -ne 0) { throw "Harness Desktop kết thúc với mã $LASTEXITCODE" }
} finally {
  Pop-Location
}
