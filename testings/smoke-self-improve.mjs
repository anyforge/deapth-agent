// Smoke: self-improvement (background review → lessons persisted → injected into system prompt → learning graph).
// mock LLM distinguishes "review calls" (system prompt contains "reviewing a conversation") from normal turns,
// verifying that the afterTurn background-review path does not depend on a real network.
// Run: after pnpm build, `node testings/smoke-self-improve.mjs` (from the repo root).
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { boot } from '../packages/boot/app-boot/lib/index.js'
import { LlmAdapter } from '../packages/llm/llm/lib/index.js'

const home = mkdtempSync(join(tmpdir(), 'deapth-self-improve-smoke-'))
// Per config.example.yaml: leave self_improve's provider/model empty = reuse the main provider/model.
// (previously this was "" passed straight to llm.stream → adapter not found → review silently failed.)
writeFileSync(
  join(home, 'config.yaml'),
  '_config_version: 1\nmodel:\n  provider: deepseek\n  model: deepseek-chat\n' +
    'self_improve:\n  enabled: true\n  provider: ""\n  model: ""\n',
)
process.env.DEAPTH_HOME = home

const ctx = await boot({ configPath: join(home, 'config.yaml') })

let reviewCalls = 0
let reviewProvider = ''
let reviewModel = ''
class MockAdapter extends LlmAdapter {
  async *stream(options) {
    const sys = options.messages.find((m) => m.role === 'system')?.content ?? ''
    if (sys.includes('reviewing a conversation')) {
      reviewCalls++
      reviewProvider = options.provider
      reviewModel = options.model
      yield {
        type: 'text-delta',
        text: '{"lessons":[{"category":"smoke-test","text":"When the user asks for a smoke test, drive the built-in mock adapter path instead of hitting the network.","related":[]}]}',
      }
      yield { type: 'finish', reason: 'stop' }
      return
    }
    yield { type: 'text-delta', text: 'Done.' }
    yield { type: 'finish', reason: 'stop' }
  }
}
ctx.llm.registerAdapter(['deepseek'], new MockAdapter())

ctx.selfImprove.afterTurn('USER: please run the smoke test\nASSISTANT: Done.')
for (let i = 0; i < 40 && (await ctx.selfImprove.lessons()).length === 0; i++) {
  await new Promise((r) => setTimeout(r, 50))
}

const lessons = await ctx.selfImprove.lessons()
assert.equal(reviewCalls, 1, '后台审查调用了 LLM')
assert.equal(reviewProvider, 'deepseek', 'provider 留空时沿用主 provider')
assert.equal(reviewModel, 'deepseek-chat', 'model 留空时沿用主 model')
assert.equal(lessons.length, 1, '落盘 1 条教训')
assert.equal(lessons[0].category, 'smoke-test')

const lessonsDir = join(home, 'skills', 'self-improve')
assert.ok(existsSync(lessonsDir), 'lessons 目录已落盘')
const files = readdirSync(lessonsDir, { recursive: true }).map(String)
assert.ok(files.some(f => f.endsWith('SKILL.md')), 'lessons SKILL.md 已落盘')
assert.ok(files.some(f => { try { return f.endsWith('SKILL.md') && readFileSync(join(lessonsDir, f), 'utf8').includes('smoke-test') } catch { return false } }))

// inject system prompt
const block = await ctx.selfImprove.buildLessonsContext()
assert.ok(block.includes('smoke-test'), 'buildLessonsContext 渲染教训')
const sp = await ctx.systemPrompt.buildSystemPrompt()
assert.ok(sp.includes('smoke test'), 'system prompt 含教训')

// learning graph
const graph = await ctx.selfImprove.buildLearningGraph()
assert.equal(graph.stats.nodes, 1)
assert.equal(graph.stats.agentCreated, 1)

// cadence inspired by Hermes: normal turns do not trigger; only after 10 user turns or 15 tool iterations accumulated
const beforeCadence = reviewCalls
ctx.selfImprove.afterTurn('USER: turn 1\nASSISTANT: ok', { sessionId: 'cadence-session', toolIterations: 1 })
await new Promise((r) => setTimeout(r, 80))
assert.equal(reviewCalls, beforeCadence, '单轮不应触发背景审查（借鉴 Hermes 节流）')
for (let i = 0; i < 9; i++) ctx.selfImprove.afterTurn('USER: next\nASSISTANT: ok', { sessionId: 'cadence-session', toolIterations: 1 })
for (let i = 0; i < 40 && reviewCalls === beforeCadence; i++) await new Promise((r) => setTimeout(r, 50))
await new Promise((r) => setTimeout(r, 200))
assert.equal(reviewCalls, beforeCadence + 1, '第 10 个用户 turn 达到 nudge_interval 触发一次')
console.log('self-improve: cadence (10 turns / 15 tool iterations) aligned with Hermes')
console.log('self-improve: review → SKILL.md → system prompt → graph 全链路通过')
console.log('SMOKE OK')
ctx.fiber.dispose?.()
process.exit(0)
