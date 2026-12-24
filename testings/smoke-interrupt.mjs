// Smoke: interrupt chat (agent-loop interruption + gateway session.interrupt + prompt.submit requeue).
// mock LLM: the original message streams slowly over 20 chunks (leaving a window for interruption); messages containing "banana" immediately reply "banana it is.".
// Flow: send session.interrupt {message} during prompt.submit streaming → the current turn soft-interrupts (stops at a chunk boundary)
//   → the gateway consumes _interrupt_message and starts a new turn with the interrupt message → the final reply reflects the interrupt message.
//
// Run: after pnpm build, `node testings/smoke-interrupt.mjs` (from the repo root).
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boot } from '../packages/boot/app-boot/lib/index.js'
import { LlmAdapter } from '../packages/llm/llm/lib/index.js'
import assert from 'node:assert/strict'

const SCRIPT = fileURLToPath(import.meta.url)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const home = mkdtempSync(join(tmpdir(), 'deapth-interrupt-smoke-'))
writeFileSync(join(home, 'config.yaml'), '_config_version: 1\n')
process.env.DEAPTH_HOME = home

async function bootWithMock() {
  const ctx = await boot({ configPath: join(home, 'config.yaml') })

  class MockAdapter extends LlmAdapter {
    async *stream(options) {
      const messages = options.messages ?? []
      const lastUser = [...messages].reverse().find((m) => m.role === 'user')
      const prompt = lastUser?.content ?? ''
      if (prompt.includes('banana')) {
        yield { type: 'text-delta', text: 'banana it is.' }
        yield { type: 'usage', inputTokens: 5, outputTokens: 3 }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      // Original message: slow stream of 20 chunks, leaving a window for interruption (a hard interrupt stops immediately via signal.aborted)
      for (let i = 0; i < 20; i++) {
        if (options.signal?.aborted) return
        yield { type: 'text-delta', text: `${i} ` }
        await sleep(15)
      }
      yield { type: 'usage', inputTokens: 10, outputTokens: 20 }
      yield { type: 'finish', reason: 'stop' }
    }
  }
  ctx.llm.registerAdapter(['default'], new MockAdapter())
  return ctx
}

if (process.argv.includes('--serve')) {
  const ctx = await bootWithMock()
  await ctx.gateway.serve()
  ctx.fiber.dispose()
  process.exit(0)
}

// ── Parent process: spawn --serve and test directly over stdin/stdout pipe ──
const child = spawn(process.execPath, [SCRIPT, '--serve'], { env: process.env })
const frames = []
const rl = createInterface({ input: child.stdout })
let nextId = 1
const pending = new Map()

rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try { msg = JSON.parse(trimmed) } catch { return }
  frames.push(msg)
  if (msg.method !== 'event' && msg.id !== null && msg.id !== undefined) {
    pending.get(msg.id)?.resolve(msg)
  }
})

const waitReady = new Promise((resolve) => {
  const check = () => {
    if (frames.some((f) => f.method === 'event' && f.params?.type === 'gateway.ready')) resolve()
    else setTimeout(check, 10)
  }
  check()
})
await waitReady

const call = (method, params = {}) => {
  const id = nextId++
  const p = new Promise((resolve) => pending.set(id, { resolve }))
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  return p
}

const waitFor = (predicate, timeoutMs = 5000) =>
  new Promise((resolve, reject) => {
    const start = Date.now()
    const check = () => {
      if (predicate()) return resolve()
      if (Date.now() - start > timeoutMs) return reject(new Error('timeout waiting for condition'))
      setTimeout(check, 10)
    }
    check()
  })

const events = () => frames.filter((f) => f.method === 'event').map((f) => f.params)
const byId = (id) => frames.find((f) => f.id === id)

// 1) Send prompt.submit (without await, interrupting during streaming)
const submitId = nextId
const submitPromise = call('prompt.submit', { text: 'count slowly' })

// 2) Wait for at least 2 message.delta (confirming streaming has started), then send the interrupt
await waitFor(() => events().filter((e) => e.type === 'message.delta').length >= 2)

const interruptId = nextId
const interruptPromise = call('session.interrupt', { message: 'stop, banana' })
const interruptResp = await interruptPromise

// 3) prompt.submit should return after the interrupt requeue (once the new turn finishes)
const submitResp = await submitPromise

// End stdin → child process exits
child.stdin.end()
await new Promise((resolve) => child.once('exit', resolve))
rl.close()

// ── Assertions ──
const evs = events()
const types = evs.map((e) => e.type)
const deltas = evs.filter((e) => e.type === 'message.delta').map((e) => e.payload.text)
const starts = evs.filter((e) => e.type === 'message.start')
const completes = evs.filter((e) => e.type === 'message.complete')

// session.interrupt response: interrupt accepted
assert.equal(byId(interruptId).result?.interrupted, true, 'session.interrupt 返回 interrupted:true')
assert.equal(byId(interruptId).result?.status, 'interrupted', 'session.interrupt 返回 status:interrupted')

// The original turn was soft-interrupted: only some chunks streamed out (< 20), not the full run
assert.ok(deltas.length > 0 && deltas.length < 20, `原 turn 被软中断（流出了 ${deltas.length} 个 chunk，应 < 20）`)

// At least two turns: the original turn + the interrupt turn
assert.ok(starts.length >= 2, `有 >= 2 个 message.start（实际 ${starts.length}）`)

// There is an interrupted message.complete (status: interrupted)
assert.ok(
  completes.some((c) => c.payload?.status === 'interrupted'),
  '有 status:interrupted 的 message.complete（原 turn 优雅中断）'
)

// Interrupt turn: the final message.complete reflects the interrupt message
const finalComplete = completes[completes.length - 1]
assert.ok(
  /banana/.test(finalComplete.payload?.text ?? ''),
  `新 turn 用插话消息回复（final message.complete = "${finalComplete.payload?.text}"）`
)

// prompt.submit's final content reflects the interrupt message
assert.ok(/banana/.test(submitResp.result?.content ?? ''), 'prompt.submit content 反映插话消息')
assert.ok(['started', 'streaming'].includes(byId(submitId).result?.status), 'prompt.submit 应答（started/streaming）')

console.log('事件序:', types.join(' → '))
console.log('原 turn 流出 chunk 数:', deltas.length)
console.log('最终回复:', finalComplete.payload?.text)
console.log('SMOKE INTERRUPT OK')
process.exit(0)
