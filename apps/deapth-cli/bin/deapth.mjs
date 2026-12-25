#!/usr/bin/env node
// deapth CLI entry (run via the node_modules/.bin/deapth symlink after install).
// Loads compiled main() from lib/types/index.js. If compiled modules are stale or missing — e.g. a previous
// `deapth update` was interrupted between `pnpm install` (dependency change) and `pnpm build` — this bootstrap
// rebuilds the checkout once in place and re-execs itself, instead of failing on a bad import.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

if (!process.env.DEAPTH_APP) process.env.DEAPTH_APP = 'deapth-cli'
const argv = process.argv.slice(2)
const cmd = argv[0] && !argv[0].startsWith('-') ? argv[0] : (argv[0] ?? '(interactive)')
const selfPath = fileURLToPath(import.meta.url)
const repoRoot = resolve(dirname(selfPath), '../../..')
const t0 = Date.now()

function findPnpm() {
  const candidates = [
    process.env.DEAPTH_PNPM,
    join(homedir(), '.deapth', 'runtime', 'bin', 'pnpm'),
    join(homedir(), '.deapth', 'runtime', 'pnpm', 'bin', 'pnpm'),
    join(repoRoot, 'node_modules', '.bin', 'pnpm'),
  ]
  for (const c of candidates) if (c && existsSync(c)) return c
  return 'pnpm'
}

function autoHeal(reason) {
  if (process.env.DEAPTH_NO_AUTOHEAL === '1') return false
  process.stderr.write(`deapth: ${reason}\n`)
  process.stderr.write('deapth: compiled modules are stale or missing — rebuilding this checkout (one-time, may take a minute)…\n')
  // `deapth update` may be recovering from a half-applied update: refresh the checkout first so build-config fixes land too.
  if (cmd === 'update') {
    try {
      const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || ''
      const args = ['pull', '--ff-only']
      spawnSync('git', proxy ? ['-c', `http.proxy=${proxy}`, ...args] : args, { cwd: repoRoot, stdio: 'inherit', timeout: 120_000 })
    } catch { /* best effort */ }
  }
  const pnpm = findPnpm()
  const env = { ...process.env }
  const runtimeNodeBin = join(homedir(), '.deapth', 'runtime', 'node', 'bin')
  if (existsSync(runtimeNodeBin) && !(env.PATH || '').includes(runtimeNodeBin)) env.PATH = `${runtimeNodeBin}:${env.PATH || ''}`
  const inst = spawnSync(pnpm, ['install', '--frozen-lockfile'], { cwd: repoRoot, stdio: 'inherit', env })
  if (inst.status !== 0) return false
  const build = spawnSync(pnpm, ['build'], { cwd: repoRoot, stdio: 'inherit', env })
  return build.status === 0
}

try {
  const { appLogger, redactLogString } = await import('@deapth/shared/logging')
  const { main } = await import('../lib/types/index.js')
  const log = appLogger('deapth-cli')
  log.info('cli.start', { component: 'cli', command: cmd, argv0: cmd, argc: argv.length, cwd: process.cwd() })
  try {
    process.exitCode = await main()
    log.info('cli.exit', { component: 'cli', command: cmd, code: process.exitCode ?? 0, duration_ms: Date.now() - t0 })
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    process.stderr.write(`deapth: ${msg}\n`)
    log.error('cli.fatal', { component: 'cli', command: cmd, error: redactLogString(msg) }, error)
    process.exitCode = 1
  }
} catch (error) {
  const code = error && typeof error === 'object' ? error.code : undefined
  const msg = error instanceof Error ? error.message : String(error)
  if (code === 'ERR_MODULE_NOT_FOUND') {
    const firstLine = msg.split('\n')[0] || msg
    if (autoHeal(`runtime module not found: ${firstLine}`)) {
      const r = spawnSync(process.execPath, [selfPath, ...argv], { stdio: 'inherit', env: { ...process.env, DEAPTH_NO_AUTOHEAL: '1' } })
      process.exit(typeof r.status === 'number' ? r.status : 1)
    }
  }
  process.stderr.write(`deapth: ${msg}\n`)
  process.exitCode = 1
}
