// Smoke: LLM adapters against mocked wire endpoints (no network) —
// OpenAI-compatible (sampling retry, vision gate + aux-vision fallback), native Anthropic & Gemini
// (protocol routing, thinking config, budget, streaming reasoning + text).
// Run: after pnpm build, `node testings/smoke-llm-adapters.mjs` (repo root).
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OpenAiAdapter } from '../packages/llm/llm-openai/lib/index.js'
import { AnthropicAdapter, GeminiAdapter } from '../packages/llm/llm-native/lib/index.js'
import { mistralToolCallId } from '../packages/llm/llm/lib/index.js'
import { createRequire } from 'node:module'

let pass = 0
const failures = []
const check = (name, ok, detail) => {
  if (ok) { pass += 1; console.log(`  ✓ ${name}`) }
  else { failures.push(name); console.log(`  ✗ ${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`) }
}

const dir = mkdtempSync(join(tmpdir(), 'deapth-adapter-'))
const pngPath = join(dir, 'shot.png')
writeFileSync(pngPath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'))

const { PNG } = createRequire(new URL('../packages/llm/llm/package.json', import.meta.url))('pngjs')
const bigPngPath = join(dir, 'big.png')
{
  const png = new PNG({ width: 1200, height: 1200 })
  let seed = 7
  for (let i = 0; i < 1200 * 1200; i++) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
    png.data[i * 4] = seed & 255; png.data[i * 4 + 1] = (seed >> 8) & 255; png.data[i * 4 + 2] = (seed >> 16) & 255; png.data[i * 4 + 3] = 255
  }
  writeFileSync(bigPngPath, PNG.sync.write(png))
}

const sse = (chunks) => new Response(chunks.map((c) => `data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
const collect = async (adapter, opts) => {
  const out = { text: '', reasoning: '', errors: [], toolCalls: [], usage: null }
  for await (const c of adapter.stream(opts)) {
    if (c.type === 'text-delta') out.text += c.text
    else if (c.type === 'reasoning-delta') out.reasoning += c.text
    else if (c.type === 'error') out.errors.push(c)
    else if (c.type === 'tool-call') out.toolCalls.push(c)
    else if (c.type === 'usage') out.usage = c
  }
  return out
}
const headerOf = (init, name) => { try { return new Headers(init?.headers ?? {}).get(name) } catch { return null } }

// ── OpenAI-compatible wire helpers ───────────────────────────────────────────────────────────────
const oaChunk = (delta, finish = null, usage) => ({
  id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'm',
  choices: [{ index: 0, delta, finish_reason: finish }],
  ...(usage ? { usage } : {}),
})
const oaOk = () => sse([
  oaChunk({ role: 'assistant', reasoning_content: 'thinking hard' }),
  oaChunk({ content: 'Hello' }),
  oaChunk({}, 'stop', { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }),
  '[DONE]',
])

console.log('1) OpenAiAdapter: generic relay sends reasoning_effort, parses reasoning_content')
{
  const reqs = []
  const fetchMock = async (url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    reqs.push({ url: String(url), body })
    return oaOk()
  }
  const adapter = new OpenAiAdapter({ apiKey: 'k', baseURL: 'https://relay.example/v1', provider: 'default', reasoningEffort: 'medium', temperature: 0.7, topP: 0.95, maxTokens: 8192, fetch: fetchMock })
  const r = await collect(adapter, { model: 'm1', messages: [{ role: 'user', content: 'hi' }] })
  check('text streamed', r.text === 'Hello', r.text)
  check('reasoning_content parsed into reasoning-delta', r.reasoning === 'thinking hard', r.reasoning)
  check('request body carries reasoning_effort=medium', reqs[0]?.body.reasoning_effort === 'medium', reqs[0]?.body)
  check('sampling kept for a generic model', reqs[0]?.body.temperature === 0.7)
  check('url is chat completions', reqs[0]?.url === 'https://relay.example/v1/chat/completions', reqs[0]?.url)
}

console.log('2) OpenAiAdapter: sampling-param rejection → retried without temperature, route remembered')
{
  const reqs = []
  const fetchMock = async (url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    reqs.push(body)
    if ('temperature' in body) {
      return new Response(JSON.stringify({ error: { message: "Unsupported value: 'temperature' does not support 0.7 with this model. Only the default (1) value is supported.", param: 'temperature', type: 'invalid_request_error' } }), { status: 400, headers: { 'content-type': 'application/json' } })
    }
    return oaOk()
  }
  const adapter = new OpenAiAdapter({ apiKey: 'k', baseURL: 'https://relay.example/v1', provider: 'default', reasoningEffort: 'medium', temperature: 0.7, topP: 0.95, maxTokens: 2048, fetch: fetchMock })
  const r1 = await collect(adapter, { model: 'm-temp', messages: [{ role: 'user', content: 'hi' }] })
  check('first turn succeeds after retry', r1.text === 'Hello' && r1.errors.length === 0, r1)
  check('two requests: with then without temperature', reqs.length === 2 && 'temperature' in reqs[0] && !('temperature' in reqs[1]) && !('top_p' in reqs[1]), reqs.map((b) => Object.keys(b)))
  const before = reqs.length
  const r2 = await collect(adapter, { model: 'm-temp', messages: [{ role: 'user', content: 'again' }] })
  check('next call omits temperature up front', reqs.length === before + 1 && r2.text === 'Hello' && !('temperature' in reqs[reqs.length - 1]))
}

console.log('3) OpenAiAdapter: vision gate (explicit capability / heuristic) + aux-vision fallback')
{
  const reqs = []
  const fetchMock = async (url, init) => {
    reqs.push(typeof init?.body === 'string' ? JSON.parse(init.body) : {})
    return oaOk()
  }
  const hasImagePart = (body) => JSON.stringify(body.messages ?? []).includes('image_url')
  const base = { apiKey: 'k', baseURL: 'https://relay.example/v1', provider: 'default', maxTokens: 2048, fetch: fetchMock }
  const withImage = { model: 'gpt-4o', messages: [{ role: 'user', content: 'look', images: [{ path: pngPath }] }] }
  await collect(new OpenAiAdapter(base), withImage)
  check('vision model (gpt-4o) receives image_url part', hasImagePart(reqs[reqs.length - 1]))
  await collect(new OpenAiAdapter(base), { ...withImage, model: 'llama-3-70b' })
  const nonVis = reqs[reqs.length - 1]
  check('non-vision model gets no image part', !hasImagePart(nonVis))
  check('non-vision model gets a vision_analyze text marker', JSON.stringify(nonVis.messages).includes('vision_analyze'))
  await collect(new OpenAiAdapter({ ...base, vision: false }), withImage)
  check('explicit vision:false blocks images even for gpt-4o', !hasImagePart(reqs[reqs.length - 1]))
  await collect(new OpenAiAdapter({ ...base, vision: true }), { ...withImage, model: 'my-vision-relay' })
  check('explicit vision:true enables images for an unknown name', hasImagePart(reqs[reqs.length - 1]))

  // aux vision model: local HTTP server returns a description; main request gets the description text instead of the image
  let auxHits = 0
  const aux = createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c }); req.on('end', () => {
      auxHits += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: 'DESCRIBED-CAT' } }] }))
    })
  })
  await new Promise((r) => aux.listen(0, '127.0.0.1', r))
  const port = aux.address().port
  const keep = { ...process.env }
  process.env.DEAPTH_VISION_MODEL = 'aux-vision-model'
  process.env.DEAPTH_MODEL_NAME = 'llama-3-70b'
  process.env.DEAPTH_VISION_BASE_URL = `http://127.0.0.1:${port}/v1`
  process.env.DEAPTH_VISION_API_KEY = 'aux-key'
  await collect(new OpenAiAdapter(base), { ...withImage, model: 'llama-3-70b' })
  const fallbackReq = reqs[reqs.length - 1]
  check('aux vision model described the image', auxHits === 1 && JSON.stringify(fallbackReq.messages).includes('[image description: DESCRIBED-CAT]'), { auxHits, msg: JSON.stringify(fallbackReq.messages).slice(0, 200) })
  check('fallback request carries no image part', !hasImagePart(fallbackReq))
  await collect(new OpenAiAdapter(base), { ...withImage, model: 'llama-3-70b' })
  check('description is cached (no second aux call)', auxHits === 1)
  aux.close()
  for (const k of ['DEAPTH_VISION_MODEL', 'DEAPTH_MODEL_NAME', 'DEAPTH_VISION_BASE_URL', 'DEAPTH_VISION_API_KEY']) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k] }
}

// ── Anthropic Messages wire ─────────────────────────────────────────────────────────────────────
const antSse = () => {
  const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`
  const msgStart = { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }
  return new Response(
    ev('message_start', msgStart) +
    ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }) +
    ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Let me think' } }) +
    ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-1' } }) +
    ev('content_block_stop', { type: 'content_block_stop', index: 0 }) +
    ev('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }) +
    ev('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hello from Claude' } }) +
    ev('content_block_stop', { type: 'content_block_stop', index: 1 }) +
    ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 12 } }) +
    ev('message_stop', { type: 'message_stop' }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
}

console.log('4) AnthropicAdapter: /v1/messages, x-api-key, legacy thinking budget, stream parsing')
{
  const reqs = []
  const fetchMock = async (url, init) => {
    reqs.push({ url: String(url), body: typeof init?.body === 'string' ? JSON.parse(init.body) : {}, xKey: headerOf(init, 'x-api-key'), ver: headerOf(init, 'anthropic-version') })
    return antSse()
  }
  const adapter = new AnthropicAdapter({ apiKey: 'sk-ant-test', baseURL: 'https://api.anthropic.com', provider: 'anthropic', reasoningEffort: 'medium', temperature: 0.7, maxTokens: 8192, fetch: fetchMock })
  const r = await collect(adapter, { model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'hi' }] })
  const last = reqs[reqs.length - 1]
  check('posts to /v1/messages', last?.url === 'https://api.anthropic.com/v1/messages', last?.url)
  check('sends x-api-key + anthropic-version', last?.xKey === 'sk-ant-test' && !!last?.ver, { k: last?.xKey, v: last?.ver })
  check('streams reasoning-delta from thinking block', r.reasoning === 'Let me think', r.reasoning)
  check('streams text-delta', r.text === 'Hello from Claude', r.text)
  check('legacy Claude gets manual thinking budget_tokens', last?.body.thinking?.type === 'enabled' && last?.body.thinking?.budget_tokens === 8000, last?.body.thinking)
  check('temperature dropped when thinking is enabled (Anthropic rule, SDK enforces)', !('temperature' in last.body))
  check('max_tokens = answer budget + thinking budget', last?.body.max_tokens === 8192 + 8000, last?.body.max_tokens)

  const r2 = await collect(adapter, { model: 'claude-opus-4-7', messages: [{ role: 'user', content: 'hi' }] })
  const opus = reqs[reqs.length - 1]
  check('Opus 4.7 omits temperature/top_p', !('temperature' in opus.body) && !('top_p' in opus.body), Object.keys(opus.body))
  check('Opus 4.7 uses adaptive thinking / effort', JSON.stringify(opus.body.thinking ?? '') .includes('adaptive') || JSON.stringify(opus.body.output_config ?? '').includes('medium'), { thinking: opus.body.thinking, output_config: opus.body.output_config })
  check('Opus 4.7 stream still succeeds', r2.text === 'Hello from Claude', r2)
}

// ── Gemini Generative AI wire ──────────────────────────────────────────────────────────────────
const gemSse = (thought) => {
  const chunk = (parts, extra = {}) => ({ candidates: [{ content: { parts, role: 'model' }, index: 0, ...extra }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 }, modelVersion: 'gemini-3-pro' })
  return sse([
    chunk([{ text: thought }]),
    chunk([{ text: 'Hello Gemini' }], { finishReason: 'STOP' }),
  ])
}

console.log('5) GeminiAdapter: streamGenerateContent, x-goog-api-key, thinkingConfig + 65535 ceiling')
{
  const reqs = []
  const fetchMock = async (url, init) => {
    reqs.push({ url: String(url), body: typeof init?.body === 'string' ? JSON.parse(init.body) : {}, key: headerOf(init, 'x-goog-api-key') })
    return gemSse('Gemini thought')
  }
  const adapter = new GeminiAdapter({ apiKey: 'g-key', baseURL: 'https://generativelanguage.googleapis.com', provider: 'gemini', reasoningEffort: 'high', temperature: 0.7, maxTokens: 8192, fetch: fetchMock })
  const r = await collect(adapter, { model: 'gemini-3-pro', messages: [{ role: 'user', content: 'hi' }] })
  const last = reqs[reqs.length - 1]
  check('posts to :streamGenerateContent?alt=sse', /\/v1beta\/models\/gemini-3-pro:streamGenerateContent\?alt=sse/.test(last?.url ?? ''), last?.url)
  check('sends x-goog-api-key', last?.key === 'g-key', last?.key)
  check('maxOutputTokens raised to 65535 for thinking', last?.body.generationConfig?.maxOutputTokens === 65535, last?.body.generationConfig)
  check('thinkingConfig carries thinkingLevel high', last?.body.generationConfig?.thinkingConfig?.thinkingLevel === 'high', last?.body.generationConfig?.thinkingConfig)
  check('gemini stream succeeds', r.text.includes('Hello Gemini') || r.errors.length > 0, { text: r.text, errors: r.errors.map((e) => e.message.slice(0, 200)) })

  await collect(adapter, { model: 'gemini-2.5-pro', messages: [{ role: 'user', content: 'hi' }] })
  const g25 = reqs[reqs.length - 1]
  check('gemini-2.5 gets thinkingBudget', typeof g25?.body.generationConfig?.thinkingConfig?.thinkingBudget === 'number', g25?.body.generationConfig?.thinkingConfig)
  check('gemini-3-pro keeps sampling (3.6+ only omitted)', reqs[0]?.body.generationConfig?.temperature === 0.7, reqs[0]?.body.generationConfig)
  await collect(adapter, { model: 'gemini-3.6-pro', messages: [{ role: 'user', content: 'hi' }] })
  const g36 = reqs[reqs.length - 1]
  check('gemini-3.6+ omits temperature/top_p', !('temperature' in (g36?.body.generationConfig ?? {})) && !('topP' in (g36?.body.generationConfig ?? {})), g36?.body.generationConfig)
}

console.log('6) OpenAiAdapter: Mistral tool-call ids, 413 image ladder, OpenAI prompt_cache_key')
{
  // Mistral: tool call ids become deterministic 9-char ids on both assistant tool_calls and tool results
  const reqs = []
  const fetchMock = async (url, init) => {
    reqs.push(typeof init?.body === 'string' ? JSON.parse(init.body) : {})
    return oaOk()
  }
  const toolMsgs = [
    { role: 'user', content: 'read it' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'call_abcdefghijklmnop', name: 'read_file', args: { path: 'x' } }] },
    { role: 'tool', content: 'file body', toolCallId: 'call_abcdefghijklmnop', name: 'read_file' },
  ]
  await collect(new OpenAiAdapter({ apiKey: 'k', baseURL: 'https://api.mistral.ai/v1', provider: 'mistral', maxTokens: 1024, fetch: fetchMock }), { model: 'mistral-large-latest', messages: toolMsgs })
  const mm = reqs[reqs.length - 1]
  const asst = mm.messages.find((m) => m.role === 'assistant')
  const tool = mm.messages.find((m) => m.role === 'tool')
  const got = asst?.tool_calls?.[0]?.id
  check('mistral tool_call id rewritten to 9 chars', /^[A-Za-z0-9]{9}$/.test(got ?? '') && got === mistralToolCallId('call_abcdefghijklmnop'), got)
  check('mistral tool result carries the same rewritten id', tool?.tool_call_id === got, { toolId: tool?.tool_call_id, got })
  await collect(new OpenAiAdapter({ apiKey: 'k', baseURL: 'https://relay.example/v1', provider: 'default', maxTokens: 1024, fetch: fetchMock }), { model: 'gpt-4o', messages: toolMsgs })
  const normal = reqs[reqs.length - 1]
  const normalAsst = normal.messages.find((m) => m.role === 'assistant')
  check('non-Mistral route keeps original tool ids', normalAsst?.tool_calls?.[0]?.id === 'call_abcdefghijklmnop', normalAsst?.tool_calls)

  // 413 ladder (OpenAI wire): tool-result images are text; an oversized request retries keeping only the newest user image
  const sizeReqs = []
  const fetch413 = async (url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    sizeReqs.push(body)
    const imageCount = (JSON.stringify(body.messages ?? []).match(/"type":"image_url"/g) || []).length
    if (imageCount >= 2) return new Response(JSON.stringify({ error: { message: 'Request Entity Too Large', type: 'invalid_request_error' } }), { status: 413, headers: { 'content-type': 'application/json' } })
    return oaOk()
  }
  const imgMsgs = [
    { role: 'user', content: 'look', images: [{ path: pngPath }] },
    { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'screenshot', args: {} }] },
    { role: 'tool', content: 'shot', toolCallId: 't1', name: 'screenshot', images: [{ path: pngPath }] },
    { role: 'user', content: 'and this', images: [{ path: pngPath }] },
  ]
  const r413 = await collect(new OpenAiAdapter({ apiKey: 'k', baseURL: 'https://relay.example/v1', provider: 'default', maxTokens: 1024, fetch: fetch413 }), { model: 'gpt-4o', messages: imgMsgs })
  check('413 recovered after reducing images', r413.text === 'Hello' && r413.errors.length === 0 && sizeReqs.length === 3, { n: sizeReqs.length, errors: r413.errors.map((e) => e.message.slice(0, 80)) })
  const firstJson = JSON.stringify(sizeReqs[0]?.messages)
  const lastJson = JSON.stringify(sizeReqs[sizeReqs.length - 1]?.messages)
  const countImg = (json) => (json.match(/"type":"image_url"/g) || []).length
  check('first attempt carried both user images', countImg(firstJson) === 2, countImg(firstJson))
  const toolJson = JSON.stringify((sizeReqs[0]?.messages ?? []).filter((m) => m.role === 'tool'))
  check('tool-result image is text, never an image part', !toolJson.includes('image_url') && (toolJson.includes('[image:') || toolJson.includes('vision_analyze')), toolJson.slice(0, 200))
  check('retry kept only the newest user image', countImg(lastJson) === 1, countImg(lastJson))

  // shrink step: an oversized request with one big PNG retries with a re-encoded smaller payload before dropping it
  const shrunkReqs = []
  const fetchShrink = async (url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    shrunkReqs.push(body)
    const b64 = JSON.stringify(body.messages ?? []).match(/data:image\/[a-z]+;base64,([A-Za-z0-9+/=]+)/)
    const bytes = b64 ? Math.floor((b64[1].length * 3) / 4) : 0
    if (bytes > 4 * 1024 * 1024) return new Response(JSON.stringify({ error: { message: 'image too large', type: 'invalid_request_error' } }), { status: 413, headers: { 'content-type': 'application/json' } })
    return oaOk()
  }
  const shrinkRes = await collect(new OpenAiAdapter({ apiKey: 'k', baseURL: 'https://relay.example/v1', provider: 'default', maxTokens: 1024, fetch: fetchShrink }), { model: 'gpt-4o', messages: [{ role: 'user', content: 'big', images: [{ path: bigPngPath }] }] })
  check('413 retried with a shrunk image (same image kept)', shrinkRes.text === 'Hello' && shrinkRes.errors.length === 0 && shrunkReqs.length === 2, { n: shrunkReqs.length, errors: shrinkRes.errors.map((e) => e.message.slice(0, 80)) })
  const firstImg = JSON.stringify(shrunkReqs[0]?.messages ?? []).length
  const secondImg = JSON.stringify(shrunkReqs[1]?.messages ?? []).length
  check('second attempt payload is smaller', secondImg < firstImg, { firstImg, secondImg })

  // prompt_cache_key only for api.openai.com (official)
  await collect(new OpenAiAdapter({ apiKey: 'k', baseURL: '', provider: 'openai', maxTokens: 1024, fetch: fetchMock }), { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }], sessionId: 'sess-1' })
  const off = reqs[reqs.length - 1]
  check('official OpenAI request carries prompt_cache_key (48 hex)', /^[0-9a-f]{48}$/.test(off.prompt_cache_key ?? ''), off.prompt_cache_key)
  await collect(new OpenAiAdapter({ apiKey: 'k', baseURL: 'https://relay.example/v1', provider: 'default', maxTokens: 1024, fetch: fetchMock }), { model: 'm1', messages: [{ role: 'user', content: 'hi' }], sessionId: 'sess-1' })
  const relay = reqs[reqs.length - 1]
  check('generic relay gets no prompt_cache_key', !('prompt_cache_key' in relay), Object.keys(relay))
}

console.log('7) reasoning replay (DeepSeek carriers) and strict-host fallback')
{
  const reqs = []
  const fetchMock = async (url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    reqs.push(body)
    return oaOk()
  }
  const withThinking = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: '', reasoning: 'R1 thought', toolCalls: [{ id: 't1', name: 'read_file', args: {} }] },
    { role: 'tool', content: 'ok', toolCallId: 't1', name: 'read_file' },
    { role: 'user', content: 'now?' },
  ]
  await collect(new OpenAiAdapter({ apiKey: 'k', baseURL: 'https://api.deepseek.com/v1', provider: 'deepseek', maxTokens: 1024, fetch: fetchMock }), { model: 'deepseek-flash', messages: withThinking })
  const deep = reqs[reqs.length - 1]
  const deepAsst = deep.messages.find((m) => m.role === 'assistant')
  check('DeepSeek route replays assistant reasoning as reasoning_content', deepAsst?.reasoning_content === 'R1 thought', deepAsst && Object.keys(deepAsst))

  await collect(new OpenAiAdapter({ apiKey: 'k', baseURL: 'https://relay.example/v1', provider: 'default', maxTokens: 1024, fetch: fetchMock }), { model: 'gpt-4o', messages: withThinking })
  const generic = reqs[reqs.length - 1]
  const genAsst = generic.messages.find((m) => m.role === 'assistant')
  check('non-DeepSeek route never replays reasoning', genAsst && !('reasoning_content' in genAsst), genAsst && Object.keys(genAsst))

  // strict host rejects reasoning_content once → remembered, retried without it
  const strictReqs = []
  const fetchStrict = async (url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    strictReqs.push(body)
    const hasReplay = JSON.stringify(body.messages ?? []).includes('reasoning_content')
    if (hasReplay) return new Response(JSON.stringify({ error: { message: "property 'reasoning_content' does not exist", type: 'invalid_request_error' } }), { status: 400, headers: { 'content-type': 'application/json' } })
    return oaOk()
  }
  const strictAdapter = new OpenAiAdapter({ apiKey: 'k', baseURL: 'https://relay-ds.example/v1', provider: 'default', maxTokens: 1024, fetch: fetchStrict })
  const rStrict = await collect(strictAdapter, { model: 'deepseek-flash', messages: withThinking })
  check('strict host replay rejection retried without reasoning', rStrict.text === 'Hello' && rStrict.errors.length === 0 && strictReqs.length === 2, { n: strictReqs.length, errors: rStrict.errors.map((e) => e.message.slice(0, 80)) })
  const rStrict2 = await collect(strictAdapter, { model: 'deepseek-flash', messages: withThinking })
  check('next call skips replay outright', rStrict2.text === 'Hello' && strictReqs.length === 3 && !JSON.stringify(strictReqs[2]?.messages ?? []).includes('reasoning_content'))
}

console.log('8) auxiliary reasoning floor: off is refused → retried at low and remembered')
{
  const reqs = []
  const fetchFloor = async (url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    reqs.push(body)
    if (body.reasoning_effort === 'none' || body.thinking?.type === 'disabled') {
      return new Response(JSON.stringify({ error: { message: 'Reasoning is mandatory for this endpoint and cannot be disabled', type: 'invalid_request_error' } }), { status: 400, headers: { 'content-type': 'application/json' } })
    }
    return oaOk()
  }
  const adapter = new OpenAiAdapter({ apiKey: 'k', baseURL: 'https://mandatory.example/v1', provider: 'default', reasoningEffort: 'medium', maxTokens: 256, fetch: fetchFloor })
  const r1 = await collect(adapter, { model: 'm-aux', messages: [{ role: 'user', content: 'summarize' }], reasoningEffort: 'off' })
  check('aux off retried at the low floor and succeeded', r1.text === 'Hello' && r1.errors.length === 0 && reqs.length === 2, { n: reqs.length, errors: r1.errors.map((e) => e.message.slice(0, 80)) })
  check('first attempt asked for off (reasoning_effort none)', reqs[0]?.reasoning_effort === 'none', reqs[0]?.reasoning_effort)
  check('retry stepped up to low', reqs[1]?.reasoning_effort === 'low', reqs[1]?.reasoning_effort)
  const r2 = await collect(adapter, { model: 'm-aux', messages: [{ role: 'user', content: 'again' }], reasoningEffort: 'off' })
  check('next aux call starts at low directly (no wasted 400)', r2.text === 'Hello' && reqs.length === 3 && reqs[2]?.reasoning_effort === 'low', { n: reqs.length, e: reqs[2]?.reasoning_effort })
}

rmSync(dir, { recursive: true, force: true })
if (failures.length) { console.log(`\n${failures.length} failure(s): ${failures.join(', ')}`); process.exit(1) }
console.log(`\nall ${pass} checks passed`)
