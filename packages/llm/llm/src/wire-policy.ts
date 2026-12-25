/**
 * Request-shape policy shared by every LLM adapter — adapted from Hermes's provider profiles
 * (`providers/base.py`, `plugins/model-providers/*`), `agent/anthropic_adapter.py`,
 * `agent/vision_message_prep.py` and `agent/gemini_model_family.py`:
 *
 * - Sampling params that certain model families reject with HTTP 400 are omitted up-front
 *   (OpenAI reasoning families demand temperature=1; Claude Opus 4.7+ forbids temperature/top_p;
 *   Gemini 3.6+ deprecated the sampling controls). The adapter also retries once without them
 *   when an unknown route answers "unsupported temperature" — the caller keeps the route verdict.
 * - Vision capability: an explicit flag (config `model.vision` / detected `model_capabilities`)
 *   wins over the model-name heuristic; non-vision models must never receive image parts.
 * - Output-token budget: Gemini bills thinking tokens against `maxOutputTokens`, so enabling
 *   thinking raises the cap to the published ceiling (65535) or the answer starves
 *   (`finishReason=MAX_TOKENS`); Anthropic requires a positive `max_tokens` larger than a manual
 *   thinking budget; everything is clamped by the detected model max output / context window.
 * - Protocol detection (`api_mode: auto`): provider label, then base_url host, so direct
 *   Anthropic / Gemini keys work while OpenAI-compatible relays (LiteLLM, gateways) stay on the
 *   chat-completions wire.
 */

import { createHash } from 'node:crypto'

export type WireProtocol = 'openai' | 'anthropic' | 'gemini'

/** How image parts are treated on a request retry after a payload-too-large rejection (413 recovery). */
export type MediaPolicy = 'full' | 'shrink' | 'stripTool' | 'latestOnly' | 'none'

/** Gemini caps: published output ceiling; thinking tokens count against maxOutputTokens. */
export const GEMINI_DEFAULT_MAX_OUTPUT_TOKENS = 65535

/** Lower-case model id with any `vendor/` prefix stripped. */
export function bareModelId(model?: string | null): string {
  const m = String(model ?? '').trim().toLowerCase()
  const slash = m.lastIndexOf('/')
  return slash >= 0 ? m.slice(slash + 1) : m
}

/** `gemini-3.7-pro` → [3, 7]; `gemini-4-argon` → [4, 0]; non-Gemini → null. */
export function geminiVersion(bare: string): [number, number] | null {
  const m = /^gemini-(\d+)(?:\.(\d+))?/.exec(bare)
  return m ? [Number(m[1]), Number(m[2] ?? 0)] : null
}

export function isGeminiModel(bare: string): boolean {
  return bare.startsWith('gemini')
}

export function isClaudeModel(bare: string): boolean {
  return bare.includes('claude')
}

/** Claude families that still accept sampling params (legacy manual-thinking / 4.6 generation). */
const CLAUDE_SAMPLING_ALLOWED = [
  'claude-3', 'claude-opus-4-0', 'claude-opus-4.0', 'claude-opus-4-1', 'claude-opus-4.1',
  'claude-sonnet-4-0', 'claude-sonnet-4.0', 'claude-opus-4-2025', 'claude-sonnet-4-2025',
  'claude-opus-4-5', 'claude-opus-4.5', 'claude-sonnet-4-5', 'claude-sonnet-4.5', 'claude-haiku-4-5', 'claude-haiku-4.5',
  'claude-opus-4-6', 'claude-opus-4.6', 'claude-sonnet-4-6', 'claude-sonnet-4.6',
]

/** Claude Opus 4.7+ (unknown Claude defaults to forbidding): any non-default temperature/top_p 400s. */
export function claudeForbidsSampling(bare: string): boolean {
  return isClaudeModel(bare) && !CLAUDE_SAMPLING_ALLOWED.some((s) => bare.includes(s))
}

/** Whether temperature/top_p must be omitted for this model (Hermes `_fixed_temperature_for_model`). */
export function omitsSamplingParams(model?: string | null): boolean {
  const m = bareModelId(model)
  if (!m) return false
  if (/^(o\d|gpt-5|gpt-6|gpt-oss|codex)/.test(m)) return true
  const g = geminiVersion(m)
  if (g && (g[0] > 3 || (g[0] === 3 && g[1] >= 6))) return true
  if (claudeForbidsSampling(m)) return true
  return false
}

/** Model families known to lack vision even when their name looks multimodal. */
const NON_VISION_MODEL = /^(deepseek-(chat|reasoner|v3|r1)|o1-mini|o3-mini)/

/** Model-name heuristic for vision support (union of the previous gateway + adapter patterns). */
export function heuristicVisionSupport(model?: string | null): boolean {
  const m = bareModelId(model)
  if (!m) return false
  if (NON_VISION_MODEL.test(m)) return false
  return /(gpt-4o|gpt-4\.1|gpt-5|chatgpt-4o|o1|o3|o4|claude|gemini|qwen.*(vl|omni)|qwen4|qvq|glm-.*v|llava|pixtral|vision|llama-.*vision|internvl|multimodal|omni)/.test(m)
}

/** Vision gate: an explicit capability (config / detected metadata) wins over the name heuristic. */
export function modelSupportsVision(model?: string | null, explicit?: boolean): boolean {
  if (typeof explicit === 'boolean') return explicit
  return heuristicVisionSupport(model)
}

export interface MaxOutputBudgetInput {
  model: string
  /** Configured max_tokens (model.max_tokens) — wins over the detected cap when set. */
  requested?: number | null
  /** Detected / declared max output tokens for this model. */
  maxOutputCap?: number | null
  /** Context window (tokens) — hard ceiling for the output budget. */
  contextLength?: number | null
  /** Whether this request will think (reasoning effort not off / rejected). */
  thinkingOn: boolean
  /** Manual thinking budget (Anthropic `budget_tokens`) when thinking is on. */
  thinkingBudget?: number | null
  protocol?: WireProtocol
}

/** Fallback output cap when neither config nor detection supplies one. */
const DEFAULT_MAX_OUTPUT = 8192

/**
 * Resolve the max output tokens actually sent to the model.
 * Mirrors Hermes: config wins; Gemini thinking raises the cap to the published ceiling; Anthropic
 * needs max_tokens > thinking budget; the result is clamped by detected max output and context.
 */
export function resolveMaxOutputTokens(opts: MaxOutputBudgetInput): number {
  const requested = Number(opts.requested)
  const cap = Number(opts.maxOutputCap)
  const ctx = Number(opts.contextLength)
  const capValid = Number.isFinite(cap) && cap > 0
  const ctxValid = Number.isFinite(ctx) && ctx > 0
  let base = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : (capValid ? Math.floor(cap) : DEFAULT_MAX_OUTPUT)
  const bare = bareModelId(opts.model)
  const protocol = opts.protocol ?? 'openai'

  if (protocol === 'gemini' && isGeminiModel(bare) && opts.thinkingOn && !bare.startsWith('gemma')) {
    // Thought tokens bill against maxOutputTokens: a small global cap starves the answer.
    base = Math.max(base, GEMINI_DEFAULT_MAX_OUTPUT_TOKENS)
  }
  if (protocol === 'anthropic' && opts.thinkingOn && Number.isFinite(Number(opts.thinkingBudget)) && Number(opts.thinkingBudget) > 0) {
    // Anthropic requires max_tokens > budget_tokens; leave room for the answer.
    base = Math.max(base, Math.floor(Number(opts.thinkingBudget)) + 8192)
  }
  let ceiling = Number.POSITIVE_INFINITY
  if (capValid) ceiling = Math.min(ceiling, Math.floor(cap))
  if (ctxValid) ceiling = Math.min(ceiling, Math.floor(ctx))
  if (Number.isFinite(ceiling) && ceiling >= 1) base = Math.min(base, ceiling)
  return Math.max(1, Math.floor(base))
}

/**
 * Resolve the wire protocol for a provider entry (`api_mode: auto`):
 * explicit config wins; otherwise base_url host, then provider label. Unknown relays (LiteLLM,
 * gateways) stay on the OpenAI-compatible chat-completions wire.
 */
export function resolveProtocol(provider?: string, baseURL?: string, explicit?: string | null): WireProtocol {
  const ex = String(explicit ?? '').trim().toLowerCase()
  if (ex === 'anthropic' || ex === 'anthropic_messages') return 'anthropic'
  if (ex === 'gemini' || ex === 'google') return 'gemini'
  if (ex === 'openai' || ex === 'chat_completions' || ex === 'compatible') return 'openai'
  const p = String(provider ?? '').trim().toLowerCase()
  const u = String(baseURL ?? '').trim().toLowerCase()
  if (u.includes('api.anthropic.com')) return 'anthropic'
  if (u.includes('generativelanguage.googleapis.com') || u.includes('aiplatform.googleapis.com')) return 'gemini'
  if (p.includes('anthropic') || p.includes('claude')) return 'anthropic'
  if (p === 'gemini' || p === 'google' || p === 'vertex' || p === 'vertex-ai' || p === 'vertexai') return 'gemini'
  return 'openai'
}

/** Normalize base_url for the chosen protocol (AI SDK providers expect the versioned root). */
export function normalizeProtocolBaseUrl(protocol: WireProtocol, baseURL?: string | null): string | undefined {
  const raw = String(baseURL ?? '').trim()
  if (protocol === 'anthropic') {
    if (!raw) return 'https://api.anthropic.com/v1'
    const noSlash = raw.replace(/\/+$/, '')
    try {
      const u = new URL(noSlash)
      if (!u.pathname || u.pathname === '/') return `${noSlash}/v1`
      return noSlash
    } catch { return noSlash }
  }
  if (protocol === 'gemini') {
    if (!raw) return 'https://generativelanguage.googleapis.com/v1beta'
    const noSlash = raw.replace(/\/+$/, '')
    try {
      const u = new URL(noSlash)
      if ((!u.pathname || u.pathname === '/') && u.hostname.includes('googleapis.com')) return `${noSlash}/v1beta`
      return noSlash
    } catch { return noSlash }
  }
  return raw || undefined
}


/** Mistral routes (host or model family) require tool-call ids matching ^[A-Za-z0-9]{9}$. */
export function isMistralRoute(provider?: string, baseURL?: string, model?: string): boolean {
  const m = bareModelId(model)
  const p = String(provider ?? '').toLowerCase()
  const u = String(baseURL ?? '').toLowerCase()
  if (u.includes('mistral.ai')) return true
  if (p.includes('mistral')) return true
  return /(mistral|magistral|mixtral|devstral|codestral|ministral|pixtral|voxtral)/.test(m)
}

const MISTRAL_ID_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

/** Deterministic 9-char [A-Za-z0-9] tool-call id for Mistral (same source id → same 9 chars, so cache prefixes stay stable). */
export function mistralToolCallId(sourceId: string): string {
  const h = createHash('sha256').update(String(sourceId)).digest()
  let out = ''
  for (let i = 0; i < 9; i++) out += MISTRAL_ID_ALPHABET[(h[i] ?? 0) % MISTRAL_ID_ALPHABET.length]
  return out
}

/** Whether an error is a payload-too-large / image-too-large rejection (Hermes's 413 recovery classifier). */
export function isPayloadTooLargeError(message: string, status?: number): boolean {
  if (status === 413) return true
  if (status !== 400 && status !== 422) return false
  return /payload too large|request entity too large|request too large|content too large|image[^.]{0,60}(?:too large|too big|exceeds|maximum|limit)|exceeds[^.]{0,40}(?:size|limit|maximum|bytes)|file size[^.]{0,30}(?:exceed|limit)/i.test(message)
}

/** Whether any attached image is a PNG/JPEG payload we can downscale on a 413 (pngjs/jpeg-js). */
export function messagesHaveShrinkableImages(messages: readonly { role: string; images?: readonly { path?: string; data?: string; mimeType?: string }[] }[]): boolean {
  const isShrinkable = (img: { path?: string; data?: string; mimeType?: string }): boolean => {
    const mt = String(img.mimeType ?? '').toLowerCase()
    if (mt) return mt === 'image/png' || mt === 'image/jpeg' || mt === 'image/jpg'
    if (img.data) return false
    const p = String(img.path ?? '').toLowerCase()
    return /\.(png|jpe?g)$/.test(p)
  }
  return messages.some((m) => m.images?.some(isShrinkable))
}

/**
 * Next media policy after a payload-too-large rejection (Hermes 413 recovery): shrink inline PNG/JPEG
 * payloads first, then strip tool-result images, then keep only the newest user message's images,
 * finally degrade to text-only markers. Returns null when no step would change the request.
 */
export function nextMediaPolicy(
  current: MediaPolicy,
  messages: readonly { role: string; images?: readonly unknown[] }[],
  opts?: { shrinkable?: boolean },
): MediaPolicy | null {
  const order: MediaPolicy[] = ['full', 'shrink', 'stripTool', 'latestOnly', 'none']
  if (!messages.some((m) => m.images && m.images.length > 0)) return null
  const toolImages = messages.some((m) => m.role === 'tool' && m.images && m.images.length > 0)
  const userImageMsgs = messages.filter((m) => m.role === 'user' && m.images && m.images.length > 0).length
  for (let i = order.indexOf(current) + 1; i < order.length; i++) {
    const p = order[i]!
    if (p === 'shrink' && opts?.shrinkable === false) continue
    if (p === 'stripTool' && !toolImages) continue
    if (p === 'latestOnly' && userImageMsgs <= 1) continue
    return p
  }
  return null
}

/** Content-addressed `prompt_cache_key` for OpenAI official (Hermes `_content_cache_key`): stable per static prefix + scope. */
export function promptCacheKey(opts: { system?: string; tools?: readonly { name?: string; description?: string; parameters?: unknown }[]; sessionId?: string }): string {
  const tools = (opts.tools ?? []).map((t) => [t.name ?? '', t.description ?? '', t.parameters ?? null])
  return createHash('sha256').update(JSON.stringify([String(opts.system ?? ''), tools, String(opts.sessionId ?? '')])).digest('hex').slice(0, 48)
}
