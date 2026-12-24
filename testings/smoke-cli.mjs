// CLI smoke (P0–P2 inspired items): help/subcommand prompts, skills/sessions/usage, chat flags (mock LLM),
// gateway attach (multi-client)/pause/resume, approvals IPC cross-process, and temporary DEAPTH_HOME paths for the management commands.
// Run: after pnpm build, `node testings/smoke-cli.mjs`
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import net from 'node:net'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const cli = join(root, 'apps', 'deapth-cli', 'bin', 'deapth.mjs')
const mockScript = join(here, 'mock-llm-server.mjs')

let pass = 0, fail = 0
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name}${extra !== undefined ? ` — ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : ''}`) }
}

const port = await new Promise((resolvePort, reject) => {
  const s = net.createServer()
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolvePort(p)) })
  s.on('error', reject)
})
const logFile = join(tmpdir(), `mock-llm-log-${Date.now()}.jsonl`)
const mock = spawn(process.execPath, [mockScript, String(port), logFile], { stdio: ['ignore', 'pipe', 'inherit'] })
await new Promise((res, rej) => {
  mock.stdout.on('data', (c) => { if (String(c).includes('READY')) res() })
  setTimeout(() => rej(new Error('mock server start timeout')), 5000)
})
const requests = () => readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))

const home = mkdtempSync(join(tmpdir(), 'deapth-cli-smoke-'))
writeFileSync(join(home, 'config.yaml'), `_config_version: 1
model:
  provider: testp
  model: test-model
  base_url: http://127.0.0.1:${port}/v1
  api_key: dummy
agent:
  enabled_toolsets: ["deapth-cli"]
cron:
  tick_interval_seconds: 3600
`)
mkdirSync(join(home, 'skills', 'my-skill'), { recursive: true })
writeFileSync(join(home, 'skills', 'my-skill', 'SKILL.md'), '---\nname: my-skill\ndescription: test skill\n---\n\nSKILL-MARKER-XYZ instructions\n')
const env = { ...process.env, DEAPTH_HOME: home }
const run = (args, o = {}) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 30000, ...o })

console.log('1) 帮助 / 子命令提示 / 退出码')
{
  let r = run(['--help'])
  check('deapth --help lists commands', r.status === 0 && r.stdout.includes('cron') && r.stdout.includes('gateway'))
  r = run(['cron', '--help'])
  check('deapth cron --help prints subcommands', r.status === 0 && r.stdout.includes('Subcommands:') && r.stdout.includes('add'))
  r = run(['cron', 'add', '--help'])
  check('deapth cron add --help prints usage+desc', r.status === 0 && r.stdout.includes('usage: deapth cron add') && r.stdout.includes('Create a scheduled job'))
  r = run(['skills', '--help'])
  check('deapth skills --help lists subcommands', r.status === 0 && r.stdout.includes('list') && r.stdout.includes('install'))
  r = run(['cron', 'nope'])
  check('unknown subcommand prints help to stderr exit 2', r.status === 2 && r.stderr.includes('unknown subcommand'))
  r = run(['chat', '--help'])
  check('deapth chat --help lists Hermes flags', r.status === 0 && r.stdout.includes('--oneshot') && r.stdout.includes('--reasoning') && r.stdout.includes('--gateway'))
  r = run(['completion', 'bash'])
  check('completion includes subcommands', r.status === 0 && r.stdout.includes('cron') && r.stdout.includes('disable'))
}

console.log('2) skills / sessions / usage / memory')
{
  let r = run(['skills', 'list'])
  check('skills list returns installed skills (not empty)', r.status === 0 && r.stdout.includes('my-skill'), r.stderr)
  r = run(['skills', 'view', 'my-skill'])
  check('skills view prints SKILL.md content', r.status === 0 && r.stdout.includes('SKILL-MARKER-XYZ'))
  r = run(['skills', 'search', 'skill'])
  check('skills search works', r.status === 0 && r.stdout.includes('my-skill'))
  r = run(['skills', 'create', 'smoke-new', '--description', 'created'])
  r = run(['skills', 'list', 'smoke-new'])
  check('skills create persists', r.stdout.includes('smoke-new'), r.stderr)
  r = run(['skills', 'write-file', 'smoke-new', 'notes.txt', 'hello'])
  check('skills write-file works', r.status === 0 && existsSync(join(home, 'skills', 'smoke-new', 'notes.txt')))
  r = run(['skills', 'remove-file', 'smoke-new', 'notes.txt'])
  check('skills remove-file works', r.status === 0 && !existsSync(join(home, 'skills', 'smoke-new', 'notes.txt')))
  r = run(['skills', 'uninstall', 'smoke-new'])
  check('skills uninstall removes skill', r.status === 0 && !existsSync(join(home, 'skills', 'smoke-new')))
  r = run(['skills', 'check', '--json'])
  check('skills check --json parses', (() => { try { JSON.parse(r.stdout); return true } catch { return false } })())
  r = run(['sessions', 'list', '--limit', '5', '--json'])
  check('sessions list --json is valid JSON array', r.status === 0 && Array.isArray(JSON.parse(r.stdout)))
  r = run(['usage', '--json'])
  check('usage --json reports numeric totals', r.status === 0 && typeof JSON.parse(r.stdout).total_tokens === 'number')
  r = run(['memory', 'set', 'memory', 'smoke memory entry'])
  check('memory set works', r.status === 0 && r.stdout.includes('updated'), r.stderr)
  r = run(['memory', 'search', 'smoke'])
  check('memory search works', r.status === 0 && r.stdout.includes('smoke memory entry'), r.stderr)
  r = run(['ontology', 'stats'])
  check('ontology stats works', r.status === 0 && r.stdout.includes('ontology'))
}

console.log('3) chat/run flags + gateway attach + pause/resume（mock LLM）')
{
  let r = run(['run', '-Q', 'ping'])
  check('run -Q returns PONG only', r.status === 0 && r.stdout.trim() === 'PONG', JSON.stringify({ code: r.status, out: r.stdout, err: r.stderr.slice(-300) }))
  check('mock called with configured model', requests().at(-1)?.model === 'test-model', requests().at(-1)?.model)

  r = run(['run', '--format', 'stream-json', 'ping'])
  check('run --format stream-json emits JSONL result', r.status === 0 && r.stdout.split('\n').some((l) => { try { const o = JSON.parse(l); return o.type === 'result' && String(o.content).includes('PONG') } catch { return false } }))

  r = run(['-q', 'ping', '--oneshot'])
  check('top-level -q --oneshot works', r.status === 0 && r.stdout.includes('PONG'))

  r = run(['chat', '-q', 'ping', '--oneshot', '-m', 'override-model', '-t', 'cronjob', '-s', 'my-skill'])
  const last = requests().at(-1)
  check('chat -m override model', r.status === 0 && last?.model === 'override-model', last?.model)
  check('chat -t cronjob narrows tools', Array.isArray(last?.tools) && last.tools.length === 1 && last.tools[0] === 'cronjob_manage', last?.tools)
  check('chat -s my-skill preloads skill content', JSON.stringify(last?.messages ?? []).includes('SKILL-MARKER-XYZ'))

  const gwHome = mkdtempSync(join(tmpdir(), 'deapth-cli-smoke-gw-'))
  writeFileSync(join(gwHome, 'config.yaml'), `_config_version: 1
model:
  provider: testp
  model: test-model
  base_url: http://127.0.0.1:${port}/v1
  api_key: dummy
cron:
  tick_interval_seconds: 3600
`)
  const gwEnv = { ...process.env, DEAPTH_HOME: gwHome }
  const gw = spawn(process.execPath, [cli, 'gateway', 'run'], { env: gwEnv, stdio: ['ignore', 'ignore', 'ignore'] })
  const deadline = Date.now() + 15000
  while (Date.now() < deadline && !existsSync(join(gwHome, 'gateway', 'runtime.json'))) await new Promise((rr) => setTimeout(rr, 150))
  check('gateway run writes runtime.json', existsSync(join(gwHome, 'gateway', 'runtime.json')))
  const st = spawnSync(process.execPath, [cli, 'gateway', 'status', '--json'], { env: gwEnv, encoding: 'utf8' })
  check('gateway status reports running', st.status === 0 && JSON.parse(st.stdout).running === true)
  r = spawnSync(process.execPath, [cli, '--gateway', 'auto', 'run', '-Q', 'ping'], { env: gwEnv, encoding: 'utf8', timeout: 30000 })
  check('--gateway auto attaches to running gateway', r.status === 0 && r.stdout.trim() === 'PONG', r.stderr.slice(-300))
  r = spawnSync(process.execPath, [cli, '--gateway', 'auto', 'run', '-Q', 'ping2'], { env: gwEnv, encoding: 'utf8', timeout: 30000 })
  check('second concurrent attach works (multi-client)', r.status === 0 && r.stdout.trim() === 'PONG', r.stderr.slice(-300))
  r = spawnSync(process.execPath, [cli, 'pause', '--reason', 'smoke'], { env: gwEnv, encoding: 'utf8' })
  check('pause command ok', r.status === 0)
  r = spawnSync(process.execPath, [cli, '--gateway', 'auto', 'run', '-Q', 'while-paused'], { env: gwEnv, encoding: 'utf8', timeout: 20000 })
  check('paused gateway refuses turns', r.status !== 0 && (r.stderr + r.stdout).includes('paused'))
  spawnSync(process.execPath, [cli, 'resume'], { env: gwEnv, encoding: 'utf8' })
  r = spawnSync(process.execPath, [cli, '--gateway', 'auto', 'run', '-Q', 'after-resume'], { env: gwEnv, encoding: 'utf8', timeout: 20000 })
  check('resume re-enables turns', r.status === 0 && r.stdout.trim() === 'PONG')
  spawnSync(process.execPath, [cli, 'gateway', 'stop'], { env: gwEnv, encoding: 'utf8' })
  gw.kill('SIGTERM')
}

console.log('4) approvals IPC（跨进程）')
{
  const apprHome = mkdtempSync(join(tmpdir(), 'deapth-cli-smoke-appr-'))
  writeFileSync(join(apprHome, 'config.yaml'), `_config_version: 1
model:
  provider: testp
  model: test-model
approvals:
  mode: manual
cron:
  tick_interval_seconds: 3600
`)
  const apprEnv = { ...process.env, DEAPTH_HOME: apprHome }
  const waiterScript = `
import { boot } from ${JSON.stringify(join(root, 'packages', 'boot', 'app-boot', 'lib', 'index.js'))}
const ctx = await boot({ configPath: ${JSON.stringify(join(apprHome, 'config.yaml'))} })
ctx.gateway.setSink(() => {})
const verdict = await ctx.approval.checkCommand('rm -rf /tmp/xxx-nonexistent-approval-test', { sessionKey: 'sess-1', gateway: true })
const rid = verdict.requestId
const ok = await ctx.approval.waitForApproval('sess-1', rid, verdict.patternKey, 15000)
console.log('WAITER_RESULT', ok ? 'approved' : 'denied')
process.exit(0)
`
  const waiter = spawn(process.execPath, ['--input-type=module', '-e', waiterScript], { env: apprEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let waiterOut = ''
  waiter.stdout.on('data', (c) => (waiterOut += c))
  let pendingSeen = null
  const d2 = Date.now() + 10000
  while (Date.now() < d2) {
    const pend = spawnSync(process.execPath, [cli, 'approvals', 'pending', '--json'], { env: apprEnv, encoding: 'utf8' })
    let list = []
    try { list = JSON.parse(pend.stdout || '[]') } catch { list = [] }
    if (list.length) { pendingSeen = list[0]; break }
    await new Promise((rr) => setTimeout(rr, 250))
  }
  check('approvals pending sees other process pending (IPC)', !!pendingSeen && pendingSeen.command.includes('rm -rf'), JSON.stringify(pendingSeen))
  if (pendingSeen) {
    const r = spawnSync(process.execPath, [cli, 'approvals', 'approve', pendingSeen.requestId], { env: apprEnv, encoding: 'utf8' })
    check('approvals approve queues response', r.status === 0 && r.stdout.includes('approved'), r.stderr)
  }
  await new Promise((res) => waiter.on('close', res))
  check('waiter resolved approved via IPC', waiterOut.includes('WAITER_RESULT approved'), waiterOut)
}

console.log('5) 管理命令（临时 DEAPTH_HOME）')
{
  let r = run(['status', '--json'])
  check('status --json parses', (() => { try { return JSON.parse(r.stdout).home === home } catch { return false } })())
  r = run(['doctor', '--json'])
  check('doctor --json parses', (() => { try { return JSON.parse(r.stdout).ok === true } catch { return false } })())
  r = run(['model', '--list'])
  check('model --list shows providers', r.status === 0 && r.stdout.includes('current model'))
  r = run(['model', 'my-model', '--provider', 'myprov'])
  r = run(['config', 'get', 'model.model'])
  check('model <name> updates config model', r.stdout.trim() === 'my-model', r.stdout)
  r = run(['fallback', 'add', 'p1', 'm1'])
  check('fallback add works', r.status === 0 && r.stdout.includes('1 entry'))
  r = run(['fallback', 'remove', '0'])
  check('fallback remove works', r.status === 0 && r.stdout.includes('0 left'))
  r = run(['tools', 'disable', 'read_file'])
  check('tools disable persists to config', r.status === 0 && JSON.parse(run(['config', 'get', 'agent.disabled_tools']).stdout).includes('read_file'))
  r = run(['tools', 'enable', 'read_file'])
  check('tools enable removes from config', r.status === 0 && !JSON.parse(run(['config', 'get', 'agent.disabled_tools']).stdout).includes('read_file'))
  r = run(['checkpoints', 'status'])
  check('checkpoints status works', r.status === 0 && r.stdout.includes('checkpoints @'))
  r = run(['plugins', 'list'])
  check('plugins list works', r.status === 0)
  r = run(['security', 'audit', '--json'])
  check('security audit --json parses', (() => { try { return Array.isArray(JSON.parse(r.stdout).plugins) } catch { return false } })())
  r = run(['monitoring', 'status'])
  check('monitoring status works', r.status === 0)
  r = run(['dump', '--json'])
  check('dump --json parses', (() => { try { return JSON.parse(r.stdout).home === home } catch { return false } })())
  r = run(['prompt-size'])
  check('prompt-size prints system prompt + tools', r.status === 0 && r.stdout.includes('system prompt') && r.stdout.includes('tools'))
  r = run(['auth', 'status'])
  check('auth status works', r.status === 0 && r.stdout.includes('provider:'))
  r = run(['logs'])
  check('logs works', r.status === 0)
  r = run(['bundles', 'create', 'b1', 'my-skill'])
  check('bundles create works', r.status === 0 && run(['bundles', 'list']).stdout.includes('b1'))
  r = run(['curator', 'status'])
  check('curator status works', r.status === 0)
  // profile isolation (use a separate HOME without DEAPTH_HOME, verify sticky active_profile really switches home)
  const pHome = mkdtempSync(join(tmpdir(), 'deapth-cli-smoke-prof-'))
  const pEnv = { ...process.env, HOME: pHome }
  delete pEnv.DEAPTH_HOME
  const prun = (a) => spawnSync(process.execPath, [cli, ...a], { env: pEnv, encoding: 'utf8', timeout: 30000 })
  mkdirSync(join(pHome, '.deapth'), { recursive: true })
  writeFileSync(join(pHome, '.deapth', 'config.yaml'), '_config_version: 1\nmodel:\n  provider: p\n  model: m\n')
  r = prun(['profile', 'create', 'p1'])
  check('profile create works', r.status === 0 && existsSync(join(pHome, '.deapth', 'profiles', 'p1', 'config.yaml')), r.stderr)
  prun(['profile', 'use', 'p1'])
  r = prun(['config', 'path'])
  check('profile use switches config path', r.stdout.trim() === join(pHome, '.deapth', 'profiles', 'p1', 'config.yaml'), r.stdout)
  prun(['profile', 'use', 'default'])
  r = prun(['config', 'path'])
  check('profile use default restores', r.stdout.trim() === join(pHome, '.deapth', 'config.yaml'))
  // cron CLI
  r = run(['cron', 'add', 'in 1h', '--name', 'smoke-script', '--no-agent', '--script', 'echo smoke-ok'])
  const jobId = /job_[a-f0-9]+/.exec(r.stdout)?.[0]
  check('cron add --no-agent --script works', !!jobId, r.stderr)
  if (jobId) {
    r = run(['cron', 'run', jobId])
    check('cron run prints script output', r.status === 0 && r.stdout.includes('smoke-ok'), r.stderr)
    r = run(['cron', 'remove', jobId])
    check('cron remove works', r.status === 0)
    r = run(['cron', 'list', '--json'])
    check('cron list --json parses', Array.isArray(JSON.parse(r.stdout)))
  }
}

mock.kill('SIGTERM')
rmSync(home, { recursive: true, force: true })
console.log(`\n${pass}/${pass + fail} passed`)
process.exit(fail ? 1 : 0)
