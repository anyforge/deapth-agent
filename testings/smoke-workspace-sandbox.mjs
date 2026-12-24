// Smoke: workspace + unified sandbox policy (stages 1-3)
// Coverage: startup dir = workspace, artifactDir separation, unrestricted reads, workspace-write file/shell/execute_code fences,
// read-only mode, one-shot escalation (auto-approve path when approvals are off), patch/search fences, Seatbelt/bwrap confinement,
// fail-closed SANDBOX_UNAVAILABLE, Gateway session.create / /sandbox / mode persistence across restarts / old session migration.
// Run: after pnpm build, `node testings/smoke-workspace-sandbox.mjs`
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { Context } from '../vendor/cordis/lib/index.js'

const root = new URL('..', import.meta.url).pathname
let pass = 0, fail = 0
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name}${extra !== undefined ? ` — ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : ''}`) }
}

const T = mkdtempSync(join(tmpdir(), 'deapth-sb-smoke-'))
const OUT = mkdtempSync(join(homedir(), '.deapth-sb-smoke-out-'))
const HOME = join(T, 'home'); const PROJ = join(T, 'proj')
mkdirSync(HOME, { recursive: true }); mkdirSync(PROJ, { recursive: true })
writeFileSync(join(PROJ, 'a.txt'), 'hello\n')
writeFileSync(join(OUT, 'b.txt'), 'outside\n')

const cfg = `_config_version: 1
model:
  provider: x
  model: y
approvals:
  mode: "off"
workspace:
  launch_dir: true
  default_mode: "workspace-write"
  restrict_reads: false
sandbox:
  enabled: true
  backend: "auto"
  fail_closed: true
cron:
  tick_interval_seconds: 3600
`
writeFileSync(join(HOME, 'config.yaml'), cfg)
process.env.DEAPTH_HOME = HOME
const { boot } = await import('../packages/boot/app-boot/lib/index.js')
const ctx = await boot({ configPath: join(HOME, 'config.yaml') })
ctx.gateway.setSink(() => {})
const artifactDir = join(HOME, 'workspace', 'smoke-session')
mkdirSync(artifactDir, { recursive: true })
const sctx = { sessionId: 'smoke-session', cwd: PROJ, workspaceRoot: PROJ, projectDir: PROJ, artifactDir }
const run = async (name, args) => {
  const r = await ctx.tools.execute([{ id: '1', name, args }], sctx)
  return r[0].content
}

console.log('1) 文件围栏 / 读不受限 / 升级')
{
  const readOut = await run('read_file', { path: join(OUT, 'b.txt') })
  check('read_file outside workspace allowed (reads unrestricted)', readOut.includes('outside'))
  const wIn = await run('write_file', { path: 'in.txt', content: 'ok' })
  check('write_file inside workspace allowed', existsSync(join(PROJ, 'in.txt')) && wIn.includes('written'), wIn)
  const wOut = await run('write_file', { path: join(OUT, 'no.txt'), content: 'x' })
  check('write_file outside workspace denied (FS_SANDBOX_DENIED)', wOut.includes('file access denied under workspace-write') && !existsSync(join(OUT, 'no.txt')), wOut)
  const wEsc = await run('write_file', { path: join(OUT, 'yes.txt'), content: 'x', escalate: true })
  check('write_file escalate=true allowed (one-call danger-full-access)', existsSync(join(OUT, 'yes.txt')) && wEsc.includes('one-call escalation'), wEsc)
  const pOut = await run('patch', { path: join(OUT, 'yes.txt'), old_string: 'x', new_string: 'y' })
  check('patch outside workspace denied', pOut.includes('patch rejected:') && pOut.includes('file access denied'), pOut)
}

console.log('2) shell / execute_code confinement')
{
  const pwd = (await run('terminal', { command: 'pwd' })).trim()
  check('terminal cwd = session workspace root (projectDir)', realpathSync(pwd) === realpathSync(PROJ), pwd)
  const shIn = await run('terminal', { command: 'echo shell > sh-in.txt && cat sh-in.txt' })
  check('terminal write inside workspace allowed', shIn.trim() === 'shell' && existsSync(join(PROJ, 'sh-in.txt')), shIn)
  const shOut = await run('terminal', { command: `echo bad > ${join(OUT, 't.txt')}` })
  check('terminal write outside workspace denied by OS sandbox', !existsSync(join(OUT, 't.txt')) && /operation not permitted|failed|denied/i.test(shOut), shOut)
  const shEsc = await run('terminal', { command: `echo esc > ${join(OUT, 't-esc.txt')} && cat ${join(OUT, 't-esc.txt')}`, escalate: true })
  check('terminal escalate=true runs unconfined', existsSync(join(OUT, 't-esc.txt')) && shEsc.includes('esc'), shEsc)
  const exIn = JSON.parse(await run('execute_code', { code: "import fs from 'node:fs'; fs.writeFileSync('ex-in.txt','ok'); console.log(process.cwd())" }))
  check('execute_code inside allowed & cwd=workspace', exIn.status === 'success' && existsSync(join(PROJ, 'ex-in.txt')) && realpathSync(exIn.output.trim()) === realpathSync(PROJ), exIn)
  const exOut = JSON.parse(await run('execute_code', { code: `import fs from 'node:fs'; try { fs.writeFileSync(${JSON.stringify(join(OUT, 'e.txt'))}, 'bad'); console.log('WROTE') } catch (e) { console.log('ERR ' + e.code) }` }))
  check('execute_code outside write denied by OS sandbox', !existsSync(join(OUT, 'e.txt')) && /EPERM|EACCES/.test(exOut.output), exOut)
}

console.log('3) read-only 模式')
{
  ctx.sandboxPolicy.setSessionMode('smoke-session', 'read-only')
  const ro = await run('write_file', { path: 'ro.txt', content: 'x' })
  check('read-only: write_file denied', !existsSync(join(PROJ, 'ro.txt')) && ro.includes('read-only mode'), ro)
  const roSh = await run('terminal', { command: 'echo x > ro-sh.txt' })
  check('read-only: terminal write denied by OS sandbox', !existsSync(join(PROJ, 'ro-sh.txt')) && roSh.includes('Command failed'), roSh)
  ctx.sandboxPolicy.setSessionMode('smoke-session', 'workspace-write')
  const ok = await run('write_file', { path: 'rw.txt', content: 'x' })
  check('mode switch back to workspace-write works', existsSync(join(PROJ, 'rw.txt')) && ok.includes('written'), ok)
}

console.log('4) fail-closed / runner 探针')
{
  const p = await import('../packages/core/scope/lib/index.js')
  const other = process.platform === 'darwin' ? 'bwrap' : 'seatbelt'
  const bad = new p.SandboxPolicyService(new Context(), { defaultMode: 'workspace-write', workspaceRoot: PROJ, sandbox: { enabled: true, backend: other, failClosed: true } })
  let threw = false
  try { p.resolveConfinement(bad.resolve({ sessionId: 'x', workspaceRoot: PROJ })) } catch (e) { threw = e?.code === 'SANDBOX_UNAVAILABLE' }
  check('unavailable runner fails closed with SANDBOX_UNAVAILABLE', threw)
  const good = new p.SandboxPolicyService(new Context(), { defaultMode: 'workspace-write', workspaceRoot: PROJ, sandbox: { enabled: true, backend: 'auto', failClosed: true } })
  const c = p.resolveConfinement(good.resolve({ workspaceRoot: PROJ }))
  check('current platform runner available (seatbelt macOS / bwrap Linux)', ['seatbelt', 'bwrap'].includes(c.backend) && c.enforcement === 'full', c)
}

console.log('5) Gateway session / /sandbox / 持久化 / 迁移')
{
  const home2 = join(T, 'home2'); const proj2 = join(T, 'proj2'); mkdirSync(home2, { recursive: true }); mkdirSync(proj2, { recursive: true })
  writeFileSync(join(home2, 'config.yaml'), `_config_version: 1\nmodel:\n  provider: x\n  model: y\napprovals:\n  mode: "off"\nworkspace:\n  launch_dir: true\nsandbox:\n  enabled: true\n  backend: auto\n  fail_closed: true\ncron:\n  tick_interval_seconds: 3600\n`)
  const start = () => {
    const child = spawn(process.execPath, [join(root, 'scripts', 'serve-gateway.mjs')], { env: { ...process.env, DEAPTH_HOME: home2 }, stdio: ['pipe', 'pipe', 'ignore'] })
    const rl = createInterface({ input: child.stdout }); const pending = new Map(); let id = 1
    rl.on('line', (l) => { try { const m = JSON.parse(l); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } } catch { /* ignore */ } })
    const rpc = (method, params = {}) => new Promise((res) => { const i = id++; pending.set(i, res); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n') })
    return { child, rpc }
  }
  let g = start()
  const created = await g.rpc('session.create', { projectDir: proj2 })
  const info = created.result?.info ?? {}
  check('session.create: cwd = default workspace projectDir (not shell cwd)', realpathSync(info.cwd) === realpathSync(join(home2, 'workspace', 'default')), info.cwd)
  check('session.create: artifactDir = workspace/default/artifacts (shared)', info.artifact_dir === join(home2, 'workspace', 'default', 'artifacts'), info.artifact_dir)
  check('session.create: header workspaceId/profileId set', info.workspace_id === 'default' && info.profile_id === 'default', info)
  check('session.create: default mode workspace-write', info.sandbox_mode === 'workspace-write', info.sandbox_mode)
  const sid = created.result.session_id
  await g.rpc('slash.exec', { command: 'sandbox read-only', session_id: sid })
  await new Promise((r) => setTimeout(r, 250))
  const st = await g.rpc('slash.exec', { command: 'sandbox', session_id: sid })
  check('/sandbox read-only + status reflects mode', (st.result?.output ?? '').includes('Sandbox mode: read-only'), st.result?.output)
  g.child.kill(); await new Promise((r) => setTimeout(r, 250))
  g = start()
  const resumed = await g.rpc('session.resume', { session_id: sid })
  check('sandbox mode persists across gateway restart (session event replay)', resumed.result?.info?.sandbox_mode === 'read-only', resumed.result?.info?.sandbox_mode)
  g.child.kill(); await new Promise((r) => setTimeout(r, 200))

  // old session tolerance: no workspaceId/artifactDir, cwd is the old artifact dir → assign to default workspace, keep original cwd/projectDir
  const oldId = 'local-old-migration-test'
  const oldWs = join(home2, 'workspace', oldId)
  mkdirSync(join(home2, 'sessions', oldId), { recursive: true }); mkdirSync(oldWs, { recursive: true })
  writeFileSync(join(home2, 'sessions', oldId, 'header.json'), JSON.stringify({ version: 1, id: oldId, createdAt: Date.now(), isSeeded: false, cwd: oldWs, projectDir: proj2 }))
  writeFileSync(join(home2, 'sessions', oldId, 'session.jsonl'), '')
  g = start()
  const mig = await g.rpc('session.resume', { session_id: oldId })
  check('old session migration: attached default workspace, artifactDir = default artifacts, cwd preserved', mig.result?.info?.workspace_id === 'default' && mig.result?.info?.artifact_dir === join(home2, 'workspace', 'default', 'artifacts') && realpathSync(mig.result?.info?.cwd) === realpathSync(oldWs), mig.result?.info)
  g.child.kill(); await new Promise((r) => setTimeout(r, 200))
  g = start()
  const migInfo = await g.rpc('session.info', { session_id: oldId })
  const persistedOld = JSON.parse(readFileSync(join(home2, 'sessions', oldId, 'header.json'), 'utf8'))
  check('old session migration persists header.json', persistedOld.workspaceId === 'default' && persistedOld.artifactDir === join(home2, 'workspace', 'default', 'artifacts') && migInfo.result?.workspace_id === 'default', persistedOld)
  g.child.kill()
}

try { rmSync(OUT, { recursive: true, force: true }) } catch { /* ignore */ }
console.log(`\n${pass}/${pass + fail} passed`)
process.exit(fail ? 1 : 0)
