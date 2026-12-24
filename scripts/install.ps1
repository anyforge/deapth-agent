# Deapth one-click installer for Windows PowerShell - Hermes/OpenClaw-style guided setup.
# Self-contained: bundled Node.js + private pnpm + cua-driver + optional local Deapth Desktop.
param(
  [switch]$IncludeDesktop,
  [switch]$NoDesktop,
  [ValidateSet('auto','cn','global')][string]$Mirror = '',
  [string]$RepoUrl = '',
  [string]$InstallDir = '',
  [string]$HomeDir = '',
  [string]$NodeVersion = '',
  [switch]$UseSystemNode,
  [switch]$SkipComputerUse,
  [switch]$IncludeComputerUse,
  [switch]$NoSetup,
  [switch]$NoPath,
  [switch]$NoPull,
  [switch]$Yes,
  [switch]$NonInteractive,
  [switch]$VerboseLog,
  [switch]$Help
)
$ErrorActionPreference = 'Stop'
function Say($m) { Write-Host "-> $m" -ForegroundColor Cyan }
function Ok($m) { Write-Host "[ok] $m" -ForegroundColor Green }
function Warn($m) { Write-Host "! $m" -ForegroundColor Yellow }
function Fail($m) {
  Write-Host ""
  Write-Host "X $m" -ForegroundColor Red
  if ($script:LogPath -and (Test-Path $script:LogPath)) {
    Write-Host "Last log lines ($($script:LogPath)):" -ForegroundColor DarkGray
    Get-Content $script:LogPath -Tail 20 | ForEach-Object { Write-Host "  $_" }
  }
  exit 1
}
function LogLine($m) { if ($script:LogPath) { try { Add-Content -Path $script:LogPath -Value ("[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $m) -ErrorAction SilentlyContinue } catch {} } }
function Banner {
  Write-Host ""
  Write-Host "  +------------------------------------------------------+" -ForegroundColor DarkGray
  Write-Host "  |  DEAPTH  " -NoNewline -ForegroundColor Magenta
  Write-Host "Local-first AI agent runtime                      |" -ForegroundColor White
  Write-Host "  |  The more human craft, the more intelligence you get    |" -ForegroundColor DarkGray
  Write-Host "  +------------------------------------------------------+" -ForegroundColor DarkGray
}
function Ask-YN($prompt, [bool]$default = $false) {
  $hint = if ($default) { '[Y/n]' } else { '[y/N]' }
  $ans = Read-Host "  $prompt $hint"
  if (-not $ans) { return $default }
  return $ans.Trim().ToLower() -in @('y','yes','1','true')
}
function Invoke-Logged($desc, [scriptblock]$action) {
  LogLine "+ $desc"
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    $out = & $action 2>&1
    if ($out) { Add-Content -Path $script:LogPath -Value ($out -join "`n") -ErrorAction SilentlyContinue; if ($VerboseLog) { $out | ForEach-Object { Write-Host "  $_" } } }
    if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { throw "exit $LASTEXITCODE" }
  } catch {
    $sw.Stop()
    Fail "$desc failed: $_"
  }
  $sw.Stop()
  Ok "$desc ($([math]::Round($sw.Elapsed.TotalSeconds,1))s)"
}
$script:StepN = 0
function Step($title) {
  $script:StepN++
  Write-Host ""
  Write-Host "[$($script:StepN)/$script:StepsTotal] $title" -ForegroundColor White
  LogLine "== [$($script:StepN)/$($script:StepsTotal)] $title"
}

if ($Help) {
  Write-Host @"
Deapth installer for Windows PowerShell - guided, self-contained

Usage: powershell -ExecutionPolicy Bypass -File scripts\install.ps1 [options]

Interactive (default): asks install location, mirror, desktop build, cua-driver and provider setup.

Options:
  -IncludeDesktop / -NoDesktop  Build (or skip) local Deapth Desktop (no signing cert needed locally)
  -Mirror auto|cn|global        Mirror mode (cn = npmmirror for npm/Node/Electron/electron-builder)
  -HomeDir <dir>                DEAPTH_HOME (default %USERPROFILE%\.deapth)
  -InstallDir <dir>             Source checkout (default %DEAPTH_HOME%\app)
  -RepoUrl <url>                Override git repository URL
  -NodeVersion <ver>            Bundled Node.js version (default 26.12.1)
  -UseSystemNode                Use system Node >= 24 instead of bundled Node
  -SkipComputerUse / -IncludeComputerUse  Skip / force cua-driver (Computer Use)
  -NoSetup                      Skip interactive provider/model setup at the end
  -NoPath                       Do not add %DEAPTH_HOME%\bin to user PATH
  -NoPull                       Skip git pull for existing checkout
  -Yes                          Accept all wizard defaults
  -NonInteractive               Disable prompts (CI / automation)
  -VerboseLog                   Stream build/download output instead of hiding it
  -Help                         Show this help
"@
  exit 0
}

if (-not $Mirror) { $Mirror = if ($env:DEAPTH_MIRROR) { $env:DEAPTH_MIRROR } else { 'auto' } }
if (-not $RepoUrl) { $RepoUrl = if ($env:DEAPTH_REPO_URL) { $env:DEAPTH_REPO_URL } else { 'https://github.com/AnyForge/deapth-agent.git' } }
if (-not $HomeDir) { $HomeDir = if ($env:DEAPTH_HOME) { $env:DEAPTH_HOME } else { Join-Path $HOME '.deapth' } }
if (-not $NodeVersion) { $NodeVersion = if ($env:DEAPTH_NODE_VERSION) { $env:DEAPTH_NODE_VERSION } else { '26.12.1' } }
$pnpmVersion = if ($env:DEAPTH_PNPM_VERSION) { $env:DEAPTH_PNPM_VERSION } else { '11.28.5' }
$mirrorSet = $PSBoundParameters.ContainsKey('Mirror') -or [bool]$env:DEAPTH_MIRROR
$desktopSet = $PSBoundParameters.ContainsKey('IncludeDesktop') -or ($env:DEAPTH_INCLUDE_DESKTOP -ne $null)
if ($NoDesktop) { $IncludeDesktop = $false; $desktopSet = $true }
if ($env:DEAPTH_INCLUDE_DESKTOP -eq '1') { $IncludeDesktop = $true }
if (-not $desktopSet -and $env:DEAPTH_INCLUDE_DESKTOP -eq '0') { $IncludeDesktop = $false }
$cuaSet = $PSBoundParameters.ContainsKey('SkipComputerUse') -or $PSBoundParameters.ContainsKey('IncludeComputerUse') -or [bool]$env:DEAPTH_SKIP_COMPUTER_USE
if ($env:DEAPTH_SKIP_COMPUTER_USE -eq '1') { $SkipComputerUse = $true }
if ($env:DEAPTH_SKIP_COMPUTER_USE -eq '0') { $SkipComputerUse = $false }
$setupSet = $PSBoundParameters.ContainsKey('NoSetup')
$runSetup = -not $NoSetup
if ($Yes -or $NonInteractive) { $runSetup = $false }
if (-not $UseSystemNode -and $env:DEAPTH_USE_SYSTEM_NODE -eq '1') { $UseSystemNode = $true }
if ($Mirror -notin @('auto','cn','global')) { Fail "invalid -Mirror: $Mirror (use auto|cn|global)" }

Banner
$osDesc = try { (Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue).Caption } catch { $env:OS }
Write-Host "  Detected: Windows $([System.Environment]::OSVersion.VersionString) - $($env:PROCESSOR_ARCHITECTURE) - PowerShell $($PSVersionTable.PSVersion)" -ForegroundColor DarkGray
$interactive = (-not $NonInteractive) -and (-not $Yes) -and [Environment]::UserInteractive
if ($interactive) {
  Write-Host ""
  Write-Host "Quick setup " -NoNewline -ForegroundColor White
  Write-Host "(press Enter to accept defaults)" -ForegroundColor DarkGray
  $ans = Read-Host "  Install location (DEAPTH_HOME) [$HomeDir]"
  if ($ans) { $HomeDir = $ans.Trim() }
  if (-not $mirrorSet) {
    Write-Host ""
    Write-Host "  Download mirrors:"
    Write-Host "    1) Auto   - keep existing npm/Electron config, Node from nodejs.org"
    Write-Host "    2) China  - npmmirror for npm / Node / Electron / electron-builder"
    Write-Host "    3) Global - official npm registry + nodejs.org"
    $m = Read-Host "  Choose mirror [1-3] [1]"
    switch ($m) { '2' { $Mirror = 'cn' } '3' { $Mirror = 'global' } default { $Mirror = 'auto' } }
  }
  if (-not $desktopSet) {
    Write-Host ""
    Write-Host "  Deapth Desktop (Electron GUI) can be built locally - no code signing certificate needed."
    $IncludeDesktop = Ask-YN "Build & install Deapth Desktop locally now?" $true
  }
  if (-not $cuaSet) {
    Write-Host ""
    Write-Host "  cua-driver adds background Computer Use (screenshots, mouse, keyboard without stealing focus)."
    $SkipComputerUse = -not (Ask-YN "Install optional cua-driver (Computer Use)?" $true)
  }
  if (-not $setupSet) {
    Write-Host ""
    Write-Host "  After install we can open the provider wizard (DeepSeek / OpenAI / OpenRouter / custom) and store your API key in .env."
    $runSetup = Ask-YN "Configure model provider & API key now?" $true
  }
  Write-Host ""
  Write-Host "Plan" -ForegroundColor White
  Write-Host "  Install to:  $HomeDir (source: $(if ($InstallDir) { $InstallDir } else { Join-Path $HomeDir 'app' }))"
  Write-Host "  Mirrors:     $Mirror"
  Write-Host "  Desktop:     $(if ($IncludeDesktop) { 'build locally' } else { 'skip (build later: scripts\build-desktop.ps1)' })"
  Write-Host "  cua-driver:  $(if ($SkipComputerUse) { 'skip' } else { 'install' })"
  Write-Host "  Provider:    $(if ($runSetup) { 'configure interactively at the end' } else { 'configure later: deapth setup' })"
  if (-not (Ask-YN "Proceed with installation?" $true)) { Write-Host 'Cancelled.'; exit 0 }
} elseif (-not $Yes -and -not $NonInteractive) {
  Write-Host "  No interactive console detected - running with defaults." -ForegroundColor DarkGray
}

$HomeDir = $HomeDir.TrimEnd('\','/')
$InstallDir = if ($InstallDir) { $InstallDir } else { Join-Path $HomeDir 'app' }
$runtimeDir = Join-Path $HomeDir 'runtime'
$nodeDir = Join-Path $runtimeDir 'node'
$pnpmDir = Join-Path $runtimeDir 'pnpm'
$runtimeBin = Join-Path $runtimeDir 'bin'
$deapthBinDir = Join-Path $HomeDir 'bin'
New-Item -ItemType Directory -Force -Path $runtimeDir, $runtimeBin, $deapthBinDir, (Join-Path $HomeDir 'logs') | Out-Null
$script:LogPath = Join-Path $HomeDir 'logs\install.log'
try { Set-Content -Path $script:LogPath -Value ("Deapth installer started " + (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')) -ErrorAction SilentlyContinue } catch {}
$script:StepsTotal = 7
if (-not $SkipComputerUse) { $script:StepsTotal++ }
if ($IncludeDesktop) { $script:StepsTotal++ }
if ($runSetup) { $script:StepsTotal++ }

# -- mirrors ----------------------------------------------------------------
$nodeBaseDefault = 'https://nodejs.org/dist'
if ($Mirror -eq 'cn') {
  $env:npm_config_registry = if ($env:DEAPTH_NPM_REGISTRY) { $env:DEAPTH_NPM_REGISTRY } else { 'https://registry.npmmirror.com' }
  if (-not $env:ELECTRON_MIRROR) { $env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/' }
  if (-not $env:ELECTRON_BUILDER_BINARIES_MIRROR) { $env:ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/' }
  $nodeBaseDefault = 'https://npmmirror.com/mirrors/node'
} elseif ($Mirror -eq 'global') {
  $env:npm_config_registry = if ($env:DEAPTH_NPM_REGISTRY) { $env:DEAPTH_NPM_REGISTRY } else { 'https://registry.npmjs.org' }
  $nodeBaseDefault = 'https://nodejs.org/dist'
}
$nodeBase = if ($env:DEAPTH_NODE_MIRROR) { $env:DEAPTH_NODE_MIRROR } else { $nodeBaseDefault }

# -- 1. prerequisites -------------------------------------------------------
Step 'Checking prerequisites'
try {
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw 'git not found - install from https://git-scm.com/download/win' }
  Ok 'git ready'
  $drive = (Get-Item $HomeDir).PSDrive
  if ($drive -and $drive.Free) {
    $freeMb = [math]::Round($drive.Free / 1MB)
    if ($freeMb -lt 600) { Warn "Low disk space (~${freeMb} MB free); Deapth + Node + desktop build may need ~1.5 GB" } else { Ok "disk space: ~${freeMb} MB free" }
  }
} catch { Fail "$_" }

# -- 2. bundled Node --------------------------------------------------------
Step 'Preparing Node.js runtime'
$nodeExe = ''
$bundled = $true
try {
  $existingNode = Join-Path $nodeDir 'node.exe'
  if ((Test-Path $existingNode) -and ((& $existingNode -v 2>$null) -eq "v$NodeVersion")) {
    $nodeExe = $existingNode
    Ok "Using existing bundled Node v$NodeVersion"
  } elseif ($UseSystemNode) {
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw '-UseSystemNode set but node not found' }
    $nodeExe = (Get-Command node).Source
    $major = [int](& $nodeExe -p "process.versions.node.split('.')[0]")
    if ($major -lt 24) { throw "System Node $(& $nodeExe -v) is too old; Deapth requires >= 24" }
    $bundled = $false
    Ok "Using system Node $(& $nodeExe -v)"
  } else {
    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
    $file = "node-v$NodeVersion-win-$arch.zip"
    $url = "$nodeBase/v$NodeVersion/$file"
    $tmp = Join-Path $runtimeDir ('.node-tmp-' + [guid]::NewGuid().ToString('N').Substring(0,8))
    New-Item -ItemType Directory -Force -Path $tmp | Out-Null
    try {
      Say "Downloading bundled Node.js v$NodeVersion (win-$arch): $url"
      Invoke-WebRequest -Uri $url -OutFile (Join-Path $tmp $file) -UseBasicParsing
      try {
        $sha = Invoke-WebRequest -Uri "$nodeBase/v$NodeVersion/SHASUMS256.txt" -UseBasicParsing -TimeoutSec 20
        $line = ($sha.Content -split "`n") | Where-Object { $_ -match ("\s" + [regex]::Escape($file) + '$') } | Select-Object -First 1
        if ($line) {
          $expected = ($line.Trim() -split '\s+')[0].ToLower()
          $actual = (Get-FileHash -Algorithm SHA256 -Path (Join-Path $tmp $file)).Hash.ToLower()
          if ($actual -ne $expected) { throw "Node checksum mismatch (expected $expected, got $actual)" }
          Ok 'SHA256 verified'
        }
      } catch { if ($_.Exception.Message -like '*checksum mismatch*') { throw } else { Warn 'SHASUMS256 unavailable; skipping checksum check' } }
      Expand-Archive -Path (Join-Path $tmp $file) -DestinationPath $tmp -Force
      $top = Get-ChildItem -Path $tmp -Directory | Select-Object -First 1
      if (-not $top) { throw 'Unexpected Node archive layout' }
      if (Test-Path $nodeDir) { Remove-Item -Recurse -Force $nodeDir }
      Move-Item -Path $top.FullName -Destination $nodeDir
      $nodeExe = Join-Path $nodeDir 'node.exe'
      if (-not (Test-Path $nodeExe)) { throw "Bundled Node executable missing: $nodeExe" }
      $bundled = $true
      Ok "Bundled Node $(& $nodeExe -v) -> $nodeDir"
    } finally { Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue }
  }
} catch { Fail "Node setup failed: $_ . Retry with -Mirror cn or set DEAPTH_NODE_MIRROR." }
$env:Path = "$nodeDir;$env:Path"

# -- 3. private pnpm --------------------------------------------------------
Step 'Preparing pnpm runtime'
try {
  $pnpmWrapper = Join-Path $runtimeBin 'pnpm.cmd'
  $pnpmReady = $false
  if (Test-Path $pnpmWrapper) { try { if ((& $pnpmWrapper --version 2>$null) -eq $pnpmVersion) { $pnpmReady = $true } } catch {} }
  if ($pnpmReady) {
    Ok "Using existing private pnpm v$pnpmVersion"
  } else {
    Say "Installing private pnpm v$pnpmVersion"
    if (Test-Path $pnpmDir) { Remove-Item -Recurse -Force $pnpmDir }
    New-Item -ItemType Directory -Force -Path $pnpmDir | Out-Null
    $npmCli = Join-Path $nodeDir 'node_modules\npm\bin\npm-cli.js'
    $npmArgs = @('install', '--prefix', $pnpmDir, "pnpm@$pnpmVersion", '--no-audit', '--no-fund')
    if ($env:npm_config_registry) { $npmArgs += @('--registry', $env:npm_config_registry) }
    $installOut = if ($bundled -and (Test-Path $npmCli)) { & $nodeExe $npmCli @npmArgs 2>&1 }
                  else { $n = Get-Command npm -ErrorAction SilentlyContinue; if (-not $n) { throw 'npm not found to install pnpm' }; & $n.Source @npmArgs 2>&1 }
    Add-Content -Path $script:LogPath -Value ($installOut -join "`n") -ErrorAction SilentlyContinue
    if ($LASTEXITCODE -ne 0) { throw "Failed to install pnpm $pnpmVersion (network/mirror issue)" }
    $pnpmJs = Get-ChildItem -Path $pnpmDir -Recurse -Filter 'pnpm.cjs' | Select-Object -First 1
    if (-not $pnpmJs) { throw 'pnpm.cjs not found after install' }
    Set-Content -Path $pnpmWrapper -Encoding ASCII -Value "@echo off`r`n`"$nodeExe`" `"$($pnpmJs.FullName)`" %*"
    Ok "Private pnpm ready: $pnpmWrapper"
  }
} catch { Fail "pnpm setup failed: $_" }
$env:Path = "$nodeDir;$runtimeBin;$env:Path"

# -- 4. source checkout -----------------------------------------------------
Step 'Fetching Deapth source'
$root = $env:DEAPTH_REPO_ROOT
if (-not $root -and (Test-Path '.\scripts\serve-gateway.mjs')) { $root = (Get-Location).Path }
if (-not $root) {
  if (-not (Test-Path (Join-Path $InstallDir '.git'))) {
    Say "Cloning $RepoUrl -> $InstallDir"
    New-Item -ItemType Directory -Force -Path (Split-Path $InstallDir) | Out-Null
    Invoke-Logged 'git clone' { git clone $RepoUrl $InstallDir }
    if (-not (Test-Path (Join-Path $InstallDir 'package.json'))) { Fail 'git clone failed; check network or pass -RepoUrl (mirror/proxy).' }
  }
  $root = $InstallDir
  if (-not $NoPull -and (Test-Path (Join-Path $root '.git'))) {
    Say 'Updating checkout (git pull --ff-only)'
    try { Invoke-Logged 'git pull' { git -C $root pull --ff-only } } catch { Warn 'git pull failed or detached HEAD; continuing with current files' }
  }
}
if (-not $root -or -not (Test-Path (Join-Path $root 'package.json'))) { Fail 'Not an Deapth checkout.' }
Set-Location $root
Ok "Source: $root"

# -- 5. dependencies --------------------------------------------------------
Step 'Installing dependencies'
Invoke-Logged 'pnpm install' { pnpm install --frozen-lockfile }
if ($LASTEXITCODE -ne 0) { Invoke-Logged 'pnpm install' { pnpm install } }

# -- 6. build ---------------------------------------------------------------
Step 'Building Deapth (CLI - TUI - gateway)'
Invoke-Logged 'pnpm build' { pnpm build }

# -- 7. init home + commands ------------------------------------------------
Step 'Initializing Deapth home and global commands'
Invoke-Logged 'deapth install' { & $nodeExe apps/deapth-cli/bin/deapth.mjs install }
$deapthCmd = Join-Path $deapthBinDir 'deapth.cmd'
if (-not (Test-Path $deapthCmd)) {
  $entry = Join-Path $root 'apps\deapth-cli\bin\deapth.mjs'
  Set-Content -Path $deapthCmd -Encoding ASCII -Value "@echo off`r`n`"$nodeExe`" `"$entry`" %*"
}
Ok "Global command: $deapthCmd"

# -- optional: cua-driver ---------------------------------------------------
$cuaStatus = 'skipped'
if (-not $SkipComputerUse) {
  Step 'Installing cua-driver (Computer Use)'
  try {
    $cuaOut = & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'scripts\install-cua-driver.ps1') 2>&1
    Add-Content -Path $script:LogPath -Value ($cuaOut -join "`n") -ErrorAction SilentlyContinue
    if ($LASTEXITCODE -eq 0) {
      $cuaStatus = 'installed'; Ok "cua-driver installed -> $HomeDir\runtime\cua-driver"
      & $nodeExe apps/deapth-cli/bin/deapth.mjs computer-use autostart sync 2>&1 | ForEach-Object { Write-Host "  $_" }
    } else { $cuaStatus = 'failed'; Warn "cua-driver install failed (optional). Retry: powershell -ExecutionPolicy Bypass -File scripts\install-cua-driver.ps1" }
  } catch { $cuaStatus = 'failed'; Warn "cua-driver install failed (optional): $_" }
  if ($cuaStatus -eq 'installed') { Ok 'cua-driver step finished' }
} else {
  New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null
  @{ skipped = $true; updated_at = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') } | ConvertTo-Json -Compress | Set-Content -Path (Join-Path $runtimeDir 'cua-driver-preference.json') -Encoding UTF8
  Write-Host "  [skip] cua-driver skipped (saved preference; install later: deapth computer-use install)" -ForegroundColor DarkGray
}

# -- optional: desktop ------------------------------------------------------
$desktopStatus = 'skipped'
if ($IncludeDesktop) {
  Step 'Building Deapth Desktop locally'
  $mirrorArg = @()
  if ($Mirror -ne 'auto') { $mirrorArg = @('-Mirror', $Mirror) }
  $deskOut = & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'scripts\build-desktop.ps1') @mirrorArg 2>&1
  Add-Content -Path $script:LogPath -Value ($deskOut -join "`n") -ErrorAction SilentlyContinue
  if ($LASTEXITCODE -ne 0) { Fail 'desktop build failed (see log)' }
  $desktopStatus = 'installed'
  Ok 'Deapth Desktop installed (no signing cert needed for local use)'
}

# -- manifest ---------------------------------------------------------------
$deapthVersion = (& $nodeExe -p "require('./package.json').version" 2>$null)
if (-not $deapthVersion) { $deapthVersion = 'unknown' }
@{
  deapth_home = $HomeDir; source_dir = $root; deapth_version = "$deapthVersion";
  installed_at = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ');
  node = @{ version = $NodeVersion; path = $nodeExe; bundled = $bundled };
  pnpm = @{ version = $pnpmVersion; path = (Join-Path $runtimeBin 'pnpm.cmd') };
  cua_driver = $cuaStatus; desktop = $desktopStatus
} | ConvertTo-Json -Depth 4 | Set-Content -Path (Join-Path $runtimeDir 'manifest.json') -Encoding UTF8

# -- PATH -------------------------------------------------------------------
if (-not $NoPath) {
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not $userPath) { $userPath = '' }
  if ($userPath -split ';' -notcontains $deapthBinDir) {
    $newPath = if ($userPath) { "$userPath;$deapthBinDir" } else { $deapthBinDir }
    [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
    $env:Path = "$env:Path;$deapthBinDir"
  }
}

# -- optional: provider setup -----------------------------------------------
$setupStatus = 'skipped'
if ($runSetup -and $interactive) {
  Step 'Connect a model provider'
  & $nodeExe apps/deapth-cli/bin/deapth.mjs setup
  if ($LASTEXITCODE -eq 0) { $setupStatus = 'completed'; Ok 'Provider setup finished' } else { Warn 'provider setup skipped (run later: deapth setup)' }
} else {
  Write-Host "  [skip] Provider setup skipped (run later: deapth setup)" -ForegroundColor DarkGray
}

# -- final summary ----------------------------------------------------------
Write-Host ""
Write-Host "Deapth $deapthVersion installed" -ForegroundColor Green
Write-Host "--------------------------------------------------------" -ForegroundColor DarkGray
Write-Host ("  {0,-10} {1}" -f 'command', $deapthCmd)
Write-Host ("  {0,-10} {1}" -f 'source', $root)
Write-Host ("  {0,-10} {1}" -f 'node', "$(& $nodeExe -v) bundled at $nodeDir")
Write-Host ("  {0,-10} {1}" -f 'pnpm', "$pnpmVersion at $(Join-Path $runtimeBin 'pnpm.cmd')")
Write-Host ("  {0,-10} {1}" -f 'cua', "$cuaStatus ($HomeDir\runtime\cua-driver)")
Write-Host ("  {0,-10} {1}" -f 'desktop', $desktopStatus)
Write-Host ("  {0,-10} {1}" -f 'data', "$HomeDir (config.yaml, .env, skills, plugins, cron, sessions, workspace...)")
Write-Host ("  {0,-10} {1}" -f 'log', $script:LogPath)
Write-Host "--------------------------------------------------------" -ForegroundColor DarkGray
Write-Host 'Next steps' -ForegroundColor White
Write-Host "  1. Open a new terminal (PATH updated with $deapthBinDir)"
Write-Host "  2. deapth doctor"
Write-Host "  3. deapth setup"
Write-Host "  4. deapth"
if ($desktopStatus -eq 'installed') { Write-Host "  5. deapth-desktop  (or Start Menu -> Deapth)" } else { Write-Host "  5. powershell -ExecutionPolicy Bypass -File scripts\build-desktop.ps1" }
Write-Host ""
