// Smoke: Phase B2 — durable subagents / restart continue / orphan recovery+auto_resume / background delegate_task unified new turn / prompt.background+btw / fork provider / worktree
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
async function waitFor(fn, timeout = 8000) { const end = Date.now() + timeout; while (Date.now() < end) { if (await fn()) return true; await sleep(40) } return false }
const allText = (messages) => (messages ?? []).map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')).join('\n')
const lastLineFor = (file, id) => {
  let found = null
  if (!existsSync(file)) return null
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try { const o = JSON.parse(line); if (o.id === id) found = o } catch { /* ignore */ }
  }
  return found
}

const HOME1 = mkdtempSync(join(tmpdir(), 'deapth-b2-durable-'))
const HOME2 = mkdtempSync(join(tmpdir(), 'deapth-b2-wt-'))
const HOME3 = mkdtempSync(join(tmpdir(), 'deapth-b2-auto-'))
const REPO = mkdtempSync(join(tmpdir(), 'deapth-b2-repo-'))
const baseConfig = (extra = '') => `_config_version: 1
model:
  provider: deepseek
  model: deepseek-chat
cron:
  tick_interval_seconds: 3600
delegation:
  max_spawn_depth: 1
  oneshot_max_children: 0
  max_concurrent_children: 2
  child_timeout_seconds: 0
${extra}`

let contexts = []
let calls = []
function makeMock(behavior) {
  return class MockAdapter extends LlmAdapter {
    async *stream(options) {
      const text = allText(options.messages)
      const messages = (options.messages ?? []).map(m => ({ role: m.role, content: typeof m.content === 'string' ? m.content.slice(0, 500) : '' }))
      const lastUser = [...(options.messages ?? [])].reverse().find(m => m.role === 'user' && typeof m.content === 'string')?.content ?? ''
      const entry = { text, lastUser, messages }
      calls.push(entry)
      const answer = await behavior({ text, lastUser, messages, options })
      if (typeof answer === 'string') {
        yield { type: 'text-delta', text: answer }
      } else if (answer && typeof answer === 'object') {
        if (answer.reasoning) yield { type: 'reasoning-delta', text: answer.reasoning }
        if (answer.text) yield { type: 'text-delta', text: answer.text }
      }
      yield { type: 'finish', reason: 'stop' }
    }
  }
}
async function bootHome(home, behavior) {
  process.env.DEAPTH_HOME = home
  calls = []
  const ctx = await boot({ configPath: join(home, 'config.yaml') })
  contexts.push(ctx)
  // first clear possible built-in adapter conflicts: no longer use base_url/api_key config, so deepseek is not registered
  ctx.llm.registerAdapter(['deepseek'], new (makeMock(behavior))())
  const frames = []
  ctx.gateway.setSink((line) => { try { frames.push(JSON.parse(line)) } catch { /* ignore */ } })
  const rpc = async (method, params = {}) => {
    const id = `r_${Math.random().toString(36).slice(2)}`
    await ctx.gateway.dispatch({ jsonrpc: '2.0', id, method, params })
    return frames.find(f => f.id === id)
  }
  return { ctx, frames, rpc }
}
const dispose = async (ctx) => { try { await ctx?.fiber?.dispose?.() } catch { /* ignore */ } }

const defaultBehavior = async ({ text, lastUser, options }) => {
  const t = String(lastUser || text)
  const ts = t.trimStart()
  if (ts.startsWith('[Conversation snapshot')) return 'BTW-ANSWER'
  if (ts.startsWith('[Parent session snapshot')) return 'FORK-OK'
  if (ts.startsWith('[background subagent finished]')) return 'PARENT-HANDLED-BG'
  if (ts.startsWith('[background task finished]')) return 'PARENT-HANDLED-SIDE'
  if (t.includes('PERSIST-BASE')) return 'PERSIST-BASE-OK'
  if (t.includes('PERSIST-MORE')) return 'PERSIST-MORE-OK'
  if (t.includes('BG-CHILD-ONE')) return 'CHILD-BG-ONE-OK'
  if (t.includes('BG-CHILD-TWO')) return 'CHILD-BG-TWO-OK'
  if (t.includes('BG-CHILD-TOOL')) return 'CHILD-BG-TOOL-OK'
  if (t.includes('SIDE-SLOW')) {
    for (let i = 0; i < 20; i++) { if (options?.signal?.aborted) return ''; await sleep(50) }
    return 'SLOW-DONE'
  }
  if (t.includes('SIDE-BG-PROMPT')) return 'SIDE-BG-ANSWER'
  if (t.includes('WORKTREE-CHECK')) return 'WORKTREE-OK'
  if (t.includes('AUTO-BASE')) return 'AUTO-BASE-OK'
  if (t.includes('Auto-resume')) return 'RESUMED-OK'
  if (t.includes('PARENT-HISTORY-MARKER')) return 'PARENT-REPLY'
  return 'ECHO-OK'
}

try {
  // ────────────────────────────────────────────────────────────────
  console.log('1) durable ledger + 跨重启 list/tail/continue')
  writeFileSync(join(HOME1, 'config.yaml'), baseConfig('  auto_resume: false\n'))
  let { ctx, frames, rpc } = await bootHome(HOME1, defaultBehavior)
  let sresp = await rpc('session.create', { workspaceId: 'default' })
  const sid1 = sresp?.result?.session_id
  check('parent session created (ctx1)', !!sid1)
  const first = await ctx.delegate.spawn([{ goal: 'persist child', context: 'PERSIST-BASE' }], { parentSessionId: sid1 })
  const childId = /## (delegate-[^\s]+)/.exec(first)?.[1]
  check('foreground spawn ok', !!childId && first.includes('PERSIST-BASE-OK'), first)
  const ledgerFile = join(HOME1, 'states', 'delegations.jsonl')
  check('durable ledger states/delegations.jsonl written', existsSync(ledgerFile) && lastLineFor(ledgerFile, childId)?.status === 'completed', existsSync(ledgerFile) ? lastLineFor(ledgerFile, childId)?.status : 'missing')
  check('child session persisted on disk', existsSync(join(HOME1, 'sessions', childId, 'header.json')) && existsSync(join(HOME1, 'sessions', childId, 'session.jsonl')))
  // append an orphan running record (verify orphan recovery on restart)
  const orphanId = 'delegate-orphan-b2'
  appendFileSync(ledgerFile, JSON.stringify({ v: 1, id: orphanId, goal: 'orphan goal', status: 'running', startedAt: Date.now() - 5000, parentId: sid1, depth: 1, delegationId: 'deleg-orphan', taskIndex: 0, taskCount: 1, role: 'leaf', toolCount: 0, autoAttempts: 0, resumeSpec: { role: 'leaf' } }) + '\n')
  await dispose(ctx)
  contexts = []

  ;({ ctx, frames, rpc } = await bootHome(HOME1, async (args) => {
    if (args.lastUser?.includes('PERSIST-MORE')) return 'PERSIST-MORE-OK'
    return defaultBehavior(args)
  }))
  const recs = ctx.delegate.listRecords()
  const persisted = recs.find(r => r.id === childId)
  check('ledger reloads completed child after restart (offline)', persisted?.status === 'completed' && persisted?.offline === true && persisted?.goal === 'persist child', persisted)
  const orphan = recs.find(r => r.id === orphanId)
  check('orphan running record recovered to interrupted + AUTO_ON_BOOT', orphan?.status === 'interrupted' && orphan?.stopCause === 'gateway_shutdown' && orphan?.resumeMode === 'AUTO_ON_BOOT', orphan)
  check('tail works offline from persisted result/live log', ctx.delegate.tail(childId)?.text?.includes('PERSIST-BASE-OK') === true)
  const rpcList = await rpc('subagent.list', { session_id: sid1 })
  check('subagent.list serves persisted roster after restart', rpcList?.result?.subagents?.some(s => s.goal === 'persist child' && s.status === 'completed'))
  calls = []
  const more = await ctx.delegate.continueChild(childId, 'PERSIST-MORE please', { parentSessionId: sid1 })
  check('continue across restart returns result', more.includes('PERSIST-MORE-OK'), more)
  check('continue across restart rebuilt history from disk', calls.some(c => c.text.includes('PERSIST-BASE-OK') && c.text.includes('PERSIST-MORE')), calls.map(c => c.text.slice(0, 160)))
  check('record offline cleared after continue and persisted', ctx.delegate.listRecords().find(r => r.id === childId)?.offline !== true && lastLineFor(ledgerFile, childId)?.status === 'completed')

  console.log('2) delegate background + CompletionQueue 新 turn')
  const sresp2 = await rpc('session.create', { workspaceId: 'default' })
  const sid2 = sresp2?.result?.session_id
  frames.length = 0
  const handleJson = ctx.delegate.spawnBackground([{ goal: 'BG-CHILD-ONE' }, { goal: 'BG-CHILD-TWO' }], { parentSessionId: sid2, allowedTools: ['skills_list'] })
  let handle = null
  try { handle = JSON.parse(handleJson) } catch { /* ignore */ }
  check('spawnBackground returns immediate handle', handle?.background === true && handle?.task_id?.startsWith('bg-') && handle?.tasks === 2, handleJson)
  const bgChildren = await waitFor(() => ctx.delegate.listRecords().filter(r => r.goal.startsWith('BG-CHILD-') && r.status === 'completed').length >= 2, 6000)
  check('background children completed independently', bgChildren)
  const bgRecs = ctx.delegate.listRecords().filter(r => r.goal.startsWith('BG-CHILD-'))
  check('records carry background + group id', bgRecs.every(r => r.background === true && r.backgroundGroupId === handle.task_id), bgRecs)
  const gotTurns = await waitFor(() => frames.filter(f => f.method === 'event' && f.params?.type === 'message.complete' && f.params?.payload?.text === 'PARENT-HANDLED-BG').length >= 2, 8000)
  const turnCompletes = frames.filter(f => f.method === 'event' && f.params?.type === 'message.complete' && f.params?.payload?.text === 'PARENT-HANDLED-BG')
  check('each subagent result delivered as NEW turn in parent', gotTurns && turnCompletes.length >= 2 && turnCompletes.every(f => f.params.session_id === sid2), turnCompletes.length)
  const parentCalls = calls.filter(c => c.text.includes('[background subagent finished]'))
  check('new turn prompt includes child result + metadata', parentCalls.some(c => c.text.includes('CHILD-BG-ONE-OK') && c.text.includes('BG-CHILD-ONE')) && parentCalls.some(c => c.text.includes('CHILD-BG-TWO-OK')), parentCalls.map(c => c.text.slice(0, 120)))
  const delivered = await waitFor(() => bgRecs.every(r => ctx.completions.findBySource('subagent', r.id)?.status === 'delivered'), 6000)
  check('completion queue entries marked delivered', delivered, bgRecs.map(r => ctx.completions.findBySource('subagent', r.id)?.status))
  // tool schema background=true
  const delegateTool = ctx.tools.list().find(t => t.name === 'delegate_task')
  const toolOut = await delegateTool.execute({ tasks: [{ goal: 'BG-CHILD-TOOL' }], background: true }, { sessionId: sid2, allowedTools: ['skills_list'] })
  let toolHandle = null
  try { toolHandle = JSON.parse(String(toolOut)) } catch { /* ignore */ }
  check('delegate_task tool background=true returns handle', toolHandle?.background === true, toolOut)
  const toolDone = await waitFor(() => ctx.delegate.listRecords().some(r => r.goal === 'BG-CHILD-TOOL' && r.status === 'completed'), 6000)
  check('tool background child completes', toolDone)

  console.log('3) prompt.background / prompt.btw 统一路径（继承/持久化/取消/新 turn）')
  // seed one history entry into the parent session first
  frames.length = 0
  calls = []
  const parentTurn = await rpc('prompt.submit', { session_id: sid2, text: 'PARENT-HISTORY-MARKER' })
  check('parent turn ok', parentTurn?.result?.status === 'started' && frames.some(f => f.params?.type === 'message.complete' && f.params?.payload?.text === 'PARENT-REPLY'), parentTurn)
  const parentSession = ctx.sessions.get(sid2)
  const ph = parentSession?.header
  frames.length = 0
  calls = []
  const bgStart = await rpc('prompt.background', { session_id: sid2, text: 'SIDE-BG-PROMPT' })
  const sideTaskId = bgStart?.result?.task_id
  check('prompt.background returns task handle', !!sideTaskId && bgStart.result.kind === 'background', bgStart)
  const sideComplete = await waitFor(() => frames.some(f => f.params?.type === 'background.complete' && f.params?.payload?.task_id === sideTaskId && f.params?.payload?.text === 'SIDE-BG-ANSWER'), 6000)
  check('background.complete event delivered', sideComplete)
  const sideTurn = await waitFor(() => frames.some(f => f.params?.type === 'message.complete' && f.params?.payload?.text === 'PARENT-HANDLED-SIDE'), 6000)
  check('background prompt result re-enters parent as new turn', sideTurn && calls.some(c => c.text.includes('[background task finished]') && c.text.includes('SIDE-BG-ANSWER')))
  const sideTasksFile = join(HOME1, 'states', 'side-tasks.json')
  check('side task metadata persisted states/side-tasks.json', existsSync(sideTasksFile) && JSON.parse(readFileSync(sideTasksFile, 'utf8')).tasks.some(t => t.task_id === sideTaskId && t.status === 'completed'))
  const sideSessionId = bgStart.result.side_session_id
  const sideHeader = JSON.parse(readFileSync(join(HOME1, 'sessions', sideSessionId, 'header.json'), 'utf8'))
  check('side session inherits profile/workspace/cwd/projectDir/artifactDir/agentPreset',
    sideHeader.origin === 'side' && sideHeader.parentSession === sid2 && sideHeader.profileId === ph?.profileId && sideHeader.workspaceId === ph?.workspaceId && sideHeader.cwd === ph?.cwd && sideHeader.projectDir === ph?.projectDir && sideHeader.artifactDir === ph?.artifactDir, { sideHeader, ph })

  frames.length = 0
  calls = []
  const btwRes = await rpc('prompt.btw', { session_id: sid2, text: 'BTW-Q' })
  const btwTaskId = btwRes?.result?.task_id
  const btwComplete = await waitFor(() => frames.some(f => f.params?.type === 'btw.complete' && f.params?.payload?.task_id === btwTaskId && f.params?.payload?.text === 'BTW-ANSWER'), 6000)
  const btwPayload = frames.find(f => f.params?.type === 'btw.complete' && f.params?.payload?.task_id === btwTaskId)?.params?.payload
  check('btw.complete event with question + answer', !!btwComplete && btwPayload?.question === 'BTW-Q', btwPayload)
  check('btw answer uses parent conversation snapshot', calls.some(c => c.text.includes('PARENT-HISTORY-MARKER') && c.text.includes('PARENT-REPLY') && c.text.includes('BTW-Q')))
  await sleep(300)
  check('btw is side answer only (no new turn)', !frames.some(f => f.params?.type === 'message.complete' && f.params?.payload?.text === 'BTW-ANSWER'))

  frames.length = 0
  calls = []
  const slowRes = await rpc('prompt.background', { session_id: sid2, text: 'SIDE-SLOW' })
  const slowId = slowRes?.result?.task_id
  check('slow background task started', !!slowId)
  await sleep(200)
  const cancelRes = await rpc('background.cancel', { task_id: slowId })
  check('background.cancel marks task cancelled', cancelRes?.result?.status === 'cancelled', cancelRes)
  const cancelEvent = await waitFor(() => frames.some(f => f.params?.type === 'background.complete' && f.params?.payload?.task_id === slowId && f.params?.payload?.status === 'cancelled' && f.params?.payload?.text === '[cancelled]'), 4000)
  check('cancelled task emits background.complete cancelled event', cancelEvent)
  const listBg = await rpc('background.list')
  check('background.list exposes real persisted tasks', listBg?.result?.tasks?.some(t => t.task_id === slowId && t.status === 'cancelled') && listBg.result.tasks.some(t => t.task_id === sideTaskId && t.status === 'completed'))
  await sleep(400)
  check('cancelled background does not start a new turn', !calls.some(c => c.text.includes('[background task finished]') && c.text.includes('SLOW-DONE')))

  console.log('4) fork-in-process provider')
  const forkProv = ctx.subagents.listProviders().find(p => p.id === 'fork-in-process')
  check('fork-in-process provider registered', !!forkProv && forkProv.capabilities.outputSchema === true && forkProv.capabilities.background === true)
  calls = []
  const forkRes = await ctx.subagents.provider('fork-in-process').start({ parentSessionId: sid2, goal: 'fork goal', prompt: 'FORK-Q' })
  check('fork provider runs child', forkRes.status === 'completed' && forkRes.text === 'FORK-OK', forkRes)
  check('fork child receives parent transcript snapshot', calls.some(c => c.text.includes('PARENT-HISTORY-MARKER') && c.text.includes('PARENT-REPLY') && c.text.includes('FORK-Q')), calls.map(c => c.text.slice(0, 160)))
  await sleep(400)
  await dispose(ctx)
  contexts = []

  console.log('5) worktree isolation（默认关闭；开启时建独立 git worktree 并清理）')
  execFileSync('git', ['init', '-q'], { cwd: REPO })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: REPO })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: REPO })
  writeFileSync(join(REPO, 'README.md'), 'hello\n')
  execFileSync('git', ['add', '.'], { cwd: REPO })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: REPO })
  writeFileSync(join(HOME2, 'config.yaml'), baseConfig('  worktree_isolation: true\n'))
  ;({ ctx, frames, rpc } = await bootHome(HOME2, defaultBehavior))
  const wtSresp = await rpc('session.create', { workspaceId: 'default' })
  const wtSid = wtSresp?.result?.session_id
  const wtParent = ctx.sessions.get(wtSid)
  wtParent.header.cwd = REPO
  wtParent.header.projectDir = REPO
  const wtRes = await ctx.delegate.spawn([{ goal: 'WORKTREE-CHECK' }], { parentSessionId: wtSid, allowedTools: ['skills_list'] })
  const wtChildId = /## (delegate-[^\s]+)/.exec(wtRes)?.[1]
  check('worktree child spawn ok', !!wtChildId && wtRes.includes('WORKTREE-OK'), wtRes)
  const wtRec = ctx.delegate.listRecords().find(r => r.id === wtChildId)
  check('record tracks isolated worktree path', !!wtRec?.worktreePath && wtRec.worktreePath.includes('/worktrees/') && wtRec.worktreePath !== REPO, wtRec?.worktreePath)
  const wtHeader = JSON.parse(readFileSync(join(HOME2, 'sessions', wtChildId, 'header.json'), 'utf8'))
  check('child header cwd/projectDir points to worktree', wtHeader.cwd === wtRec.worktreePath && wtHeader.projectDir === wtRec.worktreePath, wtHeader)
  const wl = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: REPO, encoding: 'utf8' })
  check('worktree cleaned up after child completion', !wl.includes(wtRec.worktreePath), wl)
  await dispose(ctx)
  contexts = []

  console.log('6) auto_resume（opt-in；orphan 自动恢复/尝试上限/父会话结束 supersede）')
  writeFileSync(join(HOME3, 'config.yaml'), baseConfig('  auto_resume: true\n'))
  ;({ ctx, frames, rpc } = await bootHome(HOME3, defaultBehavior))
  const autoSresp = await rpc('session.create', { workspaceId: 'default' })
  const autoSid = autoSresp?.result?.session_id
  await rpc('prompt.submit', { session_id: autoSid, text: 'AUTO-PARENT' })
  const autoBase = await ctx.delegate.spawn([{ goal: 'auto child', context: 'AUTO-BASE' }], { parentSessionId: autoSid })
  const autoChildId = /## (delegate-[^\s]+)/.exec(autoBase)?.[1]
  check('auto-resume seed child completed', !!autoChildId && autoBase.includes('AUTO-BASE-OK'), autoBase)
  await dispose(ctx)
  contexts = []
  const autoLedger = join(HOME3, 'states', 'delegations.jsonl')
  const lastAuto = lastLineFor(autoLedger, autoChildId)
  const runningSnap = { ...lastAuto, status: 'running', finishedAt: undefined, autoResume: null, autoAttempts: 0, autoFirstStoppedAt: undefined, autoDeadlineAt: undefined, gaveUpReason: undefined, stopCause: undefined }
  appendFileSync(autoLedger, JSON.stringify(runningSnap) + '\n')
  // attempt limit 2: should not auto-recover
  const cappedId = 'delegate-capped-b2'
  appendFileSync(autoLedger, JSON.stringify({ ...lastAuto, id: cappedId, goal: 'capped goal', status: 'interrupted', finishedAt: Date.now() - 1000, autoResume: 'AUTO_ON_BOOT', autoAttempts: 2, autoFirstStoppedAt: Date.now() - 1000, autoDeadlineAt: Date.now() + 3600000, resumeSpec: { role: 'leaf' } }) + '\n')
  // parent session already ended: supersede
  const superId = 'delegate-superseded-b2'
  appendFileSync(autoLedger, JSON.stringify({ ...lastAuto, id: superId, goal: 'superseded goal', parentId: 'parent-session-gone', status: 'interrupted', finishedAt: Date.now() - 1000, autoResume: 'AUTO_ON_BOOT', autoAttempts: 0, autoFirstStoppedAt: Date.now() - 1000, autoDeadlineAt: Date.now() + 3600000, resumeSpec: { role: 'leaf' } }) + '\n')

  ;({ ctx, frames, rpc } = await bootHome(HOME3, async ({ text, lastUser }) => {
    const t = String(lastUser || text)
    if (t.includes('Auto-resume')) return 'RESUMED-OK'
    if (t.trimStart().startsWith('[background subagent finished]')) return 'PARENT-AUTO-OK'
    return 'ECHO-OK'
  }))
  const resumed = await waitFor(() => ctx.delegate.listRecords().find(r => r.id === autoChildId)?.status === 'completed' && ctx.delegate.listRecords().find(r => r.id === autoChildId)?.autoAttempts === 1, 7000)
  const autoRec = ctx.delegate.listRecords().find(r => r.id === autoChildId)
  check('auto_resume resumes orphan child on boot (attempt counted=1)', resumed && autoRec?.status === 'completed' && autoRec?.autoAttempts === 1, autoRec)
  check('auto-resumed run rebuilt history and got result', calls.some(c => c.text.includes('AUTO-BASE-OK') && c.text.includes('Auto-resume')) && autoRec?.result?.includes('RESUMED-OK'), autoRec?.result?.slice(0, 100))
  const autoTurn = await waitFor(() => frames.some(f => f.params?.type === 'message.complete' && f.params?.payload?.text === 'PARENT-AUTO-OK'), 6000)
  check('auto-resumed result delivered to parent as new turn', autoTurn && calls.some(c => c.text.includes('[background subagent finished]') && c.text.includes('RESUMED-OK')))
  const cappedRec = ctx.delegate.listRecords().find(r => r.id === cappedId)
  check('attempt cap (2) gives up without resume', cappedRec?.status === 'interrupted' && String(cappedRec?.gaveUpReason ?? '').includes('2 automatic attempts') && !calls.some(c => c.text.includes('RESUMED-OK') && false), cappedRec)
  const superRec = ctx.delegate.listRecords().find(r => r.id === superId)
  check('parent session ended → superseded (no resume)', superRec?.status === 'superseded' && String(superRec?.gaveUpReason ?? '').includes('parent session ended'), superRec)
  check('completion queue entry delivered for auto-resumed child', ctx.completions.findBySource('subagent', autoChildId)?.status === 'delivered', ctx.completions.findBySource('subagent', autoChildId)?.status)
} catch (e) {
  fail++
  console.log('  ✗ fatal:', e?.stack ?? e)
} finally {
  for (const c of contexts) await dispose(c)
  for (const h of [HOME1, HOME2, HOME3, REPO]) { try { rmSync(h, { recursive: true, force: true }) } catch { /* ignore */ } }
}
console.log(`\n${pass}/${pass + fail} passed`)
process.exit(fail ? 1 : 0)
