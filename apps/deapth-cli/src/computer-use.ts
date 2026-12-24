/** `deapth computer-use` — cua-driver install/status/doctor/permissions/skip (Hermes-style guidance). */
import { spawnSync } from 'node:child_process'
import {
  getCuaDriverStatus, getCuaPermissionsStatus, installCuaDriverFromRepo,
  resolveCuaDriver, runCuaDriver, setCuaPreference, readCuaPreferences,
  getCuaAutostartStatus, syncCuaAutostart,
} from '@deapth/shared/computer-use'
import { configGet, configSet } from './config.ts'

const out = (s: string) => process.stdout.write(`${s}\n`)
const errOut = (s: string) => process.stderr.write(`${s}\n`)
const help = () => out(`deapth computer-use — manage Computer Use (cua-driver)

Usage:
  deapth computer-use install [--upgrade] [--cn] [--url URL]
      Install or repair cua-driver into ~/.deapth/runtime/cua-driver (+ ~/.deapth/bin/cua-driver).
      --upgrade / -f  force reinstall even if already present
      --cn            keep China mirror environment for downloads
      --url URL       direct cua-driver archive URL (restricted networks)
  deapth computer-use status [--json]
      Show installed path/version/readiness; prints the install command when missing.
  deapth computer-use doctor [--json] [--include CHECK] [--skip CHECK]
      Run cua-driver's own doctor/health check matrix.
  deapth computer-use permissions status [--json]
      macOS: check Accessibility + Screen Recording grants for CuaDriver identity.
  deapth computer-use permissions grant
      macOS: launch CuaDriver via LaunchServices so the OS dialog is attributed to it.
  deapth computer-use skip
      Remember that cua-driver is skipped (installer/update won't reinstall automatically).
  deapth computer-use autostart status [--json] | sync | enable | disable
      Windows only: opt-in (computer_use.autostart) logon Task for cua-driver-serve.
      Default is on-demand (no scheduled task). enable registers via elevated cua-driver autostart enable.

Environment: DEAPTH_HOME, DEAPTH_CUA_DRIVER_CMD, DEAPTH_GITHUB_MIRROR, DEAPTH_CUA_DRIVER_URL.`)

function printStatus(st: ReturnType<typeof getCuaDriverStatus>, asJson: boolean): number {
  if (asJson) { out(JSON.stringify(st, null, 2)); return st.installed && st.ready ? 0 : 1 }
  if (!st.installed) {
    out('cua-driver: not installed')
    if (st.skipped) out('  Preference: skipped (cleared when you install explicitly)')
    out('  Run: deapth computer-use install')
    return 1
  }
  const src = st.source === 'managed' ? (st.bundled ? 'managed ~/.deapth/runtime' : 'managed') : st.source === 'custom' ? 'custom DEAPTH_CUA_DRIVER_CMD' : 'PATH'
  out(`cua-driver: installed at ${st.path} (${st.version ?? 'unknown version'}, ${src})`)
  if (!st.platformSupported) out(`  ! Platform ${st.platform} is not supported by cua-driver`)
  if (!st.ready) {
    out(`  ⚠ Repair required: ${st.error || 'runtime check failed'}`)
    out('    Run: deapth computer-use install --upgrade')
    return 1
  }
  out('  ✓ Runtime ready')
  if (st.skipped) out('  (preference=skipped; explicit install/update can still refresh it)')
  return 0
}

function cmdPermissions(args: string[]): number {
  const sub = args[0] || 'status'
  if (sub === 'grant') {
    if (process.platform !== 'darwin') { errOut('deapth computer-use permissions grant: only supported on macOS (no TCC permission model on this platform).'); return 2 }
    const st = getCuaDriverStatus()
    if (!st.installed) { errOut('cua-driver is not installed. Run: deapth computer-use install'); return 1 }
    const found = resolveCuaDriver()
    if (!found.cmd) { errOut('cua-driver not found'); return 1 }
    out('Launching CuaDriver to request Accessibility + Screen Recording permissions...')
    const r = spawnSync(found.cmd, ['permissions', 'grant'], { stdio: 'inherit', windowsHide: false })
    if (r.error) { errOut(String(r.error.message || r.error)); return 1 }
    return r.status ?? 1
  }
  if (sub === 'status') {
    const json = args.includes('--json')
    const st = getCuaPermissionsStatus()
    if (json) { out(JSON.stringify(st, null, 2)); return st.ready ? 0 : 1 }
    if (!st.platform_supported) { out(`Computer Use permissions are a macOS concept; on ${st.platform} readiness is driver health (run: deapth computer-use doctor).`); return 0 }
    if (!st.installed) { out('cua-driver: not installed\n  Run: deapth computer-use install'); return 1 }
    const g = (v: any) => v === true ? '✅' : v === false ? '❌' : '•'
    out(`cua-driver: ${st.path} (${st.version ?? 'unknown'})`)
    out(`  ${g(st.accessibility)} Accessibility`)
    out(`  ${g(st.screen_recording)} Screen Recording`)
    for (const c of (Array.isArray(st.raw?.checks) ? st.raw.checks : [])) {
      if (c?.status && c.status !== 'ok') out(`  ⚠ ${String(c.label ?? c.name ?? 'check')}: ${String(c.message ?? c.detail ?? '')}`)
    }
    if (st.reason) out(`  • ${st.reason}`)
    if (st.error) out(`  ⚠ ${st.error}`)
    if (!st.ready) out('  Grant: deapth computer-use permissions grant')
    return st.ready ? 0 : 1
  }
  errOut(`unknown permissions subcommand '${sub}' (use status|grant)`); return 2
}


async function cuaAutostartOptIn(): Promise<boolean> {
  try { const v = String(await configGet('computer_use.autostart')).trim().toLowerCase(); return ['true', '1', 'yes', 'on'].includes(v) } catch { return false }
}

async function cmdAutostart(args: string[]): Promise<number> {
  const sub = args[0] || 'status'
  const optIn = await cuaAutostartOptIn()
  if (sub === 'status') {
    const st = getCuaAutostartStatus(optIn)
    if (args.includes('--json')) { out(JSON.stringify(st, null, 2)); return 0 }
    out(`Windows autostart (computer_use.autostart): ${optIn ? 'enabled (opt-in)' : 'off — on-demand default'}`)
    if (process.platform !== 'win32') { out('  Not applicable on this platform (Windows-only logon task).'); return 0 }
    if (!st.installed) { out('  cua-driver not installed. Run: deapth computer-use install'); return 1 }
    out(`  binary: ${st.binary}`)
    out(`  scheduled task ${st.task_name}: ${st.registered ? (st.matches_current_binary ? '✓ registered for current binary' : '⚠ registered but points to a stale binary') : 'not registered'}`)
    if (st.stale) out('  Repair: deapth computer-use autostart enable (elevated)')
    else if (optIn && !st.registered) out('  Register: deapth computer-use autostart enable (elevated)')
    return optIn && (!st.registered || !st.matches_current_binary) ? 1 : 0
  }
  if (sub === 'sync') {
    const r = syncCuaAutostart(optIn)
    out(`${r.ok ? '✓' : '⚠'} ${r.message}`)
    return r.ok ? 0 : 1
  }
  if (sub === 'enable') {
    await configSet('computer_use.autostart', 'true')
    out('Saved config: computer_use.autostart = true')
    if (process.platform !== 'win32') { out('Windows-only setting; nothing to register on this platform.'); return 0 }
    const r = syncCuaAutostart(true)
    if (r.ok) { out(`✓ ${r.message}`); return 0 }
    errOut(`X ${r.message}`); return 1
  }
  if (sub === 'disable') {
    await configSet('computer_use.autostart', 'false')
    out('Saved config: computer_use.autostart = false (on-demand default)')
    if (process.platform === 'win32' && resolveCuaDriver().cmd) {
      const r = runCuaDriver(['autostart', 'disable'], 60000)
      if (r.ok) out('Removed cua-driver-serve scheduled task')
      else out('Note: existing scheduled task not removed (run elevated: cua-driver autostart disable)')
    }
    return 0
  }
  errOut(`unknown autostart subcommand '${sub}' (use status|sync|enable|disable)`); return 2
}

export async function computerUseCommand(args: string[] = []): Promise<number> {
  const sub = args[0] || 'status'
  const rest = args.slice(1)
  if (['--help', '-h', 'help'].includes(sub)) { help(); return 0 }
  if (sub === 'install' || sub === 'repair') {
    const upgrade = rest.includes('--upgrade') || rest.includes('-f') || rest.includes('--force')
    const cn = rest.includes('--cn') || process.env.DEAPTH_MIRROR === 'cn'
    const ui = rest.indexOf('--url'); const url = ui >= 0 ? rest[ui + 1] : process.env.DEAPTH_CUA_DRIVER_URL
    out(`Installing cua-driver (${upgrade ? 'force refresh' : 'if missing'})...`)
    const r = installCuaDriverFromRepo({ upgrade, cn, url })
    if (r.output) out(r.output)
    if (!r.ok) {
      if (r.output.includes('restricted networks') || r.output.includes('download failed')) errOut('Tip: set DEAPTH_GITHUB_MIRROR (proxy prefix) or DEAPTH_CUA_DRIVER_URL to a reachable release asset.')
      errOut('cua-driver install failed (optional). Core Deapth still works.')
      return 1
    }
    out('✓ cua-driver installed; preference cleared')
    if (process.platform === 'darwin') out('Next: grant macOS permissions with: deapth computer-use permissions grant')
    else if (process.platform === 'win32') {
      const optIn = await cuaAutostartOptIn()
      if (optIn) {
        const sync = syncCuaAutostart(true)
        if (sync.ok) out(`✓ ${sync.message}`)
        else errOut(`⚠ ${sync.message}`)
      } else {
        out('Note: cua-driver may spawn a UIAccess worker (cua-driver-uia.exe); Windows/SmartScreen may prompt the first time it runs.')
        out('Windows autostart is off (on-demand default). To register the logon task: set computer_use.autostart: true and run deapth computer-use autostart enable (UAC).')
      }
      out('Run: deapth computer-use doctor')
    }
    return printStatus(getCuaDriverStatus(), false)
  }
  if (sub === 'status') { return printStatus(getCuaDriverStatus(), rest.includes('--json')) }
  if (sub === 'skip' || sub === 'disable') {
    setCuaPreference(true); out('Saved preference: skip cua-driver (installer/update will not auto-install/refresh).'); return 0
  }
  if (sub === 'doctor') {
    const st = getCuaDriverStatus()
    if (!st.installed) { out('cua-driver: not installed\n  Run: deapth computer-use install'); return 2 }
    const found = resolveCuaDriver(); if (!found.cmd) return 2
    const pargs = ['doctor', ...(rest.includes('--json') ? ['--json'] : []), ...rest.filter((a) => a !== '--json')]
    const r = spawnSync(found.cmd, pargs, { stdio: 'inherit', timeout: 120000, windowsHide: true })
    if (r.error) { errOut(String(r.error.message || r.error)); return 1 }
    return r.status ?? 1
  }
  if (sub === 'autostart') { return await cmdAutostart(rest) }
  if (sub === 'permissions' || sub === 'permission' || sub === 'perms') { return cmdPermissions(rest) }
  if (sub === 'run') { const r = runCuaDriver(rest); if (r.stdout) out(r.stdout); if (r.stderr) errOut(r.stderr); return r.ok ? 0 : r.code }
  if (sub === 'prefer' && rest[0] === 'status') { out(JSON.stringify(readCuaPreferences(), null, 2)); return 0 }
  errOut(`unknown computer-use subcommand '${sub}' (try: deapth computer-use --help)`); return 2
}
