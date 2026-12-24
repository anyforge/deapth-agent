// Smoke: cron wrap-up (tools via ctx.cron / cross-process lock single trigger / cancel / history / missed) + gateway extension RPC + events + watcher
// Run: after pnpm build, `node testings/smoke-cron-gateway.mjs`
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '../packages/boot/app-boot/lib/index.js'

let pass = 0
let fail = 0
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ''}`) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, timeout = 4000) {
  const end = Date.now() + timeout
  while (Date.now() < end) { if (await fn()) return true; await sleep(60) }
  return false
}

const home = mkdtempSync(join(tmpdir(), 'deapth-cron-gw-smoke-'))
writeFileSync(join(home, 'config.yaml'), '_config_version: 1\nmodel:\n  provider: deepseek\n  model: deepseek-chat\n  api_key: sk-test-secret-should-be-redacted\ncron:\n  tick_interval_seconds: 3600\n')
process.env.DEAPTH_HOME = home
const ctx = await boot({ configPath: join(home, 'config.yaml') })
const tool = ctx.tools.get('cronjob_manage')
check('cronjob_manage tool registered', !!tool)

console.log('1) cron 工具走 ctx.cron（create/list/run/history）+ 变更事件')
const gw = ctx.gateway
const frames = []
gw?.setSink?.((line) => { try { frames.push(JSON.parse(line)) } catch { /* ignore */ } })
let r = await tool.execute({ action: 'create', name: 'echo-job', schedule: 'in 1h', no_agent: true, script: 'echo hello-cron' })
check('tool create script job', String(r).includes('Created cron job'), r)
let jobs = ctx.cron.listJobs()
const echoJob = jobs.find((j) => j.name === 'echo-job')
check('job persisted via cron service', !!echoJob && echoJob.no_agent === true)
check('cron.changed event emitted on create', frames.some((f) => f?.params?.type === 'cron.changed'))
const listOut = String(await tool.execute({ action: 'list' }))
check('tool list shows job', listOut.includes(echoJob.id))
const runOut = String(await tool.execute({ action: 'run', job_id: echoJob.id }))
check('tool run executes script (was not_wired before)', runOut.includes('hello-cron') && !runOut.includes('not_wired'), runOut.slice(0, 200))
const afterRun = ctx.cron.listJobs().find((j) => j.id === echoJob.id)
check('job last_status=completed after manual run of one-shot', afterRun.last_status === 'completed')
const histOut = String(await tool.execute({ action: 'history', job_id: echoJob.id }))
check('tool history shows execution', histOut.includes('ok') && histOut.includes('echo-job'))
check('execution appended to executions.jsonl', ctx.cron.history({ ref: echoJob.id, limit: 5 }).length >= 1)

console.log('2) 跨进程单触发（并发 tick 只领取一次）')
r = await tool.execute({ action: 'create', name: 'tick-job', schedule: '1m', no_agent: true, script: 'echo tick-run' })
const tickJob = ctx.cron.listJobs().find((j) => j.name === 'tick-job')
const jobsPath = join(home, 'cron', 'jobs.json')
const rawJobs = JSON.parse(readFileSync(jobsPath, 'utf8'))
rawJobs.find((j) => j.id === tickJob.id).next_run_at = Date.now() - 500
writeFileSync(jobsPath, JSON.stringify(rawJobs, null, 2))
const [c1, c2] = await Promise.all([ctx.cron.tick(), ctx.cron.tick()])
check('two concurrent ticks claim only one run', c1 + c2 === 1, [c1, c2])
await waitFor(() => ctx.cron.history({ ref: tickJob.id, limit: 10 }).filter((e) => e.trigger === 'schedule').length >= 1)
const tExecs = ctx.cron.history({ ref: tickJob.id, limit: 10 }).filter((e) => e.trigger === 'schedule')
check('exactly one scheduled execution recorded', tExecs.length === 1, tExecs.length)
const tickAfter = ctx.cron.listJobs().find((j) => j.id === tickJob.id)
check('next_run_at advanced after claim', tickAfter.next_run_at > Date.now())

console.log('3) 取消在途 script 任务 + 一次性过期 missed')
r = await tool.execute({ action: 'create', name: 'sleep-job', schedule: 'in 1h', no_agent: true, script: 'sleep 5' })
const sleepJob = ctx.cron.listJobs().find((j) => j.name === 'sleep-job')
const runPromise = ctx.cron.runNow(sleepJob.id)
await sleep(250)
const cancelRes = await ctx.cron.cancel(sleepJob.id)
check('cancel finds running job', cancelRes.ok === true, cancelRes)
const runRes = await runPromise
check('cancelled job reports cancelled status', runRes.status === 'cancelled' || runRes.message?.includes('cancelled'), runRes)
check('cancel recorded in history', ctx.cron.history({ ref: sleepJob.id, limit: 5 }).some((e) => e.status === 'cancelled'))

r = await tool.execute({ action: 'create', name: 'old-oneshot', schedule: '2020-01-01T00:00:00Z', no_agent: true, script: 'echo never' })
const oldJob = ctx.cron.listJobs().find((j) => j.name === 'old-oneshot')
await ctx.cron.tick()
await waitFor(() => ctx.cron.history({ ref: oldJob.id, limit: 5 }).some((e) => e.status === 'missed'))
check('expired one-shot marked missed with execution record', ctx.cron.history({ ref: oldJob.id, limit: 5 }).some((e) => e.status === 'missed') && ctx.cron.listJobs().find((j) => j.id === oldJob.id).last_status === 'missed')

console.log('4) 网关扩展 RPC')
const captured = []
frames.length = 0
let rid = 100
const rpc = async (method, params = {}) => {
  frames.length = 0
  const id = ++rid
  await gw.dispatch({ jsonrpc: '2.0', id, method, params })
  const res = frames.find((f) => f.id === id)
  return res
}
let resp = await rpc('cron.manage', { action: 'list' })
check('cron.manage list', Array.isArray(resp?.result?.jobs) && resp.result.jobs.length >= 4)
resp = await rpc('cron.manage', { action: 'create', name: 'rpc-job', schedule: 'in 2h', script: 'echo rpc', no_agent: true })
check('cron.manage create', resp?.result?.ok === true && !!resp.result.job?.id, resp?.result)
resp = await rpc('cron.status')
check('cron.status counts/executions', resp?.result?.ok === true && resp.result.count >= 5 && Array.isArray(resp.result.executions))
resp = await rpc('cron.manage', { action: 'history', job_id: echoJob.id })
check('cron.manage history', resp?.result?.ok === true && resp.result.executions.length >= 1)
resp = await rpc('config.show')
check('config.show redacts secrets', resp?.result?.config && !JSON.stringify(resp.result).includes('sk-test-secret-should-be-redacted') && JSON.stringify(resp.result).includes('[REDACTED]'))
resp = await rpc('tools.list')
check('tools.list', Array.isArray(resp?.result?.tools) && resp.result.tools.some((t) => t.name === 'cronjob_manage'))
resp = await rpc('toolsets.list')
check('toolsets.list', Array.isArray(resp?.result?.toolsets) && resp.result.toolsets.length > 0)
resp = await rpc('i18n.languages')
check('i18n.languages', resp?.result?.languages?.includes('en') && resp.result.languages.includes('zh'))
resp = await rpc('i18n.catalog')
check('i18n.catalog has messages', resp?.result?.messages && Object.keys(resp.result.messages).length > 0)
resp = await rpc('learning.list')
check('learning.list', Array.isArray(resp?.result?.lessons))
resp = await rpc('model.options')
check('model.options lists providers', Array.isArray(resp?.result?.providers) && resp.result.providers.some((p) => p.name === 'deepseek'))
resp = await rpc('prompt.history.add', { text: 'hello history' })
check('prompt.history.add', resp?.result?.ok === true)
resp = await rpc('prompt.history.list', { limit: 5 })
check('prompt.history.list', resp?.result?.entries?.some((e) => e.text === 'hello history'))
resp = await rpc('plugins.manage', { action: 'list' })
check('plugins.manage list', Array.isArray(resp?.result?.plugins))
resp = await rpc('machine.facts')
check('machine.facts', resp?.result?.platform && typeof resp.result.cpus === 'number')
resp = await rpc('usage.bars')
check('usage.bars', Array.isArray(resp?.result?.bars) && resp.result.bars.length === 4)
resp = await rpc('rollback.list')
check('rollback.list', Array.isArray(resp?.result?.checkpoints))
resp = await rpc('session.create', {})
const sid = resp?.result?.session_id
check('session.create still works', !!sid)
resp = await rpc('session.events.since', { session_id: sid, after_seq: -1 })
check('session.events.since returns replay buffer', resp?.result && typeof resp.result.latest_seq === 'number' && Array.isArray(resp.result.events))
resp = await rpc('image.attach_bytes', { session_id: sid, data_base64: Buffer.from('hello-img').toString('base64'), mime_type: 'image/png', name: 'shot.png' })
check('image.attach_bytes saves file', resp?.result?.attached === true && resp.result.path && resp.result.size === 9, resp?.result)
resp = await rpc('mcp.servers.list')
check('mcp.servers.list', resp?.result?.ok === true && Array.isArray(resp.result.servers))

console.log('5) watcher 推送变更事件')
frames.length = 0
await rpc('ping') // clear capture helper writes; now use raw sink capture
frames.length = 0
await sleep(100)
writeFileSync(join(home, 'config.yaml'), readFileSync(join(home, 'config.yaml'), 'utf8') + '\n# touched\n')
const sawConfigChange = await waitFor(() => frames.some((f) => f?.params?.type === 'config.changed'), 4500)
check('config.changed emitted by watcher', sawConfigChange)
if (ctx.cron && typeof ctx.cron.pause === 'function') {
  frames.length = 0
  const p = ctx.cron.listJobs()[0]
  await ctx.cron.pause(p.id)
  check('cron.changed emitted on pause', frames.some((f) => f?.params?.type === 'cron.changed'))
}

console.log(`\n${pass}/${pass + fail} passed`)
process.exit(fail ? 1 : 0)
