param(
    [string]$LeanExecutable = "lean"
)

$ErrorActionPreference = "Stop"
$root = (Resolve-Path (Join-Path $PSScriptRoot "../..")).Path
$output = Join-Path $root ".build/compaction_lifecycle"
$source = Join-Path $root "src/CompactionLifecycle.lean"
$cases = Join-Path $PSScriptRoot "CompactionLifecycleCases.lean"
$audit = Join-Path $PSScriptRoot "CompactionLifecycleAxiomAudit.lean"
$command = (Get-Command $LeanExecutable -ErrorAction Stop).Source
$previousLeanPath = $env:LEAN_PATH

New-Item -ItemType Directory -Path $output -Force | Out-Null
$env:LEAN_PATH = if ($previousLeanPath) {
    $output + [IO.Path]::PathSeparator + $previousLeanPath
} else {
    $output
}

try {
    Push-Location -LiteralPath $root
    try {
        & $command -o (Join-Path $output "CompactionLifecycle.olean") $source
        if ($LASTEXITCODE -ne 0) { throw "Lean lifecycle model rejected (exit $LASTEXITCODE)" }

        & $command $cases
        if ($LASTEXITCODE -ne 0) { throw "Lean lifecycle cases rejected (exit $LASTEXITCODE)" }

        $axioms = & $command $audit 2>&1
        if ($LASTEXITCODE -ne 0) {
            $axioms | ForEach-Object { Write-Output $_ }
            throw "Lean lifecycle axiom audit rejected (exit $LASTEXITCODE)"
        }
        if (($axioms | Out-String) -match 'sorryAx|Lean\.ofReduceBool') {
            $axioms | ForEach-Object { Write-Output $_ }
            throw "A lifecycle theorem depends on sorryAx or native_decide"
        }
        Write-Output "PASS: compaction lifecycle model, boundary cases and kernel axiom audit"
    }
    finally {
        Pop-Location
    }
}
finally {
    $env:LEAN_PATH = $previousLeanPath
}
