/**
 * Cross-provider normalization and dispatch strategy for reasoning effort.
 *
 * Per-vendor quirks (against the 2025-2026 API reality / AI SDK providerOptions):
 * - DeepSeek (@ai-sdk/deepseek): only accepts `low | high | max`, passed via `providerOptions.deepseek.reasoningEffort`;
 *   turning thinking off requires `providerOptions.deepseek.thinking = { type: 'disabled' }` (enabled by default).
 * - OpenAI official (@ai-sdk/openai): only accepts `providerOptions.openai.reasoningEffort` for reasoning models
 *   (o-series / gpt-5 / codex / gpt-oss); non-reasoning models get a 400. No coarser granularity beyond "minimal".
 * - OpenRouter: uniformly goes in the request body `reasoning: { effort }` (or `{ enabled: false }` to disable), not providerOptions.
 * - other OpenAI-compatible endpoints (self-hosted relay / vLLM etc.): parameter names vary per vendor (some `reasoning_effort`,
 *   some unsupported — a 400 if sent), so by default nothing is dispatched, use `model.extra_body` to pass it explicitly.
 */

export type ReasoningFamily = 'deepseek' | 'openai' | 'openrouter' | 'generic'

export type CanonicalEffort = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'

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
  return null // unknown/custom tier
}

/** Decide which reasoning-dispatch scheme by provider name / base_url (model name not consulted, except for the official-OpenAI model check). */
export function detectReasoningFamily(provider?: string, baseURL?: string): ReasoningFamily {
  const p = (provider ?? '').toLowerCase()
  const u = (baseURL ?? '').toLowerCase()
  if (p.includes('deepseek')) return 'deepseek'
  if (p.includes('openrouter') || u.includes('openrouter.ai')) return 'openrouter'
  if (p === 'openai' || p === 'azure-openai' || p === 'default' || p === '') {
    if (!u || u.includes('api.openai.com') || u.includes('openai.azure.com')) return 'openai'
  }
  if (u.includes('api.openai.com')) return 'openai'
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
  /** Fields to merge into the request JSON body (OpenRouter etc.). */
  body?: Record<string, unknown>
  /** Whether this provider/model actually accepts it (unaccepted is ignored with a reason). */
  applied: boolean
  /** The final on-the-wire effective value, null when none. */
  wire: string | null
  /** Reason when ignored (for diagnostics). */
  note?: string
}

/**
 * Map a canonical tier to the wire value a vendor accepts (no "off" handling here; disabling goes through a separate disconnect).
 * deepseek: low|high|max; openai / openrouter: none|minimal|low|medium|high|xhigh.
 */
export function mapEffortForFamily(family: ReasoningFamily, canon: CanonicalEffort): string | null {
  switch (family) {
    case 'deepseek':
      if (canon === 'minimal' || canon === 'low') return 'low'
      if (canon === 'medium' || canon === 'high') return 'high'
      return 'max'
    case 'openai':
    case 'openrouter':
      return canon === 'off' ? 'none' : canon
    default:
      return canon
  }
}

/** Compute the reasoning options actually dispatched for a request (doesn't mutate the input). */
export function buildReasoning(opts: {
  family: ReasoningFamily
  model: string
  effort?: string | null
}): ReasoningBuildResult {
  const { family, model, effort } = opts
  if (effort == null || String(effort).trim() === '') {
    return { applied: false, wire: null }
  }
  const canon = normalizeEffort(effort)
  if (canon === null) {
    return { applied: false, wire: null, note: `Unknown reasoning_effort '${String(effort)}' ignored (use none/minimal/low/medium/high/xhigh).` }
  }
  if (canon === 'off') {
    switch (family) {
      case 'deepseek':
        return { providerOptions: { deepseek: { thinking: { type: 'disabled' } } }, applied: true, wire: 'off' }
      case 'openai':
        if (!/^(o\d|gpt-5|gpt-oss|codex)/i.test(model)) {
          return { applied: false, wire: null, note: `reasoning_effort ignored for '${model}' (not an OpenAI reasoning model).` }
        }
        return { providerOptions: { openai: { reasoningEffort: 'none' } }, applied: true, wire: 'none' }
      case 'openrouter':
        return { body: { reasoning: { enabled: false } }, applied: true, wire: 'off' }
      default:
        return { applied: false, wire: null, note: 'reasoning_effort not sent for generic provider (use model.extra_body to pass provider-specific fields).' }
    }
  }
  switch (family) {
    case 'deepseek': {
      const mapped = mapEffortForFamily('deepseek', canon) as 'low' | 'high' | 'max'
      return { providerOptions: { deepseek: { reasoningEffort: mapped } }, applied: true, wire: mapped }
    }
    case 'openai': {
      if (!/^(o\d|gpt-5|gpt-oss|codex)/i.test(model)) {
        return { applied: false, wire: null, note: `reasoning_effort ignored for '${model}' (not an OpenAI reasoning model).` }
      }
      const mapped = mapEffortForFamily('openai', canon) as string
      return { providerOptions: { openai: { reasoningEffort: mapped } }, applied: true, wire: mapped }
    }
    case 'openrouter': {
      const mapped = mapEffortForFamily('openrouter', canon) as string
      return { body: { reasoning: { effort: mapped } }, applied: true, wire: mapped }
    }
    default:
      return { applied: false, wire: null, note: 'reasoning_effort not sent for generic provider (use model.extra_body to pass provider-specific fields).' }
  }
}

/** Compute the wire value only (for gateway sessionInfo.reasoning_effort_wire display). */
export function wireReasoningEffort(opts: {
  provider?: string
  baseURL?: string
  model: string
  effort?: string | null
  overrides?: Record<string, string>
}): { raw: string | null; wire: string | null; family: ReasoningFamily; applied: boolean; note?: string } {
  const family = detectReasoningFamily(opts.provider, opts.baseURL)
  const overridden = resolveModelOverride(opts.overrides, opts.model, opts.provider)
  const raw = (overridden ?? opts.effort ?? null) || null
  const built = buildReasoning({ family, model: opts.model, effort: raw })
  return { raw, wire: built.wire, family, applied: built.applied, ...(built.note ? { note: built.note } : {}) }
}
