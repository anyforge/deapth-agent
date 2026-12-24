// Smoke: reasoning-effort normalization across providers + model params (temperature/top_p/max_tokens/headers/extra_body/overrides)
// Run: after pnpm build, `node testings/smoke-llm-reasoning.mjs`
import {
  normalizeEffort,
  detectReasoningFamily,
  resolveModelOverride,
  buildReasoning,
  wireReasoningEffort,
} from '../packages/llm/llm/lib/index.js'
import { OpenAiAdapter } from '../packages/llm/llm-openai/lib/index.js'

let pass = 0
let fail = 0
const check = (name, cond, extra) => {
  if (cond) {
    pass++
    console.log(`  ✓ ${name}`)
  } else {
    fail++
    console.log(`  ✗ ${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ''}`)
  }
}

console.log('1) 纯函数：归一化 / 家族检测 / 覆盖 / 下发')
check('normalize aliases', normalizeEffort('xhigh') === 'xhigh' && normalizeEffort('max') === 'xhigh' && normalizeEffort('none') === 'off' && normalizeEffort('medium') === 'medium' && normalizeEffort('thinking') === null && normalizeEffort('') === null)
check('family deepseek (provider)', detectReasoningFamily('deepseek', 'https://relay/v1') === 'deepseek')
check('family openrouter (url)', detectReasoningFamily('custom', 'https://openrouter.ai/api/v1') === 'openrouter')
check('family openai official', detectReasoningFamily('openai', undefined) === 'openai' && detectReasoningFamily('default', '') === 'openai')
check('family generic relay', detectReasoningFamily('custom', 'https://llm.internal/v1') === 'generic')

const overrides = {
  'deepseek/deepseek-v4-pro': 'xhigh',
  'claude-opus-4.6': 'high',
  'gpt-5': 'low',
}
check('override exact with provider', resolveModelOverride(overrides, 'deepseek-v4-pro', 'deepseek') === 'xhigh')
check('override dots-dashes interchangeable', resolveModelOverride({ 'deepseek-v4-pro': 'max' }, 'deepseek.v4.pro') === 'max')
check('override bare name / prefixed query', resolveModelOverride({ 'gpt-5': 'low' }, 'openai/gpt-5') === 'low')
check('override suffix fuzzy', resolveModelOverride({ 'claude-opus-4-6': 'high' }, 'anthropic/claude-opus-4.6') === 'high')
check('override miss → undefined', resolveModelOverride(overrides, 'unknown-model', 'x') === undefined)

const ds = (effort) => buildReasoning({ family: 'deepseek', model: 'deepseek-chat', effort })
check('deepseek low→low', ds('low').providerOptions?.deepseek?.reasoningEffort === 'low' && ds('low').wire === 'low')
check('deepseek medium→high', ds('medium').providerOptions?.deepseek?.reasoningEffort === 'high' && ds('medium').wire === 'high')
check('deepseek xhigh→max', ds('xhigh').providerOptions?.deepseek?.reasoningEffort === 'max')
check('deepseek off→thinking disabled', ds('off').providerOptions?.deepseek?.thinking?.type === 'disabled' && ds('off').wire === 'off')
check('deepseek unknown ignored with note', ds('ultra').applied === false && String(ds('ultra').note).includes('Unknown'))

const oa = (model, effort) => buildReasoning({ family: 'openai', model, effort })
check('openai reasoning model high→high', oa('gpt-5', 'high').providerOptions?.openai?.reasoningEffort === 'high')
check('openai o-series off→none', oa('o3', 'off').providerOptions?.openai?.reasoningEffort === 'none')
check('openai non-reasoning model ignored (no 400)', oa('gpt-4o', 'high').applied === false && String(oa('gpt-4o', 'high').note).includes('not an OpenAI reasoning model'))

const or = (effort) => buildReasoning({ family: 'openrouter', model: 'anthropic/claude-opus-4.6', effort })
check('openrouter → body.reasoning.effort', or('high').body?.reasoning?.effort === 'high' && or('high').applied === true)
check('openrouter off → body.reasoning.enabled=false', or('off').body?.reasoning?.enabled === false)

check('generic provider not sent (uses extra_body)', buildReasoning({ family: 'generic', model: 'm', effort: 'high' }).applied === false)

const w = wireReasoningEffort({ provider: 'deepseek', model: 'deepseek-flash', effort: 'medium' })
check('wireEffort: deepseek medium → high', w.wire === 'high' && w.family === 'deepseek')
const w2 = wireReasoningEffort({ provider: 'deepseek', model: 'deepseek-flash', effort: 'low', overrides: { 'deepseek-flash': 'xhigh' } })
check('wireEffort respects override', w2.raw === 'xhigh' && w2.wire === 'max')

// ── Fake SSE fetch: capture request body/headers ──
const makeCaptureFetch = (capture) => async (url, init) => {
  const headers = {}
  try {
    if (init?.headers instanceof Headers) init.headers.forEach((v, k) => (headers[k.toLowerCase()] = v))
    else if (init?.headers && typeof init.headers === 'object') for (const [k, v] of Object.entries(init.headers)) headers[String(k).toLowerCase()] = String(v)
  } catch {}
  capture.push({ url: String(url), body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body, headers })
  const enc = new TextEncoder()
  const sse = [
    { id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' }, finish_reason: null }] },
    { id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ].map((x) => `data: ${JSON.stringify(x)}\n\n`).join('') + 'data: [DONE]\n\n'
  const stream = new ReadableStream({ start(c) { c.enqueue(enc.encode(sse)); c.close() } })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}
const drain = async (adapter, opts) => {
  for await (const chunk of adapter.stream(opts)) {
    if (chunk.type === 'error') throw new Error(chunk.message)
  }
}

console.log('2) 适配器：deepseek 思考下发 + 采样参数 / headers / extra_body / overrides')
{
  const capture = []
  const adapter = new OpenAiAdapter({
    apiKey: 'test',
    provider: 'deepseek',
    baseURL: 'http://mock.local/v1',
    reasoningEffort: 'medium',
    reasoningOverrides: { 'deepseek-flash': 'max' },
    temperature: 0.3,
    topP: 0.9,
    maxTokens: 321,
    headers: { 'X-Deapth-Test': 'on' },
    extraBody: { my_extra: true },
    fetch: makeCaptureFetch(capture),
  })
  await drain(adapter, { model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] })
  const b = capture[0]?.body ?? {}
  check('deepseek medium→body.reasoning_effort=high', b.reasoning_effort === 'high', b.reasoning_effort)
  check('max_tokens forwarded', b.max_tokens === 321, b.max_tokens)
  check('extraBody merged into body', b.my_extra === true)
  check('custom header sent', capture[0]?.headers['x-deapth-test'] === 'on', capture[0]?.headers)
  check('non-thinking model forwards temperature/top_p', b.temperature === 0.3 && b.top_p === 0.9, [b.temperature, b.top_p])

  capture.length = 0
  await drain(adapter, { model: 'deepseek-flash', messages: [{ role: 'user', content: 'hi' }] })
  check('per-model override → reasoning_effort=max', capture[0]?.body?.reasoning_effort === 'max', capture[0]?.body?.reasoning_effort)
  check('deepseek-flash (thinking by default) → SDK drops temperature/top_p (documented pitfall)', capture[0]?.body?.temperature === undefined && capture[0]?.body?.top_p === undefined, [capture[0]?.body?.temperature, capture[0]?.body?.top_p])

  // When off (thinking disabled), temperature/top_p take effect again
  capture.length = 0
  const offAdapter = new OpenAiAdapter({
    apiKey: 'test',
    provider: 'deepseek',
    baseURL: 'http://mock.local/v1',
    reasoningEffort: 'none',
    temperature: 0.3,
    topP: 0.9,
    fetch: makeCaptureFetch(capture),
  })
  await drain(offAdapter, { model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] })
  const b2 = capture[0]?.body ?? {}
  check('deepseek off → thinking.type=disabled & no reasoning_effort', b2.thinking?.type === 'disabled' && b2.reasoning_effort === undefined, b2.thinking)
  check('temperature/top_p applied when thinking disabled', b2.temperature === 0.3 && b2.top_p === 0.9, [b2.temperature, b2.top_p])
}

console.log('3) 适配器：openrouter body 注入 / openai 推理模型 / generic 不下发')
{
  const capture = []
  const orAdapter = new OpenAiAdapter({
    apiKey: 'test',
    provider: 'openrouter',
    baseURL: 'http://mock.local/v1',
    reasoningEffort: 'high',
    fetch: makeCaptureFetch(capture),
  })
  await drain(orAdapter, { model: 'anthropic/claude-opus-4.6', messages: [{ role: 'user', content: 'hi' }] })
  check('openrouter body.reasoning.effort=high injected', capture[0]?.body?.reasoning?.effort === 'high', capture[0]?.body?.reasoning)

  capture.length = 0
  const oaAdapter = new OpenAiAdapter({
    apiKey: 'test',
    provider: 'openai',
    reasoningEffort: 'medium',
    fetch: makeCaptureFetch(capture),
  })
  await drain(oaAdapter, { model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] })
  check('openai gpt-5 → reasoning_effort=medium', capture[0]?.body?.reasoning_effort === 'medium', capture[0]?.body?.reasoning_effort)

  capture.length = 0
  await drain(oaAdapter, { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] })
  check('openai gpt-4o → no reasoning_effort sent', capture[0]?.body?.reasoning_effort === undefined, capture[0]?.body?.reasoning_effort)

  capture.length = 0
  const genAdapter = new OpenAiAdapter({
    apiKey: 'test',
    provider: 'custom',
    baseURL: 'http://mock.local/v1',
    reasoningEffort: 'high',
    extraBody: { reasoning_effort: 'high' },
    fetch: makeCaptureFetch(capture),
  })
  await drain(genAdapter, { model: 'some-model', messages: [{ role: 'user', content: 'hi' }] })
  check('generic provider: only extra_body passes reasoning_effort', capture[0]?.body?.reasoning_effort === 'high' && capture[0]?.body?.reasoning === undefined, capture[0]?.body?.reasoning_effort)
}

console.log(`\n${pass}/${pass + fail} passed`)
process.exit(fail ? 1 : 0)
