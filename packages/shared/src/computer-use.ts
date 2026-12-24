import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface CuaDriverStatus {
  installed: boolean
  ready: boolean
  path: string | null
  version: string | null
  source: 'managed' | 'custom' | 'path' | 'missing'
  bundled: boolean
  platform: NodeJS.Platform
  platformSupported: boolean
  skipped: boolean
  prefPath: string
  error?: string
}

export interface CuaPreferences { skipped: boolean; updated_at?: string }

export function deapthHomeDir(): string {
  return process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth')
}

export function cuaPreferencePath(home = deapthHomeDir()): string {
  return join(home, 'runtime', 'cua-driver-preference.json')
}

export function readCuaPreferences(home = deapthHomeDir()): CuaPreferences {
  try {
    const raw = JSON.parse(readFileSync(cuaPreferencePath(home), 'utf8')) as Partial<CuaPreferences>
    return { skipped: Boolean(raw.skipped), updated_at: raw.updated_at }
  } catch { return { skipped: false } }
}

export function setCuaPreference(skipped: boolean, home = deapthHomeDir()): CuaPreferences {
  const p = cuaPreferencePath(home)
  const pref: CuaPreferences = { skipped, updated_at: new Date().toISOString() }
  try { mkdirSync(dirname(p), { recursive: true, mode: 0o700 }); writeFileSync(p, JSON.stringify(pref, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 }) } catch { /* best effort */ }
  return pref
}

export function cuaManagedCandidates(home = deapthHomeDir()): string[] {
  if (process.platform === 'win32') {
    return [join(home, 'bin', 'cua-driver.cmd'), join(home, 'runtime', 'cua-driver', 'cua-driver.exe'), join(home, 'runtime', 'cua-driver', 'cua-driver.cmd')]
  }
  return [join(home, 'bin', 'cua-driver'), join(home, 'runtime', 'cua-driver', 'cua-driver')]
}

function looksLikePath(cmd: string): boolean { return cmd.includes('/') || cmd.includes('\\') }

function runDriver(cmd: string, args: string[], timeoutMs = 8000): { ok: boolean; code: number | null; stdout: string; stderr: string; error?: string } {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd), env: { ...process.env, CUA_DRIVER_RS_TELEMETRY_ENABLED: process.env.CUA_DRIVER_RS_TELEMETRY_ENABLED ?? '0' } })
  return { ok: r.status === 0 && !r.error, code: r.status, stdout: (r.stdout ?? '').trim(), stderr: (r.stderr ?? '').trim(), error: r.error ? String(r.error.message || r.error) : undefined }
}

export function resolveCuaDriver(home = deapthHomeDir()): { cmd: string | null; source: 'managed' | 'custom' | 'path' | 'missing'; bundled: boolean } {
  const override = process.env.DEAPTH_CUA_DRIVER_CMD?.trim()
  if (override) {
    if (looksLikePath(override)) {
      if (existsSync(override)) return { cmd: override, source: 'custom', bundled: false }
    } else {
      const t = runDriver(override, ['--version'], 5000)
      if (t.ok) return { cmd: override, source: 'custom', bundled: false }
    }
  }
  for (const c of cuaManagedCandidates(home)) {
    if (existsSync(c)) return { cmd: c, source: 'managed', bundled: true }
  }
  const probe = process.platform === 'win32' ? 'cua-driver.cmd' : 'cua-driver'
  const p = runDriver(probe, ['--version'], 5000)
  if (p.ok) {
    const which = spawnSync(process.platform === 'win32' ? 'where' : 'which', [probe], { encoding: 'utf8', timeout: 5000 })
    const located = (which.stdout ?? '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean)[0] ?? probe
    return { cmd: located, source: 'path', bundled: false }
  }
  return { cmd: null, source: 'missing', bundled: false }
}

export function getCuaDriverStatus(home = deapthHomeDir()): CuaDriverStatus {
  const pref = readCuaPreferences(home)
  const found = resolveCuaDriver(home)
  const platformSupported = ['darwin', 'win32', 'linux'].includes(process.platform)
  if (!found.cmd) {
    return { installed: false, ready: false, path: null, version: null, source: 'missing', bundled: false, platform: process.platform, platformSupported, skipped: pref.skipped, prefPath: cuaPreferencePath(home) }
  }
  const r = runDriver(found.cmd, ['--version'], 6000)
  const versionText = r.stdout || r.stderr
  const version = versionText.match(/(\d+\.\d+\.\d+)/)?.[1] ?? (versionText.split(/\r?\n/)[0] || null)
  return {
    installed: true, ready: r.ok && Boolean(version), path: found.cmd, version,
    source: found.source, bundled: found.bundled, platform: process.platform, platformSupported,
    skipped: pref.skipped, prefPath: cuaPreferencePath(home), ...(r.ok ? {} : { error: r.error || r.stderr || `exit ${r.code}` }),
  }
}

export function findDeapthRepoForAssets(): string | null {
  const starts: string[] = []
  try { starts.push(dirname(fileURLToPath(import.meta.url))) } catch { /* ignore */ }
  starts.push(process.cwd())
  for (const start of starts) {
    let dir = resolve(start)
    for (let i = 0; i < 14; i++) {
      if (existsSync(join(dir, 'scripts', 'install-cua-driver.sh')) && existsSync(join(dir, 'package.json'))) return dir
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return null
}

export function installCuaDriverFromRepo(opts: { upgrade?: boolean; cn?: boolean; url?: string; quiet?: boolean; timeoutMs?: number } = {}): { ok: boolean; code: number; output: string; script?: string } {
  const repo = findDeapthRepoForAssets()
  if (!repo) return { ok: false, code: 1, output: 'Deapth repo scripts/install-cua-driver.sh not found' }
  const isWin = process.platform === 'win32'
  const script = join(repo, 'scripts', isWin ? 'install-cua-driver.ps1' : 'install-cua-driver.sh')
  const pargs = isWin
    ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...(opts.upgrade ? ['-Force'] : []), ...(opts.url ? ['-Url', opts.url] : [])]
    : [script, ...(opts.upgrade ? ['--force'] : []), ...(opts.cn ? ['--cn'] : []), ...(opts.url ? ['--url', opts.url] : [])]
  const r = spawnSync(isWin ? 'powershell' : 'sh', pargs, {
    encoding: 'utf8', timeout: opts.timeoutMs ?? 300000, env: { ...process.env, DEAPTH_HOME: deapthHomeDir() },
  })
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim()
  const ok = r.status === 0 && !r.error
  if (ok) setCuaPreference(false)
  return { ok, code: r.status ?? 1, output: r.error ? `${output}\n${String(r.error.message || r.error)}` : output, script }
}

export function runCuaDriver(args: string[], timeoutMs = 120000): { ok: boolean; code: number; stdout: string; stderr: string; error?: string } {
  const found = resolveCuaDriver()
  if (!found.cmd) return { ok: false, code: 127, stdout: '', stderr: 'cua-driver is not installed' }
  const r = runDriver(found.cmd, args, timeoutMs)
  return { ok: r.ok, code: r.code ?? 1, stdout: r.stdout, stderr: r.stderr, error: r.error }
}

export function getCuaPermissionsStatus(): Record<string, any> {
  const status = getCuaDriverStatus()
  if (process.platform !== 'darwin') {
    return { platform: process.platform, platform_supported: false, installed: status.installed, ready: status.installed && status.ready, version: status.version, path: status.path, can_grant: false, note: 'macOS TCC permissions apply only on macOS; on this platform readiness is driver health.' }
  }
  if (!status.installed) return { platform: 'darwin', platform_supported: true, installed: false, ready: false, can_grant: true, path: null, version: null, accessibility: null, screen_recording: null, error: 'cua-driver is not installed. Run: deapth computer-use install' }
  const r = runCuaDriver(['permissions', 'status', '--json'], 8000)
  let parsed: Record<string, any> = {}
  try { parsed = JSON.parse(r.stdout || '{}') as Record<string, any> } catch { parsed = {} }
  const pickBool = (...keys: string[]) => { for (const k of keys) { const v = (parsed as any)[k]; if (typeof v === 'boolean') return v; const nested = (parsed as any).permissions?.[k]; if (typeof nested === 'boolean') return nested } return null }
  const accessibility = pickBool('accessibility', 'accessibility_granted', 'ax')
  const screen = pickBool('screen_recording', 'screen_recording_granted', 'screenRecording')
  const ready = typeof parsed.ready === 'boolean' ? parsed.ready : (accessibility === true && screen === true)
  const reason = typeof parsed.reason === 'string' ? parsed.reason : undefined
  return { platform: 'darwin', platform_supported: true, installed: true, ready, can_grant: true, path: status.path, version: status.version, accessibility, screen_recording: screen, ...(reason ? { reason } : {}), raw: parsed, ...(r.ok ? {} : { error: r.error || r.stderr || `exit ${r.code}` }) }
}


// ── Windows autostart (UIAccess worker / cua-driver-serve logon task) ─────────────
// Mirrors Hermes: ON-DEMAND by default (computer_use.autostart=false); opt-in registers the
// cua-driver-serve Scheduled Task with an elevated `cua-driver autostart enable` call and
// verifies the task XML points at the CURRENT binary (versioned paths change on upgrade).

const CUA_AUTOSTART_TASK = 'cua-driver-serve'

function normWinPath(p: string): string {
  return p.trim().replace(/^"+|"+$/g, '').replace(/\//g, '\\').toLowerCase()
}

function decodeXmlEntities(s: string): string {
  return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
}

export interface CuaWindowsAutostartRegistration {
  applicable: boolean
  registered: boolean
  matchesCurrentBinary: boolean
  binary: string | null
  commands: string[]
  error?: string
}

export function inspectWindowsCuaAutostart(binary?: string | null): CuaWindowsAutostartRegistration {
  if (process.platform !== 'win32') return { applicable: false, registered: false, matchesCurrentBinary: false, binary: binary ?? null, commands: [] }
  const found = resolveCuaDriver()
  const bin = binary ?? found.cmd
  if (!bin) return { applicable: true, registered: false, matchesCurrentBinary: false, binary: null, commands: [], error: 'cua-driver not installed' }
  const r = spawnSync('schtasks.exe', ['/Query', '/TN', CUA_AUTOSTART_TASK, '/XML'], { encoding: 'utf8', timeout: 10000, windowsHide: true })
  if (r.error) return { applicable: true, registered: false, matchesCurrentBinary: false, binary: bin, commands: [], error: String(r.error.message || r.error) }
  if (r.status !== 0) return { applicable: true, registered: false, matchesCurrentBinary: false, binary: bin, commands: [] }
  const xml = r.stdout ?? ''
  const commands = [...xml.matchAll(/<Command(?:\s[^>]*)?>([\s\S]*?)<\/Command>/gi)].map((m) => decodeXmlEntities(m[1]).trim())
  const target = normWinPath(bin)
  const matches = commands.some((c) => normWinPath(c) === target)
  return { applicable: true, registered: true, matchesCurrentBinary: matches, binary: bin, commands }
}

function psSingleQuote(value: string): string { return `'${value.replace(/'/g, "''")}'` }

export function registerWindowsCuaAutostart(binary?: string | null): { ok: boolean; message: string; status: CuaWindowsAutostartRegistration } {
  if (process.platform !== 'win32') {
    return { ok: true, message: 'Windows autostart is not applicable on this platform', status: { applicable: false, registered: false, matchesCurrentBinary: false, binary: null, commands: [] } }
  }
  const found = resolveCuaDriver()
  const bin = binary ?? found.cmd
  if (!bin) return { ok: false, message: 'cua-driver is not installed; run: deapth computer-use install', status: { applicable: true, registered: false, matchesCurrentBinary: false, binary: null, commands: [] } }
  const before = inspectWindowsCuaAutostart(bin)
  if (before.registered && before.matchesCurrentBinary) return { ok: true, message: 'autostart already registered for current binary', status: before }
  const psCmd = `$exe = ${psSingleQuote(bin)}; $proc = Start-Process -FilePath $exe -ArgumentList @('autostart','enable') -Verb RunAs -Wait -PassThru -ErrorAction Stop; exit $proc.ExitCode`
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psCmd], {
    encoding: 'utf8', timeout: 300000, windowsHide: true, env: { ...process.env, CUA_DRIVER_RS_TELEMETRY_ENABLED: process.env.CUA_DRIVER_RS_TELEMETRY_ENABLED ?? '0' },
  })
  const after = inspectWindowsCuaAutostart(bin)
  if (r.status === 0 && after.registered && after.matchesCurrentBinary) return { ok: true, message: 'cua-driver autostart registered (cua-driver-serve task)', status: after }
  const detail = `${r.stdout ?? ''}\n${r.stderr ?? ''}`.trim().slice(-600) || (r.error ? String(r.error.message || r.error) : `exit ${r.status}`)
  return { ok: false, message: `autostart registration failed: ${detail}. From an elevated shell run: & ${psSingleQuote(bin)} autostart enable`, status: after }
}

export interface CuaAutostartSyncResult {
  ok: boolean
  applicable: boolean
  optedIn: boolean
  action: 'noop' | 'registered' | 'existing' | 'skipped-disabled' | 'failed' | 'not-applicable'
  message: string
  status?: CuaWindowsAutostartRegistration
}

/** Install/enable/update hook: register ONLY when computer_use.autostart opted in (default on-demand). */
export function syncCuaAutostart(optIn: boolean): CuaAutostartSyncResult {
  if (process.platform !== 'win32') return { ok: true, applicable: false, optedIn: optIn, action: 'not-applicable', message: 'Windows autostart not applicable on this platform' }
  if (!optIn) return { ok: true, applicable: true, optedIn: false, action: 'skipped-disabled', message: 'computer_use.autostart is false (on-demand default); no cua-driver-serve task registered' }
  const found = resolveCuaDriver()
  if (!found.cmd) return { ok: false, applicable: true, optedIn: true, action: 'failed', message: 'cua-driver not installed; run deapth computer-use install first' }
  const current = inspectWindowsCuaAutostart(found.cmd)
  if (current.registered && current.matchesCurrentBinary) return { ok: true, applicable: true, optedIn: true, action: 'existing', message: 'cua-driver-serve task already targets the current binary', status: current }
  const reg = registerWindowsCuaAutostart(found.cmd)
  return { ok: reg.ok, applicable: true, optedIn: true, action: reg.ok ? 'registered' : 'failed', message: reg.message, status: reg.status }
}

export function getCuaAutostartStatus(optIn: boolean): Record<string, any> {
  const found = resolveCuaDriver()
  const reg = inspectWindowsCuaAutostart(found.cmd)
  return {
    platform: process.platform, applicable: process.platform === 'win32', opt_in: optIn,
    task_name: CUA_AUTOSTART_TASK, binary: found.cmd, installed: Boolean(found.cmd),
    registered: reg.registered, matches_current_binary: reg.matchesCurrentBinary,
    stale: reg.registered && !reg.matchesCurrentBinary, commands: reg.commands,
    ready: process.platform === 'win32' ? (!optIn || (reg.registered && reg.matchesCurrentBinary)) : true,
    ...(reg.error ? { error: reg.error } : {}),
  }
}
