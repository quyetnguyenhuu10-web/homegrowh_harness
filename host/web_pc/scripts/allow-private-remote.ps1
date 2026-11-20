#Requires -RunAsAdministrator
param([ValidateRange(1024, 65535)][int]$Port = 28997)

# Remote Harness controls the same live desktop sessions. Never open it to
# Public networks, WAN addresses or all firewall profiles.
$ErrorActionPreference = "Stop"
$name = "Remote Harness Mobile - Private LAN TCP $Port"
$existing = Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue
if ($existing) { $existing | Remove-NetFirewallRule }
New-NetFirewallRule -DisplayName $name -Direction Inbound -Action Allow -Enabled True -Profile Private -Protocol TCP -LocalPort $Port -RemoteAddress LocalSubnet -Description "Opt-in Remote Harness mobile access from local Private subnet only" | Out-Null
Write-Output "Đã mở TCP $Port trên mạng Private, chỉ từ các thiết bị cùng LAN."
