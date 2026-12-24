# Locally build & install Deapth Desktop on Windows (unsigned; no code signing cert needed for local use).
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\build-desktop.ps1 [-Mirror auto|cn|global] [-Package] [-SkipWorkspaceBuild]
#   -Package: build NSIS installer instead of installing locally
param(
  [ValidateSet('auto','cn','global')][string]$Mirror = 'auto',
  [switch]$Package,
  [switch]$SkipWorkspaceBuild
)
$ErrorActionPreference = 'Stop'
$DeapthHome = if ($env:DEAPTH_HOME) { $env:DEAPTH_HOME } else { Join-Path $HOME '.deapth' }
if ((Test-Path (Join-Path $DeapthHome 'runtime\node\node.exe')) -and (Test-Path (Join-Path $DeapthHome 'runtime\bin\pnpm.cmd'))) {
  $env:Path = (Join-Path $DeapthHome 'runtime\node') + ';' + (Join-Path $DeapthHome 'runtime\bin') + ';' + $env:Path
  Write-Host "-> Using bundled Node runtime: $DeapthHome\runtime\node" -ForegroundColor Cyan
}
function Say($m) { Write-Host "-> $m" -ForegroundColor Cyan }
function Ok($m) { Write-Host "OK $m" -ForegroundColor Green }
function Warn($m) { Write-Host "! $m" -ForegroundColor Yellow }
function Fail($m) { Write-Host "X $m" -ForegroundColor Red; exit 1 }

if (-not $Mirror) { $Mirror = if ($env:DEAPTH_MIRROR) { $env:DEAPTH_MIRROR } else { 'auto' } }
if ($Mirror -eq 'cn') {
  $env:npm_config_registry = if ($env:DEAPTH_NPM_REGISTRY) { $env:DEAPTH_NPM_REGISTRY } else { 'https://registry.npmmirror.com' }
  if (-not $env:ELECTRON_MIRROR) { $env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/' }
  if (-not $env:ELECTRON_BUILDER_BINARIES_MIRROR) { $env:ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/' }
  Say "Using China mirrors: npm=$($env:npm_config_registry), electron=$($env:ELECTRON_MIRROR)"
} elseif ($Mirror -eq 'global') {
  $env:npm_config_registry = if ($env:DEAPTH_NPM_REGISTRY) { $env:DEAPTH_NPM_REGISTRY } else { 'https://registry.npmjs.org' }
}
$env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'
# Do NOT set CSC_LINK/CSC_KEY_PASSWORD to empty strings: electron-builder treats an empty
# CSC_LINK as a certificate path and fails with "not a file". Remove them so a local build
# simply skips code signing.
foreach ($v in 'CSC_LINK','CSC_KEY_PASSWORD','APPLE_ID','APPLE_APP_SPECIFIC_PASSWORD','APPLE_TEAM_ID') {
  Remove-Item "Env:$v" -ErrorAction SilentlyContinue
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail 'Node.js not found; install Node.js 24+ or run the one-click installer (bundles Node)' }
$major = [int](node -p "process.versions.node.split('.')[0]")
if ($major -lt 24) { Fail "Node $(node -v) is too old; Deapth requires Node >= 24" }
if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) { Fail 'pnpm not found; install pnpm 11 (npm i -g pnpm@11.28.5) or run the one-click installer' }
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

if (-not (Test-Path 'node_modules')) {
  Say 'Installing dependencies...'
  pnpm install --frozen-lockfile
  if ($LASTEXITCODE -ne 0) { pnpm install }
  if ($LASTEXITCODE -ne 0) { Fail 'pnpm install failed' }
}
if (-not $SkipWorkspaceBuild) {
  Say 'Building workspace (pnpm build)...'
  pnpm build
  if ($LASTEXITCODE -ne 0) { Fail 'pnpm build failed' }
}
Say 'Building GUI renderer + Electron...'
pnpm -F @deapth/deapth-gui build
if ($LASTEXITCODE -ne 0) { Fail 'GUI build failed' }
Say 'Staging bundled deapth runtime...'
node apps/deapth-gui/scripts/stage-runtime.mjs
if ($LASTEXITCODE -ne 0) { Fail 'stage-runtime failed' }

$version = node -p "require('./package.json').version"
Set-Location (Join-Path $root 'apps\deapth-gui')

# Private npm cache for the one-off electron-builder npx: never depend on the user's global
# npm metadata cache (a stale cache + npmrc prefer-offline=true makes
# `npx electron-builder@latest` fail with ETARGET although the registry has the version).
$env:npm_config_cache = Join-Path $DeapthHome 'runtime\.npm-cache'
$env:npm_config_prefer_offline = 'false'
$env:npm_config_prefer_online = 'true'

if ($Package) {
  Say 'Packaging Deapth Desktop installer (unsigned)...'
  npx --yes electron-builder@latest --config electron-builder.config.cjs --win nsis --publish never
  if ($LASTEXITCODE -ne 0) { Fail 'electron-builder failed' }
  Ok "Installer built in $root\apps\deapth-gui\release"
  Get-ChildItem release | Select-Object Name, Length | Format-Table
  exit 0
}

Say 'Packaging Deapth Desktop locally (unsigned; no code signing cert needed for local use)...'
npx --yes electron-builder@latest --config electron-builder.config.cjs --win --dir --publish never
if ($LASTEXITCODE -ne 0) { Fail 'electron-builder (--dir) failed' }

$builtDir = Join-Path $root 'apps\deapth-gui\release\win-unpacked'
if (-not (Test-Path $builtDir)) { Fail "win-unpacked not found at $builtDir" }
$exe = Get-ChildItem -Path $builtDir -Filter '*.exe' | Where-Object { $_.Name -notmatch 'Uninstall' } | Select-Object -First 1
if (-not $exe) { Fail "Desktop executable not found in $builtDir" }
$dest = Join-Path $env:LOCALAPPDATA 'Programs\Deapth'
if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null
Copy-Item -Recurse -Force $builtDir $dest
$exePath = Join-Path $dest $exe.Name
if (-not (Test-Path $exePath)) {
  $found = Get-ChildItem -Path $dest -Filter '*.exe' | Where-Object { $_.Name -notmatch 'Uninstall' } | Select-Object -First 1
  if ($found) { $exePath = $found.FullName }
}

# Start Menu shortcut
try {
  $startMenu = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
  New-Item -ItemType Directory -Force -Path $startMenu | Out-Null
  $lnk = Join-Path $startMenu 'Deapth.lnk'
  $ws = New-Object -ComObject WScript.Shell
  $sc = $ws.CreateShortcut($lnk)
  $sc.TargetPath = $exePath
  $sc.WorkingDirectory = $dest
  $sc.Description = 'Deapth Desktop'
  $sc.Save()
} catch { Warn "Could not create Start Menu shortcut: $_" }

$binDir = Join-Path $DeapthHome 'bin'
New-Item -ItemType Directory -Force -Path $binDir | Out-Null
$cmdPath = Join-Path $binDir 'deapth-desktop.cmd'
Set-Content -Path $cmdPath -Encoding ASCII -Value "@echo off`r`nstart `"`" `"$exePath`" %*"
New-Item -ItemType Directory -Force -Path ((Join-Path $DeapthHome)) | Out-Null
@{
  platform = 'win32'; path = $dest; bin = $exePath; version = $version;
  mode = 'local'; installed_at = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
} | ConvertTo-Json -Compress | Set-Content -Path (Join-Path $DeapthHome 'desktop-installed.json') -Encoding UTF8

Ok "Deapth Desktop $version installed to $dest"
Say "Launch from Start Menu (Deapth), or run: $cmdPath"
