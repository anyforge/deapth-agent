# deapth-docx Environment Setup (Windows PowerShell) — pure JS stack.
# Installs runtime deps (docx, adm-zip) locally in scripts/.
#Requires -Version 5.1
$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path

Write-Host "=== deapth-docx setup (Node.js) ==="

# Node.js
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    Write-Host "[FAIL] node not found. Install from https://nodejs.org" -ForegroundColor Red
    exit 1
}
$ver = (& node --version).TrimStart('v'); $major = [int]($ver -split '\.')[0]
if ($major -lt 18) {
    Write-Host "[FAIL] node $ver found but >= 18 required" -ForegroundColor Red
    exit 1
}
Write-Host "[OK]    node $(& node --version)"

# npm
if (Get-Command npm -ErrorAction SilentlyContinue) { Write-Host "[OK]    npm $(& npm --version)" }
else { Write-Host "[FAIL] npm not found" -ForegroundColor Red; exit 1 }

# Install runtime deps
if (Test-Path (Join-Path $ScriptDir "package.json")) {
    Push-Location $ScriptDir
    & npm install --no-audit --no-fund 2>$null
    Pop-Location
    Write-Host "[OK]    runtime deps installed (docx, adm-zip)"
} else {
    Write-Host "[WARN]  scripts/package.json missing" -ForegroundColor Yellow
}

Write-Host "[OK]    setup complete"
