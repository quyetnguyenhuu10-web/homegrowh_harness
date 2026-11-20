#Requires -RunAsAdministrator
# Development-only access: accept Remote Harness Vite HTTP traffic from the
# same local subnet, never from public networks or the Internet.
$ErrorActionPreference = "Stop"
$name = "Remote Harness Mobile - Private LAN TCP 5173"
$existing = Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue
if ($existing) {
  $existing | Remove-NetFirewallRule
}
New-NetFirewallRule -DisplayName $name -Description "Frontend-only iPhone preview; Private LAN clients only" `
  -Direction Inbound -Action Allow -Enabled True -Profile Private `
  -Protocol TCP -LocalPort 5173 -RemoteAddress LocalSubnet | Out-Null
Write-Output "Remote Harness mobile: Private LAN TCP 5173 allowed."
Write-Output "Open http://192.168.1.204:5173/ on iPhone using the same Wi-Fi."
