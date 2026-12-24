// Smoke: TUI bootstrap full path — spawn the TS gateway (serve-gateway.mjs --ws) + read grant + dial with native WebSocket + ping round-trip.
// Coverage: bootstrapLocalGateway spawn/read-grant/singleton reuse; gateway WS server ticket handshake + JSON-RPC.
// Run: after pnpm build, `node testings/smoke-tui-bootstrap.mjs` (from the repo root).
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { bootstrapLocalGateway } from '../apps/deapth-tui/lib/localGatewayBootstrap.js'

const home = mkdtempSync(join(tmpdir(), 'deapth-tui-bootstrap-smoke-'))
writeFileSync(join(home, 'config.yaml'), '_config_version: 1\n')
process.env.DEAPTH_HOME = home

// 1) First spawn + read grant
const grant = await bootstrapLocalGateway(true, false)
assert.equal(typeof grant.url, 'string', 'bootstrap 返回 url')
assert.ok(grant.url.startsWith('ws://127.0.0.1:'), 'url 是本地 ws 地址')
assert.ok(Array.isArray(grant.protocols) && grant.protocols.length === 2, 'protocols = [协议, ticket]')
assert.equal(grant.protocols[0], 'deapth-gateway-v1', '协议名借鉴')
assert.ok(grant.protocols[1].startsWith('deapth-gateway-ticket.'), 'ticket 子协议前缀')
assert.equal(typeof grant.profile_id, 'string', 'profile_id 存在')
assert.equal(typeof grant.instance_id, 'string', 'instance_id 存在')

// 2) Singleton reuse: the second call (recover) should return the same grant (child process still alive)
const grant2 = await bootstrapLocalGateway(false, true)
assert.equal(grant2.url, grant.url, '复用同一 url')
assert.deepEqual(grant2.protocols, grant.protocols, '复用同一 ticket')

// 3) Dial + ping round-trip
const socket = new WebSocket(grant.url, grant.protocols)
await new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('connect timeout')), 5000)
  socket.addEventListener('open', () => { clearTimeout(t); resolve() }, { once: true })
  socket.addEventListener('error', () => { clearTimeout(t); reject(new Error('connect error')) }, { once: true })
})

const frames = []
socket.addEventListener('message', ev => frames.push(JSON.parse(String(ev.data))))

const waitFor = (pred, ms = 5000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('wait timeout')), ms)
  const check = () => { if (pred()) { clearTimeout(t); resolve() } else setTimeout(check, 10) }
  check()
})

await waitFor(() => frames.some(f => f.method === 'event' && f.params?.type === 'gateway.ready'))

const id = 'ping_1'
const pong = new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('ping timeout')), 5000)
  const check = () => {
    const hit = frames.find(f => f.id === id)
    if (hit) { clearTimeout(t); resolve(hit) } else setTimeout(check, 10)
  }
  check()
})
socket.send(JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' }))
const reply = await pong
assert.deepEqual(reply.result, { pong: true }, 'ping → pong 往返')

// runtime.describe (the first thing the TUI client calls after connecting)
const did = 'describe_1'
const desc = new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('describe timeout')), 5000)
  const check = () => {
    const hit = frames.find(f => f.id === did)
    if (hit) { clearTimeout(t); resolve(hit) } else setTimeout(check, 10)
  }
  check()
})
socket.send(JSON.stringify({ jsonrpc: '2.0', id: did, method: 'runtime.describe' }))
const dreply = await desc
assert.ok(dreply.result?.session_create?.sources?.includes('tui'), 'runtime.describe session_create.sources 含 tui')

socket.close()
rmSync(home, { recursive: true, force: true })

console.log('bootstrap spawn + grant + 单例复用 + WS ping 往返 + runtime.describe → SMOKE TUI BOOTSTRAP OK')
process.exit(0)
