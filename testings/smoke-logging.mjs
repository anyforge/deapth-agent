// Smoke: unified app logging (file naming/JSON fields/redact/levels/rotation/CLI+gateway+ACP wiring).
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAppLogger, parseByteSize, redactLogString, resetAppLogger, appLogger } from '../packages/shared/lib/logging.js'
import { boot } from '../packages/boot/app-boot/lib/index.js'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
let pass = 0
const failures = []
const check = (name, ok, detail) => { if (ok) { pass++; console.log(`  ✓ ${name}`) } else { failures.push(name); console.log(`  ✗ ${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`) } }
const readJsonl = (f) => readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))

console.log('1) 标准文件名 + JSON 字段 + 级别')
{
  const home = mkdtempSync(join(tmpdir(), 'deapth-log-'))
  const l1 = createAppLogger({ app: 'deapth-cli', home, level: 'info', maxSize: '10m', retain: 3 })
  l1.info('hello', { component: 'cli', session_id: 's1', n: 3 })
  l1.debug('hidden-debug', { component: 'cli' })
  l1.warn('careful')
  const err = new Error('boom')
  l1.error('failed', { component: 'core' }, err)
  l1.child({ component: 'child-comp' }).info('child-msg')
  const file = join(home, 'logs', 'deapth-cli.log')
  check('deapth-cli.log created with exact name', existsSync(file) && l1.file === file)
  const recs = readJsonl(file)
  check('JSON Lines records with ts/level/app/component/pid/msg', recs.length === 4 && recs.every((r) => typeof r.ts === 'string' && !Number.isNaN(Date.parse(r.ts)) && typeof r.level === 'string' && r.app === 'deapth-cli' && typeof r.component === 'string' && r.pid === process.pid && typeof r.msg === 'string'), recs[0])
  check('level filter drops debug at info level', !recs.some((r) => r.msg === 'hidden-debug'))
  check('fields + component child + error stack captured', recs[0].session_id === 's1' && recs[0].n === 3 && recs.some((r) => r.component === 'child-comp' && r.msg === 'child-msg') && recs.some((r) => r.msg === 'failed' && r.err?.type === 'Error' && typeof r.err?.stack === 'string' && r.err.stack.includes('boom')))
  for (const app of ['deapth-tui', 'deapth-gateway', 'deapth-acp']) createAppLogger({ app, home }).info('ping')
  check('standard names deapth-tui/deapth-gateway/deapth-acp.log', ['deapth-tui.log', 'deapth-gateway.log', 'deapth-acp.log'].every((f) => existsSync(join(home, 'logs', f))))
  rmSync(home, { recursive: true, force: true })
}

console.log('2) redact（字段名 + 文本模式）')
{
  const home = mkdtempSync(join(tmpdir(), 'deapth-log-redact-'))
  const l = createAppLogger({ app: 'deapth-cli', home, level: 'debug' })
  l.info('Auth header Authorization: Bearer abcdefghijklmnop and token=supersecret123', {
    component: 'net', api_key: 'sk-verysecretvalue', nested: { password: 'p@ss', safe: 'ok' },
    url: 'https://x/y?loginName=chen.xw&sign=deadbeef&foo=1',
    headers: { Authorization: 'Bearer zzzzzzzzzzzz', Cookie: 'sid=abc' },
  })
  const rec = readJsonl(join(home, 'logs', 'deapth-cli.log'))[0]
  const raw = JSON.stringify(rec)
  check('secret field names masked', rec.api_key === '[REDACTED]' && rec.nested?.password === '[REDACTED]' && rec.nested?.safe === 'ok' && rec.headers?.Authorization === '[REDACTED]' && rec.headers?.Cookie === '[REDACTED]', rec)
  check('secret text patterns masked (Bearer / key= / URL sign/loginName / sk-)', !raw.includes('supersecret123') && !raw.includes('abcdefghijklmnop') && !raw.includes('zzzzzzzzzzzz') && !raw.includes('sk-verysecretvalue') && !raw.includes('chen.xw') && !raw.includes('deadbeef') && raw.includes('foo=1') && rec.url.includes('[REDACTED]'), rec)
  check('redactLogString direct patterns', redactLogString('api_key=abc sign=123 loginName=bob sk-1234567890') === 'api_key=[REDACTED] sign=[REDACTED] loginName=bob [REDACTED]')
  rmSync(home, { recursive: true, force: true })
}

console.log('3) 大小轮转 + retain')
{
  const home = mkdtempSync(join(tmpdir(), 'deapth-log-rot-'))
  const l = createAppLogger({ app: 'deapth-tui', home, level: 'info', maxSize: 600, retain: 2 })
  for (let i = 0; i < 40; i++) l.info(`rotation-line-${i}-${'x'.repeat(80)}`, { component: 'test', i })
  const files = readdirSync(join(home, 'logs')).filter((f) => f.startsWith('deapth-tui') && f.endsWith('.log'))
  const archived = files.filter((f) => /^deapth-tui\.\d{4}-\d{2}-\d{2}\.\d+\.log$/.test(f))
  check('rotation creates date-indexed archives + keeps active deapth-tui.log', files.includes('deapth-tui.log') && archived.length >= 1 && archived.length <= 2, files)
  check('parseByteSize handles k/m', parseByteSize('10m') === 10 * 1024 * 1024 && parseByteSize('2k') === 2048 && parseByteSize('bad') === 10 * 1024 * 1024)
  rmSync(home, { recursive: true, force: true })
}

console.log('4) 入口接线：CLI / gateway / ACP 实际写对应文件')
{
  const home = mkdtempSync(join(tmpdir(), 'deapth-log-cli-'))
  const env = { ...process.env, DEAPTH_HOME: home, HOME: home, DEAPTH_LOCALE: 'en' }
  delete env.DEAPTH_APP
  const bin = join(root, 'apps', 'deapth-cli', 'bin', 'deapth.mjs')
  const r = spawnSync(process.execPath, [bin, 'config', 'path'], { env, encoding: 'utf8', timeout: 30000 })
  const cliLog = join(home, 'logs', 'deapth-cli.log')
  const cliRecs = existsSync(cliLog) ? readJsonl(cliLog) : []
  check('CLI writes deapth-cli.log (cli.start/cli.exit)', r.status === 0 && cliRecs.some((x) => x.msg === 'cli.start' && x.app === 'deapth-cli' && x.command === 'config') && cliRecs.some((x) => x.msg === 'cli.exit' && x.code === 0), cliRecs.map((x) => x.msg))
  check('CLI stdout stays clean (no log lines)', r.stdout.trim() === join(home, 'config.yaml'), r.stdout)

  // ACP command
  writeFileSync(join(home, 'config.yaml'), '')
  const acp = spawnSync(process.execPath, [bin, 'acp'], { env: { ...env }, input: '', encoding: 'utf8', timeout: 30000 })
  const acpLog = join(home, 'logs', 'deapth-acp.log')
  const acpRecs = existsSync(acpLog) ? readJsonl(acpLog) : []
  check('deapth acp writes deapth-acp.log (acp.serve_start + boot)', acp.status === 0 && acpRecs.some((x) => x.app === 'deapth-acp' && x.msg === 'acp.serve_start'), { status: acp.status, msgs: acpRecs.map((x) => x.msg) })

  // gateway boot (in-process)
  const home2 = mkdtempSync(join(tmpdir(), 'deapth-log-gw-'))
  writeFileSync(join(home2, 'config.yaml'), '')
  process.env.DEAPTH_HOME = home2
  process.env.DEAPTH_APP = 'deapth-gateway'
  resetAppLogger()
  const ctx = await boot({ configPath: join(home2, 'config.yaml') })
  try { ctx.fiber.dispose() } catch { /* ignore */ }
  const gwLog = join(home2, 'logs', 'deapth-gateway.log')
  const gwRecs = existsSync(gwLog) ? readJsonl(gwLog) : []
  check('gateway boot writes deapth-gateway.log (app.start/boot_complete)', gwRecs.some((x) => x.app === 'deapth-gateway' && x.msg === 'app.start') && gwRecs.some((x) => x.msg === 'app.boot_complete'), gwRecs.map((x) => x.msg))
  delete process.env.DEAPTH_APP
  rmSync(home, { recursive: true, force: true })
  rmSync(home2, { recursive: true, force: true })
}

const total = pass + failures.length
console.log(`${failures.length ? '✗' : '✓'} ${pass}/${total} passed`)
process.exit(failures.length ? 1 : 0)
