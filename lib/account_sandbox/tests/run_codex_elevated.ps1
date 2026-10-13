# UAC-launched isolated account runtime test. No passwords in argv or logs.
# Changes to C:/D: ACLs are temporary, restricted to sandbox test SID, and
# restored by the native RAII test before it returns normally.
param(
    [Parameter(Mandatory=$true)][string]$PythonPath,
    [Parameter(Mandatory=$true)][string]$NodePath,
    [Parameter(Mandatory=$true)][string]$CmakePath,
    [switch]$PersistedCapabilities,
    [string]$TestExecutable,
    [string]$RunnerPath,
    [string]$LogPath
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..\..')).Path
$exe = Join-Path $root 'build\account_sandbox\Release\account_sandbox_full_account_runtime_test.exe'
$runner = Join-Path $root 'build\account_sandbox\Release\account_sandbox_runner.exe'
$log = Join-Path $root 'build\account_sandbox\codex_admin_validation.log'
if ($TestExecutable) { $exe = $TestExecutable }
if ($RunnerPath) { $runner = $RunnerPath }
if ($LogPath) { $log = $LogPath }
try {
    $admin = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    if (-not $admin.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'UAC elevation not granted; no ACL or account changes'
    }
    foreach ($path in @($exe, $runner, $PythonPath, $NodePath, $CmakePath)) {
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
            throw "Missing executable: $path"
        }
    }
    'ADMIN_APPROVED=1' | Set-Content -LiteralPath $log -Encoding UTF8
    $mode = if ($PersistedCapabilities) { '--persisted-capabilities' } else { '--targeted-read-acls' }
    # PowerShell 5 treats native stderr as ErrorRecord. Continue collecting it
    # so a failing probe can finish its RAII account/ACL/profile cleanup.
    $nativePreference = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        & $exe $runner $PythonPath $NodePath $CmakePath $mode *>&1 |
            Out-File -LiteralPath $log -Append -Encoding UTF8
        $code = $LASTEXITCODE
    }
    finally { $ErrorActionPreference = $nativePreference }
    "ELEVATED_TEST_EXIT=$code" | Add-Content -LiteralPath $log
    exit $code
}
catch {
    "ELEVATED_TEST_ERROR=$($_.Exception.Message)" |
        Add-Content -LiteralPath $log
    exit 1
}
