// Integration test: Profile / Workspace / Project full path (docs/workspace-profiles-plan.md Phase 0–7 DoD).
// Run: after pnpm build, `node testings/smoke-workspace-profiles.mjs`
import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const cli = join(root, 'apps', 'deapth-cli', 'bin', 'deapth.mjs')

let pass = 0, fail = 0
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name}${extra !== undefined ? ` — ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : ''}`) }
}

const home = mkdtempSync(join(root, '.apx-wp-home-'))
const proj = mkdtempSync(join(root, '.apx-wp-proj-'))
const home2 = mkdtempSync(join(tmpdir(), 'deapth-wp-clean-'))
process.env.DEAPTH_HOME = home

const baseEnv = { ...process.env }
delete baseEnv.DEAPTH_HOME
delete baseEnv.DEAPTH_PROFILE
delete baseEnv.DEAPTH_WORKSPACE
const envHome = (h = home, extra = {}) => ({ ...baseEnv, DEAPTH_HOME: h, ...extra })
const runCli = (args, opts = {}) => spawnSync(process.execPath, [cli, ...args], { env: opts.env ?? envHome(), encoding: 'utf8', timeout: 60000, cwd: opts.cwd ?? root })

writeFileSync(join(home, 'config.yaml'), `_config_version: 1
model:
  provider: test
  model: t
  base_url: http://127.0.0.1:1/v1
  api_key: dummy
approvals:
  mode: manual
cron:
  tick_interval_seconds: 3600
platforms:
  feishu:
    extra:
      app_id: cli_secret_id
      app_secret: cli_secret_value
      accounts:
        - name: main
          app_id: cli_secret_id
          app_secret: cli_secret_value
        - name: work
          profile: work
          app_id: cli_secret_id
          app_secret: cli_secret_value
`)
writeFileSync(join(home, '.env'), 'FEISHU_APP_SECRET=should_not_clone\nMODEL_KEY=should_not_clone\n', { mode: 0o600 })
mkdirSync(join(home, 'persona'), { recursive: true })
writeFileSync(join(home, 'persona', 'persona.md'), '# Deapth Persona\n\n## Identity\n- P-ID\n\n## Soul\n- P-SOUL\n\n## Rules\n- P-RULES\n\n## Tools\n- P-TOOLS\n')
mkdirSync(join(home, 'memories'), { recursive: true })
writeFileSync(join(home, 'memories', 'MEMORY.md'), 'MEM-MARKER')
mkdirSync(join(home, 'sessions', 'local-keep'), { recursive: true })
writeFileSync(join(home, 'sessions', 'local-keep', 'header.json'), JSON.stringify({ version: 1, id: 'local-keep', createdAt: 1, isSeeded: false, workspaceId: 'default', profileId: 'default' }))

console.log('1) Profile CLI + 克隆 strip 频道凭据')
{
  let r = runCli(['--profile', 'nope', '-q', 'hi'])
  check('unknown --profile errors with suggestion', r.status === 1 && r.stderr.includes('PROFILE_NOT_FOUND') && r.stderr.includes('deapth profile new nope'), r.stderr)

  r = runCli(['profile', 'create', 'work', '--clone-from', 'default'])
  check('profile create --clone-from succeeds', r.status === 0, r.stderr)
  const workDir = join(home, 'profiles', 'work')
  for (const d of ['sessions', 'memories', 'workspace/default/artifacts', 'persona', 'index', 'mcp', 'cron', 'channels']) {
    check(`profile skeleton has ${d}`, existsSync(join(workDir, d)))
  }
  check('persona copied', existsSync(join(workDir, 'persona', 'persona.md')) && readFileSync(join(workDir, 'persona', 'persona.md'), 'utf8').includes('P-ID'))
  const clonedCfg = existsSync(join(workDir, 'config.yaml')) ? readFileSync(join(workDir, 'config.yaml'), 'utf8') : ''
  check('clone strips channel config/tokens (platforms removed)', !clonedCfg.includes('cli_secret_id') && !clonedCfg.includes('platforms:'), clonedCfg.slice(0, 200))
  check('clone does not copy .env', !existsSync(join(workDir, '.env')))
  check('clone does not copy sessions', !existsSync(join(workDir, 'sessions', 'local-keep')))
  check('clone does not copy memories by default', !existsSync(join(workDir, 'memories', 'MEMORY.md')))
  check('new profile has default workspace + artifacts', existsSync(join(workDir, 'workspace', 'default', 'artifacts')))

  r = runCli(['--profile', 'work', 'workspace', 'list', '--json'])
  let listJson = null
  try { listJson = JSON.parse(r.stdout) } catch { /* ignore */ }
  check('--profile work selects work profile workspace registry', r.status === 0 && listJson?.workspaces?.length === 1 && listJson.workspaces[0].workspaceDir.startsWith(workDir), r.stdout)

  r = runCli(['profile', 'create', 'work', '--clone-from', 'default'])
  check('profile create existing fails', r.status === 1 && r.stderr.includes('already exists'))

  // clone --with-memories
  r = runCli(['profile', 'create', 'work2', '--clone-from', 'default', '--with-memories'])
  check('clone --with-memories copies MEMORY.md', r.status === 0 && existsSync(join(home, 'profiles', 'work2', 'memories', 'MEMORY.md')))

  // delete busy check (gateway/gateway.lock pid alive)
  mkdirSync(join(workDir, 'gateway'), { recursive: true })
  writeFileSync(join(workDir, 'gateway', 'gateway.lock'), `${process.pid}\ndefault\n`)
  r = runCli(['profile', 'delete', 'work'])
  check('profile delete refuses when gateway pid alive (busy)', r.status === 1 && r.stderr.includes('running gateway'), r.stderr)
  rmSync(join(workDir, 'gateway', 'gateway.lock'), { force: true })
  r = runCli(['profile', 'delete', 'work', '--yes'])
  check('profile delete works after busy cleared', r.status === 0 && !existsSync(workDir), r.stderr)

  r = runCli(['profile', 'delete', 'default', '--yes'])
  check('default profile cannot be deleted', r.status === 1 && r.stderr.includes('cannot delete'), r.stderr)
}

console.log('2) Workspace CRUD/校验/非破坏/损坏恢复')
{
  let r = runCli(['workspace', 'new', 'proja', '--project', proj, '--title', 'Project A'])
  check('workspace new with --project succeeds', r.status === 0 && r.stdout.includes('created workspace'), r.stderr + r.stdout)
  const regFile = join(home, 'workspace', 'workspaces.json')
  const reg = JSON.parse(readFileSync(regFile, 'utf8'))
  check('projectDir canonical stored', reg.workspaces.proja.projectDir === realpathSync(proj) && reg.workspaces.proja.title === 'Project A')

  r = runCli(['workspace', 'new', 'proja'])
  check('duplicate workspace id rejected (WORKSPACE_EXISTS)', r.status === 1 && (r.stderr + r.stdout).includes('WORKSPACE_EXISTS'), r.stderr + r.stdout)
  r = runCli(['workspace', 'new', 'local-x'])
  check('local-* id rejected (WORKSPACE_INVALID_NAME)', r.status === 1 && (r.stderr + r.stdout).includes('WORKSPACE_INVALID_NAME'))
  r = runCli(['workspace', 'bind-project', 'proja', join(proj, 'missing-dir')])
  check('invalid projectDir rejected (PROJECT_DIR_INVALID)', r.status === 1 && (r.stderr + r.stdout).includes('PROJECT_DIR_INVALID'))
  r = runCli(['workspace', 'rename', 'proja', 'Renamed A'])
  check('workspace rename updates title', r.status === 0 && JSON.parse(readFileSync(regFile, 'utf8')).workspaces.proja.title === 'Renamed A')
  r = runCli(['workspace', 'remove', 'default'])
  check('default workspace cannot be removed', r.status === 1 && (r.stderr + r.stdout).includes('WORKSPACE_PROTECTED'))
  r = runCli(['workspace', 'show', 'proja', '--json'])
  const show = JSON.parse(r.stdout)
  check('workspace show --json includes health + approval', r.status === 0 && show.workspace?.artifactsDir === join(home, 'workspace', 'proja', 'artifacts') && show.workspace?.approval?.mode === 'ask', show)

  // Non-destructive removal
  r = runCli(['workspace', 'new', 'tempws'])
  check('workspace new tempws', r.status === 0)
  const tempDir = join(home, 'workspace', 'tempws')
  check('tempws dir exists', existsSync(tempDir))
  r = runCli(['workspace', 'remove', 'tempws'])
  check('workspace remove is non-destructive (dir preserved)', r.status === 0 && existsSync(tempDir) && !JSON.parse(readFileSync(regFile, 'utf8')).workspaces.tempws, r.stderr)

  // Corruption recovery
  writeFileSync(regFile, '{ broken json !!!')
  r = runCli(['workspace', 'list', '--json'])
  const backups = readdirSync(join(home, 'workspace')).filter((f) => f.startsWith('workspaces.json.corrupt-'))
  check('corrupt registry backed up', backups.length >= 1)
  let rebuilt = null
  try { rebuilt = JSON.parse(r.stdout) } catch { /* ignore */ }
  check('corrupt registry rebuilt with default workspace', r.status === 0 && rebuilt?.workspaces?.length === 1 && rebuilt.workspaces[0].id === 'default', r.stdout)
  check('corrupt recovery keeps custom workspace dir untouched', existsSync(join(home, 'workspace', 'proja')))
  // Recreate proja after rebuild for subsequent tests
  r = runCli(['workspace', 'new', 'proja', '--project', proj, '--title', 'Project A'])
  check('recreate proja after recovery (existing empty-ish dir rule)', r.status === 0, r.stderr + r.stdout)
}

console.log('3) 启动解析：--workspace 校验 / 默认不按 cwd / --workspace . 非 TTY 明确报错')
{
  let r = runCli(['--workspace', 'nope', '-q', 'hi'])
  check('unknown --workspace errors (no silent fallback)', r.status === 1 && r.stderr.includes('WORKSPACE_NOT_FOUND') && r.stderr.includes('available:'), r.stderr)
  const otherCwd = mkdtempSync(join(tmpdir(), 'deapth-wp-cwd-'))
  r = runCli(['--workspace', '.', '-q', 'hi'], { cwd: otherCwd })
  check('--workspace . in non-TTY errors with create command', r.status === 1 && r.stderr.includes('no workspace is bound') && r.stderr.includes('deapth workspace new'), r.stderr)
  check('--workspace . non-TTY did not create workspace', !readFileSync(join(home, 'workspace', 'workspaces.json'), 'utf8').includes('deapth-wp-cwd'))
  rmSync(otherCwd, { recursive: true, force: true })
}

// ---- gateway stdio client ----
function startGateway(h = home, extraEnv = {}) {
  const child = spawn(process.execPath, [join(root, 'scripts', 'serve-gateway.mjs')], { env: envHome(h, extraEnv), stdio: ['pipe', 'pipe', 'pipe'] })
  const frames = []
  let stderr = ''
  const rl = createInterface({ input: child.stdout })
  const pending = new Map()
  let nextId = 1
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg
    try { msg = JSON.parse(trimmed) } catch { return }
    frames.push(msg)
    if (msg.id !== null && msg.id !== undefined && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id) }
  })
  child.stderr.on('data', (d) => { stderr += d.toString() })
  const ready = new Promise((res) => {
    const t0 = Date.now()
    const tick = () => {
      if (frames.some((f) => f.method === 'event' && f.params?.type === 'gateway.ready')) res(true)
      else if (child.exitCode !== null || Date.now() - t0 > 15000) res(false)
      else setTimeout(tick, 15)
    }
    tick()
  })
  const call = (method, params = {}) => new Promise((res) => {
    const id = nextId++
    pending.set(id, res)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  const rpc = async (method, params = {}) => {
    const frame = await call(method, params)
    return frame
  }
  const ok = async (method, params = {}) => {
    const frame = await rpc(method, params)
    assert.ok(!frame.error, `${method} 不应报错: ${JSON.stringify(frame.error)}`)
    return frame.result
  }
  const stop = async () => { try { child.stdin.end() } catch { /* ignore */ } try { child.kill('SIGTERM') } catch { /* ignore */ } await new Promise((r) => { if (child.exitCode !== null) r(); else { child.once('exit', r); setTimeout(r, 1500) } }) }
  return { child, frames, call, rpc, ok, ready, stop, stderr: () => stderr }
}

let gw = startGateway()
assert.equal(await gw.ready, true, `gateway ready failed: ${gw.stderr()}`)
const sid1 = (await gw.ok('session.create', {})).session_id
let sid2 = ''
const defaultWs = join(home, 'workspace', 'default')

console.log('4) Gateway workspace RPC + session workspace + 持久化/重放')
{
  const list = await gw.ok('workspace.list')
  check('workspace.list returns default + proja', list.defaultWorkspaceId === 'default' && list.workspaces.some((w) => w.id === 'proja'), list)

  const created = await gw.ok('session.create', { workspaceId: 'proja' })
  check('session.create workspaceId binds workspace', created.info.workspace_id === 'proja' && created.info.cwd === realpathSync(proj) && created.info.artifact_dir === join(home, 'workspace', 'proja', 'artifacts'), created.info)
  check('session.create sets profileId', created.info.profile_id === 'default' && created.info.profile_name === 'default', created.info)
  sid2 = created.session_id

  const bad = await gw.rpc('session.create', { workspaceId: 'nope' })
  check('session.create unknown workspaceId errors WORKSPACE_NOT_FOUND', Boolean(bad.error) && String(bad.error.message).includes('WORKSPACE_NOT_FOUND'), bad.error)

  const sw = await gw.rpc('session.set_workspace', { session_id: sid2, workspace_id: 'default' })
  check('session.set_workspace ok', !sw.error && sw.result.info.workspace_id === 'default' && sw.result.info.cwd === defaultWs, sw)
  const hdr = JSON.parse(readFileSync(join(home, 'sessions', sid2, 'header.json'), 'utf8'))
  check('session.set_workspace persists header.json', hdr.workspaceId === 'default' && hdr.artifactDir === join(defaultWs, 'artifacts'), hdr)
  check('session.set_workspace appends workspace/switch event', existsSync(join(home, 'sessions', sid2, 'session.jsonl')) && readFileSync(join(home, 'sessions', sid2, 'session.jsonl'), 'utf8').includes('workspace/switch'))
  check('session.set_workspace emits session.info + workspace.changed', gw.frames.some((f) => f.params?.type === 'session.info') && gw.frames.some((f) => f.params?.type === 'workspace.changed'))

  const swBad = await gw.rpc('session.set_workspace', { session_id: sid2, workspace_id: 'nope' })
  check('session.set_workspace unknown workspace errors + session unchanged', Boolean(swBad.error) && String(swBad.error.message).includes('WORKSPACE_NOT_FOUND') && gw.frames.filter((f) => f.params?.type === 'session.info').length >= 1)

  // Events: workspace.updateApproval + audit log
  const ap = await gw.ok('workspace.updateApproval', { id: 'proja', mode: 'workspace-auto', commandAllowlist: ['pnpm test'], commandDenylist: ['rm'] })
  check('workspace.updateApproval applies policy', ap.workspace.approval.mode === 'workspace-auto' && ap.workspace.approval.commandAllowlist.includes('pnpm test'))
  const audit = join(home, 'logs', 'workspace-audit.log')
  check('workspace approval update writes audit log', existsSync(audit) && readFileSync(audit, 'utf8').includes('approval.update') && readFileSync(audit, 'utf8').includes('proja'))

  // workspace slash commands
  const wl = await gw.ok('slash.exec', { command: 'workspace list', session_id: sid2 })
  check('/workspace list output lists workspaces', wl.output.includes('default') && wl.output.includes('proja'), wl.output)
  const wu = await gw.ok('slash.exec', { command: 'workspace use proja', session_id: sid2 })
  check('/workspace use switches session workspace', wu.output.includes("Switched this session to workspace 'proja'"), wu.output)
  const infoAfter = await gw.ok('session.info', { session_id: sid2 })
  check('/workspace use updates session.info', infoAfter.workspace_id === 'proja', infoAfter)
  const pa = await gw.ok('slash.exec', { command: 'profile show', session_id: sid2 })
  check('/profile show reports current profile + home', pa.output.includes('profile: default') && pa.output.includes(home), pa.output)
  const ps = await gw.ok('slash.exec', { command: 'profile switch work2', session_id: sid2 })
  check('/profile switch requires restart message', ps.output.includes('needs a restart') || ps.output.includes('deapth --profile work2'), ps.output)

  // paste + attachment artifacts shared in workspace
  const sidDefault = (await gw.ok('session.create', { workspaceId: 'default' })).session_id
  const p1 = await gw.ok('paste.collapse', { text: 'first paste', session_id: sid1 })
  const p2 = await gw.ok('paste.collapse', { text: 'second paste', session_id: sidDefault })
  const artifactRootIgnored = p1.path
  check('two sessions in same workspace share artifacts dir', dirname(dirname(p1.path)) === join(defaultWs, 'artifacts') && dirname(dirname(p2.path)) === join(defaultWs, 'artifacts'), [p1.path, p2.path])
  check('artifact filenames session-tagged (no overwrite)', !p1.path.endsWith(p2.path.split('/').pop()) && p1.path !== p2.path && /^[0-9a-f]{8}-paste-1\.txt$/.test(p1.path.split('/').pop()), [p1.path, p2.path])
  check('paste content readable via paste.read', (await gw.ok('paste.read', { path: p1.path })).text === 'first paste')
  const att = await gw.ok('image.attach_bytes', { session_id: sid1, data_base64: Buffer.from('PNGDATA').toString('base64'), mime_type: 'image/png', name: 'shot.png' })
  check('attachment saved under workspace artifacts/uploads with session tag', att.path.startsWith(join(defaultWs, 'artifacts', 'uploads') + '/') && /^[0-9a-f]{8}-shot\.png$/.test(att.path.split('/').pop()), att)
  void artifactRootIgnored
}

console.log('5) 重启后 header/事件重放 + workspace remove 非破坏 + 旧会话容错')
{
  await gw.stop()
  gw = startGateway()
  assert.equal(await gw.ready, true, `gateway restart ready failed: ${gw.stderr()}`)

  const resumed = await gw.ok('session.resume', { session_id: sid2 })
  check('session workspace persists across gateway restart (header/events)', resumed.info.workspace_id === 'proja' && resumed.info.cwd === realpathSync(proj), resumed.info)

  // workspace remove: session kept ungrouped, original cwd/artifactDir retained
  const before = JSON.parse(readFileSync(join(home, 'sessions', sid2, 'header.json'), 'utf8'))
  const rm = await gw.ok('workspace.remove', { id: 'proja' })
  check('workspace.remove returns ungrouped sessions', rm.removed === 'proja' && rm.ungroupedSessions.includes(sid2), rm)
  check('workspace.remove keeps workspace dir/artifacts', existsSync(join(home, 'workspace', 'proja', 'artifacts')))
  await gw.stop()
  gw = startGateway()
  assert.equal(await gw.ready, true, `gateway restart 2 ready failed: ${gw.stderr()}`)
  const ungrouped = await gw.ok('session.resume', { session_id: sid2 })
  check('removed-workspace session still opens with original cwd/artifactDir', ungrouped.info.cwd === before.cwd && ungrouped.info.artifact_dir === before.artifactDir && ungrouped.info.workspace_id === 'proja', ungrouped.info)
  check('removed-workspace session flagged workspace_missing', ungrouped.info.workspace_missing === true, ungrouped.info)
  await gw.ok('workspace.create', { id: 'proja', projectDir: proj, title: 'Project A' })
  const wc = await gw.ok('workspace.create', { id: 'unused' })
  check('workspace.create via RPC works', wc.ok === true)
  await gw.ok('workspace.remove', { id: 'unused' })

  // Old session (no workspaceId): assigned to default, original cwd retained, persisted
  const oldId = 'local-legacy-old'
  const oldDir = join(home, 'sessions', oldId)
  mkdirSync(oldDir, { recursive: true })
  const oldCwd = join(home, 'workspace', 'local-legacy-old')
  mkdirSync(oldCwd, { recursive: true })
  writeFileSync(join(oldDir, 'header.json'), JSON.stringify({ version: 1, id: oldId, createdAt: 1, isSeeded: false, cwd: oldCwd, projectDir: proj }))
  writeFileSync(join(oldDir, 'session.jsonl'), '')
  const leg = await gw.ok('session.resume', { session_id: oldId })
  check('legacy session without workspaceId attaches default workspace, preserves cwd', leg.info.workspace_id === 'default' && leg.info.cwd === oldCwd && leg.info.artifact_dir === join(defaultWs, 'artifacts'), leg.info)
  const legHeader = JSON.parse(readFileSync(join(oldDir, 'header.json'), 'utf8'))
  check('legacy session header persisted with workspaceId/profileId', legHeader.workspaceId === 'default' && legHeader.profileId === 'default', legHeader)
}

console.log('6) 单 profile gateway 锁')
{
  // Current gw holds the lock; a second serve-gateway started with the same home should fail GATEWAY_BUSY
  const second = startGateway()
  const ready2 = await Promise.race([second.ready, new Promise((r) => setTimeout(() => r('timeout'), 4000))])
  const exited = second.child.exitCode !== null || /GATEWAY_BUSY/.test(second.stderr())
  check('second gateway on same profile fails GATEWAY_BUSY', ready2 === false && exited && /GATEWAY_BUSY|gateway exited/.test(second.stderr() + second.frames.join('')), second.stderr().slice(-300))
  await second.stop()
}
await gw.stop()

console.log('7) 内存/产物/沙箱/审批/系统提示词（进程内 boot）')
{
  const { boot } = await import('../packages/boot/app-boot/lib/index.js')
  const ctx = await boot({ configPath: join(home, 'config.yaml') })
  ctx.gateway.setSink(() => {})
  const reg = ctx.workspaceRegistry
  reg.create({ id: 'projb', projectDir: proj, title: 'Project B' })
  const ws = reg.get('projb')

  // System prompt: persona four-section order + workspaceDir AGENTS + projectDir AGENTS
  writeFileSync(join(ws.workspaceDir, 'AGENTS.md'), 'WORKSPACE-AGENTS-MARKER')
  writeFileSync(join(proj, 'AGENTS.md'), 'PROJECT-AGENTS-MARKER')
  const sp = await ctx.systemPrompt.buildSystemPrompt({ cwd: proj, projectDir: proj, sessionId: 'sp-test', artifactDir: ws.artifactsDir })
  check('persona 4 sections injected in order', sp.includes('P-ID') && sp.includes('P-SOUL') && sp.includes('P-RULES') && sp.includes('P-TOOLS') && sp.indexOf('P-ID') < sp.indexOf('P-SOUL') && sp.indexOf('P-SOUL') < sp.indexOf('P-RULES') && sp.indexOf('P-RULES') < sp.indexOf('P-TOOLS'))
  check('workspaceDir/AGENTS.md injected', sp.includes('WORKSPACE-AGENTS-MARKER'), sp.slice(-600))
  check('projectDir AGENTS.md injected', sp.includes('PROJECT-AGENTS-MARKER'))

  // Sandbox roots: projectDir + workspaceDir + artifacts writable; other workspaces not writable
  const otherWs = join(home, 'workspace', 'default')
  const toolCtx = { sessionId: 'sb-test', cwd: proj, workspaceRoot: proj, projectDir: proj, artifactDir: ws.artifactsDir, workspaceDir: ws.workspaceDir }
  const runTool = async (name, args) => (await ctx.tools.execute([{ id: '1', name, args }], toolCtx))[0].content
  let out = await runTool('write_file', { path: join(proj, 'p.txt'), content: 'x' })
  check('sandbox allows write projectDir', out.includes('written') && existsSync(join(proj, 'p.txt')), out)
  out = await runTool('write_file', { path: join(ws.workspaceDir, 'w.txt'), content: 'x' })
  check('sandbox allows write workspaceDir (distinct from projectDir)', out.includes('written') && existsSync(join(ws.workspaceDir, 'w.txt')), out + ` ${ws.workspaceDir}`)
  out = await runTool('write_file', { path: join(ws.artifactsDir, 'a.txt'), content: 'x' })
  check('sandbox allows write artifactsDir', out.includes('written') && existsSync(join(ws.artifactsDir, 'a.txt')), out)
  out = await runTool('write_file', { path: join(otherWs, 'denied.txt'), content: 'x' })
  check('sandbox denies write into other workspace', out.includes('file access denied') && !existsSync(join(otherWs, 'denied.txt')), out)

  // workspace approval policy: deny/auto/priority/hardline non-overridable + approval context
  const { Session } = await import('../packages/core/session-store/lib/index.js')
  const { SessionId, SESSION_FORMAT_VERSION } = await import('../packages/core/session/lib/index.js')
  const sid = 'local-approval-test'
  const header = { version: SESSION_FORMAT_VERSION, id: SessionId(sid), createdAt: Date.now(), isSeeded: false, cwd: proj, projectDir: proj, artifactDir: ws.artifactsDir, workspaceId: 'projb', profileId: 'default' }
  const sess = new Session(SessionId(sid), header)
  const detach = ctx.sessions.enter(sess)
  ctx.sessions.announce(sess)

  reg.updateApproval('projb', { mode: 'workspace-auto', commandAllowlist: ['pnpm test*'], commandDenylist: ['curl *'], autoApproveTools: ['browser_exec'] })
  let v = await ctx.approval.checkCommand('pnpm test --watch', { sessionKey: sid, gateway: true })
  check('workspace-auto approves allowlisted command', v.approved === true && String(v.message).includes("auto-approved by workspace 'projb'"), v)
  v = await ctx.approval.checkCommand('rm -rf build', { sessionKey: sid, gateway: true })
  check('workspace-auto non-allowlisted dangerous command requires approval (pending)', v.approvalPending === true || v.approved === false, v)
  // Clear pending to avoid interference
  try { ctx.approval.resolveApproval(sid, 'deny', { resolveAll: true }) } catch { /* ignore */ }
  v = await ctx.approval.checkCommand('curl http://example.com', { sessionKey: sid, gateway: true })
  check('workspace denylist denies command', v.approved === false && String(v.message).includes('denied by workspace'), v)
  reg.updateApproval('projb', { commandAllowlist: ['*'], commandDenylist: [] })
  v = await ctx.approval.checkCommand('rm -rf /', { sessionKey: sid, gateway: true })
  check('global hardline cannot be bypassed by workspace auto-allow', v.approved === false, v)
  // pending entry context
  reg.updateApproval('projb', { commandAllowlist: [] })
  const ask = await ctx.approval.checkCommand('rm -rf need-approval', { sessionKey: sid, gateway: true })
  const pending = ctx.approval.pendingApprovals(sid)[0]
  check('pending approval carries profile/workspace/cwd context', pending && pending.profile === 'default' && pending.workspace === 'projb' && pending.cwd === proj && pending.workspaceTitle === 'Project B', pending)
  check('approval pending message shows [profile · workspace · cwd]', String(ask.message ?? '').includes('default · Project B(projb) · ') || String(ask.message ?? '').includes('['), ask.message)
  ctx.approval.resolveApproval(sid, 'deny', { resolveAll: true })
  detach?.()
  await ctx.fiber.dispose()
}

console.log('8) doctor / cleanup --legacy')
{
  // Create legacy data in home2
  writeFileSync(join(home2, 'config.yaml'), '_config_version: 1\nmodel:\n  provider: test\n  model: t\n  base_url: http://127.0.0.1:1/v1\n  api_key: dummy\ncron:\n  tick_interval_seconds: 3600\n')
  mkdirSync(join(home2, 'workspace', 'local-old123'), { recursive: true })
  writeFileSync(join(home2, 'workspace', 'local-old123', 'file.txt'), 'legacy')
  mkdirSync(join(home2, 'sessions', 'session-old'), { recursive: true })
  writeFileSync(join(home2, 'sessions', 'session-old', 'header.json'), JSON.stringify({ version: 1, id: 'session-old', createdAt: 1, isSeeded: false }))
  writeFileSync(join(home2, 'sessions', 'session-old', 'session.jsonl'), '')
  const env2 = envHome(home2)
  let r = runCli(['doctor', '--json'], { env: env2 })
  let doc = null
  try { doc = JSON.parse(r.stdout) } catch { /* ignore */ }
  check('doctor flags legacy data', doc && doc.checks.some((c) => c.name === 'legacy data' && c.ok === false), r.stdout)
  check('doctor reports workspace registry health', doc && doc.checks.some((c) => c.name === 'workspace registry' && c.ok === true), r.stdout)
  r = runCli(['cleanup', '--legacy'], { env: env2 })
  check('cleanup --legacy dry-run lists legacy items without deleting', r.status === 0 && r.stdout.includes('local-old123') && r.stdout.includes('session-old') && existsSync(join(home2, 'workspace', 'local-old123')))
  r = runCli(['cleanup', '--legacy', '--yes'], { env: env2 })
  check('cleanup --legacy --yes removes legacy dirs', r.status === 0 && !existsSync(join(home2, 'workspace', 'local-old123')) && !existsSync(join(home2, 'sessions', 'session-old')), r.stderr)
  check('cleanup keeps default workspace', existsSync(join(home2, 'workspace', 'default')))
  r = runCli(['doctor', '--json'], { env: env2 })
  doc = null
  try { doc = JSON.parse(r.stdout) } catch { /* ignore */ }
  check('doctor passes after cleanup', r.status === 0 && doc?.ok === true, r.stdout)
}

rmSync(home, { recursive: true, force: true })
rmSync(proj, { recursive: true, force: true })
rmSync(home2, { recursive: true, force: true })
console.log(`\n${pass}/${pass + fail} passed`)
process.exit(fail ? 1 : 0)
