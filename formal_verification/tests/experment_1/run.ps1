param(
    [string]$LeanExecutable = "lean"
)

$ErrorActionPreference = "Stop"
$workspace = (Resolve-Path (Join-Path $PSScriptRoot "../..")).Path
$src = Join-Path $workspace "src/experment_1"
$output = Join-Path $workspace ".build/experment_1"
New-Item -ItemType Directory -Path $output -Force | Out-Null

$command = Get-Command $LeanExecutable -ErrorAction Stop
$priorLeanPath = $env:LEAN_PATH
$env:LEAN_PATH = if ($priorLeanPath) {
    (Join-Path $workspace ".build") + [IO.Path]::PathSeparator + $priorLeanPath
} else {
    (Join-Path $workspace ".build")
}

$enteredWorkspace = $false
try {
    Push-Location -LiteralPath $workspace
    $enteredWorkspace = $true
    foreach ($name in @(
        "Request", "History", "ToolCall", "ToolBatch", "ToolProjection", "Wire",
        "BatchFraming", "GlobalFraming", "ProtocolNeutrality",
        "VendorDispatch", "ToolRuleJson", "HistoryRuleJson", "UsageFormula",
        "ProtocolHistoryRoundTrip", "CanonicalHistoryCodec", "ToolResultJson", "UniversalToolDSL"
    )) {
        Write-Output "Lean check: $name"
        & $command.Source -o (Join-Path $output "$name.olean") (Join-Path $src "$name.lean")
        if ($LASTEXITCODE -ne 0) {
            throw "Lean rejected module $name (exit $LASTEXITCODE)"
        }
    }

    foreach ($suite in @(
        "Examples", "RequestProviders", "CompletedProviders",
        "StreamProviders", "BatchProviders", "ProtocolEquivalence",
        "VendorDispatch", "ToolRuleJsonCases", "HistoryRuleJsonCases", "UsageFormulaCases",
        "ProtocolHistoryRoundTripCases", "ToolResultJsonCases", "UniversalToolDSLCases"
    )) {
        Write-Output "Lean test: $suite"
        & $command.Source -o (Join-Path $output "$suite.olean") (Join-Path $PSScriptRoot "$suite.lean")
        if ($LASTEXITCODE -ne 0) {
            throw "Lean rejected suite $suite (exit $LASTEXITCODE)"
        }
    }

    Write-Output "Verify history JSON rule files"
    & $command.Source --run (Join-Path $PSScriptRoot "HistoryRuleFiles.lean")
    if ($LASTEXITCODE -ne 0) {
        throw "On-disk history JSON rules differ from verified Lean specifications"
    }
    Write-Output "Verify inbound protocol decoding JSON rules"
    & $command.Source --run (Join-Path $PSScriptRoot "InboundRuleFiles.lean")
    if ($LASTEXITCODE -ne 0) {
        throw "On-disk inbound JSON rules differ from verified Lean specifications"
    }

    Write-Output "Verify production tool-results JSON rules"
    & $command.Source --run (Join-Path $PSScriptRoot "ToolResultRuleFile.lean")
    if ($LASTEXITCODE -ne 0) {
        throw "Production tool-results JSON differs from verified Lean specifications"
    }

    Write-Output "Lean kernel axiom audit"
    $audit = & $command.Source (Join-Path $PSScriptRoot "AxiomAudit.lean") 2>&1
    if ($LASTEXITCODE -ne 0) {
        $audit | ForEach-Object { Write-Output $_ }
        throw "Lean rejected the axiom audit (exit $LASTEXITCODE)"
    }
    if (($audit | Out-String) -match 'sorryAx') {
        $audit | ForEach-Object { Write-Output $_ }
        throw "Theorem depends on sorryAx; cannot claim a verified proof"
    }
    Write-Output "PASS: kernel audit found no sorryAx"
    $toolResultAudit = & $command.Source (Join-Path $PSScriptRoot "ToolResultAxiomAudit.lean") 2>&1
    if ($LASTEXITCODE -ne 0 -or ($toolResultAudit | Out-String) -match 'sorryAx|Lean\.ofReduceBool') {
        $toolResultAudit | ForEach-Object { Write-Output $_ }
        throw "Tool-result proof must pass the kernel without sorryAx or native_decide"
    }
    Write-Output "PASS: tool-result kernel audit found no sorryAx or Lean.ofReduceBool"
    Write-Output "Verify universal tool JSON DSL and schema"
    & $command.Source --run (Join-Path $PSScriptRoot "UniversalToolRuleFile.lean")
    if ($LASTEXITCODE -ne 0) { throw "UniversalTool JSON rule file check failed" }
    Write-Output "Lean universal tool axiom audit"
    $universalAudit = & $command.Source (Join-Path $PSScriptRoot "UniversalToolAxiomAudit.lean") 2>&1
    if ($LASTEXITCODE -ne 0 -or ($universalAudit | Out-String) -match 'sorryAx|Lean\.ofReduceBool') {
        $universalAudit | ForEach-Object { Write-Output $_ }
        throw "UniversalTool proof must pass without sorryAx or native_decide"
    }
    Write-Output "PASS: universal tool kernel audit found no sorryAx or Lean.ofReduceBool"
    Write-Output "PASS: 17 formal modules and 13 verification suites"
}
finally {
    if ($enteredWorkspace) { Pop-Location }
    $env:LEAN_PATH = $priorLeanPath
}
