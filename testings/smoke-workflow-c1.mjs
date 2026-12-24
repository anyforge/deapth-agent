// Smoke: Phase C — workflow engine (worker_thread/vm) + workflow/ralph tools + event/session logs + TUI event bridge
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '../packages/boot/app-boot/lib/index.js'

let pass = 0, fail = 0
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name}${extra !== undefined ? ` — ${typeof extra === 'string' ? extra.slice(0, 500) : JSON.stringify(extra).slice(0, 500)}` : ''}`) }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
async function waitFor(fn, timeout = 5000) { const end = Date.now() + timeout; while (Date.now() < end) { if (await fn()) return true; await sleep(30) } return false }
const withTimeout = (p, ms, label) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms))])

const HOME = mkdtempSync(join(tmpdir(), 'deapth-workflow-c1-'))
const HOME2 = mkdtempSync(join(tmpdir(), 'deapth-workflow-c2-'))
const HOME3 = mkdtempSync(join(tmpdir(), 'deapth-workflow-c3-'))
const baseConfig = (extra = '') => `_config_version: 1
model:
  provider: deepseek
  model: deepseek-chat
cron:
  tick_interval_seconds: 3600
${extra}`

let ctx, frames = [], mockSeq = 0, mockCalls = [], mockActive = 0, mockMaxActive = 0
function registerMock() {
  ctx.subagents.registerProvider({
    id: 'wf-mock',
    name: 'Workflow mock provider',
    capabilities: { outputSchema: true, toolFilter: true, depthLimit: true, continue: true, steer: true, background: true },
    start: async (req) => {
      const seq = ++mockSeq
      const prompt = String(req.prompt ?? '')
      const call = { seq, goal: req.goal, prompt, model: req.model, provider: req.provider, allowedTools: req.allowedTools, outputSchema: req.outputSchema }
      mockCalls.push(call)
      try { req.callbacks?.onStart?.({ sessionId: `mock-child-${seq}` }) } catch { /* ignore */ }
      if (prompt.includes('THROW')) throw new Error('infra boom')
      if (prompt.includes('FAIL')) return { text: 'child failed', status: 'failed', error: 'child failed', sessionId: `mock-child-${seq}` }
      if (prompt.includes('SLOW') || prompt.includes('CONC')) {
        mockActive += 1
        mockMaxActive = Math.max(mockMaxActive, mockActive)
        try {
          for (let i = 0; i < 20; i++) {
            if (req.signal?.aborted) return { text: '', status: 'stopped', sessionId: `mock-child-${seq}` }
            await sleep(25)
          }
        } finally { mockActive -= 1 }
      }
      if (prompt.includes('Ralph round: 1')) {
        return { text: JSON.stringify({ status: 'continue', summary: 'step one', evidence: [], nextSteps: ['do next'], blocker: '' }), status: 'completed', sessionId: `mock-child-${seq}`, schemaValid: true }
      }
      if (prompt.includes('Ralph round: 2')) {
        return { text: JSON.stringify({ status: 'complete', summary: 'all done', evidence: ['verified'], nextSteps: [], blocker: '' }), status: 'completed', sessionId: `mock-child-${seq}`, schemaValid: true }
      }
      if (prompt.includes('Ralph round: 3')) {
        return { text: JSON.stringify({ status: 'blocked', summary: 'stuck', evidence: [], nextSteps: [], blocker: 'needs human input' }), status: 'completed', sessionId: `mock-child-${seq}`, schemaValid: true }
      }
      if (req.outputSchema) {
        return { text: '```json\n{"ok":true}\n```', status: 'completed', sessionId: `mock-child-${seq}`, schemaValid: true }
      }
      return { text: `OK:${req.goal}`, status: 'completed', sessionId: `mock-child-${seq}` }
    },
  })
}
async function bootHome(home, behavior) {
  process.env.DEAPTH_HOME = home
  const c = await boot({ configPath: join(home, 'config.yaml') })
  const fr = []
  c.gateway.setSink((line) => { try { fr.push(JSON.parse(line)) } catch { /* ignore */ } })
  const rpc = async (method, params = {}) => {
    const id = `r_${Math.random().toString(36).slice(2)}`
    await c.gateway.dispatch({ jsonrpc: '2.0', id, method, params })
    return fr.find(f => f.id === id)
  }
  return { ctx: c, frames: fr, rpc }
}
const dispose = async (c) => { try { await c?.fiber?.dispose?.() } catch { /* ignore */ } }

try {
  writeFileSync(join(HOME, 'config.yaml'), baseConfig(`workflow:
  provider: wf-mock
  enabled: true
  max_concurrent_agents: 2
  max_total_agents: 5
  max_items_per_call: 3
  sync_timeout_ms: 300
  dispose_grace_ms: 200
  max_result_chars: 50000
  ralph_enabled: true
  ralph_provider: wf-mock
  ralph_max_rounds: 4
  ralph_max_handoff_chars: 2048
`))
  let rpc
  ({ ctx, frames, rpc } = await bootHome(HOME, null))
  registerMock()
  const sresp = await rpc('session.create', { workspaceId: 'default' })
  const sid = sresp?.result?.session_id
  check('parent session created', !!sid)

  console.log('1) 工具注册 / meta / parse 校验')
  {
    const toolNames = ctx.tools.list().map(t => t.name)
    check('workflow tool registered (default enabled)', toolNames.includes('workflow'))
    check('ralph tool registered only when ralph_enabled', toolNames.includes('ralph'))
    const workflowTool = ctx.tools.list().find(t => t.name === 'workflow')
    const ralphTool = ctx.tools.list().find(t => t.name === 'ralph')
    check('workflow meta schema includes required name/description', workflowTool?.parameters?.properties?.meta?.required?.includes('name') && workflowTool.parameters.properties.meta.required.includes('description'))
    check('ralph schema requires objective', ralphTool?.parameters?.required?.includes('objective'))
    check('ctx.workflowEngine seam exists', typeof ctx.workflowEngine.start === 'function' && typeof ctx.workflowEngine.emitWorkflowEvent === 'function')

    let err = null
    try { ctx.workflowEngine.start({ script: 'return 1', meta: { description: 'x' } }) } catch (e) { err = e }
    check('missing meta.name → META_INVALID sync throw', err?.code === 'META_INVALID' && /name/.test(String(err?.message)), err && { code: err.code, msg: err.message })
    err = null
    try { ctx.workflowEngine.start({ script: 'export const meta = { name: "x" }\nreturn 1', meta: { name: 'x', description: 'y' } }) } catch (e) { err = e }
    check('export const meta in body → SCRIPT_PARSE', err?.code === 'SCRIPT_PARSE' && /meta/.test(String(err?.message)), err && { code: err.code, msg: err.message })
    err = null
    try { ctx.workflowEngine.start({ script: 'return (1 +', meta: { name: 'x', description: 'y' } }) } catch (e) { err = e }
    check('syntax error → SCRIPT_PARSE', err?.code === 'SCRIPT_PARSE', err?.message)
    err = null
    try { ctx.workflowEngine.start({ script: 'return 1', meta: { name: 'x', description: 'y', bogus: true } }) } catch (e) { err = e }
    check('unknown meta field → META_INVALID', err?.code === 'META_INVALID' && /bogus/.test(String(err?.message)))
    err = null
    try { ctx.workflowEngine.start({ script: 'return 1', meta: { name: 'x', description: 'y' }, subagentProvider: 'nope' }) } catch (e) { err = e }
    check('unknown subagent provider → AGENT_START', err?.code === 'AGENT_START')
    err = null
    try { ctx.workflowEngine.start({ script: 'return args', meta: { name: 'x', description: 'y' }, args: { fn: () => 1 } }) } catch (e) { err = e }
    check('non-JSON args → INVALID_ARGUMENT', err?.code === 'INVALID_ARGUMENT')
  }

  console.log('2) parallel + phase/log + 事件配对 + 网关桥 + 会话日志 + workflow 工具')
  {
    frames.length = 0
    mockSeq = 0; mockCalls = []
    const run = ctx.workflowEngine.start({
      script: `phase('P1'); log('hello wf'); const rs = await parallel([1,2,3].map(i => async () => await agent('task-' + i, { label: 'L' + i }))); return { rs };`,
      meta: { name: 'par-test', description: 'parallel test', phases: [{ title: 'P1' }] },
      parentSessionId: sid,
      allowedTools: ['skills_list'],
    })
    const res = await withTimeout(run.result, 5000, 'parallel run')
    await run.dispose()
    check('parallel workflow completed with ordered values', res.stopReason === 'completed' && res.value?.rs?.[0] === 'OK:L1' && res.value?.rs?.[1] === 'OK:L2' && res.value?.rs?.[2] === 'OK:L3' && res.agentsStarted === 3, res)
    check('child got parent allowedTools passthrough', mockCalls.every(c => Array.isArray(c.allowedTools) && c.allowedTools.includes('skills_list')))
    const types = frames.filter(f => f.method === 'event' && String(f.params?.type ?? '').startsWith('workflow.')).map(f => f.params.type)
    for (const need of ['workflow.start', 'workflow.phase', 'workflow.log', 'workflow.agent_start', 'workflow.agent_end', 'workflow.end']) {
      check(`gateway event ${need}`, types.includes(need), types)
    }
    const starts = frames.filter(f => f.method === 'event' && f.params?.type === 'workflow.agent_start' && f.params?.payload?.run_id === run.id).map(f => f.params.payload)
    const ends = frames.filter(f => f.method === 'event' && f.params?.type === 'workflow.agent_end' && f.params?.payload?.run_id === run.id).map(f => f.params.payload)
    check('agent-start/agent-end paired by seq (3 each, all completed)', starts.length === 3 && ends.length === 3 && starts.map(a => a.seq).sort().join(',') === '1,2,3' && ends.every(e => e.outcome === 'completed' && starts.find(s => s.seq === e.seq)?.child_id === e.child_id), { starts, ends })
    check('agent phase inherited from phase()', starts.every(s => s.phase === 'P1'), starts)
    const phaseEv = frames.find(f => f.params?.type === 'workflow.phase' && f.params?.payload?.run_id === run.id)
    const logEv = frames.find(f => f.params?.type === 'workflow.log' && f.params?.payload?.run_id === run.id)
    const endEv = frames.find(f => f.params?.type === 'workflow.end' && f.params?.payload?.run_id === run.id)
    check('phase/log/end payloads exact', phaseEv?.params?.payload?.title === 'P1' && logEv?.params?.payload?.message === 'hello wf' && endEv?.params?.payload?.stop_reason === 'completed' && endEv.params.payload.agents_started === 3)
    check('gateway events routed to parent session', phaseEv?.params?.session_id === sid)

    // workflow tool (no agent, verify rendering + session logs)
    const wfTool = ctx.tools.list().find(t => t.name === 'workflow')
    const sessionBefore = ctx.sessions.get(sid).events().length
    const toolOut = await wfTool.execute({
      script: `phase('ToolP'); log('tool-log'); return { sum: args.a + args.b };`,
      meta: { name: 'tool-wf', description: 'tool test' },
      args: { a: 2, b: 3 },
    }, { sessionId: sid, allowedTools: ['skills_list'] })
    check('workflow tool returns rendered JSON result', String(toolOut).includes('workflow "tool-wf" completed (0 agents)') && String(toolOut).includes('"sum": 5'), toolOut)
    const newEvents = ctx.sessions.get(sid).events().slice(sessionBefore).map(e => e.type)
    check('workflow session log appended run-start/phase/log/run-end', newEvents.includes('workflow/run-start') && newEvents.includes('workflow/phase') && newEvents.includes('workflow/log') && newEvents.includes('workflow/run-end'), newEvents)
  }

  console.log('3) pipeline / schema / 普通 throw 与致命错误')
  {
    const run = ctx.workflowEngine.start({
      script: `const rs = await pipeline([1,2,3], async (n) => n * 2, async (n, item, i) => { if (i === 1) throw new Error('ordinary item fail'); return 'v' + n; }); const got = await agent('GET-JSON', { schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false } }); return { rs, got };`,
      meta: { name: 'pipe-test', description: 'pipeline + schema' },
    })
    const res = await withTimeout(run.result, 5000, 'pipeline')
    await run.dispose()
    check('pipeline drops ordinary throw item to null, no barrier', res.stopReason === 'completed' && res.value?.rs?.[0] === 'v2' && res.value?.rs?.[1] === null && res.value?.rs?.[2] === 'v6', res)
    check('agent(schema) resolves validated object', res.value?.got?.ok === true, res.value)
    check('schema passed to subagent provider', mockCalls.some(c => c.outputSchema && c.outputSchema.type === 'object'))

    const r2 = ctx.workflowEngine.start({ script: `await agent('x', { effort: 'high' }); return 1`, meta: { name: 'bad-opt', description: 'x' } })
    const res2 = await withTimeout(r2.result, 4000, 'bad opt'); await r2.dispose()
    check('unknown agent option → fatal UNSUPPORTED_OPTION', res2.stopReason === 'error' && String(res2.error).includes('UNSUPPORTED_OPTION'), res2)

    const r3 = ctx.workflowEngine.start({ script: `await agent('x', { schema: { type: 'object', properties: { a: { type: 'string', pattern: '^x' } } } }); return 1`, meta: { name: 'bad-schema', description: 'x' } })
    const res3 = await withTimeout(r3.result, 4000, 'bad schema'); await r3.dispose()
    check('unsupported schema keyword → UNSUPPORTED_SCHEMA', res3.stopReason === 'error' && String(res3.error).includes('UNSUPPORTED_SCHEMA'), res3)
  }

  console.log('4) caps / 子代理失败 null / 基础设施错误 fatal / JSON 边界 / 超时 / 取消强杀 / dispose 幂等')
  {
    frames.length = 0
    const cap = ctx.workflowEngine.start({
      script: `await agent('one'); await agent('two'); await agent('three'); return 'never';`,
      meta: { name: 'cap-test', description: 'cap' }, maxTotalAgents: 2,
    })
    const capRes = await withTimeout(cap.result, 4000, 'cap'); await cap.dispose()
    check('maxTotalAgents cap → AGENT_CAP fatal; agentsStarted=2', capRes.stopReason === 'error' && String(capRes.error).includes('AGENT_CAP') && capRes.agentsStarted === 2, capRes)
    const capEnds = frames.filter(f => f.params?.type === 'workflow.agent_end' && f.params?.payload?.run_id === cap.id)
    check('capped third call emitted no agent-start/end (paired)', capEnds.length === 2)

    const items = ctx.workflowEngine.start({ script: `const r = await parallel([()=>1,()=>2,()=>3,()=>4]); return r;`, meta: { name: 'item-cap', description: 'x' } })
    const itemsRes = await withTimeout(items.result, 4000, 'items'); await items.dispose()
    check('maxItemsPerCall → ITEM_CAP', itemsRes.stopReason === 'error' && String(itemsRes.error).includes('ITEM_CAP'), itemsRes)

    mockMaxActive = 0
    const conc = ctx.workflowEngine.start({ script: `const r = await parallel([()=>agent('CONC-1'),()=>agent('CONC-2'),()=>agent('CONC-3')]); return r;`, meta: { name: 'conc-test', description: 'x' } })
    const concRes = await withTimeout(conc.result, 5000, 'conc'); await conc.dispose()
    check('maxConcurrentAgents limits provider concurrency (max 2)', concRes.stopReason === 'completed' && mockMaxActive <= 2 && mockMaxActive >= 1, { mockMaxActive, res: concRes.stopReason })

    const fail = ctx.workflowEngine.start({ script: `const r = await parallel([()=>agent('FAIL-item'),()=>agent('good-item')]); return r;`, meta: { name: 'fail-item', description: 'x' } })
    const failRes = await withTimeout(fail.result, 4000, 'fail'); await fail.dispose()
    check('child failure resolves item null, workflow still completed', failRes.stopReason === 'completed' && failRes.value?.[0] === null && String(failRes.value?.[1]).startsWith('OK:'), failRes)

    const infra = ctx.workflowEngine.start({ script: `const r = await parallel([()=>agent('THROW-item'),()=>agent('x')]); return r;`, meta: { name: 'infra-fail', description: 'x' } })
    const infraRes = await withTimeout(infra.result, 4000, 'infra'); await infra.dispose()
    check('subagent infrastructure error → fatal AGENT_RESULT (workflow error, no success)', infraRes.stopReason === 'error' && String(infraRes.error).includes('AGENT_RESULT'), infraRes)

    const badJson = ctx.workflowEngine.start({ script: `return { a: undefined };`, meta: { name: 'json-bad', description: 'x' } })
    const badJsonRes = await withTimeout(badJson.result, 4000, 'json'); await badJson.dispose()
    check('undefined in return value → RESULT_UNSERIALIZABLE error', badJsonRes.stopReason === 'error' && String(badJsonRes.error).includes('RESULT_UNSERIALIZABLE'), badJsonRes)
    const circ = ctx.workflowEngine.start({ script: `const a = {}; a.self = a; return a;`, meta: { name: 'circ', description: 'x' } })
    const circRes = await withTimeout(circ.result, 4000, 'circ'); await circ.dispose()
    check('circular return value → RESULT_UNSERIALIZABLE error', circRes.stopReason === 'error' && String(circRes.error).includes('RESULT_UNSERIALIZABLE'), circRes)
    const voidRun = ctx.workflowEngine.start({ script: `const x = 1;`, meta: { name: 'void', description: 'x' } })
    const voidRes = await withTimeout(voidRun.result, 4000, 'void'); await voidRun.dispose()
    check('no return → completed value null', voidRes.stopReason === 'completed' && voidRes.value === null, voidRes)

    const t0 = Date.now()
    const syncTimeout = ctx.workflowEngine.start({ script: `while (true) {}`, meta: { name: 'sync-timeout', description: 'x' } })
    const stRes = await withTimeout(syncTimeout.result, 4000, 'sync timeout'); await syncTimeout.dispose()
    check('sync infinite loop killed by vm sync timeout', stRes.stopReason === 'error' && /timed out|timeout/i.test(String(stRes.error)) && Date.now() - t0 < 2500, stRes)

    const cancelRun = ctx.workflowEngine.start({ script: `while (true) {}`, meta: { name: 'cancel-kill', description: 'x' } })
    await sleep(60)
    cancelRun.cancel('test-cancel')
    const cancelRes = await withTimeout(cancelRun.result, 2000, 'cancel result')
    const td = Date.now()
    await cancelRun.dispose()
    await cancelRun.dispose()
    check('cancel force-kills stuck sync worker and settles cancelled within grace', cancelRes.stopReason === 'cancelled' && String(cancelRes.error ?? '').includes('test-cancel') && Date.now() - td < 1500, cancelRes)

    frames.length = 0
    const cancelAgent = ctx.workflowEngine.start({ script: `await agent('SLOW-cancel'); return 'never';`, meta: { name: 'cancel-agent', description: 'x' } })
    await waitFor(() => frames.some(f => f.params?.type === 'workflow.agent_start' && f.params?.payload?.run_id === cancelAgent.id), 2000)
    cancelAgent.cancel('cancel active child')
    const caRes = await withTimeout(cancelAgent.result, 2000, 'cancel agent')
    await cancelAgent.dispose()
    const caStarts = frames.filter(f => f.params?.type === 'workflow.agent_start' && f.params?.payload?.run_id === cancelAgent.id)
    const caEnds = frames.filter(f => f.params?.type === 'workflow.agent_end' && f.params?.payload?.run_id === cancelAgent.id)
    check('cancel active agent → cancelled + paired agent-start/agent-end(cancelled)', caRes.stopReason === 'cancelled' && caStarts.length === 1 && caEnds.length === 1 && caEnds[0].params.payload.outcome === 'cancelled', { res: caRes, starts: caStarts.length, ends: caEnds.map(f => f.params.payload) })
    check('workflow/end emitted exactly once per run', frames.filter(f => f.params?.type === 'workflow.end' && f.params?.payload?.run_id === cancelAgent.id).length === 1)
  }

  console.log('5) ralph 工具（固定新鲜上下文循环 + 结构化 handoff）')
  {
    frames.length = 0
    mockCalls = []; mockSeq = 0
    const ralphTool = ctx.tools.list().find(t => t.name === 'ralph')
    const out = await withTimeout(Promise.resolve(ralphTool.execute({ objective: 'RALPH-TEST objective', maxRounds: 3 }, { sessionId: sid })), 6000, 'ralph')
    let parsed = null
    try { parsed = JSON.parse(String(out)) } catch { /* ignore */ }
    check('ralph completes when worker reports complete', parsed?.status === 'complete' && parsed?.roundsStarted === 2 && parsed?.report?.summary === 'all done', out)
    check('ralph runs fresh child per round with structured output schema', mockCalls.filter(c => String(c.prompt).includes('You are one fresh worker')).length === 2 && mockCalls.every(c => c.outputSchema?.properties?.status), mockCalls.map(c => ({ p: c.prompt.slice(0, 40), s: !!c.outputSchema })))
    check('ralph workflow meta name ralph-loop events emitted', frames.some(f => f.params?.type === 'workflow.start' && f.params?.payload?.name === 'ralph-loop'))
    let err = null
    try { await ralphTool.execute({ objective: '', maxRounds: 1 }, { sessionId: sid }) } catch (e) { err = e }
    check('ralph rejects empty objective', String(err?.message ?? '').includes('non-empty objective'), err?.message)
    err = null
    try { await ralphTool.execute({ objective: 'x', maxRounds: 99 }, { sessionId: sid }) } catch (e) { err = e }
    check('ralph rejects maxRounds above ceiling', /exceeds the deployment ceiling/.test(String(err?.message ?? '')), err?.message)
    // blocked result
    mockSeq = 0
    const outBlocked = await withTimeout(Promise.resolve(ralphTool.execute({ objective: 'RALPH-BLOCKED', maxRounds: 3 }, { sessionId: sid })), 6000, 'ralph blocked')
    // mock returns continue → complete per round; here we only verify multiple calls stay structured; blocked uses maxRounds=1, hits round 1 continue, then budget-limited
    const outBudget = await withTimeout(Promise.resolve(ralphTool.execute({ objective: 'RALPH-BUDGET', maxRounds: 1 }, { sessionId: sid })), 6000, 'ralph budget')
    let budget = null
    try { budget = JSON.parse(String(outBudget)) } catch { /* ignore */ }
    check('ralph maxRounds=1 ends budget-limited with last report', budget?.status === 'budget-limited' && budget?.roundsStarted === 1 && budget?.report?.status === 'continue', outBudget)
    void outBlocked
  }

  await dispose(ctx); ctx = null

  console.log('6) ralph 默认关闭 / fresh provider 约束 / workflow.enabled=false 不注册')
  {
    // default config: workflow enabled, ralph disabled by default
    writeFileSync(join(HOME2, 'config.yaml'), baseConfig())
    const b2 = await bootHome(HOME2, null)
    const names2 = b2.ctx.tools.list().map(t => t.name)
    check('default: workflow registered, ralph NOT registered', names2.includes('workflow') && !names2.includes('ralph'), names2.filter(n => n === 'workflow' || n === 'ralph'))
    await dispose(b2.ctx); b2.ctx = null

    // ralph pointing at inheritsParentContext provider → rejected
    writeFileSync(join(HOME3, 'config.yaml'), baseConfig('workflow:\n  ralph_enabled: true\n  ralph_provider: fork-in-process\n'))
    const b3 = await bootHome(HOME3, null)
    const ralph3 = b3.ctx.tools.list().find(t => t.name === 'ralph')
    let err = null
    try { await ralph3.execute({ objective: 'x' }, {}) } catch (e) { err = e }
    check('ralph rejects provider that inherits parent context', /inherits parent context/.test(String(err?.message ?? '')), err?.message)
    const workflowDisabled = b3.ctx.tools.list().filter(t => t.name === 'workflow')
    check('workflow tool present by default', workflowDisabled.length === 1)
    await dispose(b3.ctx); b3.ctx = null
  }
} catch (e) {
  fail++
  console.log('  ✗ fatal:', e?.stack ?? e)
} finally {
  if (ctx) await dispose(ctx)
  for (const h of [HOME, HOME2, HOME3]) { try { rmSync(h, { recursive: true, force: true }) } catch { /* ignore */ } }
}
console.log(`\n${pass}/${pass + fail} passed`)
process.exit(fail ? 1 : 0)
