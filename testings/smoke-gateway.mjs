// Smoke: gateway contract inspired by Hermes (JSON-RPC 2.0 over stdio, tested directly over the pipe).
// drive prompt.submit with a mock LLM adapter (no network) and verify the Hermes event stream
// (gateway.ready handshake · client.capabilities · message.start/message.delta/reasoning.delta/
//   tool.start/tool.complete/session.usage/message.complete）
// + session.list / tools.show / slash.exec / ping methods, event names inspired by the contract.
//
// Two modes:
//   --serve: boot + mock LLM → `ctx.gateway.serve()` (real stdio pipe, for the parent process to test directly over pipe).
//   default: spawn this script as a `--serve` child process, tested directly over stdin/stdout pipe (real stdio pipe).
//
// Run: after pnpm build, `node testings/smoke-gateway.mjs` (from the repo root).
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

// temporary DEAPTH_HOME + empty config (no model → no real LLM adapter registered, agentLoop provider falls back to 'default')
const home = mkdtempSync(join(tmpdir(), 'deapth-gateway-smoke-'))
writeFileSync(join(home, 'config.yaml'), '_config_version: 1\n')
process.env.DEAPTH_HOME = home

async function bootWithMock() {
  const ctx = await boot({ configPath: join(home, 'config.yaml') })

  // mock LLM: the 1st call emits a tool-call (triggering tool activity), the 2nd emits thinking + final text + usage
  class MockAdapter extends LlmAdapter {
    calls = 0
    async *stream() {
      this.calls += 1
      if (this.calls === 1) {
        yield { type: 'text-delta', text: 'Checking. ' }
        yield { type: 'tool-call', id: 'call_1', name: 'smoke_tool', args: { probe: 'x' } }
        yield { type: 'usage', inputTokens: 11, outputTokens: 5 }
        yield { type: 'finish', reason: 'tool_calls' }
      } else {
        yield { type: 'reasoning-delta', text: 'thinking it over' }
        yield { type: 'text-delta', text: 'All done.' }
        yield { type: 'usage', inputTokens: 22, outputTokens: 7, reasoningTokens: 3 }
        yield { type: 'finish', reason: 'stop' }
      }
    }
  }
  ctx.llm.registerAdapter(['default'], new MockAdapter())

  // register a deterministic tool for the mock to call
  ctx.tools.register({
    name: 'smoke_tool',
    description: 'smoke test tool',
    parameters: { type: 'object', properties: { probe: { type: 'string' } } },
    async execute() { return 'smoke-tool-result' },
  })

  return ctx
}

if (process.argv.includes('--serve')) {
  // ── child process: boot + serve (real stdio pipe) ──
  const ctx = await bootWithMock()
  await ctx.gateway.serve()
  ctx.fiber.dispose()
  process.exit(0)
}

// ── parent process: spawn --serve, test directly over stdin/stdout pipe ──
const child = spawn(process.execPath, [SCRIPT, '--serve'], { env: process.env })
const frames = []
const rl = createInterface({ input: child.stdout })
let nextId = 1
const pending = new Map()

rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try { msg = JSON.parse(trimmed) } catch { return } // ignore non-JSON (boot logs, etc.)
  frames.push(msg)
  if (msg.method !== 'event' && msg.id !== null && msg.id !== undefined) {
    pending.get(msg.id)?.resolve(msg)
  }
})

// wait for the gateway.ready handshake frame before sending requests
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

await call('client.capabilities', { server_requests: true })
await call('tools.show')
await call('prompt.submit', { text: 'hi' })
await call('session.list')
await call('slash.exec', { command: '/skills' })
await call('ping')
await call('setup.runtime_check', { provider: 'default' })
await call('session.status', {})
await call('terminal.resize', { cols: 100 })
await call('subagent.roster', {})
await call('agents.list', {})
await call('session.events.stats', {})

// end stdin → serve() loop reads EOF → child exits; read remaining frames
child.stdin.end()
await new Promise((resolve) => child.once('exit', resolve))
rl.close()

// ── assertions ──
const byId = (id) => frames.find((f) => f.id === id)
const events = frames.filter((f) => f.method === 'event').map((f) => f.params)
const types = events.map((e) => e.type)

// handshake: gateway.ready arrives first, payload carries replay_epoch + skin slot
const ready = events.find((e) => e.type === 'gateway.ready')
assert.ok(ready, 'gateway.ready 握手帧存在')
assert.equal(typeof ready.payload?.replay_epoch, 'string', 'gateway.ready 带 replay_epoch')
assert.ok('skin' in ready.payload, 'gateway.ready 带 skin 槽')

// methods
assert.deepEqual(byId(1).result, {}, 'client.capabilities 空应答')
assert.ok(Array.isArray(byId(2).result.sections) && byId(2).result.total > 0, 'tools.show 有 sections')
assert.ok(byId(2).result.sections.flatMap((s) => s.tools).some((t) => t.name === 'smoke_tool'), 'tools.show 含 smoke_tool')
assert.ok(['streaming', 'started'].includes(byId(3).result.status), 'prompt.submit 受理应答（streaming/started）')
assert.ok(byId(3).result.admission_id, 'prompt.submit 带 admission_id')
assert.ok(Array.isArray(byId(4).result.sessions) && byId(4).result.sessions.length >= 1, 'session.list 至少一个会话')
assert.equal(typeof byId(5).result.output, 'string', 'slash.exec 返回 output')
assert.deepEqual(byId(6).result, { pong: true }, 'ping')
const runtimeCheck = byId(7).result
assert.equal(typeof runtimeCheck?.ok, 'boolean', 'setup.runtime_check returns real check shape')
assert.ok(runtimeCheck && 'provider' in runtimeCheck && ('error_code' in runtimeCheck || runtimeCheck.ok === true), 'setup.runtime_check includes provider/result details (no bare stub)')
const statusRes = byId(8).result
assert.equal(typeof statusRes?.output, 'string', 'session.status returns real output text')
assert.ok(statusRes.output.includes('Session:') || /No active session/.test(statusRes.output), 'session.status output describes session')
assert.equal(byId(9).result?.supported, false, 'terminal.resize explicitly reports unsupported')
assert.equal(byId(9).result?.cols, 100, 'terminal.resize echoes requested cols')
assert.ok(Array.isArray(byId(10).result?.sessions), 'subagent.roster returns sessions array')
assert.ok(Array.isArray(byId(11).result?.processes), 'agents.list returns processes array')
assert.equal(byId(12).error?.code, -32601, 'unimplemented RPC returns explicit -32601 (no STUB_RESULTS empty success)')

// Hermes event types (payload nested under params.payload)
for (const t of ['message.start', 'message.delta', 'reasoning.delta', 'tool.start', 'tool.complete', 'session.usage', 'message.complete']) {
  assert.ok(types.includes(t), `有 ${t} 事件`)
}

// event envelope: payload nested (not flattened) + session_id stamped
const delta = events.find((e) => e.type === 'message.delta')
assert.ok(delta.payload && typeof delta.payload.text === 'string', 'message.delta payload 嵌套且带 text')
assert.ok(typeof delta.session_id === 'string' && delta.session_id.length > 0, '事件带 session_id')
assert.equal(delta.text, undefined, 'payload 不平铺（顶层无 text）')

// semantics
const toolStart = events.find((e) => e.type === 'tool.start')
assert.equal(toolStart.payload.name, 'smoke_tool', 'tool.start 工具名')
assert.equal(toolStart.payload.tool_id, 'call_1', 'tool.start 稳定 tool_id')
const toolEnd = events.find((e) => e.type === 'tool.complete')
assert.equal(toolEnd.payload.name, 'smoke_tool', 'tool.complete 工具名')

const tokens = events.filter((e) => e.type === 'message.delta').map((e) => e.payload.text).join('')
assert.ok(tokens.includes('Checking'), 'message.delta 含首轮文本')
assert.ok(tokens.includes('All done'), 'message.delta 含末轮文本')
assert.equal(events.find((e) => e.type === 'reasoning.delta').payload.text, 'thinking it over', 'reasoning.delta 内容')

const usageTick = events.find((e) => e.type === 'session.usage')
assert.ok(usageTick.payload.output_tokens >= 5, 'session.usage 有计费（snake_case）')
const complete = events.find((e) => e.type === 'message.complete')
assert.equal(complete.payload.text, 'All done.', 'message.complete 最终文本')
assert.ok(complete.payload.usage?.output >= 5, 'message.complete.usage（camelCase Usage）')

// ordering (events emitted in real time before message.complete)
assert.ok(types.indexOf('message.start') < types.indexOf('message.delta'), 'message.start 在 message.delta 前')
assert.ok(types.indexOf('tool.start') < types.indexOf('tool.complete'), 'tool.start 在 tool.complete 前')
assert.ok(types.indexOf('message.delta') < types.indexOf('message.complete'), 'message.delta 在 message.complete 前')

console.log('事件序:', types.join(' → '))
console.log('SMOKE OK')
process.exit(0)
