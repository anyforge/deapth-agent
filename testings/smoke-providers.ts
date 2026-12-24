/**
 * Smoke: model providers system (multi-provider routing + fallback failover + credential pool rotation).
 * Runs source directly via tsx with mock adapters to verify:
 *   1) multi-provider registration + per-provider routing
 *   2) fallback: primary provider fails (error chunk / 429) → switch along the chain to a backup provider; primary success does not switch
 *   3) credential pool: round_robin rotation + cooldown switch on failure
 *   4) config translation: model_providers / fallback / credential_pool → llm plugin graph
 */

import { Context } from '../vendor/cordis/lib/index.js'
import { LlmRuntime, LlmAdapter, CredentialPoolAdapter } from '../packages/llm/llm/lib/index.js'
import type { GenerateOptions, StreamChunk } from '../packages/llm/llm/lib/index.js'
import { translateConfigToPlugins } from '../packages/boot/app-boot/src/config.ts'
import type { DeapthConfig } from '../packages/boot/app-boot/src/config.ts'
import assert from 'node:assert/strict'

/** mock adapter: emits one text-delta per tag; on fail emits an error chunk (optionally with status). */
class MockAdapter extends LlmAdapter {
  calls = 0
  constructor(private readonly tag: string, private readonly opts: { fail?: boolean; status?: number } = {}) {
    super()
  }
  async *stream(): AsyncIterable<StreamChunk> {
    this.calls += 1
    if (this.opts.fail) {
      yield { type: 'error', message: `mock-${this.tag}-failed`, status: this.opts.status }
      return
    }
    yield { type: 'text-delta', text: this.tag }
    yield { type: 'finish', reason: 'stop' }
  }
}

/** Collects one stream and returns text; throws on an error chunk. */
async function collect(stream: AsyncIterable<StreamChunk>): Promise<string> {
  let text = ''
  let error: string | undefined
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') text += chunk.text
    else if (chunk.type === 'error') error = chunk.message
  }
  if (error) throw new Error(error)
  return text
}

const opts = (): GenerateOptions => ({ model: 'm', messages: [] })

// ── 1) multi-provider registration + routing ──
const ctx = new Context()
await ctx.plugin(LlmRuntime)
const a = new MockAdapter('provider-a')
const b = new MockAdapter('provider-b')
ctx.llm.registerAdapter(['a'], a)
ctx.llm.registerAdapter(['b'], b)
assert.deepEqual(ctx.llm.providers().sort(), ['a', 'b'], '两个 provider 都注册')
assert.equal(await collect(ctx.llm.stream({ ...opts(), provider: 'a' })), 'provider-a', '按 provider 路由到 a')
assert.equal(await collect(ctx.llm.stream({ ...opts(), provider: 'b' })), 'provider-b', '按 provider 路由到 b')
console.log('✓ 1) 多 provider 注册 + 路由')

// ── 2) fallback failover ──
const primary = new MockAdapter('primary', { fail: true, status: 429 })
const backup = new MockAdapter('backup')
ctx.llm.registerAdapter(['primary'], primary)
ctx.llm.registerAdapter(['backup'], backup)
ctx.llm.setFallbackChain('primary', [{ provider: 'backup' }])
assert.equal(await collect(ctx.llm.stream({ ...opts(), provider: 'primary' })), 'backup', '主 429 失败 → 切 backup')
assert.equal(primary.calls, 1)
assert.equal(backup.calls, 1)
// Explicit fallback option takes priority
assert.equal(await collect(ctx.llm.stream({ ...opts(), provider: 'primary', fallback: [{ provider: 'backup' }] })), 'backup', '显式 fallback 选项')
// Primary success does not switch
const primaryOk = new MockAdapter('primary-ok')
ctx.llm.registerAdapter(['primary-ok'], primaryOk)
ctx.llm.setFallbackChain('primary-ok', [{ provider: 'backup' }])
assert.equal(await collect(ctx.llm.stream({ ...opts(), provider: 'primary-ok' })), 'primary-ok', '主成功不切 fallback')
// Chain exhausted → error
const fail1 = new MockAdapter('fail1', { fail: true })
const fail2 = new MockAdapter('fail2', { fail: true })
ctx.llm.registerAdapter(['fail1'], fail1)
ctx.llm.registerAdapter(['fail2'], fail2)
ctx.llm.setFallbackChain('fail1', [{ provider: 'fail2' }])
let exhausted = false
try {
  await collect(ctx.llm.stream({ ...opts(), provider: 'fail1' }))
} catch (e) {
  exhausted = String(e).includes('all providers failed')
}
assert.equal(exhausted, true, 'fallback 链耗尽后透出 error')
console.log('✓ 2) fallback 故障切换')

// ── 3) credential pool rotation ──
const k1 = new MockAdapter('k1')
const k2 = new MockAdapter('k2')
const rr = new CredentialPoolAdapter([k1, k2], 'round_robin')
assert.equal(rr.size, 2)
assert.equal(await collect(rr.stream(opts())), 'k1', 'round_robin 第 1 次 → k1')
assert.equal(await collect(rr.stream(opts())), 'k2', 'round_robin 第 2 次 → k2')
assert.equal(await collect(rr.stream(opts())), 'k1', 'round_robin 第 3 次 → 回到 k1')
// Cooldown switch on failure: first credential fails with 429 → switch to the second
const badKey = new MockAdapter('bad', { fail: true, status: 429 })
const goodKey = new MockAdapter('good')
const fillFirst = new CredentialPoolAdapter([badKey, goodKey], 'fill_first')
assert.equal(await collect(fillFirst.stream(opts())), 'good', 'fill_first 失败切换 → good')
assert.equal(badKey.calls, 1)
assert.equal(goodKey.calls, 1)
console.log('✓ 3) 凭证池轮询（round_robin + 失败切换）')

// ── 4) config translation → multi provider + fallback + credential pool ──
const config: DeapthConfig = {
  model: { provider: 'deepseek', model: 'deepseek-chat', base_url: 'https://api.deepseek.com/v1' },
  model_providers: {
    deepseek: {
      base_url: 'https://api.deepseek.com/v1',
      api_keys: ['ds-key-1', 'ds-key-2'],
    },
    openrouter: { base_url: 'https://openrouter.ai/api/v1', api_key: 'or-key' },
    local: { base_url: 'http://127.0.0.1:1234/v1' },
  },
  fallback: { providers: [{ provider: 'openrouter', model: 'anthropic/claude-sonnet-4' }] },
  credential_pool: { strategies: { deepseek: 'round_robin' } },
}
const specs = translateConfigToPlugins(config, '/tmp/deapth-smoke-home')
const llmSpec = specs.find(([p]) => (p as { name?: string }).name === 'llm-adapters')
assert.ok(llmSpec, 'llm-adapters 插件存在')
const ctx2 = new Context()
await ctx2.plugin(LlmRuntime)
;(llmSpec[0] as unknown as { apply: (c: Context) => void }).apply(ctx2)
assert.deepEqual(ctx2.llm.providers().sort(), ['deepseek', 'local', 'openrouter'], '三个 provider 注册')
assert.equal(ctx2.llm.fallbackChain('deepseek').length, 1, 'fallback 链 1 条')
assert.equal(ctx2.llm.fallbackChain('deepseek')[0].provider, 'openrouter', 'fallback 指向 openrouter')
assert.equal(ctx2.llm.fallbackChain('deepseek')[0].model, 'anthropic/claude-sonnet-4', 'fallback 覆盖 model')
const dsAdapter = ctx2.llm.adapter('deepseek')
assert.ok(dsAdapter instanceof CredentialPoolAdapter, 'deepseek 多凭证 → CredentialPoolAdapter')
assert.equal((dsAdapter as CredentialPoolAdapter).size, 2, 'deepseek 凭证池 2 个 key')
assert.ok(ctx2.llm.adapter('openrouter') instanceof LlmAdapter && !(ctx2.llm.adapter('openrouter') instanceof CredentialPoolAdapter), 'openrouter 单凭证 → 单适配器')
assert.ok(ctx2.llm.adapter('local') instanceof LlmAdapter && !(ctx2.llm.adapter('local') instanceof CredentialPoolAdapter), 'local 无凭证端点 → 单适配器')
console.log('✓ 4) config 翻译 → 多 provider + fallback 链 + 凭证池')

console.log('\nSMOKE OK')
