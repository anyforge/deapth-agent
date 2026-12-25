// Smoke: per-provider reasoning-effort dispatch (adapted from Hermes's reasoning_effort.py semantics).
// Run: after pnpm build, `node testings/smoke-reasoning.mjs` (repo root).
import { buildReasoning, clampEffort, detectReasoningFamily, EFFORT_LADDER, OPENAI_COMPAT_WIRE_EFFORTS, wireReasoningEffort } from '../packages/llm/llm/lib/index.js'

let pass = 0
const failures = []
const check = (name, ok, detail) => {
  if (ok) { pass += 1; console.log(`  ✓ ${name}`) }
  else { failures.push(name); console.log(`  ✗ ${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`) }
}
const wire = (o) => buildReasoning(o).wire

console.log('1) clampEffort (Hermes semantics: nearest weaker, never escalate, overrides first)')
{
  check('supported level passes verbatim', clampEffort('medium', ['low', 'medium', 'high']) === 'medium')
  check('unsupported → nearest weaker', clampEffort('xhigh', ['low', 'medium', 'high']) === 'high')
  check('below floor → weakest supported', clampEffort('minimal', ['low', 'medium', 'high']) === 'low')
  check('none is never a degradation target', clampEffort('minimal', ['none', 'low', 'high']) === 'low')
  check('vendor override wins', clampEffort('medium', ['low', 'high', 'max'], { medium: 'high' }) === 'high')
  check('unknown bespoke level passes through', clampEffort('turbo', ['low', 'high']) === 'turbo')
  check('empty supported set passes through', clampEffort('medium', []) === 'medium')
}

console.log('2) family detection — provider first, then base_url host, then a DeepSeek model id')
{
  check('default + custom url → generic', detectReasoningFamily('default', 'https://llm.example.com/v1', 'some-model') === 'generic')
  check('default + custom url + deepseek-flash → deepseek', detectReasoningFamily('default', 'https://llm.example.com/v1', 'deepseek-flash') === 'deepseek')
  check('default without url → openai', detectReasoningFamily('default', '', 'gpt-5') === 'openai')
  check('openai + api.openai.com → openai', detectReasoningFamily('openai', 'https://api.openai.com/v1', 'gpt-5') === 'openai')
  check('openai + custom url → generic', detectReasoningFamily('openai', 'https://relay.example.com/v1', 'gpt-5') === 'generic')
  check('openrouter by provider/base_url', detectReasoningFamily('openrouter', '', 'deepseek-chat') === 'openrouter' && detectReasoningFamily('x', 'https://openrouter.ai/api/v1', 'x') === 'openrouter')
  check('deepseek provider', detectReasoningFamily('deepseek', '', 'deepseek-chat') === 'deepseek')
}

console.log('3) generic / custom OpenAI-compatible relay (the "provider: default + own base_url" case)')
{
  check('medium is sent as top-level reasoning_effort=medium', wire({ provider: 'default', baseURL: 'https://llm.example.com/v1', model: 'glm-4.5', effort: 'medium' }) === 'medium')
  check('off → reasoning_effort=none', wire({ provider: 'default', baseURL: 'https://llm.example.com/v1', model: 'glm-4.5', effort: 'off' }) === 'none')
  check('xhigh → xhigh (openai-compat supports it)', wire({ provider: 'default', baseURL: 'https://llm.example.com/v1', model: 'm', effort: 'xhigh' }) === 'xhigh')
  const r = buildReasoning({ provider: 'default', baseURL: 'https://llm.example.com/v1', model: 'glm-4.5', effort: 'medium' })
  check('body carries top-level reasoning_effort', r.body?.reasoning_effort === 'medium' && r.applied === true)
  check('groq → default', wire({ provider: 'default', baseURL: 'https://api.groq.com/openai/v1', model: 'llama-x', effort: 'high' }) === 'default')
  const oll = buildReasoning({ provider: 'default', baseURL: 'http://127.0.0.1:11434/v1', model: 'qwen3', effort: 'off' })
  check('ollama off → think:false + reasoning_effort none', oll.body?.think === false && oll.body?.reasoning_effort === 'none')
  check('minimax-m4 never gets none (uses low)', wire({ provider: 'default', baseURL: 'https://relay.example.com/v1', model: 'MiniMax-M4', effort: 'off' }) === 'low')
  check('kimi-k3 medium → high', wire({ provider: 'default', baseURL: 'https://relay.example.com/v1', model: 'kimi-k3', effort: 'medium' }) === 'high')
  check('kimi-k3 xhigh → max', wire({ provider: 'default', baseURL: 'https://relay.example.com/v1', model: 'kimi-k3', effort: 'xhigh' }) === 'max')
  check('glm-5.2 medium → high (floor)', wire({ provider: 'default', baseURL: 'https://relay.example.com/v1', model: 'glm-5.2', effort: 'medium' }) === 'high')
  check('glm-5.3 medium → medium', wire({ provider: 'default', baseURL: 'https://relay.example.com/v1', model: 'glm-5.3', effort: 'medium' }) === 'medium')
}

console.log('4) DeepSeek V4 / deepseek-flash')
{
  const on = buildReasoning({ provider: 'default', baseURL: 'https://relay.example.com/v1', model: 'deepseek-flash', effort: 'medium' })
  check('deepseek-flash: thinking enabled + reasoning_effort medium', on.body?.thinking?.type === 'enabled' && on.body?.reasoning_effort === 'medium')
  check('deepseek-v4-pro xhigh → max', wire({ provider: 'deepseek', baseURL: '', model: 'deepseek-v4-pro', effort: 'xhigh' }) === 'max')
  const off = buildReasoning({ provider: 'deepseek', baseURL: '', model: 'deepseek-flash', effort: 'none' })
  check('deepseek-flash off → thinking disabled', off.body?.thinking?.type === 'disabled')
  check('deepseek-chat (V3) gets no effort field', buildReasoning({ provider: 'deepseek', baseURL: '', model: 'deepseek-chat', effort: 'high' }).applied === false)
  check('deepseek-flash low stays low', wire({ provider: 'deepseek', baseURL: '', model: 'deepseek-flash', effort: 'low' }) === 'low')
}

console.log('5) OpenAI official / OpenRouter')
{
  check('openai non-reasoning model ignored', buildReasoning({ provider: 'openai', baseURL: '', model: 'gpt-4o-mini', effort: 'high' }).applied === false)
  check('openai o3 minimal → low', wire({ provider: 'openai', baseURL: '', model: 'o3', effort: 'minimal' }) === 'low')
  check('openai gpt-5 high → high', wire({ provider: 'openai', baseURL: '', model: 'gpt-5', effort: 'high' }) === 'high')
  const or = buildReasoning({ provider: 'openrouter', baseURL: '', model: 'x', effort: 'medium' })
  check('openrouter medium → reasoning.effort', or.body?.reasoning?.effort === 'medium')
  const orOff = buildReasoning({ provider: 'openrouter', baseURL: '', model: 'x', effort: 'none' })
  check('openrouter none → reasoning.enabled=false', orOff.body?.reasoning?.enabled === false)
}

console.log('6) wireReasoningEffort diagnostics (sessionInfo)')
{
  const w = wireReasoningEffort({ provider: 'default', baseURL: 'https://llm.example.com/v1', model: 'deepseek-flash', effort: 'medium' })
  check('family deepseek, wire medium, applied', w.family === 'deepseek' && w.wire === 'medium' && w.applied === true)
  const w2 = wireReasoningEffort({ provider: 'openai', baseURL: '', model: 'gpt-4o-mini', effort: 'high' })
  check('ignored model carries a note', w2.applied === false && typeof w2.note === 'string')
  check('OPENAI_COMPAT_WIRE_EFFORTS is the widest ladder', OPENAI_COMPAT_WIRE_EFFORTS.length === EFFORT_LADDER.length)
}

if (failures.length) { console.log(`\n${failures.length} failure(s): ${failures.join(', ')}`); process.exit(1) }
console.log(`\nall ${pass} checks passed`)
