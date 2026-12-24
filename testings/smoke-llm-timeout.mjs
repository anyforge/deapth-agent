// Smoke test: LLM idle timeout (before first token) + retry bounds (maxRetries clamp / count / last-error passthrough)
// Run: node testings/smoke-llm-timeout.mjs
import { OpenAiAdapter } from '../packages/llm/llm-openai/lib/index.js'
import { AgentLoop } from '../packages/core/agent-loop/lib/index.js'
import { Context } from '../vendor/cordis/lib/index.js'

let pass = 0
let fail = 0
function check(name, cond) {
  if (cond) {
    pass++
    console.log(`  \u2714 ${name}`)
  } else {
    fail++
    console.log(`  \u2716 ${name}`)
  }
}

// ── 1. idle timeout: fake streaming fetch never emits a token ──
console.log('1) LLM 流式 idle 超时')
{
  // fake fetch: returns an SSE stream that never pushes data (simulating a provider hanging without emitting tokens).
  // key point: respect init.signal — on abort, error the body stream, just as a real fetch would break the connection.
  const fakeFetch = async (url, init) => {
    const signal = init?.signal
    const stream = new ReadableStream({
      start(controller) {
        const fail = (reason) => controller.error(reason)
        if (signal?.aborted) {
          fail(signal.reason)
          return
        }
        signal?.addEventListener('abort', () => fail(signal.reason), { once: true })
        // never push, never close
      },
      cancel() {
        /* called on abort */
      },
    })
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }

  const adapter = new OpenAiAdapter({ apiKey: 'test', idleTimeoutSeconds: 1, apiTimeoutSeconds: 30, fetch: fakeFetch })
  const chunks = []
  const t0 = Date.now()
  const collect = (async () => {
    for await (const c of adapter.stream({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] })) {
      chunks.push(c)
      if (c.type === 'error') break
    }
  })()
  // fallback: fail if not done within 5s (guard against hanging)
  const guard = new Promise((resolve) => setTimeout(() => resolve('hang'), 5000))
  const outcome = await Promise.race([collect.then(() => 'done'), guard])
  const elapsed = Date.now() - t0

  console.log(`  elapsed=${elapsed}ms outcome=${outcome} chunks=${JSON.stringify(chunks.map((c) => c.type))}`)
  check('5s 内结束（未挂起）', outcome === 'done')
  const err = chunks.find((c) => c.type === 'error')
  check('产出了 error chunk', !!err)
  check('error 文案 = 「流式 idle 超时」', err?.message === '流式 idle 超时')
  check('idle 超时在 ~1s 量级触发（<3s）', elapsed < 3000)
}

// ── 1b/1c/1d. controllable SSE fake streaming: mid-stream idle / api timeout / dual-timeout off ──
{
  const sseFetch = (script) =>
    async (url, init) => {
      const signal = init?.signal
      const enc = new TextEncoder()
      const stream = new ReadableStream({
        start(controller) {
          const push = (data) => controller.enqueue(enc.encode(`data: ${data}\n\n`))
          const done = () => { try { controller.close() } catch {} }
          const run = async () => {
            try { await script({ push, done, signal }) } catch (e) { try { controller.error(e) } catch {} }
          }
          run()
        },
        cancel() {},
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
  const textDelta = (content) =>
    JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'gpt-4o-mini', choices: [{ index: 0, delta: { content }, finish_reason: null }] })
  const stopChunk = JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'gpt-4o-mini', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
  const collect = async (adapter) => {
    const chunks = []
    for await (const c of adapter.stream({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] })) {
      chunks.push(c)
      if (c.type === 'error') break
    }
    return chunks
  }

  // 1b. mid-stream idle: emit one token, then go silent → idle timeout
  {
    const fetch = sseFetch(async ({ push }) => { push(textDelta('hello')) /* then silent */ })
    const chunks = await Promise.race([collect(new OpenAiAdapter({ apiKey: 't', idleTimeoutSeconds: 1, apiTimeoutSeconds: 30, fetch })), new Promise((r) => setTimeout(() => r([{ type: 'error', message: 'guard-hang' }]), 5000))])
    const text = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
    const err = chunks.find((c) => c.type === 'error')
    console.log(`  1b 流中 idle: text=${JSON.stringify(text)} err=${JSON.stringify(err?.message)}`)
    check('流中 idle：先吐 text-delta', text === 'hello')
    check('流中 idle：随后「流式 idle 超时」', err?.message === '流式 idle 超时')
  }

  // 1c. api total timeout: keeps emitting tokens but the whole response never ends → request timeout
  {
    const fetch = sseFetch(async ({ push, signal }) => {
      for (let i = 0; i < 100; i++) {
        if (signal?.aborted) return
        push(textDelta('x'))
        await new Promise((r) => setTimeout(r, 100))
      }
    })
    const chunks = await Promise.race([collect(new OpenAiAdapter({ apiKey: 't', idleTimeoutSeconds: 10, apiTimeoutSeconds: 1, fetch })), new Promise((r) => setTimeout(() => r([{ type: 'error', message: 'guard-hang' }]), 5000))])
    const err = chunks.find((c) => c.type === 'error')
    console.log(`  1c api 超时: err=${JSON.stringify(err?.message)}`)
    check('api 总超时 →「请求超时」', err?.message === '请求超时')
  }

  // 1d. dual-timeout off: emit tokens normally and finish, no false positive
  {
    const fetch = sseFetch(async ({ push, done }) => { push(textDelta('hi')); push(stopChunk); push('[DONE]'); done() })
    const chunks = await Promise.race([collect(new OpenAiAdapter({ apiKey: 't', idleTimeoutSeconds: 0, apiTimeoutSeconds: 0, fetch })), new Promise((r) => setTimeout(() => r([{ type: 'error', message: 'guard-hang' }]), 5000))])
    const text = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
    const finished = chunks.some((c) => c.type === 'finish')
    console.log(`  1d 双超时关闭: text=${JSON.stringify(text)} finish=${finished} types=${JSON.stringify(chunks.map((c) => c.type))}`)
    check('双超时关闭：正常吐 token + finish（不误判超时）', text === 'hi' && finished)
  }
}

// ── 2. retry bounds: maxRetries count + last-error passthrough ──
console.log('2) agent-loop retry 边界')
{
  function harness(maxRetries) {
    let callCount = 0
    const ctx = new Context()
    ctx.provide('systemPrompt', { buildSystemPrompt: async () => '' })
    ctx.provide('planMode', { isActive: () => false })
    ctx.provide('tools', { list: () => [], resetTurnCounters: () => {}, execute: async () => [] })
    ctx.provide('compaction', { needsCompaction: () => false })
    ctx.provide('sessions', { flush: async () => {} })
    ctx.provide('selfImprove', { afterTurn: () => {} })
    ctx.provide('redact', { redact: (s) => s })
    ctx.provide('llm', {
      stream: async function* () {
        callCount++
        yield { type: 'error', message: 'boom-503' }
      },
    })
    const agent = new AgentLoop(ctx, { maxRetries, retryBaseDelayMs: 1, retryMaxDelayMs: 2 })
    const session = { id: 's1', events: () => [], append: () => {} }
    return { agent, session, get count() { return callCount } }
  }

  {
    const h = harness(3)
    const out = await h.agent.run(h.session, 'hello')
    console.log(`  maxRetries=3 → callCount=${h.count}, out=${JSON.stringify(out)}`)
    check('maxRetries=3 恰好 3 次调用', h.count === 3)
    check('耗尽后透出 api_retries_exhausted + 最后错误', out.includes('api_retries_exhausted') && out.includes('boom-503'))
  }
  {
    const h = harness(0)
    const out = await h.agent.run(h.session, 'hello')
    console.log(`  maxRetries=0 → callCount=${h.count}, out=${JSON.stringify(out)}`)
    check('maxRetries=0 被 clamp 为 1（至少发一次）', h.count === 1)
    check('0 → 仍透出失败原因（非静默空串）', out.includes('api_retries_exhausted'))
  }
  {
    const h = harness(-5)
    const out = await h.agent.run(h.session, 'hello')
    console.log(`  maxRetries=-5 → callCount=${h.count}`)
    check('maxRetries=-5 被 clamp 为 1', h.count === 1)
  }
  {
    const h = harness(Number.NaN)
    const out = await h.agent.run(h.session, 'hello')
    console.log(`  maxRetries=NaN → callCount=${h.count}`)
    check('maxRetries=NaN 回退默认 3', h.count === 3)
  }
}

console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
if (fail > 0) process.exit(1)
