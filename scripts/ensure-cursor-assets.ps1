# Materialize the pinned Bibata cursor theme needed by the native runtime.
# The theme directory is intentionally gitignored: a fresh clone must fetch
# the official release before CMake tries to copy these runtime assets.
param(
    [string]$Destination = '',
    [string]$ArchivePath = '',
    [switch]$Offline
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repository = Split-Path -Parent $PSScriptRoot
$theme = 'Bibata-Modern-Ice-Extra-Large-Windows'
$release = 'https://github.com/ful1e5/Bibata_Cursor/releases/download/v2.0.7/Bibata-Modern-Ice-Windows.zip'
$required = @(
    'Pointer.cur', 'Text.cur', 'Busy.ani', 'Cross.cur', 'Alternate.cur',
    'Dgn1.cur', 'Dgn2.cur', 'Horz.cur', 'Vert.cur', 'Move.cur',
    'Unavailable.cur', 'Link.cur', 'Work.ani', 'Help.cur'
)

if (-not $Destination) {
    $Destination = Join-Path $repository "tests/cursor_preview_win/assets/$theme"
}
if (-not $ArchivePath) {
    $ArchivePath = Join-Path ([IO.Path]::GetTempPath()) 'hh-bibata-modern-ice-windows-v2.0.7.zip'
}

function MissingAssets {
    return @($required | Where-Object {
        $file = Join-Path $Destination $_
        -not (Test-Path -LiteralPath $file -PathType Leaf) -or
            (Get-Item -LiteralPath $file).Length -eq 0
    })
}

$missing = @(MissingAssets)
if ($missing.Count -eq 0) {
    Write-Host '[Cursor assets] Bibata theme already complete.'
    exit 0
}

if (-not (Test-Path -LiteralPath $ArchivePath -PathType Leaf)) {
    if ($Offline) { throw "Cursor theme archive is missing (offline): $ArchivePath" }
    $download = "$ArchivePath.$PID.download"
    try {
        Write-Host "[Cursor assets] Downloading official Bibata v2.0.7: $release"
        Invoke-WebRequest -Uri $release -OutFile $download -TimeoutSec 120
        Move-Item -LiteralPath $download -Destination $ArchivePath -Force
    }
    catch {
        throw "Cannot download required cursor theme from $release. Check network access or provide -ArchivePath. $($_.Exception.Message)"
    }
    finally {
        if (Test-Path -LiteralPath $download) {
            Remove-Item -LiteralPath $download -Force
        }
    }
}

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
New-Item -ItemType Directory -Path $Destination -Force | Out-Null
$archive = [IO.Compression.ZipFile]::OpenRead($ArchivePath)
try {
    foreach ($name in $missing) {
        # Never expand archive-supplied paths: extract only the fixed role list.
        $entry = $archive.GetEntry("$theme/$name")
        if ($null -eq $entry -or $entry.Length -eq 0) {
            throw "Official cursor theme archive is missing required asset: $theme/$name"
        }
        $staging = Join-Path $Destination ('.cursor-' + [guid]::NewGuid().ToString('N') + '.tmp')
        try {
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $staging, $false)
            Move-Item -LiteralPath $staging -Destination (Join-Path $Destination $name) -Force
        }
        finally {
            if (Test-Path -LiteralPath $staging) {
                Remove-Item -LiteralPath $staging -Force
            }
        }
    }
}
finally {
    $archive.Dispose()
}

if (@(MissingAssets).Count -ne 0) { throw 'Cursor theme extraction is incomplete' }
Write-Host "[Cursor assets] Prepared $($required.Count) cursor roles in $Destination"
