/**
 * System/management CLI subcommands (adapted from the Hermes command surface):
 * gateway/serve/pause/resume, setup, auth, dump, prompt-size, import,
 * checkpoints, profile (real isolation), skin, model (selectable),
 * fallback (editable), tools (enable/disable persisted), plugins (install/validate/enable-disable), logs, backup.
 */

import { t } from './i18n.ts'
import { VERSION } from './index.ts'
import { chmodSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { readdir, readFile, stat as fsStat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { boot } from '@deapth/app-boot'
import { Context } from '@deapth/cordis'
import '@deapth/skills'
import '@deapth/tools'
import '@deapth/session-persistence'
import '@deapth/system-prompt'
import { deapthHome, activeProfile, configDelete, configGet, configPath, configSet, ensureBuiltinThemeFiles, profileBase, profileDataHome, profileRecordDir, profilesRoot, setActiveProfile, themesDir, workspaceRegistryFile } from './config.ts'
import { dim, green, red, yellow, bold, formatBytes, cliThemeState } from './term.ts'
import { normalizePresetName, THEME_PRESET_IDS, validateThemeDefinition } from '@deapth/shared/theme-config'
import { printTable } from './table.ts'
import { findRepoRoot, gatewayRuntimeFile, loadGatewayGrant, type GatewayGrant } from './gateway.ts'
import { parse as parseYaml, parseDocument } from 'yaml'
import { cleanupLegacy, scanLegacy, scanRuntimeCaches, cleanupRuntimeCaches } from './legacy.ts'
import { createProfileSkeleton, exportProfileTemplate, importProfileTemplate, sanitizeProfileConfigText } from './profileTemplate.ts'

const write = (s: string) => process.stdout.write(s)
const fail = (e: unknown) => { process.stderr.write(`${red('✗')} ${e instanceof Error ? e.message : String(e)}\n`) }
const writeErrText = (msg: string) => { process.stderr.write(`${red('✗')} ${msg}\n`) }

async function withKernel<T>(fn: (ctx: Context) => Promise<T>): Promise<T> {
  let ctx: Context | undefined
  try {
    ctx = await boot()
    try { (ctx as unknown as { gateway?: { setSink?: (f: (l: string) => void) => void } }).gateway?.setSink?.(() => undefined) } catch { /* ignore */ }
    return await fn(ctx)
  } finally {
    try { ctx?.fiber.dispose() } catch { /* ignore */ }
  }
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}
function has(args: string[], ...names: string[]): boolean {
  return names.some((n) => args.includes(n))
}

function isPidAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException)?.code === 'EPERM' }
}

// ── gateway / serve ─────────────────────────────────────────────────────────

function readRuntime(): (GatewayGrant & { pid?: number; startedAt?: number }) | null {
  const file = gatewayRuntimeFile()
  if (!existsSync(file)) return null
  try { return JSON.parse(readFileSync(file, 'utf8')) as GatewayGrant & { pid?: number; startedAt?: number } } catch { return null }
}

export async function gatewayCommand(args: string[]): Promise<number> {
  const sub = args[0] ?? 'status'
  const rest = args.slice(1)
  if (sub === 'run' || sub === 'serve') return await gatewayRun(rest)
  if (sub === 'start') return await gatewayStartBackground(rest)
  if (sub === 'restart') {
    const svc = gatewayServiceKind()
    if (svc) return gatewayServiceRestart(svc)
    const code = await gatewayStopProcess()
    if (code !== 0) return code
    return await gatewayStartBackground(rest)
  }
  if (sub === 'logs') return gatewayLogs(rest)
  if (sub === 'service') return await gatewayService(rest)
  if (sub === 'status') {
    const rt = readRuntime()
    const alive = Boolean(rt && isPidAlive(rt.pid))
    if (has(rest, '--json')) {
      write(JSON.stringify({ running: alive, ...(rt ?? {}), pid_alive: alive }, null, 2) + '\n')
      return alive ? 0 : 1
    }
    if (!rt) { write(dim('gateway: not running (no runtime.json)\n')); return 1 }
    if (!alive) { write(`${yellow('gateway')}: stale runtime.json (pid ${rt.pid} not running) — ${gatewayRuntimeFile()}\n`); return 1 }
    write(`${green('gateway')}: running pid=${rt.pid} url=${rt.url} profile=${rt.profile_id ?? 'default'} instance=${rt.instance_id ?? '-'}\n`)
    return 0
  }
  if (sub === 'attach') {
    try {
      const grant = loadGatewayGrant(flag(rest, '--gateway') ?? 'auto')
      if (has(rest, '--json')) {
        write(JSON.stringify({ url: grant.url, protocols: grant.protocols, profile_id: grant.profile_id ?? 'default', instance_id: grant.instance_id }, null, 2) + '\n')
      } else {
        write(`url: ${grant.url}\nprotocols: ${grant.protocols.join(', ')}\n`)
        write(dim('Use with: deapth --gateway auto <command>   (or: deapth --gateway <runtime.json> ...)\n'))
      }
      return 0
    } catch (e) { fail(e); return 1 }
  }
  if (sub === 'stop') return await gatewayStopProcess()
  process.stderr.write(`deapth gateway: unknown subcommand '${sub}' (try: deapth gateway --help)\n`)
  return 2
}

function gatewayLogFile(): string {
  // Structured logs go to deapth-gateway.log; background gateway stdout/stderr go to deapth-gateway.console.log
  return join(deapthHome(), 'logs', 'deapth-gateway.console.log')
}

/** Whether the OS user service for the Deapth gateway (launchd / systemd --user) is installed on this platform. */
function gatewayServiceKind(): 'launchd' | 'systemd' | null {
  if (process.platform === 'darwin' && existsSync(join(homedir(), 'Library', 'LaunchAgents', 'com.deapth.gateway.plist'))) return 'launchd'
  if (process.platform === 'linux' && existsSync(join(homedir(), '.config', 'systemd', 'user', 'deapth-gateway.service'))) return 'systemd'
  return null
}

function gatewayServiceRestart(kind: 'launchd' | 'systemd'): number {
  if (kind === 'launchd') {
    const domain = `gui/${process.getuid?.() ?? 501}`
    let r = spawnSync('launchctl', ['kickstart', '-k', `${domain}/com.deapth.gateway`], { encoding: 'utf8' })
    if (r.status !== 0) {
      const plist = join(homedir(), 'Library', 'LaunchAgents', 'com.deapth.gateway.plist')
      spawnSync('launchctl', ['bootout', `${domain}/com.deapth.gateway`], { stdio: 'ignore' })
      r = spawnSync('launchctl', ['bootstrap', domain, plist], { encoding: 'utf8' })
    }
    if (r.status !== 0) { fail(new Error(`launchctl restart failed: ${r.stderr || r.stdout}`)); return 1 }
    write(`${green('✓')} restarted launchd service com.deapth.gateway\n`)
    return 0
  }
  const r = spawnSync('systemctl', ['--user', 'restart', 'deapth-gateway.service'], { encoding: 'utf8' })
  if (r.status !== 0) { fail(new Error(`systemctl --user restart failed: ${r.stderr || r.stdout}`)); return 1 }
  write(`${green('✓')} restarted systemd user unit deapth-gateway.service\n`)
  return 0
}

function gatewayServiceStop(kind: 'launchd' | 'systemd'): number {
  if (kind === 'launchd') {
    const domain = `gui/${process.getuid?.() ?? 501}`
    spawnSync('launchctl', ['bootout', `${domain}/com.deapth.gateway`], { stdio: 'ignore' })
    write(`${green('✓')} stopped/unloaded launchd service com.deapth.gateway (re-bootstrap with gateway restart or service install)\n`)
    return 0
  }
  const r = spawnSync('systemctl', ['--user', 'stop', 'deapth-gateway.service'], { encoding: 'utf8' })
  if (r.status !== 0) { fail(new Error(`systemctl --user stop failed: ${r.stderr || r.stdout}`)); return 1 }
  write(`${green('✓')} stopped systemd user unit deapth-gateway.service\n`)
  return 0
}

function gatewayScriptPath(): string {
  const root = findRepoRoot()
  return join(root, 'scripts', 'serve-gateway.mjs')
}

async function gatewayStopProcess(): Promise<number> {
  const svc = gatewayServiceKind()
  if (svc) return gatewayServiceStop(svc)
  const rt = readRuntime()
  if (!rt || !rt.pid || !isPidAlive(rt.pid)) { write(dim('gateway: not running\n')); return 0 }
  try {
    process.kill(rt.pid, 'SIGTERM')
    write(`${green('✓')} sent SIGTERM to gateway pid ${rt.pid}\n`)
    for (let i = 0; i < 40 && isPidAlive(rt.pid); i++) await new Promise((r) => setTimeout(r, 100))
    return 0
  } catch (e) { fail(e); return 1 }
}

/** `deapth gateway start`: start the WebSocket gateway detached from the terminal (logs to ~/.deapth/logs/gateway.log). */
async function gatewayStartBackground(args: string[]): Promise<number> {
  const svc = gatewayServiceKind()
  if (svc) {
    fail(new Error(`gateway is installed as OS user service (${svc}); use \`deapth gateway restart\` / \`deapth gateway stop\` or uninstall the service first`))
    return 1
  }
  const rt = readRuntime()
  if (rt && isPidAlive(rt.pid)) {
    write(`${green('gateway')}: already running pid=${rt.pid} url=${rt.url}\n`)
    return 0
  }
  const root = findRepoRoot()
  const script = join(root, 'scripts', 'serve-gateway.mjs')
  const logFile = gatewayLogFile()
  mkdirSync(join(deapthHome(), 'logs'), { recursive: true })
  const fd = openSync(logFile, 'a', 0o600)
  const extra: string[] = ['--ws']
  const port = flag(args, '--port'); const host = flag(args, '--host')
  if (port) extra.push('--port', port)
  if (host) extra.push('--host', host)
  const childEnv: NodeJS.ProcessEnv = { ...process.env, DEAPTH_APP: 'deapth-gateway' }
  try {
    const envFile = join(deapthHome(), '.env')
    if (existsSync(envFile)) {
      for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
        const m = /^(?:export\s+)?(HTTPS_PROXY|HTTP_PROXY|ALL_PROXY|NO_PROXY|https_proxy|http_proxy|all_proxy|no_proxy)\s*=\s*(.*)$/.exec(line.trim())
        if (m && childEnv[m[1]!] === undefined) childEnv[m[1]!] = m[2]!.replace(/^["']|["']$/g, '')
      }
    }
  } catch { /* ignore */ }
  const child = spawn(process.execPath, ['--use-env-proxy', script, ...extra], {
    cwd: root, env: childEnv, detached: true, stdio: ['ignore', fd, fd],
  })
  child.unref()
  // wait for the gateway to write runtime.json and confirm the pid is alive
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 100))
    const cur = readRuntime()
    if (cur && cur.pid === child.pid && isPidAlive(child.pid)) {
      write(`${green('✓')} gateway started in background pid=${child.pid} url=${cur.url}\n`)
      write(dim(`  logs: ${logFile}\n  stop: deapth gateway stop\n`))
      return 0
    }
    if (child.exitCode !== null) break
  }
  let tail = ''
  try { tail = readFileSync(logFile, 'utf8').slice(-1200) } catch { /* ignore */ }
  fail(new Error(`gateway failed to start (see ${logFile})${tail ? `\n${tail}` : ''}`))
  return 1
}

function gatewayLogs(args: string[]): number {
  const consoleFile = gatewayLogFile()
  const appFile = join(deapthHome(), 'logs', 'deapth-gateway.log')
  const file = existsSync(consoleFile) ? consoleFile : appFile
  if (!existsSync(file)) { write(dim(`no gateway log at ${file}\n`)); return 0 }
  const n = Math.max(1, Math.min(500, parseInt(flag(args, '-n') ?? flag(args, '--lines') ?? '40', 10) || 40))
  const lines = readFileSync(file, 'utf8').split('\n')
  write(lines.slice(-(n + 1)).join('\n') + '\n')
  return 0
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** `deapth gateway service <install|uninstall|status>`: OS user-level service (macOS launchd / Linux systemd --user). */
async function gatewayService(args: string[]): Promise<number> {
  const sub = args[0] ?? 'status'
  const nodeBin = process.execPath
  const script = gatewayScriptPath()
  const root = findRepoRoot()
  const logFile = gatewayLogFile()
  mkdirSync(join(deapthHome(), 'logs'), { recursive: true })
  if (process.platform === 'darwin') {
    const plistPath = join(homedir(), 'Library', 'LaunchAgents', 'com.deapth.gateway.plist')
    const domain = `gui/${process.getuid?.() ?? 501}`
    if (sub === 'install') {
      const rtNow = readRuntime()
      if (!existsSync(plistPath) && rtNow && isPidAlive(rtNow.pid)) {
        fail(new Error(`gateway already running pid=${rtNow.pid} (not service-managed); stop it first: deapth gateway stop — then re-run service install`))
        return 1
      }
      mkdirSync(join(homedir(), 'Library', 'LaunchAgents'), { recursive: true })
      const env: Record<string, string> = { DEAPTH_APP: 'deapth-gateway', PATH: process.env.PATH ?? '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin' }
      if (process.env.DEAPTH_HOME) env.DEAPTH_HOME = process.env.DEAPTH_HOME
      else env.DEAPTH_HOME = deapthHome()
      const envXml = Object.entries(env).map(([k, v]) => `    <key>${xmlEscape(k)}</key>\n    <string>${xmlEscape(v)}</string>`).join('\n')
      const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n  <key>Label</key><string>com.deapth.gateway</string>\n  <key>ProgramArguments</key>\n  <array>\n    <string>${xmlEscape(nodeBin)}</string>\n    <string>--use-env-proxy</string>\n    <string>${xmlEscape(script)}</string>\n    <string>--ws</string>\n  </array>\n  <key>WorkingDirectory</key><string>${xmlEscape(root)}</string>\n  <key>EnvironmentVariables</key>\n  <dict>\n${envXml}\n  </dict>\n  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><true/>\n  <key>StandardOutPath</key><string>${xmlEscape(logFile)}</string>\n  <key>StandardErrorPath</key><string>${xmlEscape(logFile)}</string>\n</dict>\n</plist>\n`
      writeFileSync(plistPath, plist, 'utf8')
      spawnSync('launchctl', ['bootout', `${domain}/com.deapth.gateway`], { stdio: 'ignore' })
      const r = spawnSync('launchctl', ['bootstrap', domain, plistPath], { encoding: 'utf8' })
      if (r.status !== 0 && r.status !== 0) { fail(new Error(`launchctl bootstrap failed: ${r.stderr || r.stdout}`)); return 1 }
      write(`${green('✓')} installed launchd service com.deapth.gateway\n  plist: ${plistPath}\n  auto-start on login + KeepAlive on crash\n`)
      return 0
    }
    if (sub === 'uninstall') {
      spawnSync('launchctl', ['bootout', `${domain}/com.deapth.gateway`], { stdio: 'ignore' })
      if (existsSync(plistPath)) rmSync(plistPath, { force: true })
      write(`${green('✓')} removed launchd service com.deapth.gateway\n`)
      return 0
    }
    if (sub === 'status') {
      const installed = existsSync(plistPath)
      const rt = readRuntime(); const alive = Boolean(rt && isPidAlive(rt.pid))
      write(`${bold('gateway service')}: ${installed ? green('installed') : dim('not installed')} (launchd com.deapth.gateway)\n`)
      write(`  plist: ${plistPath}\n  gateway process: ${alive ? green('running') + ` pid=${rt?.pid}` : yellow('not running')}\n`)
      return 0
    }
  } else if (process.platform === 'linux') {
    const unitDir = join(homedir(), '.config', 'systemd', 'user')
    const unitPath = join(unitDir, 'deapth-gateway.service')
    if (sub === 'install') {
      const rtNow = readRuntime()
      if (!existsSync(unitPath) && rtNow && isPidAlive(rtNow.pid)) {
        fail(new Error(`gateway already running pid=${rtNow.pid} (not service-managed); stop it first: deapth gateway stop — then re-run service install`))
        return 1
      }
      mkdirSync(unitDir, { recursive: true })
      const env = `Environment=DEAPTH_HOME=${deapthHome()}\nEnvironment=PATH=${process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'}`
      const unit = `[Unit]\nDescription=Deapth Agent gateway\nAfter=network.target\n\n[Service]\nType=simple\nWorkingDirectory=${root}\nExecStart=${nodeBin} --use-env-proxy ${script} --ws\n${env}\nRestart=always\nRestartSec=2\nStandardOutput=append:${logFile}\nStandardError=append:${logFile}\n\n[Install]\nWantedBy=default.target\n`
      writeFileSync(unitPath, unit, 'utf8')
      spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' })
      const r = spawnSync('systemctl', ['--user', 'enable', '--now', 'deapth-gateway.service'], { encoding: 'utf8' })
      write(`${green('✓')} installed systemd user unit deapth-gateway.service\n  unit: ${unitPath}\n  auto-start on login + Restart=always\n`)
      if (r.status !== 0) write(dim(`  (systemctl enable returned ${r.status}: ${(r.stderr || '').trim()}; start manually: systemctl --user enable --now deapth-gateway.service)\n`))
      return 0
    }
    if (sub === 'uninstall') {
      spawnSync('systemctl', ['--user', 'disable', '--now', 'deapth-gateway.service'], { stdio: 'ignore' })
      if (existsSync(unitPath)) rmSync(unitPath, { force: true })
      spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' })
      write(`${green('✓')} removed systemd user unit deapth-gateway.service\n`)
      return 0
    }
    if (sub === 'status') {
      const installed = existsSync(unitPath)
      const rt = readRuntime(); const alive = Boolean(rt && isPidAlive(rt.pid))
      write(`${bold('gateway service')}: ${installed ? green('installed') : dim('not installed')} (systemd user deapth-gateway.service)\n`)
      write(`  unit: ${unitPath}\n  gateway process: ${alive ? green('running') + ` pid=${rt?.pid}` : yellow('not running')}\n`)
      return 0
    }
  }
  fail(new Error(`gateway service '${sub}' not supported on ${process.platform} (supported: install|uninstall|status on macOS Linux)`))
  return 1
}

async function gatewayRun(args: string[]): Promise<number> {
  const root = findRepoRoot()
  const script = join(root, 'scripts', 'serve-gateway.mjs')
  const port = flag(args, '--port')
  const host = flag(args, '--host')
  const extra: string[] = ['--ws']
  if (port) extra.push('--port', port)
  if (host) extra.push('--host', host)
  const child = spawn(process.execPath, [script, ...extra], { stdio: 'inherit', env: { ...process.env, DEAPTH_APP: 'deapth-gateway' } })
  return await new Promise<number>((resolveP) => {
    child.on('exit', (code, signal) => {
      if (signal) resolveP(0)
      else resolveP(code ?? 0)
    })
    child.on('error', (e) => { fail(e); resolveP(1) })
  })
}

export async function serveCommand(args: string[]): Promise<number> {
  if (has(args, '--insecure')) {
    process.stderr.write('deapth serve: --insecure is not supported; gateway requires ticket-authenticated loopback (use a TLS reverse proxy for remote access)\n')
    return 2
  }
  return await gatewayRun(args)
}

// ── pause / resume (emergency stop) ──────────────────────────────────────────────

export function pauseFile(): string {
  return join(deapthHome(), 'states', 'paused.json')
}

export async function pauseCommand(args: string[]): Promise<number> {
  const reason = flag(args, '--reason') ?? 'paused by user'
  const file = pauseFile()
  mkdirSync(join(deapthHome(), 'states'), { recursive: true })
  writeFileSync(file, JSON.stringify({ paused: true, reason, at: Date.now() }, null, 2), 'utf8')
  write(`${yellow('⏸ paused')}: ${reason}\n  cron dispatch is paused; new gateway turns are refused until: deapth resume\n`)
  return 0
}

export async function resumeCommand(): Promise<number> {
  const file = pauseFile()
  if (existsSync(file)) rmSync(file, { force: true })
  write(`${green('▶ resumed')}: cron dispatch and gateway turns are active again\n`)
  return 0
}

// ── setup / auth / dump / prompt-size / import ──────────────────────────────

function writeEnvSecret(file: string, name: string, value: string): void {
  let lines: string[] = []
  try { lines = readFileSync(file, 'utf8').split(/\r?\n/) } catch { lines = [] }
  const clean = lines.filter((l) => !new RegExp(`^\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`).test(l))
  while (clean.length && clean[clean.length - 1] === '') clean.pop()
  clean.push(`${name}=${value}`)
  writeFileSync(file, clean.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 })
  try { chmodSync(file, 0o600) } catch { /* best effort */ }
}

export async function setupCommand(): Promise<number> {
  if (!process.stdin.isTTY) {
    write(`${yellow('!')} deapth setup needs an interactive terminal (TTY). Run it directly in your terminal, or use Workbench → Models & Providers.\n`)
    return 1
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const ask = (q: string) => new Promise<string>((res) => rl.question(q, res))
  const presets: Array<{ id: string; label: string; base: string; model: string; keyEnv: string; hint: string }> = [
    { id: 'deepseek', label: 'DeepSeek', base: 'https://api.deepseek.com/v1', model: 'deepseek-chat', keyEnv: 'DEEPSEEK_API_KEY', hint: 'great value coding/reasoning' },
    { id: 'openai', label: 'OpenAI', base: 'https://api.openai.com/v1', model: 'gpt-4o-mini', keyEnv: 'OPENAI_API_KEY', hint: 'OpenAI official API' },
    { id: 'openrouter', label: 'OpenRouter', base: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini', keyEnv: 'OPENROUTER_API_KEY', hint: 'one key for many models' },
    { id: 'siliconflow', label: 'SiliconFlow', base: 'https://api.siliconflow.cn/v1', model: 'deepseek-ai/DeepSeek-V3', keyEnv: 'SILICONFLOW_API_KEY', hint: 'China-friendly, OpenAI-compatible' },
    { id: 'groq', label: 'Groq', base: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile', keyEnv: 'GROQ_API_KEY', hint: 'fast hosted inference' },
    { id: 'custom', label: 'Custom OpenAI-compatible endpoint', base: '', model: '', keyEnv: 'DEAPTH_MODEL_API_KEY', hint: 'any base_url + key env' },
  ]
  try {
    write(`${bold('deapth setup')} — connect a model provider (interactive)\n`)
    write(`${dim('Deapth stores secrets in the profile .env (0600), never in config.yaml. Press Enter to accept defaults.')}\n\n`)
    const curProvider = (await configGet('model.provider')).trim()
    const curModel = (await configGet('model.model')).trim()
    const curBase = (await configGet('model.base_url')).trim()
    const curKeyEnv = (await configGet('model.key_env')).trim()
    presets.forEach((p, i) => {
      const cur = curProvider === p.id ? ' (current)' : ''
      write(`  ${bold(String(i + 1))}. ${p.label}${cur} ${dim(`— ${p.hint}`)}\n`)
      write(`     ${dim(`base_url: ${p.base || '(custom)'} · model: ${p.model || '(custom)'} · key: ${p.keyEnv}`)}\n`)
    })
    write(`  ${bold(String(presets.length + 1))}. Skip for now ${dim('(configure later with: deapth setup)')}\n\n`)
    const defIdx = Math.max(1, presets.findIndex((p) => p.id === curProvider) + 1)
    let choice = (await ask(`Choose provider [1-${presets.length + 1}] [${defIdx}]: `)).trim() || String(defIdx)
    if (!/^\d+$/.test(choice) || Number(choice) < 1 || Number(choice) > presets.length + 1) {
      const typed = presets.find((p) => p.id === choice.toLowerCase())
      if (typed) choice = String(presets.indexOf(typed) + 1)
      else { write(`${yellow('!')} invalid selection; keeping current configuration.\n`); return 0 }
    }
    if (Number(choice) === presets.length + 1) {
      write(`\n${dim('Skipped. Configure anytime: deapth setup   (or Workbench → Models & Providers)')}\n`)
      return 0
    }
    const preset = presets[Number(choice) - 1]
    const provider = (await ask(`provider id [${preset.id}]: `)).trim() || preset.id
    const model = (await ask(`model [${preset.model || curModel || 'gpt-4o-mini'}]: `)).trim() || preset.model || curModel || 'gpt-4o-mini'
    const baseUrl = (await ask(`base_url [${preset.base || curBase || '(provider default)'}]: `)).trim() || preset.base || curBase
    const keyEnv = (await ask(`key_env (env var in .env) [${preset.keyEnv}]: `)).trim() || preset.keyEnv
    const envFile = join(dirname(configPath()), '.env')
    let existingEnv = ''
    try { for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) { const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line); if (m && m[1] === keyEnv) existingEnv = m[2].trim() } } catch { /* none */ }
    const envInShell = process.env[keyEnv]?.trim() ?? ''
    let key = ''
    if (existingEnv || envInShell) {
      write(`\n${green('✓')} ${keyEnv} already found (${existingEnv ? `.env: ${envFile}` : 'shell environment'}); value hidden.\n`)
      const replace = (await ask('Replace it? [y/N]: ')).trim().toLowerCase()
      if (replace === 'y' || replace === 'yes') key = (await ask(`New ${keyEnv} (input visible; stored in .env, 0600): `)).trim()
    } else {
      key = (await ask(`\n${keyEnv} API key (optional, input visible; stored only in .env 0600, Enter to skip): `)).trim()
    }
    if (key) { writeEnvSecret(envFile, keyEnv, key); write(`${green('✓')} saved ${keyEnv} to ${envFile} (0600)\n`) }
    else write(`${yellow('!')} no key saved — set it later in Workbench → Secrets & Env or add ${keyEnv} to ${envFile}\n`)
    await configSet('model.provider', provider)
    await configSet('model.model', model)
    if (baseUrl) await configSet('model.base_url', baseUrl)
    await configSet('model.key_env', keyEnv)
    await configDelete('model.api_key')
    write(`\n${green('✓')} config updated at ${configPath()}\n`)
    write(`  provider=${provider} · model=${model}${baseUrl ? ` · base_url=${baseUrl}` : ''} · key_env=${keyEnv}\n`)
    write(`${dim('Next:')} deapth doctor  →  deapth  (TUI)  or  deapth gui\n`)
    return 0
  } finally {
    rl.close()
  }
}

export async function authCommand(args: string[]): Promise<number> {
  const sub = args[0] ?? 'status'
  if (sub === 'status') {
    const provider = await configGet('model.provider')
    const model = await configGet('model.model')
    const baseUrl = await configGet('model.base_url')
    const keyEnv = await configGet('model.key_env')
    const apiKey = await configGet('model.api_key')
    const envName = keyEnv || 'DEAPTH_MODEL_API_KEY'
    const envSet = Boolean(process.env[envName] || process.env.OPENAI_API_KEY || process.env.DEEPSEEK_API_KEY)
    const hasInline = Boolean(apiKey)
    write(`${bold('auth')}\n`)
    write(`  provider: ${provider || '(unset)'}\n  model:    ${model || '(unset)'}\n`)
    if (baseUrl) write(`  base_url: ${baseUrl}\n`)
    write(`  inline api_key: ${hasInline ? green('set (masked)') : dim('unset')}\n`)
    write(`  env ${envName}: ${envSet ? green('set') : dim('unset')}\n`)
    // Whether credentials exist for the other configured providers (only show set/not-set, never print values)
    const providersRaw = await configGet('model_providers')
    if (providersRaw) {
      try {
        const providers = JSON.parse(providersRaw) as Record<string, { api_key?: string; key_env?: string }>
        for (const [name, cfg] of Object.entries(providers)) {
          const set = Boolean(cfg?.api_key || (cfg?.key_env && process.env[cfg.key_env]))
          write(`  provider ${name}: ${set ? green('credential set') : dim('no credential')}\n`)
        }
      } catch { /* ignore */ }
    }
    return 0
  }
  if (sub === 'logout') {
    const target = args[1]
    const provider = await configGet('model.provider')
    if (target && target !== provider) {
      // Delete model_providers.<target>.api_key
      const removed = await configDelete(`model_providers.${target}.api_key`)
      write(removed ? `${green('✓')} cleared api_key for provider '${target}'\n` : dim(`no stored api_key for provider '${target}'\n`))
      return 0
    }
    const removed = await configDelete('model.api_key')
    write(removed ? `${green('✓')} cleared model.api_key\n` : dim('no stored model.api_key\n'))
    return 0
  }
  process.stderr.write(`deapth auth: unknown subcommand '${sub}' (try: deapth auth --help)\n`)
  return 2
}

export async function dumpCommand(args: string[]): Promise<number> {
  const json = args.includes('--json')
  const cfgText = existsSync(configPath()) ? readFileSync(configPath(), 'utf8') : ''
  const redacted = cfgText.replace(/^(\s*(?:api_key|password|token|secret)\s*:\s*).*$/gim, '$1"[REDACTED]"')
  const info = {
    version: VERSION,
    home: deapthHome(),
    profile: activeProfile(),
    config_path: configPath(),
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    gateway: (() => { const rt = readRuntime(); return rt ? { running: isPidAlive(rt.pid), pid: rt.pid, url: rt.url } : { running: false } })(),
    paused: existsSync(pauseFile()),
  }
  if (json) {
    write(JSON.stringify({ ...info, config_redacted: redacted }, null, 2) + '\n')
    return 0
  }
  write(`${bold('deapth dump')} (redacted)\n`)
  for (const [k, v] of Object.entries(info)) write(`  ${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}\n`)
  write(`\n--- config.yaml (redacted) ---\n${redacted}\n`)
  return 0
}

export async function promptSizeCommand(args: string[]): Promise<number> {
  const cwd = flag(args, '--cwd') ?? process.cwd()
  const json = args.includes('--json')
  try {
    return await withKernel(async (ctx) => {
      const sp = ctx.systemPrompt as unknown as { buildSystemPrompt?: (o: { cwd?: string; projectDir?: string }) => Promise<string> }
      const prompt = (await sp.buildSystemPrompt?.({ cwd, projectDir: cwd })) ?? ''
      const tools = ctx.tools.list().map((t) => ({ name: (t as { name?: string }).name ?? '', description: (t as { description?: string }).description ?? '', parameters: (t as { parameters?: unknown }).parameters }))
      const schemas = JSON.stringify(tools)
      const out = {
        system_prompt_chars: prompt.length,
        system_prompt_bytes: Buffer.byteLength(prompt, 'utf8'),
        tools_count: tools.length,
        tool_schemas_chars: schemas.length,
        tool_schemas_bytes: Buffer.byteLength(schemas, 'utf8'),
        total_bytes: Buffer.byteLength(prompt, 'utf8') + Buffer.byteLength(schemas, 'utf8'),
        top_tools: tools
          .map((t) => ({ name: t.name, bytes: Buffer.byteLength(JSON.stringify(t), 'utf8') }))
          .sort((a, b) => b.bytes - a.bytes)
          .slice(0, 10),
      }
      if (json) { write(JSON.stringify(out, null, 2) + '\n'); return 0 }
      write(`${bold('prompt-size')}\n`)
      write(`  system prompt:  ${out.system_prompt_chars} chars / ${out.system_prompt_bytes} bytes\n`)
      write(`  tools (${out.tools_count}):     schemas ${out.tool_schemas_bytes} bytes\n`)
      write(`  total:          ${out.total_bytes} bytes\n\n`)
      write('  largest tools:\n')
      for (const t of out.top_tools) write(`    ${t.name.padEnd(24)} ${t.bytes} B\n`)
      return 0
    })
  } catch (e) { fail(e); return 1 }
}

export async function importCommand(args: string[]): Promise<number> {
  const zip = args[0]
  if (!zip) { fail(new Error('usage: deapth import <backup.zip>')); return 2 }
  if (!existsSync(zip)) { fail(new Error(`backup not found: ${zip}`)); return 1 }
  // Validate zip entry safety: reject absolute paths / entries containing ..
  const list = spawnSync('unzip', ['-Z1', zip], { encoding: 'utf8' })
  if (list.status !== 0) { fail(new Error(`unzip failed: ${list.stderr?.trim() || 'unzip not available'}`)); return 1 }
  const entries = list.stdout.split('\n').map((s) => s.trim()).filter(Boolean)
  for (const e of entries) {
    if (e.startsWith('/') || e.split('/').includes('..')) { fail(new Error(`unsafe entry in backup: ${e}`)); return 1 }
  }
  const destParent = dirname(deapthHome())
  const r = spawnSync('unzip', ['-o', '-q', zip, '-d', destParent], { encoding: 'utf8' })
  if (r.status !== 0) { fail(new Error(`unzip failed: ${r.stderr?.trim()}`)); return 1 }
  write(`${green('✓')} imported ${entries.length} entry(ies) from ${zip} → ${destParent}\n`)
  write(dim('Existing files were overwritten where present. Restart running TUI/gateway to reload state.\n'))
  return 0
}

// ── checkpoints (real CheckpointService layout: checkpoints/files/<cwdKey>/<id>/meta.json + blobs) ──

interface CkMeta { id?: string; cwd?: string; createdAt?: number; files?: unknown[] }

function dirSize(dir: string): number {
  let total = 0
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) total += dirSize(p)
      else { try { total += statSync(p).size } catch { /* ignore */ } }
    }
  } catch { /* ignore */ }
  return total
}

export async function checkpointsCommandNew(args: string[]): Promise<number> {
  const sub = (args[0] ?? 'status').toLowerCase()
  const dir = join(deapthHome(), 'checkpoints')
  const keepDays = Number(flag(args, '--keep-days') ?? '30') || 30
  try {
    if (sub === 'clear') {
      if (!existsSync(dir)) { write(dim('no checkpoints\n')); return 0 }
      const size = dirSize(dir)
      rmSync(dir, { recursive: true, force: true })
      write(`${green('✓')} cleared checkpoints (${formatBytes(size)}) at ${dir}\n`)
      return 0
    }
    if (sub === 'prune') {
      let removed = 0, bytes = 0
      // 1) Delete project checkpoints whose cwd no longer exists
      const filesRoot = join(dir, 'files')
      if (existsSync(filesRoot)) {
        for (const cwdKey of readdirSync(filesRoot)) {
          const cdir = join(filesRoot, cwdKey)
          if (!statSync(cdir).isDirectory()) continue
          const ids = readdirSync(cdir)
          let cwdExists = true
          for (const id of ids) {
            try {
              const meta = JSON.parse(readFileSync(join(cdir, id, 'meta.json'), 'utf8')) as CkMeta
              cwdExists = Boolean(meta.cwd && existsSync(meta.cwd))
            } catch { cwdExists = false }
            break
          }
          if (!cwdExists) { bytes += dirSize(cdir); rmSync(cdir, { recursive: true, force: true }); removed++ }
        }
      }
      // 2) Delete expired message snapshots *.json
      if (existsSync(dir)) {
        const cutoff = Date.now() - keepDays * 86400_000
        for (const f of readdirSync(dir, { withFileTypes: true })) {
          if (!f.isFile() || !f.name.endsWith('.json')) continue
          const p = join(dir, f.name)
          try {
            const s = statSync(p)
            if (s.mtimeMs < cutoff) { bytes += s.size; rmSync(p, { force: true }); removed++ }
          } catch { /* ignore */ }
        }
      }
      write(`pruned ${removed} checkpoint(s) (${formatBytes(bytes)})${removed ? '' : ' — nothing to prune'}\n`)
      return 0
    }
    if (sub === 'status' || sub === 'list' || sub === 'ls') {
      if (!existsSync(dir)) { write(dim(`no checkpoints in ${dir}\n`)); return 0 }
      const total = dirSize(dir)
      // Message snapshots
      const snaps = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.json'))
      // File checkpoints grouped by cwd
      const projects: Array<{ cwd: string; count: number; bytes: number; latest: number }> = []
      let fileCount = 0
      let filesBytes = 0
      const filesRoot = join(dir, 'files')
      if (existsSync(filesRoot)) {
        for (const cwdKey of readdirSync(filesRoot)) {
          const cdir = join(filesRoot, cwdKey)
          if (!statSync(cdir).isDirectory()) continue
          let cwd = cwdKey, count = 0, latest = 0
          for (const id of readdirSync(cdir)) {
            try {
              const meta = JSON.parse(readFileSync(join(cdir, id, 'meta.json'), 'utf8')) as CkMeta
              if (meta.cwd) cwd = meta.cwd
              if (meta.createdAt) latest = Math.max(latest, meta.createdAt)
            } catch { /* ignore */ }
            count++
          }
          const bytes = dirSize(cdir)
          projects.push({ cwd, count, bytes, latest })
          fileCount += count
          filesBytes += bytes
        }
      }
      projects.sort((a, b) => b.bytes - a.bytes)
      write(`${bold('checkpoints')} @ ${dir}\n`)
      write(`  total: ${formatBytes(total)} — message snapshots: ${snaps.length}, file checkpoints: ${fileCount} (${formatBytes(filesBytes)}) across ${projects.length} project(s)\n`)
      for (const p of projects) {
        write(`  ${p.cwd}\n    checkpoints: ${p.count}  size: ${formatBytes(p.bytes)}${p.latest ? `  latest: ${new Date(p.latest).toISOString()}` : ''}\n`)
      }
      if (snaps.length) {
        write(`  message snapshots:\n`)
        for (const s of snaps.slice(0, 20)) {
          try {
            const st = statSync(join(dir, s.name))
            write(`    ${s.name}  ${formatBytes(st.size)}  ${new Date(st.mtimeMs).toISOString()}\n`)
          } catch { /* ignore */ }
        }
      }
      return 0
    }
    process.stderr.write(`deapth checkpoints: unknown subcommand '${sub}' (try: deapth checkpoints --help)\n`)
    return 2
  } catch (e) { fail(e); return 1 }
}

// ── workspace (WorkspaceRegistry within the current profile) ───────────────────────

export async function workspaceCommandNew(args: string[]): Promise<number> {
  const sub = args[0] ?? 'list'
  const rest = args.slice(1)
  const { boot } = await import('@deapth/app-boot')
  let ctx: Record<string, any> | undefined
  try {
    const origOut = process.stdout.write.bind(process.stdout)
    try { (process.stdout as any).write = () => true; ctx = await boot() as Record<string, any> } finally { (process.stdout as any).write = origOut }
    const reg = ctx.workspaceRegistry
    if (!reg) { process.stderr.write('workspaceRegistry service is not available\n'); return 1 }
    const json = args.includes('--json')
    const out = (obj: unknown) => write(JSON.stringify(obj, null, 2) + '\n')
    const failWs = (e: unknown) => { if (json) out({ ok: false, error: String((e as Error)?.message ?? e) }); else fail(e as Error); return 1 }
    if (sub === 'list' || sub === 'ls') {
      const items = reg.list().map((w: any) => ({ id: w.id, title: w.title, projectDir: w.projectDir, workspaceDir: w.workspaceDir, sessions: w.sessionIds.length, default: w.id === reg.defaultWorkspaceId, lastActive: w.id === reg.lastActiveWorkspaceId, missing: Boolean(w.missing) }))
      if (json) { out({ ok: true, defaultWorkspaceId: reg.defaultWorkspaceId, lastActiveWorkspaceId: reg.lastActiveWorkspaceId, workspaces: items }); return 0 }
      write(`${bold('workspaces')} (profile: ${ctx?.deapthProfileId ?? (process.env.DEAPTH_PROFILE?.trim() || 'default')})\n`)
      for (const w of items) write(`  ${w.id === reg.defaultWorkspaceId ? '*' : ' '} ${w.id}  ${w.title}  cwd=${w.projectDir}  sessions=${w.sessions}${w.missing ? '  [missing]' : ''}\n`)
      write(dim('  * = default; use: deapth workspace use <id>, deapth workspace new <id> [--project <dir>]\n'))
      return 0
    }
    if (sub === 'new' || sub === 'create') {
      const id = rest[0]; if (!id) { process.stderr.write('usage: deapth workspace new <id> [--project <dir>] [--title <title>]\n'); return 2 }
      let projectDir: string | undefined; let title: string | undefined
      for (let i = 1; i < rest.length; i++) { if (rest[i] === '--project' && rest[i + 1]) { projectDir = rest[++i] } else if (rest[i]?.startsWith('--project=')) projectDir = rest[i]!.slice(10); else if (rest[i] === '--title' && rest[i + 1]) { title = rest[++i] } else if (rest[i]?.startsWith('--title=')) title = rest[i]!.slice(8) }
      try { const w = reg.create({ id, ...(title ? { title } : {}), ...(projectDir ? { projectDir } : {}) }); if (json) out({ ok: true, workspace: w }); else write(`${green('✓')} created workspace '${w.id}' (projectDir=${w.projectDir})\n`) ; return 0 } catch (e) { return failWs(e) }
    }
    if (sub === 'use') {
      const id = rest[0]; if (!id) { process.stderr.write('usage: deapth workspace use <id>\n'); return 2 }
      try { reg.setLastActive(id); if (json) out({ ok: true, lastActiveWorkspaceId: id }); else write(`${green('✓')} active workspace: ${id}\n`); return 0 } catch (e) { return failWs(e) }
    }
    if (sub === 'show' || sub === 'info') {
      const id = rest[0] ?? reg.defaultWorkspaceId; const w = reg.get(id)
      if (!w) { if (json) out({ ok: false, error: `workspace '${id}' not found` }); else process.stderr.write(`workspace '${id}' not found\n`); return 1 }
      const health = reg.health().find((h: any) => h.id === id)
      if (json) { out({ ok: true, workspace: w, health: health ?? null }); return 0 }
      write(`${bold(w.id)} (${w.title})${id === reg.defaultWorkspaceId ? ' [default]' : ''}\n  workspaceDir: ${w.workspaceDir}\n  projectDir: ${w.projectDir}\n  artifactsDir: ${w.artifactsDir}\n  sessions: ${w.sessionIds.length}\n  approval: ${w.approval?.mode ?? 'ask'}\n${health ? `  health: ${health.problems.join(', ')}\n` : ''}`)
      return 0
    }
    if (sub === 'rename') {
      const [id, ...t] = rest; if (!id || !t.length) { process.stderr.write('usage: deapth workspace rename <id> <title>\n'); return 2 }
      try { const w = reg.rename(id, t.join(' ')); if (json) out({ ok: true, workspace: w }); else write(`${green('✓')} renamed workspace ${id} -> ${w.title}\n`); return 0 } catch (e) { return failWs(e) }
    }
    if (sub === 'bind-project') {
      const [id, dir] = rest; if (!id || !dir) { process.stderr.write('usage: deapth workspace bind-project <id> <dir>\n'); return 2 }
      try { const w = reg.bindProject(id, dir); if (json) out({ ok: true, workspace: w }); else write(`${green('✓')} workspace ${id} projectDir -> ${w.projectDir}\n`); return 0 } catch (e) { return failWs(e) }
    }
    if (sub === 'remove' || sub === 'rm' || sub === 'delete') {
      const id = rest[0]; if (!id) { process.stderr.write('usage: deapth workspace remove <id>\n'); return 2 }
      try { const r = reg.remove(id); if (json) out({ ok: true, ...r }); else write(`${green('✓')} removed workspace '${id}' from registry (files/sessions preserved; ${r.ungroupedSessions.length} session(s) ungrouped)\n`); return 0 } catch (e) { return failWs(e) }
    }
    if (sub === 'approval' || sub === 'update-approval') {
      const id = rest[0]; if (!id) { process.stderr.write('usage: deapth workspace approval <id> [--mode ask|workspace-auto] [--allow-commands a,b] [--deny-commands a,b] [--auto-tools a,b] [--auto-escalations true|false]\n'); return 2 }
      const patch: Record<string, unknown> = {}
      const listArg = (flag: string) => { const i = rest.indexOf(flag); if (i < 0) return undefined; const v = rest[i + 1]; return v !== undefined ? v.split(',').map((x) => x.trim()).filter(Boolean) : [] }
      const valArg = (flag: string) => { const i = rest.indexOf(flag); return i >= 0 ? rest[i + 1] : undefined }
      const mode = valArg('--mode'); if (mode) patch.mode = mode
      const ac = listArg('--allow-commands'); if (ac) patch.commandAllowlist = ac
      const dc = listArg('--deny-commands'); if (dc) patch.commandDenylist = dc
      const at = listArg('--auto-tools'); if (at) patch.autoApproveTools = at
      const ae = valArg('--auto-escalations'); if (ae !== undefined) patch.autoApproveEscalations = /^(true|1|yes|on)$/i.test(ae)
      if (!Object.keys(patch).length) { const cur = reg.get(id); if (!cur) { return failWs(new Error(`workspace '${id}' not found`)) }; if (json) { out({ ok: true, id, approval: cur.approval }); } else write(`${id} approval: ${JSON.stringify(cur.approval)}\n`); return 0 }
      try { const w = reg.updateApproval(id, patch); if (json) out({ ok: true, workspace: { id: w.id, approval: w.approval } }); else write(`${green('✓')} workspace ${id} approval updated: ${JSON.stringify(w.approval)}\n`); return 0 } catch (e) { return failWs(e) }
    }
    if (sub === 'doctor') {
      const issues = reg.health(); if (json) { out({ ok: true, issues }); return 0 }
      if (!issues.length) { write(`${green('✓')} all workspaces healthy\n`); return 0 }
      for (const h of issues) write(`workspace ${h.id}: ${h.problems.join('; ')}\n`); return 0
    }
    process.stderr.write(`deapth workspace: unknown subcommand '${sub}' (list|new|use|show|rename|bind-project|remove|doctor)\n`); return 2
  } catch (e) { fail(e); return 1 } finally { try { ctx?.fiber?.dispose?.() } catch { /* ignore */ } }
}

// ── profile (real isolation: ~/.deapth/profiles/<name>) ─────────────────────────────

function safeProfileName(name: string): string {
  const n = String(name ?? '').trim()
  if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(n) || ['default', 'local', 'profiles'].includes(n)) throw new Error(`PROFILE_INVALID_NAME: invalid profile name '${name}' (lowercase letters/digits/._-, max 32 chars, no reserved names)`)
  return n
}

export async function profileCommandNew(args: string[]): Promise<number> {
  const sub = args[0] ?? 'list'
  const rest = args.slice(1)
  const isWithin = (parent: string, child: string): boolean => child === parent || child.startsWith(parent + sep)
  const recordExists = (name: string): boolean => name === 'default' ? true : existsSync(profileRecordDir(name))
  const isIsolatedProfile = (name: string): boolean => name !== 'default' && existsSync(join(profileRecordDir(name), 'profile.json'))
  const flagValue = (argv: string[], flag: string): string | undefined => {
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === flag && argv[i + 1] !== undefined) return argv[i + 1]
      if (argv[i]?.startsWith(`${flag}=`)) return argv[i]!.slice(flag.length + 1)
    }
    return undefined
  }
  const positionalArgs = (argv: string[], valueFlags: string[]): string[] => {
    const out: string[] = []
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i]!
      if (valueFlags.includes(a)) { i++; continue }
      if (valueFlags.some((f) => a.startsWith(`${f}=`))) continue
      if (a.startsWith('--')) continue
      out.push(a)
    }
    return out
  }
  const validateIsolatedRoot = (name: string, base: string, rawRoot: string | undefined): string => {
    const root = rawRoot ? rawRoot.trim() : join(homedir(), '.deapth-isolated', name)
    if (!root || !isAbsolute(root)) throw new Error(`ISOLATED_ROOT_INVALID: isolated data root must be an absolute path (got '${rawRoot ?? ''}')`)
    const abs = resolve(root)
    if (abs === base || isWithin(base, abs)) throw new Error(`ISOLATED_ROOT_INVALID: isolated data root must be outside the profile base (${base}): ${abs}`)
    if (abs === '/' || abs === homedir()) throw new Error(`ISOLATED_ROOT_INVALID: refusing to use ${abs} as isolated profile root`)
    if (existsSync(abs)) {
      const st = statSync(abs)
      if (!st.isDirectory()) throw new Error(`ISOLATED_ROOT_INVALID: isolated data root exists and is not a directory: ${abs}`)
      const entries = readdirSync(abs).filter((x) => !x.startsWith('.'))
      if (entries.length > 0) throw new Error(`ISOLATED_ROOT_NOT_EMPTY: isolated data root already exists and is not empty: ${abs}`)
    }
    return abs
  }
  const confirmYesNo = async (question: string): Promise<boolean> => {
    if (!process.stdin.isTTY || !process.stdout.isTTY) return false
    return await new Promise<boolean>((resolveP) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      rl.question(question, (answer) => { rl.close(); resolveP(/^(y|yes)$/i.test(answer.trim())) })
    })
  }
  try {
    const root = profilesRoot()
    const base = profileBase()
    const active = activeProfile()
    if (sub === 'list' || sub === 'ls') {
      const names: string[] = []
      if (existsSync(root)) for (const e of readdirSync(root, { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith('.')) names.push(e.name)
      names.sort()
      const describePath = (name: string): string => {
        if (name === 'default') return base
        try {
          const home = profileDataHome(name)
          return isIsolatedProfile(name) ? `${home}  [isolated; record=${profileRecordDir(name)}]` : home
        } catch (e) {
          return `[invalid profile record: ${(e as Error)?.message ?? e}]`
        }
      }
      printTable([
        { header: '#', align: 'right', weight: 0, maxWidth: 4 },
        { header: 'Profile', weight: 0, maxWidth: 20 },
        { header: 'Status', weight: 0, maxWidth: 8 },
        { header: 'Path', weight: 1, maxWidth: 60 },
      ], [['default', active === 'default' ? 'active' : '—', describePath('default')] as string[], ...names.map((n) => [n, active === n ? 'active' : '—', describePath(n)])].map((r, i) => [String(i + 1), ...r]), { footer: `${names.length + 1} profile(s)` })
      return 0
    }
    if (sub === 'use') {
      const name = rest[0]
      if (!name) { fail(new Error('usage: deapth profile use <name|default>')); return 2 }
      if (!recordExists(name)) { fail(new Error(`PROFILE_NOT_FOUND: profile '${name}' not found (create it: deapth profile create ${name})`)); return 1 }
      const home = profileDataHome(name)
      if (!existsSync(home)) { fail(new Error(`PROFILE_HOME_MISSING: profile '${name}' data root not found: ${home}`)); return 1 }
      setActiveProfile(name)
      write(`${green('✓')} active profile: ${name}${name === 'default' ? '' : ` → ${home}`}\n`)
      return 0
    }
    if (sub === 'create') {
      const pos = positionalArgs(rest, ['--clone-from', '--isolated-root'])
      const name = safeProfileName(pos[0] ?? '')
      const recordDir = profileRecordDir(name)
      if (existsSync(recordDir)) { fail(new Error(`PROFILE_EXISTS: profile '${name}' already exists`)); return 1 }
      const cloneSrcName = flagValue(rest, '--clone-from')
      const withMemories = rest.includes('--with-memories')
      const withModelKeys = rest.includes('--with-model-keys')
      const isolatedRootRaw = flagValue(rest, '--isolated-root')
      const isolated = rest.includes('--isolated') || isolatedRootRaw !== undefined
      const isoRoot = isolated ? validateIsolatedRoot(name, base, isolatedRootRaw) : undefined
      const dataDir = isoRoot ?? recordDir
      let createdRecord = false
      let createdData = false
      try {
        mkdirSync(recordDir, { recursive: true, mode: 0o700 })
        createdRecord = true
        if (isolated) {
          const existed = existsSync(dataDir)
          mkdirSync(dataDir, { recursive: true, mode: 0o700 })
          createdData = !existed
          writeFileSync(join(recordDir, 'profile.json'), JSON.stringify({ version: 1, name, isolated: true, homeDir: dataDir, createdAt: Date.now() }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
          writeFileSync(join(dataDir, '.deapth-profile-root'), JSON.stringify({ version: 1, name, kind: 'isolated-profile-root', createdAt: Date.now() }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
        }
        createProfileSkeleton(dataDir)
        let cfgWritten = false
        // clone-from: copy persona/config/skills/MCP/cron definitions; never copy .env/channel credentials/channel state/sessions/run locks/(by default) model keys
        if (cloneSrcName) {
          if (!recordExists(cloneSrcName)) throw new Error(`PROFILE_NOT_FOUND: clone source profile '${cloneSrcName}' not found`)
          const srcDir = cloneSrcName === 'default' ? base : profileDataHome(cloneSrcName)
          if (!existsSync(srcDir)) throw new Error(`PROFILE_HOME_MISSING: clone source profile '${cloneSrcName}' data root not found: ${srcDir}`)
          for (const subdir of ['persona', 'skills', 'mcp']) {
            if (existsSync(join(srcDir, subdir))) cpSync(join(srcDir, subdir), join(dataDir, subdir), { recursive: true })
          }
          if (existsSync(join(srcDir, 'cron', 'jobs.json'))) { mkdirSync(join(dataDir, 'cron'), { recursive: true }); cpSync(join(srcDir, 'cron', 'jobs.json'), join(dataDir, 'cron', 'jobs.json')) }
          if (withMemories) for (const f of ['MEMORY.md', 'USER.md']) if (existsSync(join(srcDir, 'memories', f))) cpSync(join(srcDir, 'memories', f), join(dataDir, 'memories', f))
          if (existsSync(join(srcDir, 'config.yaml'))) {
            const sanitized = sanitizeProfileConfigText(readFileSync(join(srcDir, 'config.yaml'), 'utf8'), { keepModelKeys: withModelKeys })
            writeFileSync(join(dataDir, 'config.yaml'), sanitized, { encoding: 'utf8' })
            cfgWritten = true
          }
        }
        // no clone: copy the current profile config as a template starting point, but likewise strip channel/credentials (new profile model credentials default to empty)
        if (!cfgWritten && existsSync(configPath())) {
          try {
            const sanitized = sanitizeProfileConfigText(readFileSync(configPath(), 'utf8'), { keepModelKeys: false })
            if (sanitized.trim()) writeFileSync(join(dataDir, 'config.yaml'), sanitized, { encoding: 'utf8' })
          } catch { /* A failed template copy does not block creation (the user can write config manually) */ }
        }
        write(`${green('✓')} created profile '${name}' at ${dataDir}${isolated ? ` (isolated; record: ${recordDir})` : ''}\n`)
        write(dim(`Use it: deapth profile use ${name}   (or per-run: deapth --profile ${name} ...)\n`))
        return 0
      } catch (e) {
        try {
          if (createdData) rmSync(dataDir, { recursive: true, force: true })
          else if (isolated && existsSync(dataDir)) {
            // Existing empty directory provided by the user: only clean up what this run wrote, keep the empty directory
            for (const ent of readdirSync(dataDir)) rmSync(join(dataDir, ent), { recursive: true, force: true })
          }
        } catch { /* ignore */ }
        try { if (createdRecord) rmSync(recordDir, { recursive: true, force: true }) } catch { /* ignore */ }
        fail(e); return 1
      }
    }
    if (sub === 'delete' || sub === 'rm') {
      const pos = positionalArgs(rest, [])
      const name = pos[0]
      if (!name) { fail(new Error('usage: deapth profile delete <name> [--yes]')); return 2 }
      if (name === 'default') { fail(new Error('cannot delete profile "default"')); return 1 }
      safeProfileName(name)
      const recordDir = profileRecordDir(name)
      if (!existsSync(recordDir)) { fail(new Error(`PROFILE_NOT_FOUND: profile '${name}' not found`)); return 1 }
      let dataDir: string
      try { dataDir = profileDataHome(name) } catch (e) { fail(e); return 1 }
      const isolated = dataDir !== recordDir
      // Safety guard: never delete the base root / user home / root directory; the isolated data root must have a marker file (prevents a tampered record from pointing at an arbitrary directory)
      if (!dataDir || dataDir === base || isWithin(dataDir, base) || dataDir === homedir() || dataDir === '/' || !isAbsolute(dataDir)) {
        fail(new Error(`PROFILE_DELETE_UNSAFE: refusing to delete unsafe profile data dir '${dataDir}'`)); return 1
      }
      if (isolated && !existsSync(join(dataDir, '.deapth-profile-root'))) {
        fail(new Error(`PROFILE_DELETE_UNSAFE: '${dataDir}' is not marked as an deapth isolated profile root (.deapth-profile-root missing); remove it manually if intended`)); return 1
      }
      // busy check: refuse deletion when the pid in gateway/gateway.lock is alive (avoid deleting a running profile)
      try {
        const lockFile = join(dataDir, 'gateway', 'gateway.lock')
        const pidRaw = existsSync(lockFile) ? readFileSync(lockFile, 'utf8').split('\n')[0]!.trim() : ''
        const pid = Number(pidRaw)
        if (Number.isFinite(pid) && pid > 1) {
          let alive = false
          try { process.kill(pid, 0); alive = true } catch { alive = false }
          if (alive) { fail(new Error(`PROFILE_BUSY: profile '${name}' has a running gateway (pid ${pid}); stop it before delete`)); return 1 }
        }
      } catch { /* A failed pid check does not block deletion */ }
      const yes = rest.includes('--yes') || rest.includes('-y')
      if (!yes) {
        const ok = await confirmYesNo(`Delete profile '${name}'?\n  data:   ${dataDir}${isolated ? `\n  record: ${recordDir}` : ''}\nThis removes the profile's sessions/memories/workspace. Type y to confirm: `)
        if (!ok) {
          if (!process.stdin.isTTY || !process.stdout.isTTY) { fail(new Error('confirmation required: re-run with --yes to delete the profile')); return 1 }
          write(dim('aborted\n')); return 1
        }
      }
      const errors: string[] = []
      try { rmSync(dataDir, { recursive: true, force: true }) } catch (e) { errors.push(`${dataDir}: ${(e as Error)?.message ?? e}`) }
      if (isolated) { try { rmSync(recordDir, { recursive: true, force: true }) } catch (e) { errors.push(`${recordDir}: ${(e as Error)?.message ?? e}`) } }
      if (errors.length) { fail(new Error(`profile delete incomplete — residual paths: ${errors.join('; ')}`)); return 1 }
      if (active === name) setActiveProfile('default')
      write(`${green('✓')} deleted profile '${name}'${isolated ? ` (data ${dataDir} + record ${recordDir})` : ''}\n`)
      return 0
    }
    if (sub === 'show') {
      const pos = positionalArgs(rest, [])
      const name = pos[0] ?? active
      if (name !== 'default' && !existsSync(profileRecordDir(name))) { fail(new Error(`PROFILE_NOT_FOUND: profile '${name}' not found`)); return 1 }
      let dir: string
      try { dir = profileDataHome(name) } catch (e) { fail(e); return 1 }
      if (!existsSync(dir)) { fail(new Error(`PROFILE_HOME_MISSING: profile '${name}' data root not found: ${dir}`)); return 1 }
      let desc = ''
      try { desc = readFileSync(join(dir, '.profile-description'), 'utf8').trim() } catch { /* ignore */ }
      write(`${bold('profile')}: ${name}${name === active ? dim(' (active)') : ''}\n`)
      write(`  dir: ${dir}\n`)
      if (name !== 'default' && isIsolatedProfile(name)) write(`  isolated: yes (record: ${join(profileRecordDir(name), 'profile.json')})\n`)
      write(`  config: ${existsSync(join(dir, 'config.yaml')) ? 'present' : 'missing'}\n`)
      let sessions = 0
      try { sessions = readdirSync(join(dir, 'sessions')).length } catch { /* ignore */ }
      let skills = 0
      try { skills = readdirSync(join(dir, 'skills')).filter((x) => !x.startsWith('.')).length } catch { /* ignore */ }
      const personaFile = join(dir, 'persona', 'persona.md')
      let workspaces = 'default (uninitialized)'
      try { const reg = JSON.parse(readFileSync(workspaceRegistryFile(dir), 'utf8')) as { workspaces?: Record<string, unknown>; defaultWorkspaceId?: string; lastActiveWorkspaceId?: string }; if (reg?.workspaces) workspaces = `${Object.keys(reg.workspaces).length} workspace(s) [default=${reg.defaultWorkspaceId ?? 'default'}, last=${reg.lastActiveWorkspaceId ?? 'default'}]` } catch { /* default */ }
      write(`  sessions: ${sessions}\n  skills: ${skills}\n  persona: ${existsSync(personaFile) ? personaFile : '(default)'}\n  workspaces: ${workspaces}\n  description: ${desc || '(none)'}\n`)
      return 0
    }
    if (sub === 'describe') {
      const pos = positionalArgs(rest, [])
      const name = pos[0]
      if (!name) { fail(new Error('usage: deapth profile describe <name> [description]')); return 2 }
      if (name !== 'default' && !existsSync(profileRecordDir(name))) { fail(new Error(`PROFILE_NOT_FOUND: profile '${name}' not found`)); return 1 }
      const dir = profileDataHome(name)
      if (!existsSync(dir)) { fail(new Error(`PROFILE_HOME_MISSING: profile '${name}' data root not found: ${dir}`)); return 1 }
      const desc = pos.slice(1).join(' ')
      if (!desc) {
        try { write(readFileSync(join(dir, '.profile-description'), 'utf8')) } catch { write(dim('(no description)\n')) }
        return 0
      }
      writeFileSync(join(dir, '.profile-description'), desc + '\n', 'utf8')
      write(`${green('✓')} set description for '${name}'\n`)
      return 0
    }
    if (sub === 'rename') {
      const [oldName, newName] = positionalArgs(rest, [])
      if (!oldName || !newName) { fail(new Error('usage: deapth profile rename <old> <new>')); return 2 }
      safeProfileName(newName)
      if (oldName === 'default') { fail(new Error('cannot rename profile "default"')); return 1 }
      const src = profileRecordDir(oldName)
      const dst = profileRecordDir(newName)
      if (!existsSync(src)) { fail(new Error(`PROFILE_NOT_FOUND: profile '${oldName}' not found`)); return 1 }
      if (existsSync(dst)) { fail(new Error(`PROFILE_EXISTS: profile '${newName}' already exists`)); return 1 }
      renameSync(src, dst)
      if (isIsolatedProfile(newName)) {
        try {
          const recPath = join(dst, 'profile.json')
          const rec = JSON.parse(readFileSync(recPath, 'utf8')) as { version: number; homeDir?: string; isolated?: boolean }
          writeFileSync(recPath, JSON.stringify({ ...rec, name: newName }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
        } catch { /* record update failure leaves old name field; report? */ }
      }
      if (active === oldName) setActiveProfile(newName)
      write(`${green('✓')} renamed profile '${oldName}' → '${newName}'\n`)
      return 0
    }
    if (sub === 'export') {
      const pos = positionalArgs(rest, [])
      const name = pos[0]
      if (!name) { fail(new Error('usage: deapth profile export <name> [out.zip]')); return 2 }
      if (name !== 'default') safeProfileName(name)
      if (!recordExists(name)) { fail(new Error(`PROFILE_NOT_FOUND: profile '${name}' not found`)); return 1 }
      let dir: string
      try { dir = profileDataHome(name) } catch (e) { fail(e); return 1 }
      if (!existsSync(dir)) { fail(new Error(`PROFILE_HOME_MISSING: profile '${name}' data root not found: ${dir}`)); return 1 }
      const out = pos[1] ?? join(process.cwd(), `deapth-profile-${name}-${new Date().toISOString().slice(0, 10)}.zip`)
      const r = exportProfileTemplate({ name, homeDir: dir, outPath: out, sourceProfileId: name })
      write(`${green('✓')} exported profile '${name}' skeleton (credentials/channels/memories/sessions stripped) → ${r.archive}\n`)
      return 0
    }
    if (sub === 'import') {
      const isoRootRaw = flagValue(rest, '--isolated-root')
      const positioned = positionalArgs(rest, ['--isolated-root'])
      const [name, archive] = positioned
      if (!name || !archive) { fail(new Error('usage: deapth profile import <name> <archive.zip> [--isolated] [--isolated-root <dir>]')); return 2 }
      safeProfileName(name)
      const recordDir = profileRecordDir(name)
      if (existsSync(recordDir)) { fail(new Error(`PROFILE_EXISTS: profile '${name}' already exists`)); return 1 }
      const isolated = rest.includes('--isolated') || isoRootRaw !== undefined
      const isoRoot = isolated ? validateIsolatedRoot(name, base, isoRootRaw) : undefined
      const dstDir = isoRoot ?? recordDir
      let createdIso = false
      try {
        const result = importProfileTemplate({ name, archive, dstDir })
        if (isolated) {
          if (existsSync(dstDir) && !createdIso) createdIso = true
          mkdirSync(recordDir, { recursive: true, mode: 0o700 })
          writeFileSync(join(recordDir, 'profile.json'), JSON.stringify({ version: 1, name, isolated: true, homeDir: dstDir, createdAt: Date.now() }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
          writeFileSync(join(dstDir, '.deapth-profile-root'), JSON.stringify({ version: 1, name, kind: 'isolated-profile-root', createdAt: Date.now() }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
        }
        write(`${green('✓')} imported profile '${name}' → ${dstDir}${isolated ? ` (isolated; record: ${recordDir})` : ''}\n`)
        write(dim(`Imported: ${result.imported.join(', ') || '(skeleton only)'}. Use it: deapth --profile ${name} ...\n`))
        return 0
      } catch (e) {
        try { if (isolated) { if (existsSync(recordDir)) rmSync(recordDir, { recursive: true, force: true }); if (existsSync(dstDir)) rmSync(dstDir, { recursive: true, force: true }) } } catch { /* ignore */ }
        fail(e); return 1
      }
    }
    process.stderr.write(`deapth profile: unknown subcommand '${sub}' (try: deapth profile --help)\n`)
    return 2
  } catch (e) { fail(e); return 1 }
}

// ── skin ────────────────────────────────────────────────────────────────────

export async function skinCommandNew(args: string[]): Promise<number> {
  const sub = args[0] ?? 'list'
  const descriptions: Record<string, string> = {
    'deapth-aurora': 'Deapth Aurora · neutral ink blue + brand blue-violet',
    'tokyo-night': 'Tokyo Night · deep blue night + violet highlights',
    catppuccin: 'Catppuccin · soft low-contrast pastel palette'
  }
  const state = cliThemeState()
  const userNames = Object.keys(state.userThemes)
  const allNames = [...THEME_PRESET_IDS, ...userNames.filter((n) => !(THEME_PRESET_IDS as readonly string[]).includes(n))]
  const current = state.resolved.preset

  if (sub === 'list' || sub === 'ls') {
    printTable([
      { header: '#', align: 'right', weight: 0, maxWidth: 4 },
      { header: 'Preset', weight: 0, maxWidth: 22 },
      { header: 'Status', weight: 0, maxWidth: 8 },
      { header: 'Source', weight: 0, maxWidth: 13 },
      { header: 'Description', weight: 1, maxWidth: 44 },
    ], allNames.map((n, i) => [
      String(i + 1),
      n,
      n === current ? 'active' : '—',
      Object.prototype.hasOwnProperty.call(state.userThemes, n)
        ? ((THEME_PRESET_IDS as readonly string[]).includes(n) ? 'builtin+file' : 'user')
        : 'builtin',
      descriptions[n] ?? '~/.deapth/themes/' + n + '.yaml'
    ]), { footer: `current: ${current} (source: ${state.resolved.source === 'fallback' ? 'fallback' : (Object.prototype.hasOwnProperty.call(state.userThemes, current) ? (THEME_PRESET_IDS.includes(current as never) ? 'builtin+file' : 'user') : state.resolved.source)}) · config: theme.preset · themes dir: ${join(deapthHome(), 'themes')}` })
    for (const w of state.resolved.warnings) write(`${yellow('•')} ${w}\n`)
    return 0
  }

  if (sub === 'use') {
    const rawName = args[1]
    if (!rawName) { fail(new Error('usage: deapth skin use <preset|user-theme>')); return 2 }
    const name = normalizePresetName(rawName)
    const known = allNames.includes(name)
    if (!known) { fail(new Error(`unknown theme '${rawName}' (available: ${allNames.join(', ')})`)); return 2 }
    await configSet('theme.preset', name)
    write(`${green('✓')} theme.preset = ${name} (takes effect on next CLI/TUI launch)\n`)
    return 0
  }

  if (sub === 'init' || sub === 'reset') {
    const force = args.includes('--force') || sub === 'reset'
    const written = ensureBuiltinThemeFiles(force)
    if (written.length === 0) {
      write(`${green('✓')} built-in theme templates already present in ${themesDir()} (use --force to overwrite)\n`)
    } else {
      write(`${green('✓')} wrote ${written.length} built-in theme template(s) to ${themesDir()}:\n`)
      for (const file of written) write(`  ${file}\n`)
    }
    return 0
  }

  if (sub === 'validate') {
    const rawName = args[1] ?? state.config.preset
    const name = normalizePresetName(rawName)
    if (Object.prototype.hasOwnProperty.call(state.userThemes, name)) {
      const v = validateThemeDefinition(state.userThemes[name])
      if (v.ok) write(`${green('✓')} theme '${name}' is valid\n`)
      else for (const e of v.errors) write(`${red('✗')} ${e}\n`)
      for (const w of v.warnings) write(`${yellow('•')} ${w}\n`)
      const resolved = state.resolved
      if (state.config.preset === name) {
        if (resolved.source === 'fallback') write(`${yellow('•')} resolved with fallback: ${resolved.preset}\n`)
        for (const w of resolved.warnings) write(`${yellow('•')} ${w}\n`)
      }
      return v.ok ? 0 : 1
    }
    if ((THEME_PRESET_IDS as readonly string[]).includes(name)) {
      write(`${green('✓')} theme '${name}' is a built-in preset\n`)
      return 0
    }
    fail(new Error(`theme '${rawName}' not found in built-ins or ${join(deapthHome(), 'themes')}`))
    return 2
  }

  process.stderr.write(`deapth skin: unknown subcommand '${sub}' (try: deapth skin --help)\n`)
  return 2
}

// ── model / fallback / tools ─────────────────────────────────────────────────

export async function modelCommandNew(args: string[]): Promise<number> {
  try {
    const provider = await configGet('model.provider')
    const model = await configGet('model.model')
    if (args.includes('--list')) {
      write(`${bold('current model')}: ${provider || '-'} / ${model || '-'}\n`)
      const providersRaw = await configGet('model_providers')
      let names: string[] = []
      try {
        const obj = JSON.parse(providersRaw || '{}') as Record<string, { model?: string; base_url?: string }>
        names = Object.keys(obj)
        if (provider && !names.includes(provider)) names.unshift(provider)
        for (const n of names) {
          const cfg = obj[n]
          write(`  ${n === provider ? green(n) : n}${cfg?.model ? `  model=${cfg.model}` : ''}${cfg?.base_url ? `  ${dim(cfg.base_url)}` : ''}\n`)
        }
      } catch { write('  (no model_providers configured)\n') }
      write(dim('\nSet defaults: deapth model <name> [--provider P]   (or use flags below)\n'))
      return 0
    }
    const pFlag = flag(args, '--provider')
    const mFlag = flag(args, '--model') ?? flag(args, '-m')
    const baseUrl = flag(args, '--base-url')
    const reasoning = flag(args, '--reasoning')
    const positional = args.filter((a) => !a.startsWith('-'))
    let changed = false
    if (pFlag) { await configSet('model.provider', pFlag); changed = true }
    if (positional[0] && !mFlag) {
      // deapth model <name>: set the default model name (can be used together with --provider)
      await configSet('model.model', positional[0]); changed = true
    }
    if (mFlag) { await configSet('model.model', mFlag); changed = true }
    if (baseUrl) { await configSet('model.base_url', baseUrl); changed = true }
    if (reasoning) { await configSet('model.reasoning_effort', reasoning); changed = true }
    if (changed) {
      write(`${green('✓')} model config updated: provider=${await configGet('model.provider')} model=${await configGet('model.model')}\n`)
      return 0
    }
    // Read-only display (no args): current config
    const keys = ['model.provider', 'model.model', 'model.base_url', 'model.reasoning_effort', 'model.temperature', 'model.top_p', 'model.max_tokens', 'model.key_env']
    for (const k of keys) {
      const v = await configGet(k)
      if (v !== '') write(`${k.replace(/^model\./, '')}: ${v}\n`)
    }
    write(dim('\nUse `deapth model --list` to list providers; `deapth model <name>` or `--provider/--model` to change defaults.\n'))
    return 0
  } catch (e) { fail(e); return 1 }
}

export async function fallbackCommandNew(args: string[]): Promise<number> {
  const sub = args[0] ?? 'list'
  const rest = args.slice(1)
  try {
    if (sub === 'list' || sub === 'ls' || sub === 'test') {
      return await withKernel(async (ctx) => {
        const llm = ctx.llm as unknown as { providers?: () => string[]; fallbackChain?: (p: string) => Array<{ provider: string; model?: string }> }
        const providers = llm.providers?.() ?? []
        if (!providers.length) { write(dim('no LLM providers registered\n')); return 0 }
        write(`${bold('providers')}: ${providers.join(', ')}\n`)
        let any = false
        for (const p of providers) {
          const chain = llm.fallbackChain?.(p) ?? []
          if (chain.length) {
            any = true
            write(`  ${p} ${yellow('→')} ${chain.map((f) => `${f.provider}${f.model ? `/${f.model}` : ''}`).join(' → ')}\n`)
          }
        }
        if (!any) write(dim('  (no fallback chains configured — add one: deapth fallback add <provider> [model])\n'))
        return 0
      })
    }
    if (sub === 'add') {
      const [provider, model] = rest.slice(0, 2)
      if (!provider) { fail(new Error('usage: deapth fallback add <provider> [model]')); return 2 }
      const raw = await configGet('fallback.providers')
      let arr: unknown[] = []
      try { arr = raw ? JSON.parse(raw) as unknown[] : [] } catch { arr = [] }
      arr.push(model ? { provider, model } : { provider })
      await configSet('fallback.providers', JSON.stringify(arr))
      write(`${green('✓')} fallback providers updated (${arr.length} entr${arr.length === 1 ? 'y' : 'ies'})\n`)
      return 0
    }
    if (sub === 'remove' || sub === 'rm') {
      const idx = Number(rest[0])
      const raw = await configGet('fallback.providers')
      let arr: unknown[] = []
      try { arr = raw ? JSON.parse(raw) as unknown[] : [] } catch { arr = [] }
      if (!Number.isInteger(idx) || idx < 0 || idx >= arr.length) { fail(new Error(`invalid index '${rest[0]}' (0..${Math.max(0, arr.length - 1)})`)); return 1 }
      arr.splice(idx, 1)
      await configSet('fallback.providers', JSON.stringify(arr))
      write(`${green('✓')} removed fallback entry ${idx} (${arr.length} left)\n`)
      return 0
    }
    if (sub === 'clear') {
      await configSet('fallback.providers', '[]')
      write(`${green('✓')} fallback chain cleared\n`)
      return 0
    }
    process.stderr.write(`deapth fallback: unknown subcommand '${sub}' (try: deapth fallback --help)\n`)
    return 2
  } catch (e) { fail(e); return 1 }
}

export async function toolsCommandNew(args: string[]): Promise<number> {
  const sub = args[0] ?? 'list'
  const rest = args.slice(1)
  try {
    if (sub === 'list' || sub === 'ls') {
      const summary = rest.includes('--summary')
      const json = rest.includes('--json')
      return await withKernel(async (ctx) => {
        const tools = ctx.tools.list() as Array<{ name?: string; description?: string }>
        const disabledCfgRaw = await configGet('agent.disabled_tools')
        let disabledTools: string[] = []
        try { disabledTools = disabledCfgRaw ? JSON.parse(disabledCfgRaw) as string[] : [] } catch { disabledTools = [] }
        const disabledRuntime = new Set(ctx.tools.listDisabled())
        const rows = tools.map((t) => ({
          name: t.name ?? '-',
          description: String(t.description ?? '').split('\n')[0],
          enabled: !disabledRuntime.has(t.name ?? '') && !disabledTools.includes(t.name ?? '-'),
        }))
        if (json) { write(JSON.stringify(rows, null, 2) + '\n'); return 0 }
        if (summary) {
          const on = rows.filter((r) => r.enabled).length
          write(`${rows.length} tool(s): ${on} enabled, ${rows.length - on} disabled\n`)
          return 0
        }
        printTable([
          { header: '#', align: 'right', weight: 0, maxWidth: 4 },
          { header: 'On', weight: 0, maxWidth: 4 },
          { header: 'Tool', weight: 0, maxWidth: 24 },
          { header: 'Description', weight: 1, maxWidth: 78 },
        ], rows.map((r, i) => [String(i + 1), r.enabled ? '✓' : '○', r.name, r.description]), { footer: `${rows.length} tool(s)` })
        return 0
      })
    }
    if (sub === 'disable' || sub === 'enable') {
      const names = rest.filter((a) => !a.startsWith('-'))
      if (!names.length) { fail(new Error(`usage: deapth tools ${sub} <name...>`)); return 2 }
      const raw = await configGet('agent.disabled_tools')
      let list: string[] = []
      try { list = raw ? JSON.parse(raw) as string[] : [] } catch { list = [] }
      // Recognize a toolset name (deapth-cli/deapth-cron/...) or a specific tool name: always handle as a specific tool name first;
      // if the name is a toolset, expand its tools (provided by @deapth/toolsets)
      let targets = names
      try {
        const ts = await import('@deapth/toolsets') as { TOOLSETS?: Record<string, { tools?: string[] }> }
        const expanded: string[] = []
        for (const n of names) {
          if (ts.TOOLSETS?.[n]?.tools) expanded.push(...ts.TOOLSETS[n]!.tools!)
          else expanded.push(n)
        }
        targets = expanded
      } catch { /* Fall back to the tool name when the toolsets module is unavailable */ }
      if (sub === 'disable') {
        for (const n of targets) if (!list.includes(n)) list.push(n)
      } else {
        const drop = new Set(targets)
        list = list.filter((x) => !drop.has(x))
      }
      await configSet('agent.disabled_tools', JSON.stringify(list))
      write(`${green('✓')} ${names.join(', ')} ${sub}d (config.yaml agent.disabled_tools; takes effect on next boot)\n`)
      return 0
    }
    process.stderr.write(`deapth tools: unknown subcommand '${sub}' (try: deapth tools --help)\n`)
    return 2
  } catch (e) { fail(e); return 1 }
}

// ── plugins (directory + disabled list + validation) ────────────────────────────────────────

function pluginsDir(): string { return join(deapthHome(), 'plugins') }
/** Single source of truth: config.yaml's plugins.disabled (no longer write a root plugins-disabled.json). */
function loadDisabledPlugins(): string[] {
  try {
    const c = parseYaml(readFileSync(configPath(), 'utf8')) as { plugins?: { disabled?: unknown } } | null
    const d = c?.plugins?.disabled
    return Array.isArray(d) ? d.map(String) : []
  } catch { return [] }
}

function readPluginManifest(dir: string): Record<string, unknown> {
  for (const f of ['plugin.yaml', 'plugin.yml', 'plugin.json']) {
    const p = join(dir, f)
    if (!existsSync(p)) continue
    try {
      const raw = readFileSync(p, 'utf8')
      const j = f.endsWith('.json') ? JSON.parse(raw) : (parseYaml(raw) as unknown)
      if (j && typeof j === 'object' && !Array.isArray(j)) return j as Record<string, unknown>
    } catch { /* ignore */ }
  }
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>
    return { name: String(pkg.name ?? '').replace(/^@[^/]+\//, ''), version: pkg.version, description: pkg.description }
  } catch { return {} }
}

function setPluginEnabledState(name: string, enabled: boolean): void {
  const file = configPath()
  let doc: ReturnType<typeof parseDocument> | undefined
  try { doc = parseDocument(existsSync(file) ? readFileSync(file, 'utf8') : '') } catch { doc = undefined }
  if (!doc) return
  const curEnabled = (doc.getIn(['plugins', 'enabled']) as unknown)
  const curDisabled = (doc.getIn(['plugins', 'disabled']) as unknown)
  const toList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof (v as { toJSON?: () => unknown } | null)?.toJSON === 'function' ? ((v as { toJSON: () => unknown }).toJSON() as unknown[]).map(String) : [])
  const enabledList = new Set(toList(curEnabled))
  const disabledList = new Set(toList(curDisabled))
  if (enabled) { enabledList.add(name); disabledList.delete(name) }
  else { disabledList.add(name); enabledList.delete(name) }
  doc.setIn(['plugins', 'enabled'], [...enabledList])
  doc.setIn(['plugins', 'disabled'], [...disabledList])
  mkdirSync(deapthHome(), { recursive: true })
  writeFileSync(file, String(doc), 'utf8')
}

/** `deapth hooks [list|status] [--json]`: show the hooks registered by plugins (from pluginLoader). */
export async function hooksCommandNew(args: string[]): Promise<number> {
  const sub = args[0] && !args[0].startsWith('-') ? args[0] : 'list'
  const json = args.includes('--json')
  if (sub !== 'list' && sub !== 'ls' && sub !== 'status') {
    process.stderr.write(`deapth hooks: unknown subcommand '${sub}' (use: deapth hooks list|status [--json])\n`)
    return 2
  }
  const { boot } = await import('@deapth/app-boot')
  let ctx: Record<string, any> | undefined
  try {
    ctx = await boot() as Record<string, any>
    const summaries = (ctx.pluginLoader?.summaries?.() ?? []) as Array<Record<string, any>>
    const rows = summaries.filter((p) => Array.isArray(p.hooks) && p.hooks.length).flatMap((p) => (p.hooks as string[]).map((h) => ({ plugin: String(p.key ?? p.name ?? ''), hook: h })))
    if (json) { write(JSON.stringify({ hooks: rows }, null, 2) + '\n'); return 0 }
    if (!rows.length) { write(dim('no plugin hooks registered\n')); return 0 }
    for (const r of rows) write(`${r.plugin.padEnd(24)} ${r.hook}\n`)
    return 0
  } finally { try { ctx?.fiber?.dispose?.() } catch { /* ignore */ } }
}

export async function pluginsCommandNew(args: string[]): Promise<number> {
  const sub = args[0] ?? 'list'
  const rest = args.slice(1)
  try {
    const dir = pluginsDir()
    if (sub === 'capabilities' || sub === 'caps') {
      const { boot } = await import('@deapth/app-boot')
      let ctx: Record<string, any> | undefined
      try {
        ctx = await boot() as Record<string, any>
        const safeAvail = (p: any) => { try { return Boolean(p?.available?.() ?? p?.isAvailable?.() ?? true) } catch { return false } }
        const toolsMod = await import('@deapth/tools')
        const seams: Record<string, unknown> = {
          webSearch: ((ctx as any).web?.listProviders?.().search ?? []).map((p: any) => ({ name: p.id, title: p.title ?? null, selected: (ctx as any).web?.selectedProvider?.('search')?.id === p.id, available: Boolean(p.available) })),
          webFetch: ((ctx as any).web?.listProviders?.().fetch ?? []).map((p: any) => ({ name: p.id, title: p.title ?? null, selected: (ctx as any).web?.selectedProvider?.('fetch')?.id === p.id, available: Boolean(p.available) })),
          browser: (toolsMod.listBrowserProviders?.() ?? []).map((p: any) => ({ name: p.name, available: safeAvail(p), fallback: 'local chromium/lightpanda' })),
          imageGen: (toolsMod.listImageGenProviders?.() ?? []).map((p: any) => ({ name: p.name, available: safeAvail(p), keyEnv: p.keyEnv ?? null, fallback: 'builtin image_generate' })),
          videoGen: (toolsMod.listVideoGenProviders?.() ?? []).map((p: any) => ({ name: p.name, available: safeAvail(p), keyEnv: p.keyEnv ?? null, fallback: 'builtin video_generate' })),
          channels: (ctx.channels?.adaptersList?.() ?? []).map((n: string) => ({ name: n, available: true })),
          lsp: await (async () => { try { const lsp = await import('@deapth/lsp'); return (lsp.listLspProviders?.() ?? []).map((p: any) => ({ name: p.id, available: true, extensions: Object.keys(p.extensionToLanguage ?? {}) })) } catch { return [] } })(),
          llm: { providers: ctx.llm?.providers?.() ?? [], fallback: 'builtin llm-openai adapter' },
        }
        const services = {
          plan: { provider: ctx.planMode?.providerId?.() ?? 'builtin' },
          cron: { provider: ctx.cron?.providerId?.() ?? 'builtin-local' },
          delegation: { provider: ctx.delegate?.providerId?.() ?? 'builtin' },
          context: { provider: ctx.compaction?.providerId?.() ?? 'builtin' },
          memory: { provider: ctx.memory?.getExternalProvider?.()?.name ?? 'builtin' },
        }
        const kinds = ['delegation', 'cron', 'observability', 'terminal', 'oauth', 'tuiWidget']
        const pcs: Record<string, string[]> = {}
        for (const k of kinds) pcs[k] = ctx.pluginLoader?.listPluginCapabilities ? ctx.pluginLoader.listPluginCapabilities(k).map((x: any) => String(x.id ?? x.name ?? '?')) : []
        // Builtin fallback descriptions for each seam
        const fallbacks = {
          plan: 'builtin plan guidance + exit_plan_mode blocking approval',
          cron: 'builtin local scheduler tick',
          delegation: 'builtin inherit parent model/credentials/toolsets',
          context: 'builtin compaction (threshold + protect last N)',
          memory: 'builtin local MEMORY.md/USER.md + SQLite index',
          llm: 'builtin llm-openai adapter', webSearch: 'builtin keyless Bing/Baidu/DDG fallback (used when no keyed provider is available)', webFetch: 'builtin http provider (anonymous, no key)', browser: 'local chromium/lightpanda',
        }
        const report = { seams, services, pluginCapabilities: pcs, fallbacks }
        if (args.includes('--json')) { write(JSON.stringify(report, null, 2) + '\n'); return 0 }
        for (const [seam, list] of Object.entries(seams)) {
          if (!Array.isArray(list)) { write(`${seam}: ${JSON.stringify(list)}\n`); continue }
          write(`${seam}: ${list.length ? list.map((p: any) => `${p.name}${p.available === false ? '(unavailable)' : ''}`).join(', ') : '(none)'}\n`)
        }
        for (const [k, v] of Object.entries(services)) write(`${k}: provider=${v.provider}\n`)
        write(`plugin capabilities: ${Object.entries(pcs).map(([k, v]) => `${k}=${v.length}`).join(' ')}\n`)
        return 0
      } catch (e) { fail(e); return 1 }
      finally { try { ctx?.fiber?.dispose?.() } catch { /* ignore */ } }
    }
    if (sub === 'web') {
      const { boot } = await import('@deapth/app-boot')
      let ctx: Record<string, any> | undefined
      try {
        ctx = await boot() as Record<string, any>
        const web = ctx.web
        if (rest[0] === 'use' && (rest[1] === 'search' || rest[1] === 'fetch')) {
          const kind = rest[1] as 'search' | 'fetch'; const id = String(rest[2] ?? '').trim() || null
          if (id && !(web.listProviders()[kind] ?? []).some((x: { id: string }) => x.id === id)) { process.stderr.write(`unknown web ${kind} provider '${id}'\n`); return 2 }
          // Persist to config.yaml (web.searchProvider / web.fetchProvider)
          const cfgFile = join(deapthHome(), 'config.yaml')
          let doc: any
          try { const yaml = await import('yaml'); doc = yaml.parseDocument(existsSync(cfgFile) ? readFileSync(cfgFile, 'utf8') : '{}\n') } catch { doc = null }
          if (!doc) { process.stderr.write('config.yaml could not be parsed\n'); return 1 }
          doc.setIn(['web', kind === 'search' ? 'searchProvider' : 'fetchProvider'], id ?? '')
          write(doc.toString())
          try { writeFileSync(cfgFile, doc.toString()) } catch { /* ignore */ }
          web.setConfiguredProvider(kind, id)
          write(`${kind}Provider = ${id ?? '(auto)'} (saved to config.yaml)\n`); return 0
        }
        const list = web.listProviders(); const cfg = web.configuredProviders?.() ?? {}
        const out = { search: list.search, fetch: list.fetch, searchProvider: cfg.searchProvider ?? null, fetchProvider: cfg.fetchProvider ?? null, selected: { search: web.selectedProvider?.('search') ?? null, fetch: web.selectedProvider?.('fetch') ?? null } }
        if (args.includes('--json')) { write(JSON.stringify(out, null, 2) + '\n'); return 0 }
        write(`web search providers: ${out.search.map((p: any) => `${p.id}${p.title ? ` (${p.title})` : ''}`).join(', ') || '(none)'} [configured=${out.searchProvider ?? 'auto'}, selected=${out.selected.search?.id ?? out.selected.search?.code ?? 'none'}]\n`)
        write(`web fetch providers: ${out.fetch.map((p: any) => `${p.id}${p.title ? ` (${p.title})` : ''}`).join(', ') || '(none)'} [configured=${out.fetchProvider ?? 'auto'}, selected=${out.selected.fetch?.id ?? out.selected.fetch?.code ?? 'none'}]\n`)
        write(`set: deapth plugins web use <search|fetch> <provider-id|auto>\n`)
        return 0
      } catch (e) { fail(e); return 1 } finally { try { ctx?.fiber?.dispose?.() } catch { /* ignore */ } }
    }
    if (sub === 'reload') {
      // Hot reload is handled by the running gateway watcher; here we just hint and try to bump the config mtime (touch config.yaml)
      const cfg = join(deapthHome(), 'config.yaml')
      try { const { utimesSync, statSync } = await import('node:fs'); if (existsSync(cfg)) { const st = statSync(cfg); utimesSync(cfg, new Date(), new Date()) } } catch { /* ignore */ }
      write(`plugin reload requested (gateway watcher polls every 2.5s; if gateway not running, restart deapth)\n`)
      return 0
    }
    if (sub === 'search' || sub === 'info') {
      const hasMan = (d: string): boolean => ['plugin.yaml', 'plugin.yml', 'plugin.json'].some((f) => existsSync(join(d, f)))
      const scan = (root: string): Array<{ path: string; rel: string; m?: Record<string, unknown> }> => {
        if (!existsSync(root)) return []
        const out: Array<{ path: string; rel: string; m?: Record<string, unknown> }> = []
        for (const e of readdirSync(root, { withFileTypes: true })) {
          if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'model-providers') continue
          const d = join(root, e.name)
          if (hasMan(d)) out.push({ path: d, rel: e.name, m: readPluginManifest(d) as Record<string, unknown> })
          else for (const g of readdirSync(d, { withFileTypes: true })) {
            if (!g.isDirectory() || g.name.startsWith('.')) continue
            const gd = join(d, g.name)
            if (hasMan(gd)) out.push({ path: gd, rel: `${e.name}/${g.name}`, m: readPluginManifest(gd) as Record<string, unknown> })
          }
        }
        return out
      }
      const all = [...scan(join(findRepoRoot(), 'plugins')), ...scan(dir)]
      const uniq = new Map<string, { path: string; rel: string; m?: Record<string, unknown> }>()
      for (const p of all) uniq.set(String(p.m?.name ?? p.rel), p)
      const items = [...uniq.entries()].map(([name, p]) => ({
        name, key: p.rel, kind: String(p.m?.kind ?? ''), version: String(p.m?.version ?? ''),
        description: String(p.m?.description ?? ''),
        requires_env: Array.isArray(p.m?.requires_env) ? p.m!.requires_env : [],
        optional_env: Array.isArray(p.m?.optional_env) ? p.m!.optional_env : [],
        permissions: Array.isArray(p.m?.permissions) ? p.m!.permissions : [],
        config_schema: p.m?.config_schema ?? null,
        compat_deapth: p.m?.compat_deapth ?? null,
        default_enabled: p.m?.default_enabled === true,
        dir: p.path,
      }))
      if (sub === 'search') {
        const q = (rest.find((a) => !a.startsWith('-')) ?? '').trim().toLowerCase()
        const hits = items.filter((it) => !q || [it.name, it.kind, it.description, it.key].join(' ').toLowerCase().includes(q) || it.requires_env.some((e) => String(e).toLowerCase().includes(q)))
        if (process.argv.includes('--json')) { write(JSON.stringify(hits, null, 2) + '\n'); return 0 }
        if (!hits.length) { write('no matching plugins\n'); return 0 }
        for (const h of hits) write(`${h.name}  [${h.kind}] ${h.version}  ${h.description.slice(0, 90)}\n`)
        write(`${hits.length} plugin(s)\n`)
        return 0
      }
      const q = (rest[0] ?? '').trim().toLowerCase()
      if (!q) { fail(new Error('usage: deapth plugins info <name>')); return 2 }
      const hit = items.find((it) => it.name.toLowerCase() === q || it.key.toLowerCase() === q)
      if (!hit) { fail(new Error(`plugin '${rest[0]}' not found`)); return 1 }
      write(JSON.stringify(hit, null, 2) + '\n')
      return 0
    }
    if (sub === 'list' || sub === 'ls') {
      const hasMan = (d: string): boolean => ['plugin.yaml', 'plugin.yml', 'plugin.json'].some((f) => existsSync(join(d, f)))
      const collect = (root: string): string[] => {
        if (!existsSync(root)) return []
        const out: string[] = []
        for (const e of readdirSync(root, { withFileTypes: true })) {
          if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'model-providers') continue
          const d = join(root, e.name)
          if (hasMan(d)) out.push(e.name)
          else {
            for (const g of readdirSync(d, { withFileTypes: true })) {
              if (!g.isDirectory() || g.name.startsWith('.')) continue
              const gd = join(d, g.name)
              if (hasMan(gd)) out.push(`${e.name}/${g.name}`)
            }
          }
        }
        return out.sort()
      }
      const userNames = collect(dir)
      const bundledRoot = join(findRepoRoot(), 'plugins')
      const bundledNames = collect(bundledRoot).filter((n) => !userNames.includes(n))
      const rows = [...bundledNames.map((n) => ({ n, root: bundledRoot, bundled: true })), ...userNames.map((n) => ({ n, root: dir, bundled: false }))].map(({ n, root, bundled }) => {
        const m = readPluginManifest(join(root, n))
        const leaf = n.includes('/') ? n.split('/').pop()! : n
        const description = String(m.description ?? ''); const version = String(m.version ?? '')
        const kind = String(m.kind ?? 'standalone')
        const defaultOn = bundled && m.default_enabled === true
        const cfgEnabled = (() => { try { const c = parseYaml(readFileSync(configPath(), 'utf8')) as { plugins?: { enabled?: string[]; disabled?: string[] } }; const names = [n, leaf, String(m.name ?? '')]; return !names.some((x) => (c.plugins?.disabled ?? []).includes(x)) && (defaultOn || kind === 'model-provider' || names.some((x) => (c.plugins?.enabled ?? []).includes(x))) } catch { return defaultOn } })()
        return { name: String(m.name ?? leaf), key: n, kind, version, description, enabled: cfgEnabled, dir: join(root, n), bundled }
      })
      if (rest.includes('--json')) { write(JSON.stringify(rows, null, 2) + '\n'); return 0 }
      if (!rows.length) { write(dim(`no plugins installed (${dir})\n`)); return 0 }
      printTable([
        { header: '#', align: 'right', weight: 0, maxWidth: 4 },
        { header: 'On', weight: 0, maxWidth: 4 },
        { header: 'Plugin', weight: 0, maxWidth: 24 },
        { header: 'Version', weight: 0, maxWidth: 10 },
        { header: 'Description', weight: 1, maxWidth: 66 },
      ], rows.map((r, i) => [String(i + 1), r.enabled ? '✓' : '○', r.name, r.version || '—', r.description || '—']), { footer: `${rows.length} plugin(s)` })
      return 0
    }
    if (sub === 'validate') {
      const p = rest[0]
      if (!p) { fail(new Error('usage: deapth plugins validate <path>')); return 2 }
      const abs = resolve(p)
      const problems: string[] = []
      if (!existsSync(abs)) problems.push('directory not found')
      else {
        const hasManifest = ['plugin.yaml', 'plugin.yml', 'plugin.json'].some((f) => existsSync(join(abs, f)))
        const hasPkg = existsSync(join(abs, 'package.json'))
        if (!hasManifest && !hasPkg) problems.push('missing plugin.yaml / plugin.json / package.json')
        else {
          const m = readPluginManifest(abs)
          if (!m.name) problems.push('manifest missing name')
          const entry = typeof m.entry === 'string' ? m.entry : undefined
          if (entry && !existsSync(join(abs, entry))) problems.push(`entry not found: ${entry}`)
          else if (!entry && !['index.mjs', 'index.js', 'index.cjs'].some((f) => existsSync(join(abs, f)))) problems.push('no entry module (entry or index.mjs/index.js)')
        }
      }
      if (problems.length) { for (const p2 of problems) write(`${red('✗')} ${p2}\n`); return 1 }
      write(`${green('✓')} plugin at ${abs} looks valid\n`)
      return 0
    }
    if (sub === 'install') {
      const src = rest[0]
      if (!src) { fail(new Error('usage: deapth plugins install <local-dir|git-url>')); return 2 }
      const isRemote = /^(https?:\/\/|git@|ssh:\/\/)/.test(src) || src.endsWith('.git')
      let sourceDir = src
      let tmpDir: string | undefined
      try {
        if (isRemote) {
          tmpDir = join(tmpdir(), `deapth-plugin-clone-${Date.now().toString(36)}`)
          const r = spawnSync('git', ['clone', '--depth', '1', src, tmpDir], { encoding: 'utf8' })
          if (r.status !== 0) throw new Error(`git clone failed: ${r.stderr?.trim()}`)
          sourceDir = tmpDir
        }
        const manifest = readPluginManifest(sourceDir)
        if (!Object.keys(manifest).length) throw new Error('plugin source must contain plugin.yaml / plugin.json / package.json')
        const pkgName = String(manifest.name ?? basename(sourceDir))
        const name = pkgName.replace(/^@[^/]+\//, '').replace(/[^a-zA-Z0-9._-]/g, '-')
        const target = join(dir, name)
        if (existsSync(target)) throw new Error(`plugin '${name}' already installed at ${target}`)
        mkdirSync(dir, { recursive: true })
        cpSync(sourceDir, target, { recursive: true })
        write(`${green('✓')} installed plugin '${name}' → ${target}\n`)
        return 0
      } finally {
        if (tmpDir) { try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ } }
      }
    }
    if (sub === 'update') {
      const name = rest[0]
      const { cpSync } = await import('node:fs')
      if (!name) {
        const userPlugins = existsSync(dir)
          ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'model-providers').map((e) => e.name)
          : []
        if (!userPlugins.length) { write(dim('no user plugins installed; nothing to update\n')); return 0 }
        let updated = 0, skipped = 0
        for (const n of userPlugins) {
          const bundledDir = join(findRepoRoot(), 'plugins', n)
          if (!existsSync(bundledDir)) { skipped++; continue }
          cpSync(bundledDir, join(dir, n), { recursive: true, force: true })
          write(`${green('✓')} updated '${n}' from bundled plugin\n`)
          updated++
        }
        write(`${green('✓')} plugins update: ${updated} updated, ${skipped} skipped (not bundled)\n`)
        return 0
      }
      const userDir = join(dir, name)
      const bundledDir = join(findRepoRoot(), 'plugins', name)
      if (existsSync(userDir) && existsSync(bundledDir)) { cpSync(bundledDir, userDir, { recursive: true, force: true }); write(`${green('✓')} updated '${name}' from bundled plugin\n`); return 0 }
      if (existsSync(bundledDir)) { write(`'${name}' is a bundled plugin; update it by updating Deapth (bundled plugins always track the app build)\n`); return 0 }
      fail(new Error(`plugin '${name}' is not bundled; reinstall from its source: deapth plugins install <path|git-url>`)); return 1
    }
    if (sub === 'remove' || sub === 'rm' || sub === 'uninstall') {
      const name = rest[0]
      if (!name) { fail(new Error('usage: deapth plugins remove <name>')); return 2 }
      const target = join(dir, name)
      if (!existsSync(target)) { fail(new Error(`plugin '${name}' not found`)); return 1 }
      rmSync(target, { recursive: true, force: true })
      write(`${green('✓')} removed plugin '${name}'\n`)
      return 0
    }
    if (sub === 'enable' || sub === 'disable') {
      const name = rest[0]
      if (!name) { fail(new Error(`usage: deapth plugins ${sub} <name>`)); return 2 }
      const findDir = (root: string, key: string): string | null => {
        if (!existsSync(root)) return null
        for (const e of readdirSync(root, { withFileTypes: true })) {
          if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'model-providers') continue
          const d = join(root, e.name)
          const m = readPluginManifest(d)
          if (e.name === key || m.name === key) return d
          for (const g of readdirSync(d, { withFileTypes: true })) {
            if (!g.isDirectory() || g.name.startsWith('.')) continue
            const gd = join(d, g.name); const gm = readPluginManifest(gd)
            if (g.name === key || gm.name === key) return gd
          }
        }
        return null
      }
      const existsUser = Boolean(findDir(dir, name))
      const existsBundled = Boolean(findDir(join(findRepoRoot(), 'plugins'), name))
      if (!existsUser && !existsBundled) { fail(new Error(`plugin '${name}' not installed`)); return 1 }
      try { setPluginEnabledState(name, sub === 'enable') } catch (e) { fail(e); return 1 }
      write(`${green('✓')} ${sub}d plugin '${name}' (saved in config.yaml plugins.enabled/disabled; takes effect on next boot)\n`)
      return 0
    }
    if (sub === 'search') {
      const q = rest.join(' ').trim().toLowerCase()
      if (!q) { fail(new Error('usage: deapth plugins search <query>')); return 2 }
      const entries = existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort() : []
      let hits = 0
      for (const n of entries) {
        let desc = ''
        try { desc = (JSON.parse(readFileSync(join(dir, n, 'package.json'), 'utf8')) as { description?: string }).description ?? '' } catch { /* ignore */ }
        if (`${n} ${desc}`.toLowerCase().includes(q)) { write(`  ${n}${desc ? dim(`  ${desc}`) : ''}\n`); hits++ }
      }
      if (!hits) write(dim('no matching plugins\n'))
      return 0
    }
    process.stderr.write(`deapth plugins: unknown subcommand '${sub}' (try: deapth plugins --help)\n`)
    return 2
  } catch (e) { fail(e); return 1 }
}

// ── logs ────────────────────────────────────────────────────────────────────

export async function logsCommandNew(args: string[]): Promise<number> {
  const lines = Number(flag(args, '--lines') ?? flag(args, '-n') ?? '50') || 50
  const follow = has(args, '-f', '--follow')
  const level = flag(args, '--level')?.toUpperCase()
  const sessionFilter = flag(args, '--session')
  const nameArg = args.find((a) => !a.startsWith('-') && a !== flag(args, '--lines') && a !== flag(args, '--level') && a !== flag(args, '--session') && a !== flag(args, '-n'))
  const dir = join(deapthHome(), 'logs')
  if (!existsSync(dir)) { write('no logs directory yet\n'); return 0 }
  const files = (await readdir(dir)).filter((f) => f.endsWith('.log')).sort()
  let file: string | undefined
  if (nameArg) {
    file = files.find((f) => f === nameArg || f === `${nameArg}.log` || f.includes(nameArg))
    if (!file) { fail(new Error(`log '${nameArg}' not found in ${dir} (available: ${files.join(', ') || 'none'})`)); return 1 }
  } else {
    file = files[files.length - 1]
  }
  if (!file) { write('no log files yet\n'); return 0 }
  const path = join(dir, file)
  const filterLine = (l: string): boolean => {
    if (level && !l.toUpperCase().includes(level)) return false
    if (sessionFilter && !l.includes(sessionFilter)) return false
    return true
  }
  const printNew = (text: string) => {
    for (const l of text.split('\n')) if (l && filterLine(l)) write(l + '\n')
  }
  write(dim(`${file}\n`))
  const text = await readFile(path, 'utf8')
  printNew(text.split('\n').slice(-lines).join('\n'))
  if (follow) {
    let offset = Buffer.byteLength(text, 'utf8')
    const fs = await import('node:fs')
    const timer = setInterval(() => {
      try {
        const size = fs.statSync(path).size
        if (size <= offset) return
        const fd = fs.openSync(path, 'r')
        const buf = Buffer.alloc(size - offset)
        fs.readSync(fd, buf, 0, buf.length, offset)
        fs.closeSync(fd)
        offset = size
        printNew(buf.toString('utf8'))
      } catch { /* ignore */ }
    }, 500)
    process.once('SIGINT', () => { clearInterval(timer); process.exit(0) })
    await new Promise<void>(() => { /* run until SIGINT */ })
  }
  return 0
}

// ── backup (with -o/-q/-l/-k) ─────────────────────────────────────────────────

export async function backupCommandNew(args: string[]): Promise<number> {
  const quick = has(args, '-q', '--quick')
  const output = flag(args, '-o') ?? flag(args, '--output') ?? args.find((a) => !a.startsWith('-') && a !== flag(args, '-l') && a !== flag(args, '--label') && a !== flag(args, '-k') && a !== flag(args, '--keep'))
  const label = flag(args, '-l') ?? flag(args, '--label')
  const keep = Number(flag(args, '-k') ?? flag(args, '--keep') ?? '0') || 0
  const home = deapthHome()
  const stamp = new Date().toISOString().slice(0, 10)
  const out = output ?? (quick
    ? join(process.cwd(), `deapth-quick-${stamp}${label ? `-${label}` : ''}.zip`)
    : join(process.cwd(), `deapth-backup-${stamp}.zip`))
  const excludes = quick ? ['sessions', 'states/cache', 'index', 'logs', 'checkpoints', 'workspace'] : ['index', 'states/cache', 'logs']
  const argsZip = ['-r', '-q', out, basename(home), ...excludes.flatMap((e) => ['-x', `${basename(home)}/${e}/*`])]
  const r = spawnSync('zip', argsZip, { cwd: join(home, '..'), encoding: 'utf8' })
  if (r.status !== 0) { fail(new Error(`zip failed: ${r.stderr?.trim() || 'zip not available'}`)); return 1 }
  const s = await fsStat(out).catch(() => undefined)
  write(`${green('✓')} backed up ${home} → ${out}${s ? ` (${formatBytes(s.size)})` : ''}${quick ? ' [quick]' : ''}\n`)
  if (keep > 0 && !quick) {
    const parentDir = join(out, '..')
    try {
      const zips = readdirSync(parentDir).filter((f) => /^deapth-backup-.*\.zip$/.test(f)).sort().reverse()
      for (const old of zips.slice(keep)) { rmSync(join(parentDir, old), { force: true }); write(dim(`removed old backup ${old}\n`)) }
    } catch { /* ignore */ }
  }
  return 0
}

// ── vault (local encrypted credential store; the data source for browser_vault) ──────────────────────────

async function hiddenPrompt(promptText: string): Promise<string> {
  const stdin = process.stdin
  if (!stdin.isTTY) {
    const rl = createInterface({ input: stdin, output: process.stdout })
    try { return (await new Promise<string>((res) => rl.question(promptText, res))).trim() } finally { rl.close() }
  }
  return await new Promise<string>((resolveP) => {
    process.stdout.write(promptText)
    stdin.setRawMode(true)
    stdin.resume()
    let value = ''
    const onData = (buf: Buffer) => {
      const str = buf.toString('utf8')
      for (const ch of str) {
        if (ch === '\n' || ch === '\r') {
          process.stdout.write('\n')
          stdin.setRawMode(false)
          stdin.removeListener('data', onData)
          stdin.pause()
          resolveP(value)
          return
        }
        if (ch === '\u0003') { process.stdout.write('\n'); process.exit(130) }
        if (ch === '\u007f' || ch === '\b') { if (value.length) { value = value.slice(0, -1); process.stdout.write('\b \b') } continue }
        value += ch
        process.stdout.write('*')
      }
    }
    stdin.on('data', onData)
  })
}

export async function vaultCommand(args: string[]): Promise<number> {
  const sub = (args[0] ?? 'list').toLowerCase()
  const rest = args.slice(1)
  try {
    const { vaultAdd, vaultList, vaultRemove, normalizeOrigin } = await import('@deapth/builtin-tools')
    if (sub === 'list' || sub === 'ls') {
      const entries = vaultList()
      if (rest.includes('--json')) { write(JSON.stringify(entries, null, 2) + '\n'); return 0 }
      if (!entries.length) { write(dim('vault is empty (add: deapth vault add login <handle> --origin https://example.com --username you)\n')); return 0 }
      printTable([
        { header: '#', align: 'right', weight: 0, maxWidth: 4 },
        { header: 'Kind', weight: 0, maxWidth: 10 },
        { header: 'Handle', weight: 0, maxWidth: 24 },
        { header: 'Origin / Label', weight: 1, maxWidth: 64 },
      ], entries.map((e, i) => [String(i + 1), String(e.kind), String(e.handle), String(e.origin ?? e.label ?? '—')]), { footer: `${entries.length} vault entr${entries.length === 1 ? 'y' : 'ies'}` })
      return 0
    }
    if (sub === 'add') {
      const kind = (rest[0] ?? '').toLowerCase()
      const handle = rest[1]
      if (!kind || !handle) { fail(new Error('usage: deapth vault add <login|card|address> <handle> [--origin URL --username U ...]')); return 2 }
      const argv = rest.slice(2)
      const flagv = (n: string): string | undefined => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined }
      if (kind === 'login') {
        const originRaw = flagv('--origin')
        if (!originRaw) { fail(new Error('login requires --origin <url> (page origin to bind, e.g. https://example.com)')); return 2 }
        const origin = normalizeOrigin(originRaw)
        if (!origin) { fail(new Error(`invalid --origin '${originRaw}'`)); return 2 }
        let username = flagv('--username')
        if (username === undefined && !argv.includes('--password-stdin')) username = await hiddenPrompt('username: ')
        let password: string
        if (argv.includes('--password-stdin')) {
          const chunks: Buffer[] = []
          for await (const c of process.stdin) chunks.push(Buffer.from(c))
          password = Buffer.concat(chunks).toString('utf8').split(/\r?\n/)[0] ?? ''
        } else {
          password = await hiddenPrompt('password: ')
        }
        if (!password) { fail(new Error('password is required')); return 2 }
        const totp = flagv('--totp-secret')
        vaultAdd({ handle, kind: 'login', label: flagv('--label') ?? new URL(origin).host, origin, identifier: username ?? '', password, ...(totp ? { totp_secret: totp } : {}) })
        write(`${green('✓')} added login '${handle}' for ${origin}\n`)
        return 0
      }
      if (kind === 'card') {
        const number = flagv('--number') ?? ''
        if (!number) { fail(new Error('card requires --number')); return 2 }
        vaultAdd({ handle, kind: 'card', label: flagv('--label') ?? handle, ...(flagv('--origin') ? { origin: flagv('--origin') } : {}), number, ...(flagv('--exp') ? { exp: flagv('--exp') } : {}), ...(flagv('--cvc') ? { cvc: flagv('--cvc') } : {}), ...(flagv('--holder') ? { holder: flagv('--holder') } : {}) })
        write(`${green('✓')} added card '${handle}'\n`)
        return 0
      }
      if (kind === 'address') {
        const line1 = flagv('--line1') ?? ''
        if (!line1) { fail(new Error('address requires --line1')); return 2 }
        vaultAdd({ handle, kind: 'address', label: flagv('--label') ?? handle, ...(flagv('--origin') ? { origin: flagv('--origin') } : {}), line1, ...(flagv('--name') ? { name: flagv('--name') } : {}), ...(flagv('--line2') ? { line2: flagv('--line2') } : {}), ...(flagv('--city') ? { city: flagv('--city') } : {}), ...(flagv('--region') ? { region: flagv('--region') } : {}), ...(flagv('--postal') ? { postal: flagv('--postal') } : {}), ...(flagv('--country') ? { country: flagv('--country') } : {}) })
        write(`${green('✓')} added address '${handle}'\n`)
        return 0
      }
      writeErrText(`unsupported vault kind '${kind}' (use login | card | address)`)
      return 2
    }
    if (sub === 'remove' || sub === 'rm' || sub === 'delete') {
      const handle = rest[0]
      if (!handle) { fail(new Error('usage: deapth vault rm <handle>')); return 2 }
      const ok = vaultRemove(handle)
      if (!ok) { fail(new Error(`vault item '${handle}' not found`)); return 1 }
      write(`${green('✓')} removed vault item '${handle}'\n`)
      return 0
    }
    if (sub === 'key') {
      const { join } = await import('node:path')
      write(join(process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth'), 'vault', 'key') + '\n')
      return 0
    }
    if (sub === 'sources') {
      write('local encrypted vault (~/.deapth/vault/vault.enc, AES-256-GCM; key file ~/.deapth/vault/key 0600)\n')
      write(dim('external password managers (1Password/Bitwarden) are not integrated\n'))
      return 0
    }
    if (sub === 'status') {
      write(`vault entries: ${vaultList().length}\n`)
      return 0
    }
    process.stderr.write(`deapth vault: unknown subcommand '${sub}' (try: deapth vault --help)\n`)
    return 2
  } catch (e) { fail(e); return 1 }
}

// unused imports guard
void yellow
void existsSync


/** `deapth sandbox [status]` — show the global workspace/sandbox policy defaults and platform runner availability. */
export async function sandboxCommand(args: string[]): Promise<number> {
  const sub = args.find((a) => !a.startsWith('-'))
  if (sub && sub !== 'status') {
    process.stderr.write(`deapth sandbox: unknown subcommand '${sub}' (try: deapth sandbox status)\n`)
    return 2
  }
  const asJson = args.includes('--json')
  const home = deapthHome()
  const mode = (await configGet('workspace.default_mode').catch(() => '')) || 'workspace-write'
  const backend = (await configGet('sandbox.backend').catch(() => '')) || 'auto'
  const enabledRaw = (await configGet('sandbox.enabled').catch(() => '')) || 'true'
  const failClosedRaw = (await configGet('sandbox.fail_closed').catch(() => '')) || 'true'
  const restrictReadsRaw = (await configGet('workspace.restrict_reads').catch(() => '')) || 'false'
  const cwd = process.cwd()
  let runner = 'unavailable'
  try {
    const scope = await import('@deapth/scope')
    const svc = new scope.SandboxPolicyService(new Context(), {
      defaultMode: mode,
      workspaceRoot: cwd,
      restrictReads: restrictReadsRaw === 'true',
      sandbox: { enabled: enabledRaw !== 'false', backend, failClosed: failClosedRaw !== 'false' },
    })
    const policy = svc.resolve({ sessionId: undefined, workspaceRoot: cwd })
    const c = scope.resolveConfinement(policy)
    runner = `${c.backend}/${c.enforcement}${c.note ? ` (${c.note})` : ''}`
  } catch (e) {
    runner = `unavailable: ${e instanceof Error ? e.message : String(e)}`
  }
  const info = {
    mode,
    workspace_root_here: cwd,
    default_workspace_dir: join(home, 'workspace', 'default'),
    restrict_reads: restrictReadsRaw === 'true',
    sandbox: { enabled: enabledRaw !== 'false', backend, fail_closed: failClosedRaw !== 'true' ? false : true, runner },
    sessions: 'per-session mode lives in session events (/sandbox in a session); workspace roots come from the workspace registry + session header',
    deapth_home: home,
  }
  if (asJson) { write(JSON.stringify(info, null, 2) + '\n'); return 0 }
  write(`Sandbox default mode: ${info.mode}\n`)
  write(`Shell cwd (this shell): ${info.workspace_root_here} (sessions use their workspace projectDir, not the shell cwd)\n`)
  write(`Default workspace dir: ${info.default_workspace_dir}\n`)
  write(`Reads: ${info.restrict_reads ? 'restricted' : 'unrestricted'}\n`)
  write(`Shell sandbox: enabled=${info.sandbox.enabled} backend=${info.sandbox.backend} fail_closed=${info.sandbox.fail_closed} runner=${runner}\n`)
  write(`Per-session mode: use /sandbox [status|read-only|workspace-write|danger-full-access] inside a session\n`)
  return 0
}

/** `deapth cleanup [--legacy] [--yes] [--json]`: list/clean unpublished legacy data (dry-run by default). */
export async function cleanupCommand(args: string[]): Promise<number> {
  const json = args.includes('--json')
  const yes = args.includes('--yes') || args.includes('-y')
  const legacyOnly = args.includes('--legacy')
  const asJsonOut = (obj: unknown) => write(JSON.stringify(obj, null, 2) + '\n')
  try {
    const home = deapthHome()
    const scanAll = () => [...scanLegacy(home), ...(legacyOnly ? [] : scanRuntimeCaches(home))]
    const cleanAll = () => {
      const r1 = cleanupLegacy(home)
      const r2 = legacyOnly ? { removed: [], failed: [], freedBytes: 0 } : cleanupRuntimeCaches(home)
      return { removed: [...r1.removed, ...r2.removed], failed: [...r1.failed, ...r2.failed], freedBytes: r1.freedBytes + r2.freedBytes }
    }
    if (json) {
      const items = scanAll()
      if (!yes) { asJsonOut({ ok: true, dryRun: true, home, legacyOnly, items }); return 0 }
      const result = cleanAll()
      asJsonOut({ ok: result.failed.length === 0, dryRun: false, home, legacyOnly, ...result })
      return result.failed.length ? 1 : 0
    }
    const items = scanAll()
    if (!items.length) { write(`${green('✓')} no legacy data found in ${home}\n`); return 0 }
    write(`${bold('cleanup data')} (${items.length} item(s)) in ${home}:\n`)
    for (const it of items) write(`  [${it.kind}] ${it.path}  (${formatBytes(it.bytes)}, ${it.reason})\n`)
    if (!yes) {
      write(dim(t('cli.cleanupDryRun') + '\n'))
      return 0
    }
    const result = cleanAll()
    write(`${green('✓')} removed ${result.removed.length} item(s), freed ${formatBytes(result.freedBytes)}\n`)
    for (const f of result.failed) process.stderr.write(`${red('✗')} ${f.path}: ${f.error}\n`)
    return result.failed.length ? 1 : 0
  } catch (e) { fail(e); return 1 }
}
