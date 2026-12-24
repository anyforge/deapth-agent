// Smoke: full cron agent task path (KernelWiringService resident ctx fixes inactive context + pinned/skills/context_from)
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '../packages/boot/app-boot/lib/index.js'
import { LlmAdapter } from '../packages/llm/llm/lib/index.js'

let pass = 0, fail = 0
const check = (name, cond, extra) => { if (cond) { pass++; console.log(`  ✓ ${name}`) } else { fail++; console.log(`  ✗ ${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ''}`) } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, timeout = 5000) { const end = Date.now() + timeout; while (Date.now() < end) { if (await fn()) return true; await sleep(50) } return false }

const home = mkdtempSync(join(tmpdir(), 'deapth-cron-agent-'))
writeFileSync(join(home, 'config.yaml'), '_config_version: 1\nmodel:\n  provider: deepseek\n  model: deepseek-chat\ncron:\n  tick_interval_seconds: 3600\n')
process.env.DEAPTH_HOME = home
const ctx = await boot({ configPath: join(home, 'config.yaml') })
ctx.gateway.setSink(() => {})

let lastOptions = null
class MockAdapter extends LlmAdapter {
  async *stream(options) {
    lastOptions = options
    yield { type: 'text-delta', text: 'MOCK-CRON-REPLY ok' }
    yield { type: 'usage', inputTokens: 10, outputTokens: 5 }
    yield { type: 'finish', reason: 'stop' }
  }
}
ctx.llm.registerAdapter(['deepseek'], new MockAdapter())

// 1) agent task triggers on schedule (simulate the tick firing)
const created = await ctx.cron.create({ name: 'agent-job', schedule: 'in 1m', prompt: '请回答 OK', deliver: 'origin' })
check('create agent job', created.ok === true)
const job = created.job
// Move next_run_at into the past
const jobsPath = join(home, 'cron', 'jobs.json')
const raw = JSON.parse(readFileSync(jobsPath, 'utf8'))
raw.find((j) => j.id === job.id).next_run_at = Date.now() - 500
writeFileSync(jobsPath, JSON.stringify(raw, null, 2))
const claimed = await ctx.cron.tick()
check('tick claimed due agent job', claimed === 1, claimed)
await waitFor(() => ctx.cron.listJobs().find((j) => j.id === job.id)?.last_status !== 'running' && ctx.cron.listJobs().find((j) => j.id === job.id)?.last_status !== null)
const after = ctx.cron.listJobs().find((j) => j.id === job.id)
check('agent job ran ok (no inactive-context error)', (after.last_status === 'ok' || after.last_status === 'completed') && !after.last_error, { status: after.last_status, err: after.last_error })
check('LLM actually invoked with prompt', lastOptions?.messages?.some((m) => String(m.content).includes('请回答 OK')))
const hist = ctx.cron.history({ ref: job.id, limit: 5 })
check('execution recorded ok', hist.some((e) => e.status === 'ok' && e.trigger === 'schedule'))
const outDir = join(home, 'cron', 'output', job.id)
check('output saved', existsSync(outDir) && readdirSync(outDir).length > 0 && readFileSync(join(outDir, readdirSync(outDir)[0]), 'utf8').includes('MOCK-CRON-REPLY'))
check('deliver=origin wrote deliveries.db + file', existsSync(join(home, 'cron', 'deliveries.db')) && existsSync(join(home, 'cron', 'deliveries', job.id)))

// 2) pinned: job locks model/provider, agentLoop.run receives the override
ctx.agentLoop.model = 'main-model'
const pinnedJob = (await ctx.cron.create({ name: 'pinned-job', schedule: 'in 2m', prompt: 'pinned run', pinned: true })).job
check('pinned job captured current model', pinnedJob.pinned === true && pinnedJob.model === 'main-model', { model: pinnedJob.model, provider: pinnedJob.provider })
const runRes = await ctx.cron.runNow(pinnedJob.id)
check('runNow agent job ok', runRes.ok === true, runRes)

// 3) skills preload + context_from
mkdirSync(join(home, 'skills', 'cron-skill'), { recursive: true })
writeFileSync(join(home, 'skills', 'cron-skill', 'SKILL.md'), '---\nname: cron-skill\ndescription: test skill\n---\n\nSKILL-BODY-MARKER do things')
const ctxJob = (await ctx.cron.create({ name: 'ctx-job', schedule: 'in 2m', prompt: 'use context', skills: ['cron-skill'], context_from: [job.id] })).job
lastOptions = null
await ctx.cron.runNow(ctxJob.id)
const sysOrUser = (lastOptions?.messages ?? []).map((m) => String(m.content)).join('\n')
check('skills preloaded into prompt', sysOrUser.includes('SKILL-BODY-MARKER'))
check('context_from injected latest output', sysOrUser.includes('MOCK-CRON-REPLY'))

// 4) enabled_toolsets narrows the tools
const toolsJob = (await ctx.cron.create({ name: 'tools-job', schedule: 'in 2m', prompt: 'x', enabled_toolsets: ['cronjob'] })).job
lastOptions = null
await ctx.cron.runNow(toolsJob.id)
const toolNames = (lastOptions?.tools ?? []).map((t) => t.name)
check('enabled_toolsets narrows tools', toolNames.every((n) => n === 'cronjob_manage') && toolNames.length >= 1, toolNames)

// 5) zombie running reclamation (running left by a previous process that exited midway)
const stale = (await ctx.cron.create({ name: 'stale-job', schedule: 'in 1h', no_agent: true, script: 'echo never' })).job
{
  const jobsPath2 = join(home, 'cron', 'jobs.json')
  const all = JSON.parse(readFileSync(jobsPath2, 'utf8'))
  const row = all.find((j) => j.id === stale.id)
  row.last_status = 'running'
  row.last_run_at = Date.now() - 20 * 60 * 1000
  writeFileSync(jobsPath2, JSON.stringify(all, null, 2))
}
await ctx.cron.tick()
const recovered = ctx.cron.listJobs().find((j) => j.id === stale.id)
check('stale running job recovered to error', recovered.last_status === 'error' && String(recovered.last_error).includes('stale'), recovered)
check('stale recovery recorded execution', ctx.cron.history({ ref: stale.id, limit: 5 }).some((e) => e.error?.includes('stale')))

console.log(`\n${pass}/${pass + fail} passed`)
process.exit(fail ? 1 : 0)
