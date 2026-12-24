// Smoke: Phase B1 subagents (ctx.subagents seam + full Hermes semantics)
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '../packages/boot/app-boot/lib/index.js'
import { LlmAdapter } from '../packages/llm/llm/lib/index.js'

let pass = 0, fail = 0
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name}${extra !== undefined ? ` — ${typeof extra === 'string' ? extra.slice(0, 500) : JSON.stringify(extra).slice(0, 500)}` : ''}`) }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
async function waitFor(fn, timeout = 6000) { const end = Date.now() + timeout; while (Date.now() < end) { if (await fn()) return true; await sleep(30) } return false }
const allText = (messages) => (messages ?? []).map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')).join('\n')

const home = mkdtempSync(join(tmpdir(), 'deapth-delegate-b1-'))
writeFileSync(join(home, 'config.yaml'), `_config_version: 1
model:
  provider: deepseek
  model: deepseek-chat
cron:
  tick_interval_seconds: 3600
delegation:
  max_spawn_depth: 2
  oneshot_max_children: 0
  max_concurrent_children: 2
  child_timeout_seconds: 0
`)
process.env.DEAPTH_HOME = home
let ctx
try {
  ctx = await boot({ configPath: join(home, 'config.yaml') })
  const gw = ctx.gateway
  const frames = []
  gw.setSink((line) => { try { frames.push(JSON.parse(line)) } catch { /* ignore */ } })
  const rpc = async (method, params = {}) => {
    const id = `r_${Math.random().toString(36).slice(2)}`
    await gw.dispatch({ jsonrpc: '2.0', id, method, params })
    return frames.find(f => f.id === id)
  }
  const sresp = await rpc('session.create', { workspaceId: 'default' })
  const sid = sresp?.result?.session_id
  check('parent session created', !!sid, sresp)
  const parentSession = ctx.sessions.get(sid)
  check('parent session live', !!parentSession)

  // ── deterministic mock LLM ──
  const calls = []
  let badCalls = 0, alwaysBadCalls = 0
  class MockAdapter extends LlmAdapter {
    async *stream(options) {
      const messages = options.messages ?? []
      const text = allText(messages)
      const toolNames = (options.tools ?? []).map(t => t.name)
      const lastUser = [...messages].reverse().find(m => m.role === 'user' && typeof m.content === 'string')?.content ?? ''
      const hasToolMsg = messages.some(m => m.role === 'tool')
      calls.push({ text, lastUser, toolNames, messages: messages.map(m => ({ role: m.role, content: typeof m.content === 'string' ? m.content.slice(0, 200) : '' })) })

      if (text.includes('STEER-TEST')) {
        if (messages.some(m => m.role === 'user' && String(m.content).includes('STEER-NOW'))) {
          yield { type: 'text-delta', text: 'STEER-OK' }
          yield { type: 'finish', reason: 'stop' }
          return
        }
        if (!hasToolMsg) {
          await sleep(280)
          yield { type: 'tool-call', id: 'tc_steer', name: 'skills_list', args: {} }
          yield { type: 'finish', reason: 'tool_calls' }
          return
        }
        yield { type: 'text-delta', text: 'STEER-NO-STEER' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      if (text.includes('APPROVAL-TEST')) {
        if (!hasToolMsg) {
          yield { type: 'tool-call', id: 'tc_appr', name: 'terminal', args: { command: 'chmod 777 /tmp/deapth-subagent-deny-test' } }
          yield { type: 'finish', reason: 'tool_calls' }
          return
        }
        yield { type: 'text-delta', text: 'APPROVAL-END' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      if (text.includes('SCHEMA-ALWAYS-BAD')) {
        alwaysBadCalls += 1
        yield { type: 'text-delta', text: '{"bad":1}' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      if (text.includes('SCHEMA-BAD')) {
        badCalls += 1
        if (text.includes('output contract validator')) {
          yield { type: 'text-delta', text: '```json\n{"ok":true,"count":2}\n```' }
        } else {
          yield { type: 'text-delta', text: '{"ok":"no"}' }
        }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      if (text.includes('CONTINUE-MORE')) {
        yield { type: 'text-delta', text: 'MORE-OK' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      if (text.includes('CONTINUE-BASE')) {
        yield { type: 'text-delta', text: 'BASE-OK' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      if (text.includes('STOP-TEST')) {
        if (!hasToolMsg) {
          yield { type: 'tool-call', id: 'tc_stop', name: 'terminal', args: { command: 'sleep 30', background: true } }
          yield { type: 'finish', reason: 'tool_calls' }
          return
        }
        await sleep(1500)
        yield { type: 'text-delta', text: 'STOP-FINAL' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      if (text.includes('THINK-TEST')) {
        yield { type: 'reasoning-delta', text: 'THINKING-ABC' }
        yield { type: 'text-delta', text: 'THINK-DONE' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      yield { type: 'text-delta', text: toolNames.includes('delegate_task') ? 'CHILD-ORCH-OK' : 'ECHO-OK' }
      yield { type: 'finish', reason: 'stop' }
    }
  }
  ctx.llm.registerAdapter(['deepseek'], new MockAdapter())

  console.log('1) ctx.subagents seam + capability fail-loud')
  {
    const provs = ctx.subagents.listProviders()
    const builtin = provs.find(p => p.id === 'spawn-in-process')
    check('spawn-in-process provider registered', !!builtin && builtin.capabilities.outputSchema === true && builtin.capabilities.toolFilter === true && builtin.capabilities.steer === true)
    check('ctx.subagents.capabilities reflects provider', ctx.subagents.capabilities('spawn-in-process').continue === true)
    let threw = ''
    try { ctx.subagents.assertCapabilities('spawn-in-process', ['persona']) } catch (e) { threw = String(e?.message ?? e) }
    check('unsupported capability fails loud before start', threw.includes('SUBAGENT_UNSUPPORTED_CAPABILITY') && threw.includes('persona'), threw)
    ctx.subagents.registerProvider({ id: 'dummy-no-schema', capabilities: {}, start: async () => ({ text: 'x', status: 'completed' }) })
    const unregPolicy = ctx.delegate.registerProvider({
      id: 'test-route',
      resolveChildConfig: () => ({ subagentProvider: 'dummy-no-schema' }),
    })
    const before = ctx.delegate.listRecords().length
    const r = await ctx.delegate.spawn([{ goal: 'cap test', output_schema: { type: 'object' } }], { parentSessionId: sid })
    unregPolicy()
    check('provider lacking outputSchema rejected before spawn', r.includes('SUBAGENT_UNSUPPORTED_CAPABILITY') && r.includes('outputSchema'), r)
    check('rejected batch created no child record', ctx.delegate.listRecords().length === before)
    // external provider path (capabilities satisfied, returns text)
    ctx.subagents.registerProvider({ id: 'dummy-ok', capabilities: { outputSchema: true, toolFilter: true, steer: true, continue: true }, start: async (req) => ({ text: `DUMMY-OK:${req.goal}`, status: 'completed', sessionId: 'dummy' }) })
    const unregPolicy2 = ctx.delegate.registerProvider({ id: 'test-route2', resolveChildConfig: () => ({ subagentProvider: 'dummy-ok' }) })
    const r2 = await ctx.delegate.spawn([{ goal: 'ext test' }], { parentSessionId: sid })
    unregPolicy2()
    check('external registered provider runs through seam', r2.includes('DUMMY-OK:ext test'), r2)
  }

  console.log('2) 事件 + roster 真实字段 + live log + seam direct start')
  {
    frames.length = 0
    const seamRes = await ctx.subagents.provider('spawn-in-process').start({ parentSessionId: sid, goal: 'seam direct', prompt: 'SEAM-DIRECT' })
    check('provider.start seam works', seamRes.status === 'completed' && seamRes.text === 'ECHO-OK', seamRes)
    frames.length = 0
    const res = await ctx.delegate.spawn([{ goal: 'events goal', context: 'THINK-TEST' }], { parentSessionId: sid })
    check('spawn returns child id + text', /## delegate-/.test(res) && res.includes('THINK-DONE'), res)
    const types = frames.filter(f => f.method === 'event' && String(f.params?.type ?? '').startsWith('subagent.')).map(f => f.params.type)
    for (const need of ['subagent.spawn_requested', 'subagent.start', 'subagent.thinking', 'subagent.complete']) {
      check(`event emitted: ${need}`, types.includes(need), types)
    }
    const comp = frames.find(f => f.method === 'event' && f.params?.type === 'subagent.complete' && f.params?.payload?.goal === 'events goal')
    check('complete payload has goal/task_count/depth/model/summary/status',
      comp?.params?.payload?.status === 'completed' && comp.params.payload.task_count === 1 && comp.params.payload.depth === 1 && comp.params.payload.model === 'deepseek-chat' && String(comp.params.payload.summary).includes('THINK-DONE'), comp?.params?.payload)
    const recs = ctx.delegate.listRecords()
    const rec = recs.find(r => r.goal === 'events goal')
    check('listRecords real fields', !!rec && rec.depth === 1 && rec.delegationId?.startsWith('deleg-') && rec.taskIndex === 0 && rec.taskCount === 1 && rec.model === 'deepseek-chat' && typeof rec.toolCount === 'number', rec)
    const rpcList = await rpc('subagent.list', { session_id: sid })
    const sub = rpcList?.result?.subagents?.find(s => s.goal === 'events goal')
    check('subagent.list returns real roster fields + seconds timestamp',
      !!sub && sub.depth === 1 && sub.model === 'deepseek-chat' && sub.delegation_id === rec.delegationId && typeof sub.tool_count === 'number' && Math.abs(sub.started_at * 1000 - rec.startedAt) < 2000, sub)
    const st = await rpc('delegation.status')
    check('delegation.status reports real max_spawn_depth', st?.result?.max_spawn_depth === 2 && st.result.max_concurrent_children === 2 && st.result.paused === false, st?.result)
    const tail = ctx.delegate.tail(rec.id)
    check('tail reads live log with prompt + complete line', tail?.available === true && tail.text.includes('prompt:') && tail.text.includes('complete status=completed'), tail?.text?.slice(0, 300))
    const logFile = join(home, 'states', 'cache', 'delegation', 'live', rec.delegationId, 'task-1.log')
    check('live log file exists under states/cache/delegation/live/<deleg>/task-1.log', existsSync(logFile) && readFileSync(logFile, 'utf8').length > 20, logFile)
  }

  console.log('3) 工具集继承：父启用 ∩ 请求 − 完整 blocked + orchestrator/depth')
  {
    const allowed = ['skills_list', 'terminal', 'delegate_task', 'memory', 'send_message', 'clarify', 'cronjob_manage', 'desktop_project']
    calls.length = 0
    const leaf = await ctx.delegate.spawn([{ goal: 'leaf tools' }], { parentSessionId: sid, allowedTools: allowed })
    const leafCall = calls[0]
    const leafTools = leafCall?.toolNames ?? []
    check('leaf keeps parent-enabled skills_list/terminal', leafTools.includes('skills_list') && leafTools.includes('terminal'), leafTools)
    check('leaf strips full blocked list', ['delegate_task', 'memory', 'send_message', 'clarify', 'cronjob_manage', 'desktop_project'].every(n => !leafTools.includes(n)), leafTools)
    check('child receives only parent∩enabled (not all registered tools)', !leafTools.includes('process_manage') && !leafTools.includes('delegate_task'), leafTools)

    calls.length = 0
    const orch = await ctx.delegate.spawn([{ goal: 'orch tools', role: 'orchestrator' }], { parentSessionId: sid, allowedTools: allowed })
    const orchTools = calls[0]?.toolNames ?? []
    check('orchestrator child (max_spawn_depth=2) keeps delegate_task', orch.includes('CHILD-ORCH-OK') && orchTools.includes('delegate_task'), { orch, orchTools })
    check('orchestrator still strips memory/send_message/clarify', ['memory', 'send_message', 'clarify'].every(n => !orchTools.includes(n)), orchTools)

    calls.length = 0
    const narrowed = await ctx.delegate.spawn([{ goal: 'narrow tools' }], { parentSessionId: sid, allowedTools: allowed, toolsets: ['skills'] })
    const narrowedTools = calls[0]?.toolNames ?? []
    check('toolsets narrows child to skills toolset ∩ parent', narrowedTools.includes('skills_list') && !narrowedTools.includes('terminal') && !narrowedTools.includes('delegate_task'), narrowedTools)
    const rec = ctx.delegate.listRecords().find(r => r.goal === 'narrow tools')
    check('record stores toolsets', rec?.toolsets?.includes('skills') === true, rec)

    // max spawn depth blocked (parent depth 2 == max_spawn_depth 2)
    const s2resp = await rpc('session.create', { workspaceId: 'default' })
    const deepSid = s2resp?.result?.session_id
    const deep = ctx.sessions.get(deepSid)
    if (deep) deep.header.delegationDepth = 2
    const depthRes = await ctx.delegate.spawn([{ goal: 'too deep' }], { parentSessionId: deepSid })
    check('spawn rejected at max_spawn_depth', depthRes.includes('maximum delegation depth') && depthRes.includes('max_spawn_depth=2'), depthRes)

    // max_spawn_depth=1: the orchestrator also gets no delegate_task
    const origMax = ctx.delegate.maxSpawnDepth
    ctx.delegate['maxDepth'] = 1
    calls.length = 0
    await ctx.delegate.spawn([{ goal: 'orch tools depth1', role: 'orchestrator' }], { parentSessionId: sid, allowedTools: allowed })
    const d1Tools = calls[0]?.toolNames ?? []
    check('max_spawn_depth=1 blocks delegate_task even for orchestrator', !d1Tools.includes('delegate_task'), d1Tools)
    ctx.delegate['maxDepth'] = origMax
  }

  console.log('4) paused 真拦截（spawn + continue）')
  {
    ctx.delegate.setPaused(true)
    calls.length = 0
    const r = await ctx.delegate.spawn([{ goal: 'paused spawn' }], { parentSessionId: sid })
    check('paused spawn rejected without LLM call', r.includes('delegation is paused') && calls.length === 0, r)
    const recs = ctx.delegate.listRecords()
    const base = recs.find(x => x.goal === 'events goal')
    const pcont = await ctx.delegate.continueChild(base.id, 'while paused', { parentSessionId: sid })
    check('paused continue rejected', pcont.includes('delegation is paused'), pcont)
    ctx.delegate.setPaused(false)
  }

  console.log('5) steer 工具调用安全边界送达 + active_subagents')
  {
    calls.length = 0
    frames.length = 0
    const spawnP = ctx.delegate.spawn([{ goal: 'steer goal', context: 'STEER-TEST' }], { parentSessionId: sid })
    const gotRunning = await waitFor(() => ctx.delegate.listRecords().some(r => r.goal === 'steer goal' && r.status === 'running'), 3000)
    check('child enters running', gotRunning)
    await sleep(80)
    const runningRec = ctx.delegate.listRecords().find(r => r.goal === 'steer goal')
    const st = ctx.delegate.steer(runningRec.id, 'STEER-NOW: 改方向')
    check('steer queues message', st.includes('queued steering'), st)
    const usage = await rpc('session.usage', { session_id: sid })
    check('active_subagents reports running child', usage?.result?.active_subagents >= 1, usage?.result)
    const res = await spawnP
    check('steer delivered and child finishes with it', res.includes('STEER-OK'), res)
    const steerCall = calls.find(c => c.messages.some(m => m.role === 'user' && m.content.includes('STEER-NOW')))
    check('steer injected as user message at tool boundary (after tool result)', !!steerCall && (() => {
      const ms = steerCall.messages
      const ti = ms.findIndex(m => m.role === 'tool')
      const si = ms.findIndex(m => m.role === 'user' && m.content.includes('STEER-NOW'))
      return ti >= 0 && si > ti
    })(), steerCall?.messages)
    const rec = ctx.delegate.listRecords().find(r => r.goal === 'steer goal')
    check('tool activity recorded (toolCount/lastTool)', rec?.toolCount >= 1 && rec?.lastTool === 'skills_list', rec)
    check('subagent.tool + subagent.progress events emitted', frames.some(f => f.params?.type === 'subagent.tool') && frames.some(f => f.params?.type === 'subagent.progress'))
    // steer on finished child rejected
    const bad = ctx.delegate.steer(rec.id, 'late')
    check('steer on finished child rejected', bad.includes('only running subagents can be steered'), bad)
  }

  console.log('6) output_schema 校验 + 恰好一次重试')
  {
    const schema = { type: 'object', required: ['ok', 'count'], properties: { ok: { type: 'boolean' }, count: { type: 'integer', minimum: 1 } }, additionalProperties: false }
    badCalls = 0
    calls.length = 0
    const res = await ctx.delegate.spawn([{ goal: 'schema fix', context: 'SCHEMA-BAD', output_schema: schema }], { parentSessionId: sid })
    const marker = res.indexOf('```json')
    const out = marker >= 0 ? res.slice(marker + 7, res.lastIndexOf('```')).trim() : res.split('\n').slice(2).join('\n').trim()
    let parsed = null
    try { parsed = JSON.parse(out) } catch { /* ignore */ }
    check('schema failure corrected by single retry (fenced JSON accepted)', parsed?.ok === true && parsed?.count === 2, out)
    check('exactly one retry call (2 total)', badCalls === 2 && calls.length === 2, { badCalls, calls: calls.length })
    const retryCall = calls[1]
    check('retry prompt includes validation errors + contract again', retryCall?.text.includes('Validation errors') && retryCall.text.includes('OUTPUT CONTRACT'), retryCall?.text?.slice(0, 400))
    const rec1 = ctx.delegate.listRecords().find(r => r.goal === 'schema fix')
    check('record schemaValid=true after retry', rec1?.schemaValid === true, rec1)

    alwaysBadCalls = 0
    calls.length = 0
    const res2 = await ctx.delegate.spawn([{ goal: 'schema always bad', context: 'SCHEMA-ALWAYS-BAD', output_schema: schema }], { parentSessionId: sid })
    check('second schema failure reported explicitly (not fake success)', res2.includes('[output_schema validation failed after 1 retry]') && res2.includes('{"bad":1}') && res2.includes('additional property'), res2)
    check('always-bad exactly 2 calls (1 retry, no infinite loop)', alwaysBadCalls === 2, alwaysBadCalls)
    const rec2 = ctx.delegate.listRecords().find(r => r.goal === 'schema always bad')
    check('record schemaValid=false + schemaErrors stored', rec2?.schemaValid === false, rec2)

    calls.length = 0
    const res3 = await ctx.delegate.spawn([{ goal: 'bad schema', output_schema: { type: 'nonsense' } }], { parentSessionId: sid })
    check('invalid output_schema rejected before LLM call', res3.includes('output_schema is not a valid supported JSON Schema') && calls.length === 0, res3)
    calls.length = 0
    badCalls = 0
    const res4 = await ctx.delegate.spawn([{ goal: 'string schema', context: 'SCHEMA-BAD', output_schema: JSON.stringify(schema) }], { parentSessionId: sid })
    check('output_schema JSON string accepted + validated', res4.includes('"ok": true') || res4.includes('"ok":true'), res4)
    check('string schema retried once', badCalls === 2, badCalls)
  }

  console.log('7) continue 保留 id / 历史 / 路由校验')
  {
    calls.length = 0
    const first = await ctx.delegate.spawn([{ goal: 'continue goal', context: 'CONTINUE-BASE' }], { parentSessionId: sid, toolsets: ['skills'] })
    const m = /## (delegate-[^\s]+)/.exec(first)
    const id = m?.[1]
    check('continue base spawn ok', !!id && first.includes('BASE-OK'), first)
    const beforeCount = ctx.delegate.listRecords().length
    calls.length = 0
    const more = await ctx.delegate.continueChild(id, 'CONTINUE-MORE please', { parentSessionId: sid })
    check('continue returns new result on same id', more.includes('MORE-OK'), more)
    check('continue does not create new child record', ctx.delegate.listRecords().length === beforeCount)
    check('continue sees prior child history in same session', calls.some(c => c.text.includes('BASE-OK')) && calls.some(c => c.text.includes('CONTINUE-MORE')), calls.map(c => c.text.slice(0, 120)))
    const wrongParent = await ctx.delegate.continueChild(id, 'CONTINUE-MORE', { parentSessionId: 'someone-else' })
    check('continue rejects wrong parent session', wrongParent.includes('cannot continue it'), wrongParent)
    const wrongRoute = await ctx.delegate.continueChild(id, 'CONTINUE-MORE', { parentSessionId: sid, toolsets: ['core'] })
    check('continue rejects route/toolset mismatch', wrongRoute.includes('differs from creation time'), wrongRoute)
    const rec = ctx.delegate.listRecords().find(r => r.id === id)
    check('continued record remains completed with updated result', rec?.status === 'completed', rec)
  }

  console.log('8) stop 中断 + 清理子代理后台进程')
  {
    frames.length = 0
    const p = ctx.delegate.spawn([{ goal: 'STOP-TEST-TASK', context: 'STOP-TEST' }], { parentSessionId: sid, allowedTools: ['terminal', 'skills_list'] })
    let rec
    const gotProc = await waitFor(() => {
      rec = ctx.delegate.listRecords().find(r => r.goal === 'STOP-TEST-TASK' && r.status === 'running')
      if (!rec) return false
      const procs = ctx.processes.list(rec.id)
      return procs?.processes?.length > 0
    }, 5000)
    check('child background process started under child session', gotProc, { rec: ctx.delegate.listRecords().find(r => r.goal === 'STOP-TEST-TASK') })
    const stopMsg = ctx.delegate.stop(rec.id)
    check('stop accepted running child', stopMsg.includes('requested stop'), stopMsg)
    const res = await p
    check('stopped child returns partial marker', res.includes('[Subagent stopped]'), res)
    const finalRec = ctx.delegate.listRecords().find(r => r.id === rec.id)
    check('record status interrupted', finalRec?.status === 'interrupted', finalRec)
    const cleaned = await waitFor(() => {
      const procs = ctx.processes.list(rec.id)
      return !procs?.processes?.length || procs.processes.every(p => p.status !== 'running')
    }, 4000)
    check('child-owned background processes cleaned on stop', cleaned, ctx.processes.list(rec.id))
    const active = ctx.delegate.activeCount
    check('activeCount back to 0', active === 0, active)
  }

  console.log('9) 子代理审批（delegate 路径非交互默认拒绝）+ header 完整继承')
  {
    calls.length = 0
    const res = await ctx.delegate.spawn([{ goal: 'approval goal', context: 'APPROVAL-TEST' }], { parentSessionId: sid, allowedTools: ['terminal'] })
    check('child finished after denied dangerous tool', res.includes('APPROVAL-END'), res)
    const second = calls.find(c => c.messages.some(m => m.role === 'tool'))
    const toolMsg = second?.messages?.find(m => m.role === 'tool')
    check('delegate path dangerous command denied non-interactively', String(toolMsg?.content ?? '').includes('subagents are non-interactive'), toolMsg)
    const rec = ctx.delegate.listRecords().find(r => r.goal === 'approval goal')
    const childSession = rec ? ctx.sessions.get(rec.id) : undefined
    const ph = parentSession?.header
    let ch = childSession?.header
    if (!ch && rec) {
      for (const rel of [['sessions', rec.id, 'header.json'], ['sessions', rec.id, 'session.json'], ['sessions', rec.id + '.header.json']]) {
        const fp = join(home, ...rel)
        if (existsSync(fp)) { try { ch = JSON.parse(readFileSync(fp, 'utf8')); break } catch { /* ignore */ } }
      }
    }
    check('child header inherits parent profile/workspace/cwd/projectDir/artifact/preset',
      !!ch && ch.origin === 'subagent' && ch.parentSession === sid && ch.delegationDepth === 1 &&
      ch.profileId === ph?.profileId && ch.workspaceId === ph?.workspaceId && ch.cwd === ph?.cwd &&
      ch.projectDir === ph?.projectDir && ch.artifactDir === ph?.artifactDir && ch.agentPreset === ph?.agentPreset, { ch, ph })
  }

  // cleanup
} catch (e) {
  fail++
  console.log('  ✗ fatal:', e?.stack ?? e)
} finally {
  try { await ctx?.fiber?.dispose?.() } catch { /* ignore */ }
  rmSync(home, { recursive: true, force: true })
}
console.log(`\n${pass}/${pass + fail} passed`)
process.exit(fail ? 1 : 0)
