# Standalone Windows pointer preview. Does NOT use Computer Use or change cursor registry entries.
param(
    [ValidateRange(1, 600)]
    [int]$DurationSeconds = 60,
    # Private smoke-test seam. Simulates the overlay's cancellation path, not a physical Esc key.
    [ValidateRange(0, 600)]
    [int]$SimulateEscAfterSeconds = 0
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$archiveUrl = 'https://github.com/ful1e5/Bibata_Cursor/releases/download/v2.0.7/Bibata-Modern-Ice-Windows.zip'
$archivePath = Join-Path ([IO.Path]::GetTempPath()) 'hh-bibata-modern-ice-windows-v2.0.7.zip'
$cursorFolder = Join-Path $PSScriptRoot 'assets/Bibata-Modern-Ice-Extra-Large-Windows'
$themeDirectory = 'Bibata-Modern-Ice-Extra-Large-Windows/'
$rippleProject = Join-Path $PSScriptRoot 'ripple_overlay/RippleOverlay.csproj'
$rippleExe = Join-Path $PSScriptRoot 'ripple_overlay/bin/Release/net10.0-windows/RippleOverlay.exe'
$rippleLog = Join-Path $PSScriptRoot 'ripple-preview.last.log'
$rippleReady = Join-Path ([IO.Path]::GetTempPath()) "hh-ripple-$PID.ready"
$rippleCancel = Join-Path ([IO.Path]::GetTempPath()) "hh-ripple-$PID.cancel"

# The Win32 OCR_* constants, mapped to the original theme assets.
$roles = @(
    @{ Id = 32512; File = 'Pointer.cur' }       # OCR_NORMAL
    @{ Id = 32513; File = 'Text.cur' }          # OCR_IBEAM
    @{ Id = 32514; File = 'Busy.ani' }          # OCR_WAIT
    @{ Id = 32515; File = 'Cross.cur' }         # OCR_CROSS
    @{ Id = 32516; File = 'Alternate.cur' }     # OCR_UP
    @{ Id = 32642; File = 'Dgn1.cur' }          # OCR_SIZENWSE
    @{ Id = 32643; File = 'Dgn2.cur' }          # OCR_SIZENESW
    @{ Id = 32644; File = 'Horz.cur' }          # OCR_SIZEWE
    @{ Id = 32645; File = 'Vert.cur' }          # OCR_SIZENS
    @{ Id = 32646; File = 'Move.cur' }          # OCR_SIZEALL
    @{ Id = 32648; File = 'Unavailable.cur' }   # OCR_NO
    @{ Id = 32649; File = 'Link.cur' }          # OCR_HAND
    @{ Id = 32650; File = 'Work.ani' }          # OCR_APPSTARTING
    @{ Id = 32651; File = 'Help.cur' }          # OCR_HELP
)

$missing = @($roles | Where-Object { -not (Test-Path -LiteralPath (Join-Path $cursorFolder $_.File)) })
if ($missing.Count -gt 0) {
    New-Item -ItemType Directory -Path $cursorFolder -Force | Out-Null
    if (-not (Test-Path -LiteralPath $archivePath)) {
        Write-Host 'Downloading Bibata Modern Ice v2.0.7 from official GitHub release...'
        Invoke-WebRequest -Uri $archiveUrl -OutFile $archivePath -TimeoutSec 120
    }
    Add-Type -AssemblyName System.IO.Compression
    $archive = [IO.Compression.ZipFile]::OpenRead($archivePath)
    try {
        foreach ($role in $roles) {
            $destination = Join-Path $cursorFolder $role.File
            if (Test-Path -LiteralPath $destination) { continue }
            $entry = $archive.GetEntry($themeDirectory + $role.File)
            if ($null -eq $entry) { throw "Missing cursor in official archive: $($role.File)" }
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $destination, $false)
        }
    }
    finally { $archive.Dispose() }
}

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class CursorPreviewNative {
    [DllImport("user32.dll", EntryPoint = "LoadCursorFromFileW", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr LoadCursorFromFile(string path);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool SetSystemCursor(IntPtr handle, uint id);

    [DllImport("user32.dll", EntryPoint = "SystemParametersInfoW", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool ReloadCursors(uint action, uint param, IntPtr value, uint flags);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool DestroyCursor(IntPtr cursor);
}
'@

# Build the independent MIT-inspired click ripple overlay before changing any OS cursor.
& dotnet build $rippleProject -c Release --nologo --verbosity quiet
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $rippleExe)) {
    throw 'Ripple test compilation failed; Windows cursors were not changed.'
}

foreach ($flagPath in @($rippleReady, $rippleCancel)) {
    if (Test-Path -LiteralPath $flagPath) {
        Remove-Item -LiteralPath $flagPath -Force
    }
}
Set-Content -LiteralPath $rippleLog -Value ''

# Separate safety process restores original Windows cursor scheme if this preview process dies.
$watchdog = Join-Path $PSScriptRoot 'restore_watchdog.ps1'
$pwshExecutable = (Get-Process -Id $PID).Path
$watchdogArguments = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -DelaySeconds {1}' -f $watchdog, ($DurationSeconds + 3)
$watchdogProcess = Start-Process -FilePath $pwshExecutable -ArgumentList $watchdogArguments -WindowStyle Hidden -PassThru
if ($null -eq $watchdogProcess -or $watchdogProcess.HasExited) {
    throw 'Could not start independent cursor restoration watchdog; preview was not applied.'
}

$restored = $false
$rippleProcess = $null
try {
    # Ripple.exe provides a self-terminating, click-through overlay, not an input controller.
    # --demo previews a pulse at the current mouse hotspot every 4 s; real clicks also trigger it.
    $rippleArguments = '--seconds {0} --demo --ready-file "{1}" --log-file "{2}" --cancel-file "{3}"' -f ($DurationSeconds + 2), $rippleReady, $rippleLog, $rippleCancel
    if ($SimulateEscAfterSeconds -gt 0) {
        $rippleArguments += " --simulate-escape-after $SimulateEscAfterSeconds"
    }
    $rippleProcess = Start-Process -FilePath $rippleExe -ArgumentList $rippleArguments -PassThru
    $readyDeadline = [Diagnostics.Stopwatch]::StartNew()
    while (-not (Test-Path -LiteralPath $rippleReady) -and $readyDeadline.Elapsed.TotalSeconds -lt 8) {
        if ($rippleProcess.HasExited) { break }
        Start-Sleep -Milliseconds 100
    }
    if (-not (Test-Path -LiteralPath $rippleReady)) {
        $rippleDetails = if (Test-Path -LiteralPath $rippleLog) { Get-Content -LiteralPath $rippleLog -Raw } else { '' }
        throw "Ripple overlay did not start safely: $rippleDetails"
    }

    foreach ($role in $roles) {
        $cursorPath = Join-Path $cursorFolder $role.File
        $cursor = [CursorPreviewNative]::LoadCursorFromFile($cursorPath)
        if ($cursor -eq [IntPtr]::Zero) {
            $errorNumber = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
            throw "LoadCursorFromFile failed for $($role.File) (Win32 $errorNumber)"
        }
        # SetSystemCursor takes ownership of the cursor handle when successful.
        if (-not [CursorPreviewNative]::SetSystemCursor($cursor, [uint32]$role.Id)) {
            $errorNumber = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
            [void][CursorPreviewNative]::DestroyCursor($cursor)
            throw "SetSystemCursor failed for $($role.File) (Win32 $errorNumber)"
        }
    }

    Write-Host "Bibata + Ripple + stock DshCu edge glow/status pill ACTIVE (max $DurationSeconds seconds)."
    Write-Host 'Press ESC at any moment to end this preview and restore the original cursor.'
    $previewClock = [Diagnostics.Stopwatch]::StartNew()
    $lastReported = 0
    while ($previewClock.Elapsed.TotalSeconds -lt $DurationSeconds) {
        if (Test-Path -LiteralPath $rippleCancel) {
            $reason = Get-Content -LiteralPath $rippleCancel -Raw
            Write-Host "Preview cancelled by $($reason.Trim()); restoring original cursor."
            break
        }
        if ($rippleProcess.HasExited) {
            throw "Overlay closed unexpectedly (exit $($rippleProcess.ExitCode)); restoring original cursor."
        }
        Start-Sleep -Milliseconds 100
        $elapsed = [int][Math]::Floor($previewClock.Elapsed.TotalSeconds)
        if ($elapsed -ge $lastReported + 10) {
            Write-Host "Preview elapsed: $elapsed / $DurationSeconds seconds"
            $lastReported = $elapsed
        }
    }
}
finally {
    if ($null -ne $rippleProcess -and -not $rippleProcess.HasExited) {
        Stop-Process -Id $rippleProcess.Id -ErrorAction SilentlyContinue
    }
    foreach ($flagPath in @($rippleReady, $rippleCancel)) {
        if (Test-Path -LiteralPath $flagPath) {
            Remove-Item -LiteralPath $flagPath -Force -ErrorAction SilentlyContinue
        }
    }
    if (Test-Path -LiteralPath $rippleLog) {
        Write-Host "Ripple log: $rippleLog"
    }
    # SPI_SETCURSORS reloads the user's *existing* configured scheme from Windows.
    $restored = [CursorPreviewNative]::ReloadCursors(0x0057, 0, [IntPtr]::Zero, 0x0002)
    if ($restored) {
        Write-Host 'RESTORED original Windows mouse cursors.'
        # No need for the backup watchdog when restoration succeeded.
        if (-not $watchdogProcess.HasExited) {
            Stop-Process -Id $watchdogProcess.Id -ErrorAction SilentlyContinue
        }
    }
    else {
        Write-Warning 'Immediate restoration failed; backup watchdog will retry. You can run restore_watchdog.ps1 -DelaySeconds 1.'
    }
}
