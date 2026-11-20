param([string]$LeanExecutable = "lean")

$ErrorActionPreference = "Stop"
$workspace = (Resolve-Path (Join-Path $PSScriptRoot "../..")).Path
$output = Join-Path $workspace ".build/experment_1"
New-Item -ItemType Directory -Path $output -Force | Out-Null
$lean = (Get-Command $LeanExecutable -ErrorAction Stop).Source
$prior = $env:LEAN_PATH
$env:LEAN_PATH = if ($prior) {
    (Join-Path $workspace ".build") + [IO.Path]::PathSeparator + $prior
} else { Join-Path $workspace ".build" }

try {
    Push-Location -LiteralPath $workspace
    try {
        foreach ($module in @("ToolProjection", "ToolRuleJson", "UniversalToolDSL")) {
            & $lean -o (Join-Path $output "$module.olean") (Join-Path $workspace "src/experment_1/$module.lean")
            if ($LASTEXITCODE -ne 0) { throw "Lean module failed: $module" }
        }
        & $lean -o (Join-Path $output "UniversalToolDSLCases.olean") (Join-Path $PSScriptRoot "UniversalToolDSLCases.lean")
        if ($LASTEXITCODE -ne 0) { throw "Universal tool fixture failed" }
        & $lean --run (Join-Path $PSScriptRoot "UniversalToolRuleFile.lean")
        if ($LASTEXITCODE -ne 0) { throw "Universal tool JSON rule file failed" }
        $audit = & $lean (Join-Path $PSScriptRoot "UniversalToolAxiomAudit.lean") 2>&1
        if ($LASTEXITCODE -ne 0 -or ($audit | Out-String) -match 'sorryAx|Lean\.ofReduceBool') {
            $audit | ForEach-Object { Write-Output $_ }
            throw "UniversalTool proof contains unapproved axioms or failed"
        }
        Write-Output "PASS: UniversalTool DSL, complex MCP/native fixtures, disk schema, and axiom audit"
    } finally { Pop-Location }
} finally { $env:LEAN_PATH = $prior }
