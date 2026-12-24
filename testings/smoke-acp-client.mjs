// Smoke: D2 ACP client subagent provider (@deapth/acp + @deapth/acp-client)
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boot } from '../packages/boot/app-boot/lib/index.js'

let pass = 0, fail = 0
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name}${extra !== undefined ? ` — ${typeof extra === 'string' ? extra.slice(0, 500) : JSON.stringify(extra).slice(0, 500)}` : ''}`) }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
async function waitFor(fn, timeout = 5000) { const end = Date.now() + timeout; while (Date.now() < end) { if (await fn()) return true; await sleep(30) } return false }
const FAKE = fileURLToPath(new URL('./helpers/fake-acp-agent.mjs', import.meta.url))
const HOME = mkdtempSync(join(tmpdir(), 'deapth-acp-client-'))
const WORK = mkdtempSync(join(tmpdir(), 'deapth-acp-work-'))
const STATE = join(HOME, 'fake-state.json')
const STATE_HANG = join(HOME, 'fake-hang.json')
writeFileSync(join(WORK, 'hello.txt'), 'hello-acp-file')
process.env.TEST_SECRET_TOKEN = 'TOP-SECRET-VALUE'

const providers = [
  { id: 'fake-acp', command: process.execPath, args: [FAKE, '--acp', '--stdio'], cwd: WORK, permission: 'reject', env: { EXPLICIT_VAR: 'ok', FAKE_ACP_STATE: STATE }, eof_grace_ms: 150, dispose_grace_ms: 150, startup_timeout_ms: 2000 },
  { id: 'fake-acp-allow', command: process.execPath, args: [FAKE, '--acp', '--stdio'], cwd: WORK, permission: 'allow', fs_read: true, fs_write: true, probe_acp: false, eof_grace_ms: 150, dispose_grace_ms: 150, startup_timeout_ms: 2000 },
  { id: 'fake-acp-img', command: process.execPath, args: [FAKE, '--acp', '--images', '--stdio'], cwd: WORK, probe_acp: false, eof_grace_ms: 150, dispose_grace_ms: 150, startup_timeout_ms: 2000 },
  { id: 'fake-acp-hang', command: process.execPath, args: [FAKE, '--hang', '--acp', '--stdio'], cwd: WORK, env: { FAKE_ACP_STATE: STATE_HANG }, probe_acp: false, eof_grace_ms: 150, dispose_grace_ms: 150, startup_timeout_ms: 2000 },
  { id: 'acp-parent', command: process.execPath, args: [FAKE, '--acp', '--stdio'], probe_acp: false, eof_grace_ms: 150, dispose_grace_ms: 150, startup_timeout_ms: 2000 },
  { id: 'acp-bad-cwd', command: process.execPath, args: [FAKE, '--acp', '--stdio'], cwd: 'relative/dir', probe_acp: false, eof_grace_ms: 100, dispose_grace_ms: 100 },
  { id: 'acp-crash', command: process.execPath, args: [FAKE, '--crash-init'], cwd: WORK, probe_acp: false, eof_grace_ms: 150, dispose_grace_ms: 150, startup_timeout_ms: 2000 },
  { id: 'acp-missing', command: '/nonexistent/deapth-acp-bin', cwd: WORK, probe_acp: false, eof_grace_ms: 100, dispose_grace_ms: 100 },
]
const yamlStr = (s) => JSON.stringify(String(s))
writeFileSync(join(HOME, 'config.yaml'), `_config_version: 1
model:
  provider: deepseek
  model: deepseek-chat
cron:
  tick_interval_seconds: 3600
delegation:
  oneshot_max_children: 0
acp:
  providers:
${providers.map(p => `    - id: ${p.id}
      command: ${yamlStr(p.command)}
      args: [${(p.args ?? []).map(yamlStr).join(', ')}]${p.cwd ? `\n      cwd: ${yamlStr(p.cwd)}` : ''}
      permission: ${p.permission ?? 'reject'}${p.env ? `\n      env:\n${Object.entries(p.env).map(([k, v]) => `        ${k}: ${yamlStr(v)}`).join('\n')}` : ''}${p.fs_read !== undefined ? `\n      fs_read: ${p.fs_read}` : ''}${p.fs_write !== undefined ? `\n      fs_write: ${p.fs_write}` : ''}${p.probe_acp !== undefined ? `\n      probe_acp: ${p.probe_acp}` : ''}${p.eof_grace_ms ? `\n      eof_grace_ms: ${p.eof_grace_ms}` : ''}${p.dispose_grace_ms ? `\n      dispose_grace_ms: ${p.dispose_grace_ms}` : ''}${p.startup_timeout_ms ? `\n      startup_timeout_ms: ${p.startup_timeout_ms}` : ''}`).join('\n')}
`)

process.env.DEAPTH_HOME = HOME
let ctx
try {
  ctx = await boot({ configPath: join(HOME, 'config.yaml') })
  const gw = ctx.gateway
  const frames = []
  gw.setSink((l) => { try { frames.push(JSON.parse(l)) } catch { /* ignore */ } })
  const rpc = async (method, params = {}) => {
    const id = `r_${Math.random().toString(36).slice(2)}`
    await gw.dispatch({ jsonrpc: '2.0', id, method, params })
    return frames.find(f => f.id === id)
  }
  const sresp = await rpc('session.create', { workspaceId: 'default' })
  const sid = sresp?.result?.session_id
  check('parent session created', !!sid)
  const provider = (id) => ctx.subagents.provider(id)
  const call = (id, opts = {}) => provider(id).start({ parentSessionId: sid, goal: opts.goal ?? 'goal', prompt: opts.prompt ?? 'hello', ...opts.req })

  console.log('1) provider 注册 / 能力 / cwd 校验 / --acp 探测')
  {
    const list = ctx.subagents.listProviders().map(p => p.id)
    check('acp.providers registered on ctx.subagents', ['fake-acp', 'fake-acp-allow', 'fake-acp-hang', 'acp-parent', 'acp-crash'].every(id => list.includes(id)), list)
    const caps = ctx.subagents.capabilities('fake-acp')
    check('ACP provider capabilities: all supported (outputSchema/toolFilter/depthLimit/persona/background/continue/steer) + fresh context', caps.outputSchema === true && caps.background === true && caps.toolFilter === true && caps.depthLimit === true && caps.persona === true && caps.continue === true && caps.steer === true && caps.inheritsParentContext === false, caps)
    let err = null
    try { await call('acp-bad-cwd') } catch (e) { err = e }
    check('relative configured cwd fails before spawn', String(err?.message ?? '').includes('must be an absolute path'), err?.message)
    err = null
    try { await call('acp-parent', { req: { parentSessionId: undefined } }) } catch (e) { err = e }
    check('no cwd + no parent session → clear error before spawn', /no working directory/.test(String(err?.message ?? '')), err?.message)
    const parentRes = await call('acp-parent')
    check('cwd inherited from parent session when config cwd absent', parentRes.status === 'completed' && parentRes.text.includes('Hello ACP'), parentRes)
    const normal = await call('fake-acp')
    check('probe --help --acp passes and normal prompt returns completed text', normal.status === 'completed' && normal.text === 'Hello ACP', normal)
  }

  console.log('2) 流式 chunk 折叠 / thought / tool_call 进度回调')
  {
    const events = []
    const res = await provider('fake-acp').start({
      parentSessionId: sid, goal: 'tools', prompt: 'TOOLS',
      callbacks: {
        onThinking: (t) => events.push(['thinking', t]),
        onToolStart: (c) => events.push(['toolStart', c.name, c.args?.cmd]),
        onToolEnd: (r) => events.push(['toolEnd', r.name, r.isError, r.content]),
      },
    })
    check('tool prompt completes with text', res.status === 'completed' && res.text === 'Hello ACP', res)
    check('thought/tool_call/tool_call_update mapped to callbacks', events.some(e => e[0] === 'thinking' && e[1] === 'thinking') && events.some(e => e[0] === 'toolStart' && e[1] === 'run tool' && e[2] === 'ls') && events.some(e => e[0] === 'toolEnd' && e[3] === 'tool-ok'), events)
  }

  console.log('3) stopReason 全映射（不把异常当 completed）')
  {
    const cases = [
      ['STOP_MAX_TOKENS', 'failed', 'MAX_TOKENS', 'PARTIAL'],
      ['STOP_REFUSAL', 'failed', 'REFUSAL', 'NO'],
      ['STOP_CANCELLED', 'stopped', undefined, 'C'],
      ['STOP_MAX_TURNS', 'failed', 'MAX_TURN_REQUESTS', undefined],
      ['STOP_WEIRD', 'failed', 'UNKNOWN_STOP_REASON', undefined],
    ]
    for (const [prompt, status, errCode, partial] of cases) {
      const res = await call('fake-acp', { prompt })
      check(`stopReason ${prompt} → ${status}`, res.status === status && (!errCode || String(res.error ?? '').includes(errCode)) && (!partial || res.text.includes(partial)), res)
    }
  }

  console.log('4) permission 自动应答 / fs 回调（cwd 限制）')
  {
    const rej = await call('fake-acp', { prompt: 'ASK_PERMISSION' })
    check('permission reject → cancelled/no', rej.status === 'completed' && rej.text === 'PERM:no', rej)
    const allow = await call('fake-acp-allow', { prompt: 'ASK_PERMISSION' })
    check('permission allow → first allow_once selected', allow.status === 'completed' && allow.text === 'PERM:yes', allow)
    const noFs = await call('fake-acp', { prompt: 'FS_READ' })
    check('fs read not advertised → JSON-RPC method not found (-32601)', noFs.status === 'completed' && noFs.text === 'READ_ERR:-32601', noFs)
    const fsRead = await call('fake-acp-allow', { prompt: 'FS_READ' })
    check('fs_read_text_file confined to cwd returns content', fsRead.status === 'completed' && fsRead.text === 'READ:hello-acp-file', fsRead)
    const fsWrite = await call('fake-acp-allow', { prompt: 'FS_WRITE' })
    check('fs_write_text_file writes inside cwd', fsWrite.status === 'completed' && fsWrite.text === 'WRITE_OK' && readFileSync(join(WORK, 'written.txt'), 'utf8') === 'from-acp', fsWrite)
    const escape = await call('fake-acp-allow', { prompt: 'FS_ESCAPE' })
    check('fs path escape rejected with invalid params', escape.status === 'completed' && escape.text.startsWith('ESCAPE_ERR:-32602'), escape)
  }

  console.log('5) 模型覆盖（set_config_option → legacy set_model 回退）')
  {
    const m1 = await call('fake-acp', { prompt: 'MODEL', req: { model: 'm1' } })
    check('model override via session/set_config_option', m1.status === 'completed' && m1.text === 'MODEL:m1', m1)
    const m2 = await call('fake-acp', { prompt: 'MODEL', req: { model: 'm-fallback' } })
    check('model override falls back to legacy session/set_model', m2.status === 'completed' && m2.text === 'MODEL:m-fallback', m2)
  }

  console.log('6) env scrub / 显式 env / 坏帧 / 未知 server request')
  {
    const envRes = await call('fake-acp', { prompt: 'ENV' })
    check('ambient secret scrubbed + explicit env forwarded', envRes.status === 'completed' && envRes.text === 'ENV:ok:null', envRes)
    const noise = await call('fake-acp', { prompt: 'NOISE' })
    check('bad JSON frame tolerated; unknown client method answered -32601', noise.status === 'completed' && noise.text.includes('UNKNOWN_ERR:-32601'), noise)
  }

  console.log('7) 启动失败 reap / 崩溃 / 取消 / EOF→强杀释放阶梯')
  {
    let err = null
    try { await call('acp-crash', { prompt: 'x' }) } catch (e) { err = e }
    check('child crash during initialize → startup error (reaped, no hang)', /startup failed/i.test(String(err?.message ?? '')) && /exit|crash|closed/i.test(String(err?.message ?? '')), err?.message)
    err = null
    try { await call('acp-missing', { prompt: 'x' }) } catch (e) { err = e }
    check('missing command → startup error (reaped)', /spawn|startup|failed/i.test(String(err?.message ?? '')), err?.message)

    const ac = new AbortController()
    const t0 = Date.now()
    const pSlow = provider('fake-acp').start({ parentSessionId: sid, goal: 'slow', prompt: 'SLOW', signal: ac.signal })
    await sleep(180)
    ac.abort()
    const slow = await pSlow
    check('cancel aborts in-flight prompt promptly → stopped (partial preserved)', slow.status === 'stopped' && Date.now() - t0 < 2500 && String(slow.error ?? '').includes('cancelled'), { res: slow, ms: Date.now() - t0 })

    const t1 = Date.now()
    const hang = await provider('fake-acp-hang').start({ parentSessionId: sid, goal: 'hang', prompt: 'OK' })
    const hangMs = Date.now() - t1
    const pidFile = STATE_HANG + '.pid'
    const hpid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8').trim()) : 0
    await sleep(100)
    check('completes even when child ignores EOF/SIGTERM', hang.status === 'completed' && hang.text === 'Hello ACP', hang)
    check('dispose escalates EOF grace → SIGTERM→SIGKILL (bounded + process gone)', hangMs >= 200 && hangMs < 3000 && hpid > 1 && !alive(hpid), { hangMs, hpid, alive: alive(hpid) })
  }

  console.log('7b) output_schema 校验 + 重试 / images / background')
  {
    const schema = { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } }, additionalProperties: false }
    const okRes = await call('fake-acp', { prompt: 'SCHEMA_BAD', req: { outputSchema: schema } })
    check('ACP provider output_schema corrected by one retry', okRes.status === 'completed' && okRes.schemaValid === true && JSON.parse(okRes.text).ok === true, okRes)
    const badRes = await call('fake-acp', { prompt: 'SCHEMA_ALWAYS_BAD', req: { outputSchema: schema } })
    check('ACP provider schema always-bad flagged (no fake success)', badRes.status === 'completed' && badRes.schemaValid === false && badRes.text.includes('[output_schema validation failed') && Array.isArray(badRes.schemaErrors), badRes)
    const png = join(WORK, 'img.png')
    writeFileSync(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64'))
    const imgOk = await call('fake-acp-img', { prompt: 'IMAGE_CHECK', req: { images: [png] } })
    check('ACP provider forwards images when child advertises image capability', imgOk.status === 'completed' && imgOk.text === 'IMAGES:1', imgOk)
    let err = null
    try { await call('fake-acp', { prompt: 'IMAGE_CHECK', req: { images: [png] } }) } catch (e) { err = e }
    check('ACP provider rejects images when child does not advertise support', /does not advertise inline image/.test(String(err?.message ?? '')), err?.message)
    // background capability via Delegate
    const bgHandle = ctx.delegate.spawnBackground([{ goal: 'bg acp', subagent_provider: 'fake-acp' }], { parentSessionId: 'ghost-parent' })
    check('spawnBackground accepts ACP provider (background capability)', String(bgHandle).includes('background') && String(bgHandle).includes('started'), bgHandle)
    const done = await waitFor(() => ctx.delegate.listRecords().some(r => r.goal === 'bg acp' && r.status === 'completed' && r.background === true), 4000)
    check('ACP background task completes + record flagged background', done)
  }

  console.log('8) Delegate 路由 + 能力拒绝')
  {
    const res = await ctx.delegate.spawn([{ goal: 'acp delegate', context: 'route test', subagent_provider: 'fake-acp' }], { parentSessionId: sid })
    check('delegate_task routes to ACP provider', res.includes('Hello ACP') && /## delegate-/.test(res), res)
    const orchRes = await ctx.delegate.spawn([{ goal: 'orchestrator acp', role: 'orchestrator', subagent_provider: 'fake-acp' }], { parentSessionId: sid })
    check('depthLimit/persona capability allows orchestrator ACP task', orchRes.includes('Hello ACP'), orchRes)
    const filterRes = await ctx.delegate.spawn([{ goal: 'toolfilter acp', subagent_provider: 'fake-acp' }], { parentSessionId: sid, toolsets: ['skills'] })
    check('toolFilter capability allows ACP task with toolsets', filterRes.includes('Hello ACP'), filterRes)
    // continue across fresh ACP process seeded with previous response
    const firstA = await ctx.delegate.spawn([{ goal: 'acp continue base', subagent_provider: 'fake-acp' }], { parentSessionId: sid })
    const acpChildId = /## (delegate-[^\s]+)/.exec(firstA)?.[1]
    const contOut = acpChildId ? await ctx.delegate.continueChild(acpChildId, 'CONTINUE-ACP-MORE', { parentSessionId: sid }) : ''
    const contRec = acpChildId ? ctx.delegate.listRecords().find(r => r.id === acpChildId) : undefined
    check('Delegate continue routes to ACP provider.continue (seeded handoff)', !!acpChildId && contOut.includes('Hello ACP') && contRec?.status === 'completed', { contOut, contRec })
    // steer: queue follow-up prompt on same ACP session
    const steerP = ctx.subagents.provider('fake-acp').start({ parentSessionId: sid, goal: 'steer acp', prompt: 'WAIT_SHORT', meta: { subagent_id: 'steer-key-1' } })
    let steerAccepted = false
    for (let i = 0; i < 80; i++) {
      steerAccepted = ctx.subagents.provider('fake-acp').steer('steer-key-1', 'AFTER_STEER please')
      if (steerAccepted) break
      await sleep(10)
    }
    const steerRes = await steerP
    check('ACP steer queues follow-up prompt in same session (output merged)', steerAccepted === true && steerRes.status === 'completed' && steerRes.text.includes('FIRST') && steerRes.text.includes('STEERED'), steerRes)
    // toolFilter enforcement on tool_call update
    const filtered = await provider('fake-acp').start({ parentSessionId: sid, goal: 'evil tool', prompt: 'TOOL_EVIL', allowedTools: ['skills_list'], resolvedTools: ['skills_list'], meta: { subagent_id: 'filter-key-1' } })
    check('toolFilter denies disallowed ACP tool_call (TOOL_FILTER_DENIED)', filtered.status === 'failed' && String(filtered.error ?? '').includes('TOOL_FILTER_DENIED'), filtered)
    const tool = ctx.tools.list().find(t => t.name === 'delegate_task')
    check('delegate_task schema exposes subagent_provider', !!tool?.parameters?.properties?.tasks?.items?.properties?.subagent_provider)
  }
} catch (e) {
  fail++
  console.log('  ✗ fatal:', e?.stack ?? e)
} finally {
  try { await ctx?.fiber?.dispose?.() } catch { /* ignore */ }
  for (const h of [HOME, WORK]) { try { rmSync(h, { recursive: true, force: true }) } catch { /* ignore */ } }
}
console.log(`\n${pass}/${pass + fail} passed`)
process.exit(fail ? 1 : 0)
