// Smoke: gateway WebSocket server (ticket subprotocol handshake + JSON-RPC ping/runtime.describe round-trip).
// in-process boot (mock LLM) → `ctx.gateway.serveWs()` → dial with the global WebSocket client (with ticket subprotocol)
// → ping / runtime.describe / tools.show round-trip assertions → close.
// Run: after pnpm build, `node testings/smoke-gateway-ws.mjs` (from the repo root).
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { boot } from '../packages/boot/app-boot/lib/index.js'
import { LlmAdapter } from '../packages/llm/llm/lib/index.js'

const home = mkdtempSync(join(tmpdir(), 'deapth-gateway-ws-smoke-'))
writeFileSync(join(home, 'config.yaml'), '_config_version: 1\n')
process.env.DEAPTH_HOME = home

const ctx = await boot({ configPath: join(home, 'config.yaml') })
class MockAdapter extends LlmAdapter {
  async *stream() {
    yield { type: 'text-delta', text: 'ok' }
    yield { type: 'finish', reason: 'stop' }
  }
}
ctx.llm.registerAdapter(['default'], new MockAdapter())
ctx.tools.register({ name: 'smoke_tool', description: 'x', parameters: { type: 'object', properties: {} }, async execute() { return 'r' } })

const grantFile = join(home, 'grant.json')
const ws = await ctx.gateway.serveWs({ grantFile })

// read grant file → url + protocols (including ticket)
const grant = JSON.parse(readFileSync(grantFile, 'utf8'))
assert.equal(typeof grant.url, 'string', 'grant 有 url')
assert.ok(Array.isArray(grant.protocols) && grant.protocols.length === 2, 'grant 有 protocols（协议 + ticket）')
assert.ok(grant.protocols[0] === 'deapth-gateway-v1', 'protocol 名借鉴')
assert.ok(grant.protocols[1].startsWith('deapth-gateway-ticket.'), 'ticket 子协议前缀')

// dial with native WebSocket (with subprotocol)
const socket = new WebSocket(grant.url, grant.protocols)
const frames = []
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('connect timeout')), 5000)
  socket.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
  socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('connect error')) }, { once: true })
})
socket.addEventListener('message', ev => frames.push(JSON.parse(String(ev.data))))

const waitFor = (pred, ms = 5000) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('wait timeout')), ms)
  const check = () => { if (pred()) { clearTimeout(timer); resolve() } else setTimeout(check, 10) }
  check()
})

// handshake: the gateway.ready event frame should arrive first
await waitFor(() => frames.some(f => f.method === 'event' && f.params?.type === 'gateway.ready'))
assert.ok(true, 'gateway.ready 事件帧到达')

// ping round-trip
const call = (method, params = {}) => {
  const id = `r${frames.length}_${Date.now()}`
  const p = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no reply for ${method}`)), 5000)
    const orig = frames.length
    const check = () => {
      const hit = frames.slice(orig).find(f => f.id === id)
      if (hit) { clearTimeout(timer); resolve(hit) } else setTimeout(check, 10)
    }
    check()
  })
  socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
  return p
}

const ping = await call('ping')
assert.deepEqual(ping.result, { pong: true }, 'ping → pong 往返')

const describe = await call('runtime.describe')
assert.ok(describe.result && Array.isArray(describe.result.capabilities), 'runtime.describe 有 capabilities')
assert.ok(describe.result.session_create?.sources?.includes('tui'), 'runtime.describe session_create.sources 含 tui')

const tools = await call('tools.show')
assert.ok(Array.isArray(tools.result.sections) && tools.result.total > 0, 'tools.show 有 sections')

// a malicious ticket should be rejected (401)
const bad = new WebSocket(grant.url, ['deapth-gateway-v1', 'deapth-gateway-ticket.wrong'])
await new Promise(resolve => {
  bad.addEventListener('error', () => resolve(), { once: true })
  bad.addEventListener('close', () => resolve(), { once: true })
  setTimeout(resolve, 1000)
})
assert.ok(bad.readyState === WebSocket.CLOSED || bad.readyState === WebSocket.CLOSING, '错误 ticket 被拒（连接未 OPEN）')

socket.close()
await ws.close()
ctx.fiber.dispose()
rmSync(home, { recursive: true, force: true })

console.log('gateway.ready + ping 往返 + runtime.describe + tools.show + 错误 ticket 拒绝 → SMOKE WS OK')
process.exit(0)
