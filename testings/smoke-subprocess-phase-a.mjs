// Smoke: Phase A subprocess seam (ctx.subprocess + ctx.processes + ctx.completions)
// Coverage: bounded output/spill/incomplete-spill deletion on overflow, process-group termination, terminal(background=true),
// process_manage poll/log/wait/kill/ack, notify completion enqueue + gateway drain events, spill path,
// handoff parent-session transfer, states/processes.json lost recovery, subagent approval non-interactive default reject.
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '../packages/boot/app-boot/lib/index.js'
import { LlmAdapter } from '../packages/llm/llm/lib/index.js'

let pass = 0, fail = 0
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name}${extra !== undefined ? ` — ${typeof extra === 'string' ? extra.slice(0, 400) : JSON.stringify(extra)}` : ''}`) }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
async function waitFor(fn, timeout = 5000) { const end = Date.now() + timeout; while (Date.now() < end) { if (await fn()) return true; await sleep(30) } return false }

const home = mkdtempSync(join(tmpdir(), 'deapth-subproc-a-'))
writeFileSync(join(home, 'config.yaml'), `_config_version: 1
model:
  provider: deepseek
  model: deepseek-chat
llm:
  max_retries: 1
  retry_base_delay_ms: 20
  retry_max_delay_ms: 50
  auto_recovery_cycles: 0
cron:
  tick_interval_seconds: 3600
`)
process.env.DEAPTH_HOME = home
let ctx
try {
  ctx = await boot({ configPath: join(home, 'config.yaml') })
  class MockAdapter extends LlmAdapter {
    async *stream(options) {
      const text = (options.messages ?? []).map(m => typeof m.content === 'string' ? m.content : '').join('\n')
      yield { type: 'text-delta', text: text.includes('[background process finished]') ? 'COMPLETION-TURN-OK' : 'ECHO-OK' }
      yield { type: 'finish', reason: 'stop' }
    }
  }
  ctx.llm.registerAdapter(['deepseek'], new MockAdapter())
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
  check('session created for process tests', !!sid, sresp)
  const tools = ctx.tools.list()
  const tool = (name) => tools.find(t => t.name === name)
  const terminal = tool('terminal')
  const processManage = tool('process_manage')
  check('terminal + process_manage tools registered', !!terminal && !!processManage)
  const baseCtx = { sessionId: sid, cwd: join(home, 'workspace', 'default'), workspaceRoot: join(home, 'workspace', 'default'), artifactDir: join(home, 'workspace', 'default', 'artifacts') }

  console.log('1) ctx.subprocess：capture tail + spill + 溢出清理')
  {
    const h1 = ctx.subprocess.spawn({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("A".repeat(200000))'],
      cwd: home, stdout: 'pipe', stderr: 'pipe', detached: true,
      capture: { maxBytes: 10000, spill: { maxBytes: 1000000, dir: join(home, 'spill-test'), name: 'big.log' } },
    })
    const ex1 = await h1.wait()
    const c1 = h1.collected('stdout')
    check('capture exit code 0', ex1.code === 0, ex1)
    check('capture tail bounded + truncated flag', c1.truncated && c1.bytesTotal === 200000 && c1.text.length === 10000, { len: c1.text.length, ...c1 })
    check('spill file holds complete output', !!c1.spillPath && existsSync(c1.spillPath) && statSync(c1.spillPath).size === 200000, c1.spillPath)

    const h2 = ctx.subprocess.spawn({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("B".repeat(200000))'],
      cwd: home, stdout: 'pipe', stderr: 'pipe', detached: true,
      capture: { maxBytes: 10000, spill: { maxBytes: 50000, dir: join(home, 'spill-test'), name: 'over.log' } },
    })
    await h2.wait()
    const c2 = h2.collected('stdout')
    check('oversized spill is discarded (no incomplete file)', !c2.spillPath && !existsSync(join(home, 'spill-test', 'over.log')) && c2.truncated, c2)
  }

  console.log('1b) ctx.subprocess：POSIX PTY')
  if (process.platform !== 'win32') {
    const hp = ctx.subprocess.spawn({ command: '/bin/sh', args: ['-c', 'test -t 1 && echo TTY_OK || echo NO_TTY'], pty: true, cwd: home, stdout: 'pipe', stderr: 'pipe', capture: { maxBytes: 8192 } })
    await hp.wait()
    check('pty=true allocates pseudo-terminal (test -t 1)', hp.collected('stdout').text.includes('TTY_OK'), hp.collected('stdout').text)
    await hp.dispose()
  } else {
    let err = null
    try { ctx.subprocess.spawn({ command: 'cmd', args: ['/c', 'echo hi'], pty: true }) } catch (e) { err = e }
    check('pty=true fails loud on unsupported platform', /SUBPROCESS_PTY_UNSUPPORTED/.test(String(err?.message ?? '')))
  }

  console.log('2) ctx.subprocess：进程组终止（POSIX）')
  if (process.platform !== 'win32') {
    let out = ''
    const h = ctx.subprocess.spawn({
      command: '/bin/sh',
      args: ['-c', 'sleep 30 & echo $!; wait'],
      cwd: home, shell: false, stdout: 'pipe', stderr: 'pipe', detached: true,
    })
    const off = h.onEvent(ev => { if (ev.type === 'stdout') out += ev.chunk.toString('utf8') })
    const got = await waitFor(() => /\d+/.test(out), 3000)
    const childPid = Number((/\d+/.exec(out) ?? [])[0] ?? 0)
    check('grandchild pid captured', got && childPid > 1, out)
    check('grandchild alive before terminate', childPid > 1 && alive(childPid))
    await h.terminate({ graceMs: 500 })
    off()
    await sleep(120)
    check('terminate kills process group (grandchild gone)', childPid > 1 && !alive(childPid), childPid)
  } else {
    console.log('  (skipped on win32)')
  }

  console.log('3) terminal(background=true) + process_manage + CompletionQueue')
  {
    // temporarily suspend gateway drain and verify poll acknowledge suppresses the completion notification
    gw.activeTurnSessions.set(sid, Symbol(sid))
    const out1 = await terminal.execute({ command: 'echo hello-bg; sleep 0.15; echo done-bg', background: true, notify_on_complete: true }, baseCtx)
    let bg1
    try { bg1 = JSON.parse(String(out1)) } catch { /* ignore */ }
    check('terminal background returns session_id', !!bg1?.session_id && bg1.status === 'running', out1)
    const procId = bg1?.session_id
    const w1 = await processManage.execute({ action: 'wait', session_id: procId, timeout: 5 }, baseCtx)
    check('process_manage wait returns exited + output', w1?.status === 'exited' && String(w1.output).includes('done-bg') && w1.exit_code === 0, w1)
    const l1 = await processManage.execute({ action: 'log', session_id: procId.slice(0, 10) }, baseCtx)
    check('process_manage log works with prefix id', l1?.output?.includes('hello-bg'), l1)
    const comp1 = ctx.completions.findBySource('process', procId)
    check('notify completion queued with owner session', !!comp1 && comp1.ownerSessionId === sid, comp1)
    const p1 = await processManage.execute({ action: 'poll', session_id: procId, acknowledge: true }, baseCtx)
    check('poll acknowledge suppresses completion', p1?.completion_reason === 'exited' && ctx.completions.findBySource('process', procId)?.status === 'dropped', p1)
    gw.activeTurnSessions.delete(sid)

    // normal notify: emit background.complete event after drain
    frames.length = 0
    const out2 = await terminal.execute({ command: 'echo notify-bg', background: true, notify_on_complete: true }, baseCtx)
    const bg2 = JSON.parse(String(out2))
    const delivered = await waitFor(() => frames.some(f => f.method === 'event' && f.params?.type === 'background.complete' && f.params?.payload?.task_id === bg2.session_id), 4000)
    const ev = frames.find(f => f.method === 'event' && f.params?.type === 'background.complete' && f.params?.payload?.task_id === bg2.session_id)
    check('gateway drains completion as background.complete event', delivered && ev?.params?.payload?.kind === 'process' && ev.params.payload.session_id === sid, ev)
    const turned = await waitFor(() => frames.some(f => f.method === 'event' && f.params?.type === 'message.complete' && f.params?.payload?.text === 'COMPLETION-TURN-OK'), 5000)
    check('completion result delivered as new turn in owner session', turned && frames.some(f => f.method === 'event' && f.params?.type === 'user/message' && String(f.params?.payload?.content ?? '').includes('[background process finished]')))
    const markedDelivered = await waitFor(() => ctx.completions.findBySource('process', bg2.session_id)?.status === 'delivered', 4000)
    check('completion marked delivered', markedDelivered, ctx.completions.findBySource('process', bg2.session_id)?.status)
    const plist = await processManage.execute({ action: 'list' }, baseCtx)
    check('process_manage list includes background processes', plist?.processes?.some(p => p.session_id === bg2.session_id), plist)
  }

  console.log('4) 后台大输出 spill + kill 进程组 + handoff')
  {
    const bigOut = await terminal.execute({ command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('Z'.repeat(1200000))"`, background: true }, baseCtx)
    const big = JSON.parse(String(bigOut))
    const bw = await processManage.execute({ action: 'wait', session_id: big.session_id, timeout: 10 }, baseCtx)
    const bp = await processManage.execute({ action: 'poll', session_id: big.session_id }, baseCtx)
    check('background large output wait ok', bw?.status === 'exited' && bw.exit_code === 0, bw)
    check('background spill file complete (>=1.2MB)', !!bp?.spill_path && existsSync(bp.spill_path) && statSync(bp.spill_path).size === 1200000, bp)
    check('background rolling buffer bounded', typeof bw.output === 'string' && bw.output.length <= 2000, bw?.output?.length)

    // process group kill via registry
    if (process.platform !== 'win32') {
      const pidFile = join(home, 'grandchild.pid')
      const kout = await terminal.execute({ command: `sh -c 'sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait'`, background: true }, baseCtx)
      const kp = JSON.parse(String(kout))
      const got = await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim().length > 0, 3000)
      const gpid = got ? Number(readFileSync(pidFile, 'utf8').trim()) : 0
      check('grandchild pid written', gpid > 1, gpid)
      const killRes = await processManage.execute({ action: 'kill', session_id: kp.session_id }, baseCtx)
      await sleep(150)
      check('process_manage kill terminates process group', killRes?.status === 'killed' && gpid > 1 && !alive(gpid), { killRes, gpid })
    }

    // handoff: subagent transfers the process to the parent session
    const hout = await terminal.execute({ command: 'sleep 5', background: true }, { ...baseCtx, sessionId: 'child-sess', parentSessionId: 'parent-sess', subagent: true })
    const hp = JSON.parse(String(hout))
    const bad = await processManage.execute({ action: 'handoff', session_id: hp.session_id, data: 'x' }, { ...baseCtx, sessionId: hp.session_id === hp.session_id ? 'other-session' : 'other' })
    check('handoff rejects non-owner session', bad?.success === false, bad)
    const ho = await processManage.execute({ action: 'handoff', session_id: hp.session_id, data: 'serve dev' }, { ...baseCtx, sessionId: 'child-sess', parentSessionId: 'parent-sess', subagent: true })
    check('handoff transfers owner to parent', ho?.success === true && ho.owner_session_id === 'parent-sess', ho)
    const parentList = await processManage.execute({ action: 'list' }, { ...baseCtx, sessionId: 'parent-sess' })
    check('parent sees handed-off process', parentList?.processes?.some(p => p.session_id === hp.session_id), parentList)
    await processManage.execute({ action: 'kill', session_id: hp.session_id }, { ...baseCtx, sessionId: 'parent-sess' })
  }

  console.log('5) 子代理审批：非交互默认拒绝（不挂 pending）')
  {
    const r = await ctx.approval.checkCommand('chmod 777 /tmp/foo', { sessionKey: 'sub-approval-test', gateway: true, subagent: true })
    check('subagent dangerous command denied without pending', r.approved === false && !r.approvalPending && String(r.message ?? '').includes('subagents are non-interactive'), r)
    check('no blocking approval left on subagent session', !ctx.approval.hasBlockingApproval('sub-approval-test'))
    const auto = await ctx.approval.checkExecuteCode('console.log(1)', { sessionKey: 'sub-approval-test', gateway: true, subagent: true })
    check('subagent execute_code denied by default', auto.approved === false && !auto.approvalPending, auto)
  }

  console.log('6) 重启恢复：遗留 running 记录标 lost')
  {
    await ctx.fiber.dispose()
    ctx = undefined
    const home2 = mkdtempSync(join(tmpdir(), 'deapth-subproc-b-'))
    mkdirSync(join(home2, 'states'), { recursive: true })
    writeFileSync(join(home2, 'config.yaml'), '_config_version: 1\nmodel:\n  provider: deepseek\n  model: deepseek-chat\n')
    const stamp = Date.now() - 5000
    writeFileSync(join(home2, 'states', 'processes.json'), JSON.stringify({ version: 1, processes: [{ id: 'proc_deadbeef0001', command: 'sleep 999', sessionKey: 's-old', pid: 1, startedAt: stamp, exited: false, exitCode: null, completionReason: 'exited', terminationSource: '', totalOutputChars: 5, notifyOnComplete: false, handoffNote: '', outputTail: 'hello' }] }, null, 2))
    process.env.DEAPTH_HOME = home2
    const ctx2 = await boot({ configPath: join(home2, 'config.yaml') })
    const rec = ctx2.processes.resolveSession('proc_deadbeef0001')
    check('stale running process marked lost on boot', !!rec && rec.exited && rec.completionReason === 'lost' && rec.terminationSource === 'process.lost', rec && { exited: rec.exited, reason: rec.completionReason, src: rec.terminationSource })
    const rec2 = ctx2.processes.poll('proc_deadbeef0001', false)
    check('lost process pollable with saved tail', rec2?.completion_reason === 'lost' && rec2?.output_preview === 'hello', rec2)
    await ctx2.fiber.dispose()
    rmSync(home2, { recursive: true, force: true })
  }
} catch (e) {
  fail++
  console.log('  ✗ fatal:', e?.stack ?? e)
} finally {
  try { await ctx?.fiber?.dispose?.() } catch { /* ignore */ }
  rmSync(home, { recursive: true, force: true })
}
console.log(`\n${pass}/${pass + fail} passed`)
process.exit(fail ? 1 : 0)
