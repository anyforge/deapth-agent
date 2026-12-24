// Smoke: citation sources + file list — mock LLM calls write_file (with path) + web_search (results with URLs),
// asserts that message.complete's payload carries the deduplicated `files` + `sources`.
// Run: after pnpm build, `node testings/smoke-citation-files.mjs` (from the repo root).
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

const home = mkdtempSync(join(tmpdir(), 'deapth-citation-smoke-'))
writeFileSync(join(home, 'config.yaml'), '_config_version: 1\n')
process.env.DEAPTH_HOME = home

async function bootWithMock() {
  const ctx = await boot({ configPath: join(home, 'config.yaml') })

  class MockAdapter extends LlmAdapter {
    calls = 0
    async *stream() {
      this.calls += 1
      if (this.calls === 1) {
        yield { type: 'tool-call', id: 'call_w', name: 'write_file', args: { path: '/tmp/a.txt', content: 'x' } }
        yield { type: 'tool-call', id: 'call_s', name: 'web_search', args: { queries: ['deapth'] } }
        yield { type: 'finish', reason: 'tool_calls' }
      } else {
        yield { type: 'text-delta', text: 'Done, see sources.' }
        yield { type: 'finish', reason: 'stop' }
      }
    }
  }
  ctx.llm.registerAdapter(['default'], new MockAdapter())

  // replace the built-in same-named tools with mock implementations (citation extraction only recognizes real tool names like write_file / web_search)
  const toolMap = (ctx.tools).tools
  if (toolMap instanceof Map) {
    toolMap.set('write_file', {
      name: 'write_file',
      description: 'write a file',
      parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } },
      async execute() { return 'wrote' },
    })
    toolMap.set('web_search', {
      name: 'web_search',
      description: 'search the web',
      parameters: { type: 'object', properties: { queries: { type: 'array', items: { type: 'string' } } } },
      async execute() { return 'result: https://example.com/a and https://example.com/a (dup) and https://example.com/b' },
    })
  }

  return ctx
}

if (process.argv.includes('--serve')) {
  const ctx = await bootWithMock()
  await ctx.gateway.serve()
  ctx.fiber.dispose()
  process.exit(0)
}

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

await new Promise((resolve) => {
  const check = () => {
    if (frames.some((f) => f.method === 'event' && f.params?.type === 'gateway.ready')) resolve()
    else setTimeout(check, 10)
  }
  check()
})

const call = (method, params = {}) => {
  const id = nextId++
  const p = new Promise((resolve) => pending.set(id, { resolve }))
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  return p
}

await call('prompt.submit', { text: 'do it' })
child.stdin.end()
await new Promise((resolve) => child.once('exit', resolve))
rl.close()

const complete = frames.filter((f) => f.method === 'event').map((f) => f.params).find((e) => e.type === 'message.complete')

assert.ok(complete, '有 message.complete 事件')
assert.deepEqual(complete.payload.files, ['/tmp/a.txt'], 'files = write_file 的 path（去重）')
assert.deepEqual(complete.payload.sources, ['https://example.com/a', 'https://example.com/b'], 'sources = web_search 结果的 URL（去重）')

console.log('files:', JSON.stringify(complete.payload.files))
console.log('sources:', JSON.stringify(complete.payload.sources))
console.log('SMOKE CITATION+FILES OK')
process.exit(0)
