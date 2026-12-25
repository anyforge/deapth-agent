// Smoke: shared LLM request policy — sampling omission, vision gating, output budget, protocol
// detection, image loading / aux-vision fallback (adapted from Hermes's provider profiles).
// Run: after pnpm build, `node testings/smoke-llm-wire.mjs` (repo root).
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { omitsSamplingParams, heuristicVisionSupport, modelSupportsVision, resolveMaxOutputTokens, resolveProtocol, normalizeProtocolBaseUrl, loadImageBase64, imageMarkerText, describeImageWithAuxModel, GEMINI_DEFAULT_MAX_OUTPUT_TOKENS, isMistralRoute, mistralToolCallId, isPayloadTooLargeError, nextMediaPolicy, promptCacheKey } from '../packages/llm/llm/lib/index.js'

let pass = 0
const failures = []
const check = (name, ok, detail) => {
  if (ok) { pass += 1; console.log(`  ✓ ${name}`) }
  else { failures.push(name); console.log(`  ✗ ${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`) }
}

console.log('1) sampling omission (Hermes _fixed_temperature_for_model)')
{
  check('o3 omits sampling', omitsSamplingParams('o3') === true)
  check('gpt-5 omits sampling', omitsSamplingParams('gpt-5-mini') === true)
  check('gpt-4o keeps sampling', omitsSamplingParams('gpt-4o') === false)
  check('claude-opus-4-7 omits sampling', omitsSamplingParams('claude-opus-4-7') === true)
  check('claude-sonnet-4-5 keeps sampling', omitsSamplingParams('claude-sonnet-4-5') === false)
  check('gemini-3.6-pro omits sampling', omitsSamplingParams('gemini-3.6-pro') === true)
  check('gemini-2.5-pro keeps sampling', omitsSamplingParams('gemini-2.5-pro') === false)
  check('deepseek-chat keeps sampling', omitsSamplingParams('deepseek-chat') === false)
}

console.log('2) vision gate (explicit flag wins over the name heuristic)')
{
  check('gpt-4o is vision', heuristicVisionSupport('gpt-4o') === true)
  check('claude-3-5-sonnet is vision', heuristicVisionSupport('claude-3-5-sonnet') === true)
  check('qwen2.5-vl is vision', heuristicVisionSupport('qwen2.5-vl-72b') === true)
  check('deepseek-chat is not vision', heuristicVisionSupport('deepseek-chat') === false)
  check('deepseek-flash is not vision', heuristicVisionSupport('deepseek-flash') === false)
  check('llama-3-70b is not vision', heuristicVisionSupport('llama-3-70b') === false)
  check('explicit true overrides a non-vision name', modelSupportsVision('my-relay-model', true) === true)
  check('explicit false overrides a vision name', modelSupportsVision('gpt-4o', false) === false)
  check('undefined falls back to heuristic', modelSupportsVision('gpt-4o', undefined) === true)
}

console.log('3) output budget (Gemini thinking ceiling, Anthropic thinking headroom, caps)')
{
  check('default 8192', resolveMaxOutputTokens({ model: 'm', requested: 8192, thinkingOn: false }) === 8192)
  check('unset → detected cap', resolveMaxOutputTokens({ model: 'm', maxOutputCap: 64000, thinkingOn: false }) === 64000)
  check('requested clamped by detected cap', resolveMaxOutputTokens({ model: 'm', requested: 16000, maxOutputCap: 8192, thinkingOn: false }) === 8192)
  check('requested clamped by context', resolveMaxOutputTokens({ model: 'm', requested: 16000, contextLength: 12000, thinkingOn: false }) === 12000)
  check('gemini thinking raises to 65535', resolveMaxOutputTokens({ model: 'gemini-3-pro', requested: 8192, thinkingOn: true, protocol: 'gemini' }) === GEMINI_DEFAULT_MAX_OUTPUT_TOKENS)
  check('gemini thinking still clamped by cap', resolveMaxOutputTokens({ model: 'gemini-3-pro', requested: 8192, maxOutputCap: 32768, thinkingOn: true, protocol: 'gemini' }) === 32768)
  check('gemini thinking off keeps 8192', resolveMaxOutputTokens({ model: 'gemini-3-pro', requested: 8192, thinkingOn: false, protocol: 'gemini' }) === 8192)
  check('gemma never raised', resolveMaxOutputTokens({ model: 'gemma-3-27b', requested: 4096, thinkingOn: true, protocol: 'gemini' }) === 4096)
  check('anthropic thinking keeps max_tokens > budget', resolveMaxOutputTokens({ model: 'claude-sonnet-4-5', requested: 8192, thinkingOn: true, thinkingBudget: 8000, protocol: 'anthropic' }) === 16192)
  check('anthropic cap still wins', resolveMaxOutputTokens({ model: 'claude-sonnet-4-5', requested: 8192, maxOutputCap: 12000, thinkingOn: true, thinkingBudget: 8000, protocol: 'anthropic' }) === 12000)
  check('never below 1', resolveMaxOutputTokens({ model: 'm', requested: 0, thinkingOn: false }) === 8192)
}

console.log('4) protocol detection (api_mode auto)')
{
  check('default + custom relay → openai', resolveProtocol('default', 'https://llm.asiainfo-sec.com/v1') === 'openai')
  check('litellm gateway stays openai', resolveProtocol('default', 'http://localhost:4000/v1') === 'openai')
  check('anthropic provider → anthropic', resolveProtocol('anthropic', '') === 'anthropic')
  check('claude provider alias → anthropic', resolveProtocol('claude', '') === 'anthropic')
  check('api.anthropic.com host → anthropic', resolveProtocol('default', 'https://api.anthropic.com') === 'anthropic')
  check('generativelanguage host → gemini', resolveProtocol('default', 'https://generativelanguage.googleapis.com') === 'gemini')
  check('gemini provider → gemini', resolveProtocol('gemini', '') === 'gemini')
  check('explicit api_mode wins', resolveProtocol('default', 'https://relay.example.com/v1', 'anthropic') === 'anthropic')
  check('explicit openai overrides host', resolveProtocol('default', 'https://api.anthropic.com', 'openai') === 'openai')
}

console.log('5) base_url normalization')
{
  check('anthropic empty → /v1', normalizeProtocolBaseUrl('anthropic', '') === 'https://api.anthropic.com/v1')
  check('anthropic bare host → /v1', normalizeProtocolBaseUrl('anthropic', 'https://api.anthropic.com') === 'https://api.anthropic.com/v1')
  check('anthropic versioned path kept', normalizeProtocolBaseUrl('anthropic', 'https://proxy.example.com/anthropic/v1') === 'https://proxy.example.com/anthropic/v1')
  check('gemini empty → /v1beta', normalizeProtocolBaseUrl('gemini', '') === 'https://generativelanguage.googleapis.com/v1beta')
  check('gemini bare host → /v1beta', normalizeProtocolBaseUrl('gemini', 'https://generativelanguage.googleapis.com') === 'https://generativelanguage.googleapis.com/v1beta')
  check('openai passthrough', normalizeProtocolBaseUrl('openai', 'https://x.example/v1/') === 'https://x.example/v1/')
}

console.log('6) image loading & aux-vision fallback')
{
  const dir = mkdtempSync(join(tmpdir(), 'deapth-vision-'))
  const png = join(dir, 'shot.png')
  // 1x1 transparent PNG
  writeFileSync(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'))
  const loaded = loadImageBase64({ path: png })
  check('loads file as base64 + media type', !!loaded && loaded.mediaType === 'image/png' && loaded.b64.length > 20 && loaded.hash.length === 64)
  const again = loadImageBase64({ path: png })
  check('hash stable for the same bytes', loaded && again && loaded.hash === again.hash)
  check('data URL parsed', loadImageBase64({ data: `data:image/jpeg;base64,${loaded?.b64 ?? ''}` })?.mediaType === 'image/jpeg')
  check('missing file → null', loadImageBase64({ path: join(dir, 'nope.png') }) === null)
  const keepA = process.env.DEAPTH_VISION_MODEL, keepB = process.env.DEAPTH_MODEL_NAME
  delete process.env.DEAPTH_VISION_MODEL; delete process.env.DEAPTH_MODEL_NAME
  check('no aux model → null', (await describeImageWithAuxModel({ path: png })) === null)
  process.env.DEAPTH_VISION_MODEL = 'same-model'; process.env.DEAPTH_MODEL_NAME = 'same-model'
  check('aux model == active model → null', (await describeImageWithAuxModel({ path: png })) === null)
  if (keepA !== undefined) process.env.DEAPTH_VISION_MODEL = keepA; else delete process.env.DEAPTH_VISION_MODEL
  if (keepB !== undefined) process.env.DEAPTH_MODEL_NAME = keepB; else delete process.env.DEAPTH_MODEL_NAME
  const marker = imageMarkerText({ path: png })
  check('marker names file + vision_analyze', marker.includes('shot.png') && marker.includes('vision_analyze'))
  rmSync(dir, { recursive: true, force: true })
}

console.log('7) Mistral tool ids, 413 media ladder, prompt_cache_key')
{
  const id1 = mistralToolCallId('call_1234567890abcdef')
  check('mistral id is 9 alphanumeric chars', /^[A-Za-z0-9]{9}$/.test(id1), id1)
  check('mistral id is deterministic', mistralToolCallId('call_1234567890abcdef') === id1)
  check('different calls map to different ids', mistralToolCallId('call_a') !== mistralToolCallId('call_b'))
  check('mistral route by model', isMistralRoute('default', 'https://relay.example/v1', 'codestral-latest') === true)
  check('mistral route by host', isMistralRoute('', 'https://api.mistral.ai/v1', 'm') === true)
  check('non-mistral route', isMistralRoute('default', 'https://relay.example/v1', 'gpt-4o') === false)

  check('413 is a payload error', isPayloadTooLargeError('Request Entity Too Large', 413) === true)
  check('Anthropic oversized image error matches', isPayloadTooLargeError('messages.1.content.0.image.source.base64.data: image exceeds 5 MB maximum: 6291456 bytes > 5242880 bytes', 400) === true)
  check('context-length error is not a payload error', isPayloadTooLargeError('maximum context length is 128000 tokens', 400) === false)
  check('rate limit is not a payload error', isPayloadTooLargeError('rate limit exceeded', 429) === false)

  const msgs = (roles) => roles.map((r) => ({ role: r.role, images: r.images ? [{}] : undefined }))
  const withTool = msgs([{ role: 'user', images: true }, { role: 'tool', images: true }, { role: 'user' }])
  check('ladder: full → stripTool', nextMediaPolicy('full', withTool) === 'stripTool')
  check('ladder: stripTool → none when only one user image message', nextMediaPolicy('stripTool', withTool) === 'none')
  check('ladder: latestOnly → none', nextMediaPolicy('latestOnly', withTool) === 'none')
  check('ladder ends', nextMediaPolicy('none', withTool) === null)
  const twoUser = msgs([{ role: 'user', images: true }, { role: 'user', images: true }])
  check('ladder skips stripTool without tool images', nextMediaPolicy('full', twoUser) === 'latestOnly')
  const oneUser = msgs([{ role: 'user', images: true }])
  check('ladder skips to none with one user image', nextMediaPolicy('full', oneUser) === 'none')
  check('ladder no images → null', nextMediaPolicy('full', msgs([{ role: 'user' }])) === null)

  const k1 = promptCacheKey({ system: 'sys', tools: [{ name: 't', parameters: { a: 1 } }], sessionId: 's1' })
  check('cache key is 48 hex chars', /^[0-9a-f]{48}$/.test(k1), k1)
  check('cache key stable', promptCacheKey({ system: 'sys', tools: [{ name: 't', parameters: { a: 1 } }], sessionId: 's1' }) === k1)
  check('cache key differs by session', promptCacheKey({ system: 'sys', tools: [], sessionId: 's2' }) !== promptCacheKey({ system: 'sys', tools: [], sessionId: 's1' }))
}

if (failures.length) { console.log(`\n${failures.length} failure(s): ${failures.join(', ')}`); process.exit(1) }
console.log(`\nall ${pass} checks passed`)
