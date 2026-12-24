/** Install/update/uninstall/migrate/repair/launch desktop CLI (following Hermes's "install + runtime env check + doctor/update/uninstall" pattern). */
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { configMigrate } from './config.ts'
import { doctorCommand, sessionsRepairCommand } from './admin.ts'
import { findRepoRoot } from './gateway.ts'
import { getCuaDriverStatus, installCuaDriverFromRepo } from '@deapth/shared/computer-use'

const homeDir = () => process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth')
const line = (s: string) => process.stdout.write(`${s}\n`)
const warn = (s: string) => process.stderr.write(`${s}\n`)

function hasCommand(cmd: string, args: string[] = ['--version']): { ok: boolean; version?: string } {
  try {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 8000 })
    if (r.status === 0) return { ok: true, version: (r.stdout || r.stderr || '').trim().split('\n')[0] }
    return { ok: false }
  } catch { return { ok: false } }
}
function run(cmd: string, args: string[], cwd: string): number {
  line(`$ ${cmd} ${args.join(' ')}`)
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit', env: process.env })
  if (r.error) { warn(String(r.error.message || r.error)); return 1 }
  return r.status ?? 1
}
function ensureHomeLayout(): string[] {
  const home = homeDir(); const created: string[] = []
  for (const d of ['states', 'logs', 'memory', 'skills', 'plugins', 'plugins/ui', 'cron', 'workspace', 'gateway', 'bin']) {
    const p = join(home, d)
    if (!existsSync(p)) { mkdirSync(p, { recursive: true, mode: 0o700 }); created.push(d) }
  }
  return created
}

function desktopMarker(): string { return join(homeDir(), 'desktop-installed.json') }
function buildDesktopFromCli(root: string, args: string[], skipWorkspaceBuild = false): number {
  const script = join(root, 'scripts', process.platform === 'win32' ? 'build-desktop.ps1' : 'build-desktop.sh')
  if (!existsSync(script)) { warn(`desktop build script not found: ${script}`); return 1 }
  const mirror = args.includes('--cn') ? 'cn' : args.includes('--global') ? 'global' : (process.env.DEAPTH_MIRROR || 'auto')
  const env = { ...process.env, ...(skipWorkspaceBuild ? { DEAPTH_SKIP_WORKSPACE_BUILD: '1' } : {}), ...(mirror !== 'auto' ? { DEAPTH_MIRROR: mirror } : {}) }
  const pargs = process.platform === 'win32'
    ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...(mirror !== 'auto' ? ['-Mirror', mirror] : []), ...(skipWorkspaceBuild ? ['-SkipWorkspaceBuild'] : [])]
    : [script, ...(mirror !== 'auto' ? ['--mirror', mirror] : []), ...(skipWorkspaceBuild ? ['--skip-workspace-build'] : [])]
  const cmd = process.platform === 'win32' ? 'powershell' : 'sh'
  line(`$ ${cmd} ${pargs.join(' ')}`)
  const r = spawnSync(cmd, pargs, { cwd: root, stdio: 'inherit', env })
  if (r.error) { warn(String(r.error.message || r.error)); return 1 }
  return r.status ?? 1
}

export async function installCommand(args: string[] = []): Promise<number> {
  const home = homeDir()
  line(`Deapth install — DEAPTH_HOME=${home}`)
  // 1. Node version
  const major = Number(process.versions.node.split('.')[0])
  const nodeOk = major >= 24
  line(`${nodeOk ? '✓' : '✗'} Node ${process.versions.node}${nodeOk ? '' : ' (requires >= 24; install Node 24 LTS from https://nodejs.org or your package manager)'}`)
  if (!nodeOk) return 1
  // 2. directories + config
  const created = ensureHomeLayout()
  if (created.length) line(`✓ created ~/.deapth directories: ${created.join(', ')}`)
  try {
    const added = await configMigrate()
    line(`✓ config ready (${join(home, 'config.yaml')})${added.length ? ` — added ${added.length} default section(s)` : ''}`)
  } catch (e) { warn(`! config migrate skipped: ${String((e as Error)?.message ?? e)}`) }
  // 3. optional runtime dependencies (Deapth core is Node/TS; others optional)
  line('\nRuntime dependencies:')
  const checks: Array<[string, string, string[], boolean, string]> = [
    ['Node.js', 'node', ['--version'], true, 'required — https://nodejs.org (or bundled ~/.deapth/runtime/node)'],
    ['git', 'git', ['--version'], false, 'needed for git tools / skills / plugins / updates — https://git-scm.com'],
    ['rg (ripgrep)', 'rg', ['--version'], false, 'search_files acceleration — brew/apt/choco install ripgrep'],
    ['python3', process.platform === 'win32' ? 'python' : 'python3', ['--version'], false, 'optional for OCR/PDF/computer-use helpers — https://python.org'],
    ['cua-driver', 'cua-driver', ['--version'], false, 'optional computer-use driver — run scripts/install-cua-driver.sh (or .ps1) / re-run installer'],
    ['pnpm', 'pnpm', ['--version'], false, 'private runtime pnpm at ~/.deapth/runtime/bin/pnpm (bundled with installer)'],
  ]
  const runtimeCandidates: Record<string, string[]> = {
    'pnpm': process.platform === 'win32' ? [join(home, 'runtime', 'bin', 'pnpm.cmd')] : [join(home, 'runtime', 'bin', 'pnpm')],
    'cua-driver': process.platform === 'win32' ? [join(home, 'bin', 'cua-driver.cmd')] : [join(home, 'bin', 'cua-driver'), join(home, 'runtime', 'cua-driver', 'cua-driver')],
  }
  for (const [name, cmd, cargs, required, hint] of checks) {
    let r = hasCommand(cmd, cargs)
    if (!r.ok) for (const p of runtimeCandidates[name] ?? []) { if (existsSync(p)) { r = hasCommand(p, cargs); if (r.ok) break } }
    if (!r.ok && name === 'Node.js') { const bn = process.platform === 'win32' ? join(home, 'runtime', 'node', 'node.exe') : join(home, 'runtime', 'node', 'bin', 'node'); if (existsSync(bn)) r = hasCommand(bn, ['--version']) }
    line(`  ${r.ok ? '✓' : (required ? '✗' : '○')} ${name}${r.ok ? ` — ${r.version}` : ` — not found (${hint})`}`)
  }
  const rt = join(home, 'runtime', 'node')
  if (existsSync(rt)) line(`  ✓ bundled runtime: ${rt} (used by ~/.deapth/bin/deapth launcher)`)
  // 4. launcher shims (~/.deapth/bin/deapth + deapth.cmd)
  if (!args.includes('--no-launcher')) {
    try {
      const root = findRepoRoot()
      const entry = join(root, 'apps', 'deapth-cli', 'bin', 'deapth.mjs')
      const bundled = process.platform === 'win32' ? join(home, 'runtime', 'node', 'node.exe') : join(home, 'runtime', 'node', 'bin', 'node')
      const nodeBin = existsSync(bundled) ? bundled : process.execPath
      const sh = join(home, 'bin', 'deapth')
      writeFileSync(sh, `#!/bin/sh\nexec "${nodeBin}" "${entry}" "$@"\n`, { mode: 0o755 }); try { chmodSync(sh, 0o755) } catch { /* ignore */ }
      writeFileSync(join(home, 'bin', 'deapth.cmd'), `@echo off\r\n"${nodeBin}" "${entry}" %*\r\n`)
      if (process.platform !== 'win32') {
        try {
          const localBin = join(homedir(), '.local', 'bin'); mkdirSync(localBin, { recursive: true })
          const link = join(localBin, 'deapth'); rmSync(link, { force: true }); symlinkSync(sh, link)
          line(`✓ global command symlink: ${link} → ${sh}`)
        } catch { /* best effort; installer also creates this */ }
      }
      line(`\n✓ launcher: ${sh}${process.platform === 'win32' ? ' (and deapth.cmd)' : ''}`)
      line(`  add to PATH: export PATH="${join(home, 'bin')}:$PATH"  (PowerShell: $env:Path += ";${join(home, 'bin')}")`)
    } catch (e) { warn(`! launcher not created: ${String((e as Error)?.message ?? e)}`) }
  }
  if (args.includes('--desktop') || args.includes('--include-desktop')) {
    line('\nBuilding and installing Deapth Desktop locally...')
    const code = buildDesktopFromCli(findRepoRoot(), args)
    if (code !== 0) { warn('desktop build failed; CLI install is still usable, rerun: deapth install --desktop'); return code }
  }
  line('\nNext: set a provider secret via `deapth secret set` or Workbench → Models; then `deapth` or `deapth gui`.')
  return 0
}

export async function updateCommand(args: string[] = []): Promise<number> {
  const root = findRepoRoot()
  if (!existsSync(join(root, '.git'))) { warn('deapth update requires a git checkout (this install is not a git repository).'); return 1 }
  if (args.includes('--check')) {
    const r = spawnSync('git', ['fetch', '--all', '--prune'], { cwd: root, stdio: 'inherit' }); if (r.status !== 0) return r.status ?? 1
    return run('git', ['status', '-sb'], root)
  }
  for (const [cmd, cargs] of [['git', ['pull', '--ff-only']], ['pnpm', ['install', '--frozen-lockfile']], ['pnpm', ['build']]] as Array<[string, string[]]>) {
    const code = run(cmd, cargs, root); if (code !== 0) return code
  }
  try { const added = await configMigrate(); line(`✓ config migrated${added.length ? ` (+${added.length} sections)` : ''}`) } catch (e) { warn(`config migrate failed: ${String((e as Error)?.message ?? e)}`) }
  const hasDesktop = existsSync(desktopMarker())
  const wantDesktop = !args.includes('--no-desktop') && (args.includes('--desktop') || args.includes('--include-desktop') || hasDesktop)
  if (wantDesktop) {
    line(hasDesktop && !args.includes('--desktop') ? '\nDesktop install detected — rebuilding Deapth Desktop (use --no-desktop to skip)...' : '\nRebuilding Deapth Desktop...')
    const code = buildDesktopFromCli(root, args, true)
    if (code !== 0) { warn('desktop rebuild failed; CLI was updated successfully. Rerun: sh scripts/build-desktop.sh'); return code }
  }
  try {
    const cua = getCuaDriverStatus()
    if (cua.installed && !cua.skipped) {
      if (process.platform === 'win32') {
        line('\n→ Windows cua-driver refresh deferred (autostart registration requires UAC).')
        line('  Run `deapth computer-use install --upgrade` in an interactive terminal.')
      } else {
        line('\nRefreshing installed cua-driver (Computer Use)...')
        const r = installCuaDriverFromRepo({ upgrade: true })
        if (r.ok) line('✓ cua-driver refreshed')
        else warn('cua-driver refresh failed (optional). Run interactively: deapth computer-use install --upgrade')
      }
    } else if (cua.installed && cua.skipped) {
      line('\ncua-driver refresh skipped (preference=skipped; run deapth computer-use install to enable)')
    }
  } catch (e) { warn(`cua-driver refresh skipped: ${String((e as Error)?.message ?? e)}`) }
  line('✓ Deapth updated. Restart gateway/desktop to use the new build.')
  return 0
}

export async function uninstallCommand(args: string[] = []): Promise<number> {
  const home = homeDir(); const dry = args.includes('--dry-run')
  const launchers = [join(home, 'bin', 'deapth'), join(home, 'bin', 'deapth.cmd')]
  // install also publishes the global command: ~/.local/bin/deapth → <home>/bin/deapth.
  // Remove that symlink too (only when it points into DEAPTH_HOME, so a foreign binary is never touched).
  const globalLink = join(homedir(), '.local', 'bin', 'deapth')
  line(`Deapth uninstall — DEAPTH_HOME=${home}${dry ? ' (dry-run)' : ''}`)
  for (const f of launchers) if (existsSync(f)) { line(`${dry ? 'would remove' : 'remove'} ${f}`); if (!dry) rmSync(f, { force: true }) }
  try {
    const target = readlinkSync(globalLink)
    if (target.startsWith(home)) {
      line(`${dry ? 'would remove' : 'remove'} ${globalLink} → ${target}`)
      if (!dry) rmSync(globalLink, { force: true })
    }
  } catch { /* missing or not a symlink */ }
  if (process.platform === 'win32') {
    // Windows has no ~/.local/bin symlink: install.ps1 adds %DEAPTH_HOME%\bin to the user PATH.
    // Remove that entry (via PowerShell's Environment API; no-op when already absent).
    const binDir = join(home, 'bin')
    if (dry) line(`would remove ${binDir} from the user PATH`)
    else {
      try {
        const ps = "$b=$env:DEAPTH_UNINSTALL_BIN; $p=[Environment]::GetEnvironmentVariable('Path','User'); if ($p) { $n=($p -split ';' | Where-Object { $_ -and ($_.TrimEnd('\\') -ne $b.TrimEnd('\\')) }) -join ';'; if ($n -ne $p) { [Environment]::SetEnvironmentVariable('Path',$n,'User') } }"
        const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
          env: { ...process.env, DEAPTH_UNINSTALL_BIN: binDir }, encoding: 'utf8', timeout: 20000,
        })
        if (r.status === 0) line(`remove ${binDir} from the user PATH (if present)`)
        else warn(`could not edit the user PATH — remove ${binDir} from PATH manually`)
      } catch { warn(`could not edit the user PATH — remove ${binDir} from PATH manually`) }
    }
  }
  // Remove the installer's shell PATH block (# DEAPTH_CLI_PATH marker + the PATH line below it).
  const rcFiles = process.env.SHELL?.endsWith('zsh')
    ? [join(homedir(), '.zshrc'), join(homedir(), '.zprofile')]
    : [join(homedir(), '.bashrc'), join(homedir(), '.profile'), join(homedir(), '.bash_profile'), join(homedir(), '.config', 'fish', 'config.fish')]
  for (const f of rcFiles) {
    if (!existsSync(f)) continue
    const raw = readFileSync(f, 'utf8')
    if (!raw.includes('# DEAPTH_CLI_PATH')) continue
    const lines = raw.split(/\r?\n/); const kept: string[] = []
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].trim() === '# DEAPTH_CLI_PATH') {
        const next = lines[i + 1] ?? ''
        if (/\.local\/bin|deapth\/bin/.test(next)) i += 1
        continue
      }
      kept.push(lines[i])
    }
    line(`${dry ? 'would clean' : 'clean'} ${f} (DEAPTH_CLI_PATH PATH block)`)
    if (!dry) writeFileSync(f, kept.join('\n'))
  }
  if (args.includes('--purge')) {
    if (!args.includes('--yes')) { warn('refusing to delete user data without --yes (use: deapth uninstall --purge --yes)'); return 2 }
    line(`${dry ? 'would remove' : 'remove'} directory ${home} (config, sessions, memory, logs, plugins)`); if (!dry) rmSync(home, { recursive: true, force: true })
    line('✓ purged user data and launchers')
  } else {
    line(`kept user data at ${home} (pass --purge --yes to delete config/sessions/memory/logs)`); line('✓ removed launchers; remove the source checkout manually if desired')
  }
  return 0
}

export async function migrateCommand(args: string[] = []): Promise<number> {
  const home = homeDir(); const created = ensureHomeLayout()
  const added = await configMigrate()
  if (args.includes('--json')) { line(JSON.stringify({ home, config: join(home, 'config.yaml'), createdDirs: created, addedSections: added }, null, 2)); return 0 }
  line(`✓ Deapth data layout ready at ${home}${created.length ? ` (created: ${created.join(', ')})` : ''}`)
  line(`✓ config.yaml migrated (${join(home, 'config.yaml')})${added.length ? ` — added ${added.length} section(s)` : ' — already up to date'}`)
  return 0
}

export async function repairCommand(args: string[] = []): Promise<number> {
  let code = 0
  try { const added = await configMigrate(); line(`✓ config repaired${added.length ? ` (+${added.length} sections)` : ''}`) } catch (e) { warn(`config repair failed: ${String((e as Error)?.message ?? e)}`); code = 1 }
  const sessionsCode = await sessionsRepairCommand({ checkOnly: args.includes('--check-only'), noBackup: args.includes('--no-backup') })
  if (sessionsCode !== 0) code = sessionsCode
  const doctorCode = await doctorCommand(['--fix'])
  if (doctorCode !== 0) code = doctorCode
  line(code === 0 ? '✓ repair completed' : '✗ repair finished with issues (see above)')
  return code
}

export async function guiCommand(args: string[] = []): Promise<number> {
  const root = findRepoRoot()
  const guiDir = join(root, 'apps', 'deapth-gui')
  // Prefer the installed desktop app (desktop-installed.json is written by build-desktop.sh/.ps1).
  if (!args.includes('--dev')) {
    try {
      const info = JSON.parse(readFileSync(desktopMarker(), 'utf8')) as { platform?: string; path?: string; bin?: string }
      if (process.platform === 'darwin' && info.path && existsSync(info.path)) {
        const r = spawnSync('open', ['-a', info.path], { stdio: 'inherit' })
        if (r.status === 0) return 0
        warn(`could not open ${info.path} — falling back to the checkout build`)
      } else if (process.platform !== 'darwin' && info.bin && existsSync(info.bin)) {
        const child = spawn(info.bin, [], { stdio: 'inherit', detached: process.platform === 'win32', env: { ...process.env, DEAPTH_ROOT: root } })
        if (process.platform === 'win32') { child.unref(); return 0 }
        return await new Promise<number>(res => { child.on('error', e => { warn(String(e.message || e)); res(1) }); child.on('exit', (c, s) => res(c ?? (s ? 1 : 0))) })
      }
    } catch { /* no desktop install marker → fall back to the checkout build */ }
  }
  if (!existsSync(guiDir)) { warn('apps/deapth-gui not found in this checkout'); return 1 }
  if (args.includes('--dev')) {
    const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
    return run(pnpm, ['--filter', '@deapth/deapth-gui', 'dev'], root)
  }
  if (!existsSync(join(guiDir, 'dist-electron', 'main.js'))) { warn('GUI not built — run: pnpm gui:build'); return 1 }
  // pnpm links the electron bin under apps/deapth-gui/node_modules/.bin (not the repo root).
  const electronBin = process.platform === 'win32' ? 'electron.cmd' : 'electron'
  const electron = [join(root, 'node_modules', '.bin', electronBin), join(guiDir, 'node_modules', '.bin', electronBin)].find((p) => existsSync(p))
  if (!electron) { warn('electron binary not installed — run: pnpm install'); return 1 }
  line(`Launching Deapth Desktop (${electron})…`)
  const child = spawn(electron, ['.'], { cwd: guiDir, stdio: 'inherit', env: { ...process.env, DEAPTH_ROOT: root } })
  return await new Promise<number>(res => { child.on('error', e => { warn(String(e.message || e)); res(1) }); child.on('exit', (c, s) => res(c ?? (s ? 1 : 0))) })
}
