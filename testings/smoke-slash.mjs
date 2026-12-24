// Smoke: slash commands (/sessions /memory /model /usage /cron /approve /deny /help).
// Boot a real kernel via boot() and verify resolve (parsing) and execute (returned text) one by one.
// Run: after pnpm build, `node testings/smoke-slash.mjs` (from the repo root).
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '../packages/boot/app-boot/lib/index.js'
import { Session } from '../packages/core/session-store/lib/index.js'
import { SessionId, SESSION_FORMAT_VERSION } from '../packages/core/session/lib/index.js'
import assert from 'node:assert/strict'

// Temporary DEAPTH_HOME + empty config (no model → agentLoop provider falls back to 'default', model falls back to 'gpt-4o-mini')
const home = mkdtempSync(join(tmpdir(), 'deapth-slash-smoke-'))
writeFileSync(join(home, 'config.yaml'), '_config_version: 1\n')
process.env.DEAPTH_HOME = home

const ctx = await boot({ configPath: join(home, 'config.yaml') })

// Create a session and enter + announce (for /usage, /approve, /deny, /sessions)
const sid = SessionId(`session-slash-smoke-${Date.now()}`)
const session = new Session(sid, {
  version: SESSION_FORMAT_VERSION,
  id: sid,
  createdAt: Date.now(),
  isSeeded: false,
})
ctx.sessions.enter(session)
ctx.sessions.announce(session)

// Inject two events with usage into the session and verify /usage accumulates
session.append('user/message', { content: 'hi' })
session.append(
  'assistant/message',
  { content: 'hello' },
  { usage: { inputTokens: 10, outputTokens: 5, reasoningTokens: 2 } },
)
session.append(
  'assistant/message',
  { content: 'done' },
  { usage: { inputTokens: 20, outputTokens: 8, cacheReadTokens: 3 } },
)

// Create a pending approval item (for /approve)
const pending = await ctx.approval.checkCommand('rm -rf /tmp/deapth-slash-probe', { sessionKey: String(sid), gateway: true })
assert.equal(pending.approvalPending, true, 'checkCommand 挂起待审批')

// ── resolve: each command name → the correct core action ──
const expectAction = async (cmd, action, args = '') => {
  const r = await ctx.slash.resolve(cmd)
  assert.ok(r, `${cmd} 可解析`)
  assert.equal(r.type, 'core', `${cmd} 是 core 命令`)
  assert.equal(r.action, action, `${cmd} action=${action}`)
  assert.equal(r.args, args, `${cmd} args 正确`)
  return r
}

await expectAction('/sessions', 'sessions')
await expectAction('/memory', 'memory')
await expectAction('/memory note to self', 'memory', 'note to self')
await expectAction('/model', 'model')
await expectAction('/usage', 'usage')
await expectAction('/cron', 'cron')
await expectAction('/approve', 'approve')
await expectAction('/approve always', 'approve', 'always')
await expectAction('/deny', 'deny')
await expectAction('/deny all bad idea', 'deny', 'all bad idea')
await expectAction('/help', 'help')

// Non-commands still return null (when no skill matches)
assert.equal(await ctx.slash.resolve('/no-such-cmd-xyz'), null, '未命中命令返回 null')

// ── execute: each command returns the correct text ──
const run = async (cmd) => {
  const r = await ctx.slash.resolve(cmd)
  assert.ok(r, `${cmd} 可解析`)
  return (await ctx.slash.execute(r, session)) ?? ''
}

const sessionsOut = await run('/sessions')
assert.ok(sessionsOut.includes('[/sessions]'), '/sessions 有标题')
assert.ok(sessionsOut.includes(String(sid)), '/sessions 含当前会话 id')

const memoryOut = await run('/memory')
assert.ok(memoryOut.includes('MEMORY:'), '/memory 显示 MEMORY 块')
assert.ok(memoryOut.includes('USER PROFILE:'), '/memory 显示 USER 块')

const memoryAdd = await run('/memory smoke-test entry')
assert.ok(memoryAdd.includes('Added') || memoryAdd.includes('Entry added'), '/memory 带参追加并报告')
const memoryAfter = await run('/memory')
assert.ok(memoryAfter.includes('smoke-test entry'), '/memory 追加后可见')

const modelOut = await run('/model')
assert.ok(modelOut.includes('[/model]') && modelOut.includes('default'), '/model 显示 provider')
assert.ok(modelOut.includes('gpt-4o-mini'), '/model 显示模型名')

const usageOut = await run('/usage')
assert.ok(usageOut.includes('Input: 30'), '/usage 累加 input (10+20)')
assert.ok(usageOut.includes('Output: 13'), '/usage 累加 output (5+8)')
assert.ok(usageOut.includes('Cache read: 3'), '/usage 累加 cache read')
assert.ok(usageOut.includes('Reasoning: 2'), '/usage 累加 reasoning')
assert.ok(usageOut.includes('Total: 48'), '/usage 总量正确 (30+13+3+2)')

const cronOut = await run('/cron')
assert.ok(cronOut.includes('[/cron]'), '/cron 有标题')

const approveOut = await run('/approve')
assert.ok(approveOut.includes('Approved 1'), '/approve 解析 1 个待审批')

// Create another pending approval item for /deny (different patternKey, so it is not short-circuited by the session-level grant from the previous /approve)
const pending2 = await ctx.approval.checkCommand('chmod 777 /tmp/deapth-slash-probe2', { sessionKey: String(sid), gateway: true })
assert.equal(pending2.approvalPending, true, '第二个待审批挂起')
const denyOut = await run('/deny')
assert.ok(denyOut.includes('Denied 1'), '/deny 解析 1 个待审批')

const helpOut = await run('/help')
for (const name of ['/learn', '/compress', '/skills', '/sessions', '/memory', '/model', '/usage', '/cron', '/approve', '/deny', '/help']) {
  assert.ok(helpOut.includes(name), `/help 列出 ${name}`)
}

console.log('resolve 各命令 + execute 返回均通过')
console.log('SMOKE OK')
process.exit(0)
