# Install optional cua-driver (trycua/cua) into %USERPROFILE%\.deapth\runtime\cua-driver on Windows.
param(
  [string]$Version = '',
  [string]$Url = '',
  [switch]$Force
)
$ErrorActionPreference = 'Stop'
function Say($m) { Write-Host "-> $m" -ForegroundColor Cyan }
function Ok($m) { Write-Host "OK $m" -ForegroundColor Green }
function Warn($m) { Write-Host "! $m" -ForegroundColor Yellow }
function Fail($m) { Write-Host "X $m" -ForegroundColor Red; exit 1 }
$deapthHome = if ($env:DEAPTH_HOME) { $env:DEAPTH_HOME } else { Join-Path $HOME '.deapth' }
if (-not $Version) { $Version = if ($env:DEAPTH_CUA_VERSION) { $env:DEAPTH_CUA_VERSION } else { '0.52.0' } }
if (-not $Url) { $Url = $env:DEAPTH_CUA_DRIVER_URL }
$dest = Join-Path $deapthHome 'runtime\cua-driver'
$bin = Join-Path $dest 'cua-driver.exe'
if ((Test-Path $bin) -and -not $Force) { Ok "cua-driver already installed at $bin"; exit 0 }
$arch = if ([Environment]::Is64BitOperatingSystem) {
  if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x86_64' }
} else { Fail '32-bit Windows is not supported' }
if (-not $Url) {
  $base = if ($env:DEAPTH_CUA_DRIVER_BASE_URL) { $env:DEAPTH_CUA_DRIVER_BASE_URL } else { 'https://github.com/trycua/cua/releases/download' }
  $Url = "$base/cua-driver-rs-v$Version/cua-driver-rs-$Version-windows-$arch-binary.zip"
  if ($env:DEAPTH_GITHUB_MIRROR) { $Url = ($env:DEAPTH_GITHUB_MIRROR.TrimEnd('/')) + '/' + $Url }
}
$tmp = Join-Path $deapthHome ("runtime\.cua-tmp-" + [guid]::NewGuid().ToString('N').Substring(0,8))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
try {
  Say "Downloading cua-driver v$Version: $Url"
  Invoke-WebRequest -Uri $Url -OutFile (Join-Path $tmp 'cua.zip') -UseBasicParsing
  Say 'Extracting...'
  Expand-Archive -Path (Join-Path $tmp 'cua.zip') -DestinationPath $tmp -Force
  $found = Get-ChildItem -Path $tmp -Recurse -Filter 'cua-driver*.exe' | Select-Object -First 1
  if (-not $found) { Fail 'cua-driver.exe not found in archive' }
  New-Item -ItemType Directory -Force -Path $dest | Out-Null
  Copy-Item -Force $found.FullName $bin
  New-Item -ItemType Directory -Force -Path (Join-Path $deapthHome 'bin') | Out-Null
  $cmd = Join-Path $deapthHome 'bin\cua-driver.cmd'
  Set-Content -Path $cmd -Encoding ASCII -Value "@echo off`r`n`"$bin`" %*"
  @{ skipped = $false; updated_at = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') } |
    ConvertTo-Json -Compress | Set-Content -Path (Join-Path $deapthHome 'runtime\cua-driver-preference.json') -Encoding UTF8
  @{ name='cua-driver'; version=$Version; path=$dest; bin=$bin; installed_at=(Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') } |
    ConvertTo-Json -Compress | Set-Content -Path (Join-Path $deapthHome 'runtime\cua-driver.json') -Encoding UTF8
  Ok "cua-driver v$Version installed: $bin"
  Warn 'cua-driver may spawn a UIAccess worker (cua-driver-uia.exe); Windows/SmartScreen may prompt the first time it runs.'
  Warn 'Autostart is off by default (on-demand). To register a logon task set computer_use.autostart: true then run: deapth computer-use autostart enable (elevated).'
} catch {
  Fail "cua-driver install failed: $_ . In restricted networks pass -Url or set DEAPTH_GITHUB_MIRROR / DEAPTH_CUA_DRIVER_URL."
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
