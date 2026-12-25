/**
 * Cross-provider reasoning-effort normalization and wire dispatch (adapted from Hermes's
 * `agent/reasoning_effort.py` + per-provider `build_api_kwargs_extras` profiles).
 *
 * Core ideas carried over from Hermes:
 * - The internal effort ladder is wider than any vendor wire: `none < minimal < low < medium < high < xhigh < max`.
 *   Every vendor's wire only accepts a subset; `clampEffort` maps a request onto that subset, preferring the
 *   **nearest weaker** level (a clamp never escalates cost; `none` is never a degradation target for an enabled
 *   ask; declared vendor overrides such as Kimi K3 `medium → high` win). Unknown/bespoke levels pass through.
 * - Per-vendor wire shapes live in one table here: DeepSeek V4 / `deepseek-flash` get an explicit `thinking`
 *   toggle (omitting it makes the server default to on and demand `reasoning_content` echoes) plus top-level
 *   `reasoning_effort` low|medium|high|max (xhigh→max); V3 ids have no effort knob. OpenAI official accepts
 *   `reasoningEffort` only for its reasoning model families (minimal is rejected → low). OpenRouter goes
 *   through body `reasoning: { effort | enabled }`. Every other OpenAI-compatible relay (`provider: default`
 *   + own base_url, `custom`, vLLM, llama.cpp, …) gets top-level `reasoning_effort` clamped onto the widest
 *   OpenAI-compat vocabulary — plus the host/model quirks below (Groq only takes `none`/`default`, Ollama
 *   uses `think`, Kimi K3/K2, GLM-5.x, MiniMax-M4, Ox-Alpha have narrower ladders).
 * - Reasoning *content* parsing is not decided here: the adapter always reads `reasoning_content` /
 *   `reasoning` deltas from OpenAI-compatible streams (see `@deapth/llm-openai`).
 */

export type ReasoningFamily = 'deepseek' | 'openai' | 'openrouter' | 'generic'

export type CanonicalEffort = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'

/** Canonical low→high ordering used for clamping (Hermes's `EFFORT_LADDER` minus its Hermes-internal tiers). */
export const EFFORT_LADDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type LadderEffort = (typeof EFFORT_LADDER)[number]

/** Widest OpenAI-compatible wire vocabulary (OpenRouter, Nous Portal, custom relays). */
export const OPENAI_COMPAT_WIRE_EFFORTS: readonly LadderEffort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** OpenAI official reasoning families: `minimal` is rejected by o-series / gpt-5 (clamps to low). */
const OPENAI_REASONING_EFFORTS: readonly LadderEffort[] = ['none', 'low', 'medium', 'high', 'xhigh']

/** DeepSeek V4+ OpenAI-compatible endpoint (and `deepseek-flash`): low|medium|high|max, xhigh→max. */
const DEEPSEEK_V4_EFFORTS: readonly LadderEffort[] = ['low', 'medium', 'high', 'max']
const DEEPSEEK_V4_OVERRIDES: Record<string, string> = { xhigh: 'max' }

/** Moonshot / Kimi K3 (low|high|max; medium rounds to high, xhigh→max) vs K2-era (low|medium|high). */
const KIMI_K3_EFFORTS: readonly LadderEffort[] = ['low', 'high', 'max']
const KIMI_K3_OVERRIDES: Record<string, string> = { medium: 'high', xhigh: 'max' }
const KIMI_K2_EFFORTS: readonly LadderEffort[] = ['low', 'medium', 'high']

/** GLM-5.2 knob is high|max; GLM-5.3 widens to a graded low/medium/high/max scale. */
const GLM52_EFFORTS: readonly LadderEffort[] = ['high', 'max']
const GLM52_OVERRIDES: Record<string, string> = { xhigh: 'max' }
const GLM53_EFFORTS: readonly LadderEffort[] = ['low', 'medium', 'high', 'max']
const GLM53_OVERRIDES: Record<string, string> = { xhigh: 'max' }

/** OpenCode "Ox Alpha" (x-preview-f-free): thinking cannot be disabled; wire accepts low|high|max. */
const OX_ALPHA_EFFORTS: readonly LadderEffort[] = ['low', 'high', 'max']
const OX_ALPHA_OVERRIDES: Record<string, string> = { xhigh: 'max' }

/** Models that always think and reject `reasoning_effort: "none"` — the lowest level is used instead. */
const ALWAYS_THINK_MODELS: ReadonlySet<string> = new Set(['minimax-m4', 'minimax-m3.1-flash'])

/** Canonical tiers: off < minimal < low < medium < high < xhigh (max folds into xhigh). */
export function normalizeEffort(raw?: string | null): CanonicalEffort | null {
  if (raw == null) return null
  const e = String(raw).trim().toLowerCase()
  if (!e) return null
  if (['off', 'none', 'disabled', 'disable', 'false', '0', 'no'].includes(e)) return 'off'
  if (['minimal', 'min', 'minimum'].includes(e)) return 'minimal'
  if (['low', 'light'].includes(e)) return 'low'
  if (['medium', 'med', 'mid', 'default', 'normal'].includes(e)) return 'medium'
  if (['high', 'deep'].includes(e)) return 'high'
  if (['xhigh', 'max', 'maximum', 'veryhigh', 'very-high'].includes(e)) return 'xhigh'
  return null // unknown/custom tier — passed through untouched by generic relays
}

/** Lower-case model id with any `vendor/` prefix stripped. */
function bareModel(model?: string | null): string {
  const m = String(model ?? '').trim().toLowerCase()
  const slash = m.lastIndexOf('/')
  return slash >= 0 ? m.slice(slash + 1) : m
}

/**
 * Clamp a requested ladder level onto a wire's supported set (Hermes `clamp_effort` semantics):
 * verbatim when supported; a declared vendor override next; otherwise the nearest **weaker** supported
 * level (never escalate cost); when nothing weaker exists, the weakest supported level. `none` is never
 * chosen as a degradation target for an enabled ask. Unrecognized/bespoke levels pass through.
 */
export function clampEffort(effort: string, supported?: readonly string[], overrides?: Record<string, string>): string {
  const req = String(effort ?? '').trim().toLowerCase()
  if (!req || !supported || !supported.length) return req
  const sup = supported.map((s) => String(s).trim().toLowerCase()).filter((l) => (EFFORT_LADDER as readonly string[]).includes(l))
  if (!sup.length) return req
  if (sup.includes(req)) return req
  if (overrides && overrides[req] && sup.includes(overrides[req])) return overrides[req]
  if (!(EFFORT_LADDER as readonly string[]).includes(req)) return req
  const candidates = sup.filter((l) => l !== 'none')
  if (!candidates.length) return req
  const idx = EFFORT_LADDER.indexOf(req as LadderEffort)
  const below = candidates.filter((l) => EFFORT_LADDER.indexOf(l as LadderEffort) < idx)
  const pick = below.length ? below : candidates
  return pick.reduce((best, cur) => {
    const bi = EFFORT_LADDER.indexOf(best as LadderEffort)
    const ci = EFFORT_LADDER.indexOf(cur as LadderEffort)
    return below.length ? (ci > bi ? cur : best) : (ci < bi ? cur : best)
  })
}

/**
 * Decide which reasoning-dispatch scheme applies. Provider name first (explicit `deepseek*` / `openrouter`),
 * then the base_url host (official OpenAI / Azure), then the model id (a DeepSeek model behind a
 * generic relay still speaks the DeepSeek wire dialect); everything else is a generic OpenAI-compatible relay.
 */
export function detectReasoningFamily(provider?: string, baseURL?: string, model?: string): ReasoningFamily {
  const p = (provider ?? '').toLowerCase()
  const u = (baseURL ?? '').toLowerCase()
  const m = bareModel(model)
  if (p.includes('openrouter') || u.includes('openrouter.ai')) return 'openrouter'
  if (p.includes('deepseek')) return 'deepseek'
  if (p === 'openai' || p === 'azure-openai' || p === 'default' || p === '') {
    if (!u || u.includes('api.openai.com') || u.includes('openai.azure.com')) return 'openai'
  }
  if (u.includes('api.openai.com') || u.includes('openai.azure.com')) return 'openai'
  if (m.startsWith('deepseek')) return 'deepseek'
  return 'generic'
}

/** Multiple spellings of a model name (as-is / lowercase / dot-dash swap / provider prefix stripped), adapted from Hermes's "any sensible spelling". */
function modelKeys(name: string, provider?: string): string[] {
  const out = new Set<string>()
  const add = (k: string) => {
    const s = k.trim()
    if (!s) return
    out.add(s)
    out.add(s.toLowerCase())
    out.add(s.replace(/\./g, '-'))
    out.add(s.replace(/-/g, '.'))
    out.add(s.replace(/-/g, '.').toLowerCase())
  }
  add(name)
  if (provider) add(`${provider}/${name}`)
  const slash = name.lastIndexOf('/')
  if (slash >= 0) add(name.slice(slash + 1))
  return [...out]
}

/**
 * Resolve per-model overrides (adapted from Hermes agent.reasoning_overrides):
 * the key is any sensible spelling (exact / dot-dash swapped / with or without provider prefix), exact first then fuzzy (normalized-suffix match).
 */
export function resolveModelOverride(
  overrides: Record<string, string> | undefined | null,
  model: string,
  provider?: string,
): string | undefined {
  if (!overrides) return undefined
  const entries = Object.entries(overrides).filter(([k]) => k.trim())
  if (!entries.length) return undefined
  const keys = modelKeys(model, provider)
  for (const [k, v] of entries) {
    if (modelKeys(k).some((kk) => keys.includes(kk))) return v
  }
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
  const nm = norm(model.slice(model.lastIndexOf('/') + 1))
  for (const [k, v] of entries) {
    const nk = norm(k.slice(k.lastIndexOf('/') + 1))
    if (nk && nm && (nm === nk || nm.endsWith(nk) || nk.endsWith(nm))) return v
  }
  return undefined
}

export interface ReasoningBuildResult {
  /** AI SDK providerOptions (merged into streamText). */
  providerOptions?: Record<string, unknown>
  /** Fields to merge into the request JSON body (OpenRouter, DeepSeek, generic relays …). */
  body?: Record<string, unknown>
  /** Whether this provider/model actually accepts it (unaccepted is ignored with a reason). */
  applied: boolean
  /** The final on-the-wire effective value, null when none. */
  wire: string | null
  /** Reason when ignored (for diagnostics). */
  note?: string
}

/** DeepSeek thinking-capable ids: V4+ (`deepseek-v4*`, … but not V3) and the version-less `deepseek-flash`. */
function isDeepSeekThinkingModel(bare: string): boolean {
  if (bare === 'deepseek-flash' || bare.startsWith('deepseek-flash-') || bare.startsWith('deepseek-flash.')) return true
  return bare.startsWith('deepseek-v') && !bare.startsWith('deepseek-v3')
}

/** Local Ollama endpoints: `think` is the native toggle (their /v1 ignores `extra_body.think`). */
function looksLikeOllama(baseURL: string): boolean {
  if (!baseURL) return false
  if (/:11434(\/|$)/.test(baseURL)) return true
  try {
    const host = new URL(baseURL.includes('://') ? baseURL : `http://${baseURL}`).hostname.toLowerCase()
    return host === 'ollama.com' || host.endsWith('.ollama.com') || host.split('.').includes('ollama')
  } catch { return false }
}

/** Known model-specific effort vocabularies for models reached through a generic relay. */
function genericModelVocab(bare: string): { efforts?: readonly string[]; overrides?: Record<string, string> } {
  if (/(?:^|[^a-z0-9])k3(?:[^a-z0-9]|$)/.test(bare)) return { efforts: KIMI_K3_EFFORTS, overrides: KIMI_K3_OVERRIDES }
  if (bare.startsWith('kimi-k2') || /(?:^|[^a-z0-9])k2(?:[^a-z0-9]|$)/.test(bare)) return { efforts: KIMI_K2_EFFORTS }
  if (bare.startsWith('glm-5.2')) return { efforts: GLM52_EFFORTS, overrides: GLM52_OVERRIDES }
  if (bare.startsWith('glm-5.3')) return { efforts: GLM53_EFFORTS, overrides: GLM53_OVERRIDES }
  if (bare === 'x-preview-f-free') return { efforts: OX_ALPHA_EFFORTS, overrides: OX_ALPHA_OVERRIDES }
  return {}
}

function isOpenAIReasoningModel(bare: string): boolean {
  return /^(o\d|gpt-5|gpt-6|gpt-oss|codex)/.test(bare)
}

/**
 * Compute the reasoning options actually dispatched for a request (doesn't mutate the input).
 * `family` defaults to detection from provider/baseURL/model when not given.
 */
export function buildReasoning(opts: {
  family?: ReasoningFamily
  provider?: string
  baseURL?: string
  model: string
  effort?: string | null
}): ReasoningBuildResult {
  const { model, effort } = opts
  const family = opts.family ?? detectReasoningFamily(opts.provider, opts.baseURL, model)
  if (effort == null || String(effort).trim() === '') {
    return { applied: false, wire: null }
  }
  const canon = normalizeEffort(effort)
  if (canon === null) {
    return { applied: false, wire: null, note: `Unknown reasoning_effort '${String(effort)}' ignored (use none/minimal/low/medium/high/xhigh).` }
  }
  const bare = bareModel(model)
  const baseURL = (opts.baseURL ?? '').toLowerCase()
  const ladder = (canon === 'off' ? 'none' : canon) as LadderEffort

  if (family === 'openai') {
    if (!isOpenAIReasoningModel(bare)) {
      return { applied: false, wire: null, note: `reasoning_effort ignored for '${model}' (not an OpenAI reasoning model).` }
    }
    const wire = clampEffort(ladder, OPENAI_REASONING_EFFORTS)
    return { providerOptions: { openai: { reasoningEffort: wire } }, applied: true, wire }
  }

  if (family === 'openrouter') {
    if (canon === 'off') return { body: { reasoning: { enabled: false } }, applied: true, wire: 'off' }
    const wire = clampEffort(ladder, OPENAI_COMPAT_WIRE_EFFORTS)
    return { body: { reasoning: { effort: wire } }, applied: true, wire }
  }

  if (family === 'deepseek') {
    if (!isDeepSeekThinkingModel(bare)) {
      return { applied: false, wire: null, note: `reasoning_effort ignored for '${model}' (not a DeepSeek V4 / deepseek-flash thinking model).` }
    }
    if (canon === 'off') return { body: { thinking: { type: 'disabled' } }, applied: true, wire: 'off' }
    const wire = clampEffort(ladder, DEEPSEEK_V4_EFFORTS, DEEPSEEK_V4_OVERRIDES)
    return { body: { thinking: { type: 'enabled' }, reasoning_effort: wire }, applied: true, wire }
  }

  // generic: any other OpenAI-compatible relay (`provider: default` + own base_url, custom, vLLM, llama.cpp, …)
  if (canon === 'off') {
    if (ALWAYS_THINK_MODELS.has(bare)) return { body: { reasoning_effort: 'low' }, applied: true, wire: 'low' }
    const body: Record<string, unknown> = { reasoning_effort: 'none' }
    if (looksLikeOllama(baseURL)) body.think = false
    return { body, applied: true, wire: 'none' }
  }
  // Groq's OpenAI-compatible wire only accepts `none` / `default` for reasoning_effort; anything graded 400s.
  if (baseURL.includes('api.groq.com')) return { body: { reasoning_effort: 'default' }, applied: true, wire: 'default' }
  const { efforts, overrides } = genericModelVocab(bare)
  const wire = clampEffort(ladder, efforts ?? OPENAI_COMPAT_WIRE_EFFORTS, overrides)
  return { body: { reasoning_effort: wire }, applied: true, wire }
}

/** Compute the wire value only (for gateway sessionInfo.reasoning_effort_wire display). */
export function wireReasoningEffort(opts: {
  provider?: string
  baseURL?: string
  model: string
  effort?: string | null
  overrides?: Record<string, string>
}): { raw: string | null; wire: string | null; family: ReasoningFamily; applied: boolean; note?: string } {
  const family = detectReasoningFamily(opts.provider, opts.baseURL, opts.model)
  const overridden = resolveModelOverride(opts.overrides, opts.model, opts.provider)
  const raw = (overridden ?? opts.effort ?? null) || null
  const built = buildReasoning({ family, provider: opts.provider, baseURL: opts.baseURL, model: opts.model, effort: raw })
  return { raw, wire: built.wire, family, applied: built.applied, ...(built.note ? { note: built.note } : {}) }
}
