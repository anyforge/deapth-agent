// Smoke: cron unattended approval (approvals.cron_mode=deny blocks immediately without hanging; =approve allows)
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '../packages/boot/app-boot/lib/index.js'
import { LlmAdapter } from '../packages/llm/llm/lib/index.js'

let pass = 0, fail = 0
const check = (n, c, extra) => { if (c) { pass++; console.log(`  ✓ ${n}`) } else { fail++; console.log(`  ✗ ${n}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ''}`) } }

async function runCase(cronMode, command) {
  const home = mkdtempSync(join(tmpdir(), `deapth-cron-approval-${cronMode}-`))
  writeFileSync(join(home, 'config.yaml'),
    `_config_version: 1\nmodel:\n  provider: deepseek\n  model: deepseek-chat\napprovals:\n  mode: manual\n  cron_mode: ${cronMode}\ncron:\n  tick_interval_seconds: 3600\n`)
  process.env.DEAPTH_HOME = home
  const ctx = await boot({ configPath: join(home, 'config.yaml') })
  ctx.gateway.setSink(() => {})
  let toolMessages = []
  class Mock extends LlmAdapter {
    async *stream(options) {
      const toolMsgs = options.messages.filter((m) => m.role === 'tool')
      if (!toolMsgs.length) {
        yield { type: 'tool-call', id: 'tc1', name: 'terminal', args: { command } }
        yield { type: 'finish', reason: 'tool_calls' }
      } else {
        toolMessages = toolMsgs
        yield { type: 'text-delta', text: 'DONE' }
        yield { type: 'finish', reason: 'stop' }
      }
    }
  }
  ctx.llm.registerAdapter(['deepseek'], new Mock())
  const job = (await ctx.cron.create({ name: `approval-${cronMode}`, schedule: 'in 1h', prompt: 'run test command' })).job
  const t0 = Date.now()
  const res = await ctx.cron.runNow(job.id)
  return { res, elapsed: Date.now() - t0, toolText: toolMessages.map((m) => String(m.content)).join('\n'), jobAfter: ctx.cron.getJob(job.id) }
}

const deny = await runCase('deny', 'rm -rf /tmp/deapth-cron-approval-nonexistent')
check('deny: cron job finishes (no approval hang)', deny.res.ok === true && deny.elapsed < 3000, { elapsed: deny.elapsed, res: deny.res.ok })
check('deny: dangerous command blocked immediately with cron_mode message', deny.toolText.includes('BLOCKED') && deny.toolText.includes('no human is present'), deny.toolText.slice(0, 200))
check('deny: job last_status completed', deny.jobAfter.last_status === 'completed')

const approve = await runCase('approve', 'rm -rf /tmp/deapth-cron-approval-nonexistent')
check('approve: cron job finishes', approve.res.ok === true && approve.elapsed < 3000)
check('approve: dangerous command allowed (not blocked)', !approve.toolText.includes('BLOCKED'), approve.toolText.slice(0, 200))

console.log(`\n${pass}/${pass + fail} passed`)
process.exit(fail ? 1 : 0)
