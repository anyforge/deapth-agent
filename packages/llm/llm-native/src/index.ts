/**
 * Native Anthropic (Messages API) and Google Gemini adapters, built on the Vercel AI SDK
 * (`streamText` + `@ai-sdk/anthropic` / `@ai-sdk/google`).
 *
 * Why a second package: Deapth's OpenAI-compatible adapter speaks `/chat/completions` to every
 * endpoint, so a direct Anthropic key (x-api-key, `/v1/messages`) or a direct Gemini key
 * (Google REST, `thinkingConfig`) could not work — only gateways that translate to OpenAI format
 * (LiteLLM etc.) did. Protocol selection lives in `@deapth/llm`'s `resolveProtocol()`; endpoints on
 * the OpenAI wire (including base_url gateways for Claude/Gemini models) keep using OpenAiAdapter.
 *
 * Feature parity with the OpenAI adapter:
 * - streaming text / reasoning / tool calls / usage, idle + total timeout watchdog;
 * - reasoning effort: unified AI SDK `reasoning` option (the SDK maps it per model: adaptive thinking
 *   + effort for Claude 4.6+, budget_tokens for older Claude, thinkingLevel / thinkingBudget for
 *   Gemini). Legacy manual-thinking Claude models get an explicit budget from Hermes's table;
 * - sampling omission (Claude Opus 4.7+, Gemini 3.6+) + retry without sampling / reasoning fields
 *   when a route answers 400/422 (route-verdict tolerance);
 * - output budget: Gemini thinking raises maxOutputTokens to 65535; Anthropic keeps
 *   max_tokens > thinking budget; both clamp by detected max output / context window;
 * - vision: explicit capability wins over the name heuristic; non-vision models get a cached
 *   auxiliary-vision description (or a text marker pointing at vision_analyze) instead of images.
 */
import { jsonSchema, streamText } from 'ai'
import type { ModelMessage } from 'ai'
import { createAnthropic } from '@ai-sdk/anthropic'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import {
  LlmAdapter,
  normalizeEffort,
  omitsSamplingParams,
  modelSupportsVision,
  resolveMaxOutputTokens,
  resolveProtocol,
  normalizeProtocolBaseUrl,
  describeImageWithAuxModel,
  imageMarkerText,
  resolveModelOverride,
  isMistralRoute,
  mistralToolCallId,
  isPayloadTooLargeError,
  nextMediaPolicy,
  messagesHaveShrinkableImages,
  shrinkImageBase64,
  IMAGE_SHRINK_TOTAL_BYTES,
  MIN_PER_IMAGE_BYTES,
  type MediaPolicy,
  type GenerateOptions,
  type Message,
  type StreamChunk,
  type VisionImageInput,
  type WireProtocol,
} from '@deapth/llm'
import { existsSync, readFileSync } from 'node:fs'
import { extname } from 'node:path'

/** Hermes `THINKING_BUDGET`: manual extended-thinking budgets for pre-4.6 Claude models. */
const ANTHROPIC_THINKING_BUDGET: Record<string, number> = { low: 4000, medium: 8000, high: 16000, xhigh: 32000 }
/** Claude families on the legacy manual-thinking contract (budget_tokens). */
const LEGACY_MANUAL_THINKING = [
  'claude-3', 'claude-opus-4-0', 'claude-opus-4.0', 'claude-opus-4-1', 'claude-opus-4.1',
  'claude-sonnet-4-0', 'claude-sonnet-4.0', 'claude-opus-4-2025', 'claude-sonnet-4-2025',
  'claude-opus-4-5', 'claude-opus-4.5', 'claude-sonnet-4-5', 'claude-sonnet-4.5', 'claude-haiku-4-5', 'claude-haiku-4.5',
]

const IDLE_TIMEOUT_MESSAGE = '流式 idle 超时'
const API_TIMEOUT_MESSAGE = '请求超时'

const reasoningRejectedRoutes = new Set<string>()
const samplingRejectedRoutes = new Set<string>()
/** Routes that refuse reasoning-off: aux calls asking for off start at the 'low' floor (Hermes auxiliary_reasoning_floor). */
const reasoningFloorRoutes = new Set<string>()

function errorStatus(error: unknown): number | undefined {
  const e = error as { statusCode?: number; status?: number } | null | undefined
  return e?.statusCode ?? e?.status
}

function isOutputPart(part: { type: string }): boolean {
  return part.type === 'text-delta' || part.type === 'reasoning-delta' || part.type === 'tool-call'
}

function isReasoningRejection(message: string, status?: number): boolean {
  if (status !== 400 && status !== 422) return false
  return /reasoning_effort|reasoning effort|reasoning\.effort|thinking|budget_tokens|(?:reasoning|thinking)[^.]{0,48}(?:unsupported|not supported|invalid|unknown|unrecognized|unexpected)|(?:unsupported|not supported|invalid|unknown|unrecognized|unexpected)[^.]{0,48}(?:reasoning|thinking)|reasoning[^.]{0,80}(?:cannot be disabled|mandatory|must be (?:be )?enabled)|(?:cannot disable|cannot be disabled)[^.]{0,40}reasoning/i.test(message)
}

function isSamplingRejection(message: string, status?: number): boolean {
  if (status !== 400 && status !== 422) return false
  if (!/temperature|top_p|top_k|sampling/i.test(message)) return false
  return /unsupported|not supported|does not support|invalid|unknown|unrecognized|unexpected|not allowed|only the default/i.test(message)
}

export interface NativeAdapterConfig {
  /** 'anthropic' → Messages API; 'gemini' → Google Generative AI API; omit to derive from provider/base_url. */
  protocol?: WireProtocol | 'auto' | string | null
  /** Injected from config.yaml/env, never committed to code. */
  apiKey?: string
  baseURL?: string
  /** provider name (from config model.provider / model_providers key). */
  provider?: string
  reasoningEffort?: string | null
  reasoningOverrides?: Record<string, string>
  temperature?: number
  topP?: number
  maxTokens?: number
  vision?: boolean
  maxOutputCap?: number
  contextLength?: number
  headers?: Record<string, string>
  apiTimeoutSeconds?: number
  idleTimeoutSeconds?: number
  fetch?: typeof fetch
}

export class NativeAdapter extends LlmAdapter {
  readonly protocol: 'anthropic' | 'gemini'
  private readonly config: NativeAdapterConfig
  private readonly providerName: string
  private readonly reasoningEffort?: string | null
  private readonly reasoningOverrides?: Record<string, string>
  private readonly temperature?: number
  private readonly topP?: number
  private readonly maxTokens?: number
  private readonly vision?: boolean
  private readonly maxOutputCap?: number
  private readonly contextLength?: number
  private readonly apiTimeoutMs: number | undefined
  private readonly idleTimeoutMs: number | undefined

  constructor(config: NativeAdapterConfig) {
    super()
    this.config = config
    this.providerName = config.provider ?? ''
    const target = resolveProtocol(config.provider, config.baseURL, config.protocol ?? 'auto')
    this.protocol = target === 'gemini' ? 'gemini' : 'anthropic'
    this.reasoningEffort = config.reasoningEffort
    this.reasoningOverrides = config.reasoningOverrides
    this.temperature = config.temperature
    this.topP = config.topP
    this.maxTokens = config.maxTokens
    this.vision = config.vision
    this.maxOutputCap = config.maxOutputCap
    this.contextLength = config.contextLength
    const apiSeconds = config.apiTimeoutSeconds ?? 300
    this.apiTimeoutMs = apiSeconds > 0 ? Math.floor(apiSeconds * 1000) : undefined
    const idleSeconds = config.idleTimeoutSeconds ?? 120
    this.idleTimeoutMs = idleSeconds > 0 ? Math.floor(idleSeconds * 1000) : undefined
  }

  private makeModel(modelId: string) {
    const baseURL = normalizeProtocolBaseUrl(this.protocol, this.config.baseURL)
    if (this.protocol === 'anthropic') {
      const p = createAnthropic({ apiKey: this.config.apiKey, baseURL, headers: this.config.headers, fetch: this.config.fetch })
      return p.chat(modelId)
    }
    const p = createGoogleGenerativeAI({ apiKey: this.config.apiKey, baseURL, headers: this.config.headers, fetch: this.config.fetch })
    return p.chat(modelId)
  }

  private isLegacyManualClaude(model: string): boolean {
    const m = model.toLowerCase()
    if (!m.includes('claude')) return false
    return LEGACY_MANUAL_THINKING.some((s) => m.includes(s))
  }

  /** Manual thinking budget for legacy Claude models (Hermes THINKING_BUDGET). The AI SDK adds the
   *  thinking budget on top of maxOutputTokens for Anthropic (max_tokens = answer budget + budget_tokens),
   *  so the answer budget stays untouched here. */
  private manualThinkingBudget(model: string, effort: string | null | undefined): number | null {
    if (!this.isLegacyManualClaude(model)) return null
    const canon = normalizeEffort(effort)
    if (!canon || canon === 'off') return null
    const ladderKey = canon === 'minimal' ? 'low' : canon
    return Math.max(1024, ANTHROPIC_THINKING_BUDGET[ladderKey] ?? 8000)
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const effortOverride = resolveModelOverride(this.reasoningOverrides, options.model, this.providerName)
    const rawEffort = (options.reasoningEffort as string | null | undefined) ?? effortOverride ?? this.reasoningEffort ?? null
    const routeKey = `${this.protocol}|${this.providerName}|${this.config.baseURL ?? ''}|${options.model}`
    let omitSampling = samplingRejectedRoutes.has(routeKey) || omitsSamplingParams(options.model)
    let dropReasoning = reasoningRejectedRoutes.has(routeKey)
    let mediaPolicy: MediaPolicy = 'full'
    for (let attempt = 0; attempt < 6; attempt++) {
      const effectiveEffort = reasoningFloorRoutes.has(routeKey) && normalizeEffort(rawEffort) === 'off' ? 'low' : rawEffort
      const canon = dropReasoning ? null : normalizeEffort(effectiveEffort)
      const reasoningOn = Boolean(canon && canon !== 'off')
      const legacyBudget = dropReasoning ? null : this.manualThinkingBudget(options.model, effectiveEffort)
      const maxTokens = resolveMaxOutputTokens({
        model: options.model,
        requested: options.maxTokens ?? this.maxTokens,
        maxOutputCap: this.maxOutputCap,
        contextLength: this.contextLength,
        // Anthropic: the SDK adds budget_tokens on top of maxOutputTokens itself (max_tokens must be > budget).
        thinkingOn: this.protocol === 'gemini' ? reasoningOn : false,
        protocol: this.protocol,
      })
      const budget = legacyBudget
      let produced = false
      let rejectedReasoning = false
      let rejectedSampling = false
      let sizeRetry: MediaPolicy | null = null
      for await (const chunk of this.streamOnce(options, { canon, reasoningOn, omitSampling, maxTokens, budget, mediaPolicy })) {
        if (chunk.type === 'error' && !produced) {
          if (!dropReasoning && canon && isReasoningRejection(chunk.message, chunk.status)) { rejectedReasoning = true; break }
          if (!omitSampling && isSamplingRejection(chunk.message, chunk.status)) { rejectedSampling = true; break }
          if (mediaPolicy !== 'none' && isPayloadTooLargeError(chunk.message, chunk.status)) {
            const next = nextMediaPolicy(mediaPolicy, options.messages, { shrinkable: messagesHaveShrinkableImages(options.messages) })
            if (next) { sizeRetry = next; break }
          }
        }
        if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call') produced = true
        yield chunk
      }
      if (rejectedReasoning) {
        if (normalizeEffort(rawEffort) === 'off' && !reasoningFloorRoutes.has(routeKey)) { reasoningFloorRoutes.add(routeKey); continue }
        reasoningRejectedRoutes.add(routeKey); dropReasoning = true; continue
      }
      if (rejectedSampling) { samplingRejectedRoutes.add(routeKey); omitSampling = true; continue }
      if (sizeRetry) { mediaPolicy = sizeRetry; continue }
      return
    }
  }

  private async *streamOnce(
    options: GenerateOptions,
    wire: { canon: ReturnType<typeof normalizeEffort> | null; reasoningOn: boolean; omitSampling: boolean; maxTokens: number; budget: number | null; mediaPolicy: MediaPolicy },
  ): AsyncIterable<StreamChunk> {
    const systemContent = options.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n') || undefined
    const nonSystem = options.messages.filter((m) => m.role !== 'system')
    const mistral = isMistralRoute(this.providerName, this.config.baseURL, options.model)
    // Anthropic: adaptive/newer Claude takes the unified `reasoning` option; legacy manual-thinking Claude gets an
    // explicit budget_tokens (Hermes table) so the budget doesn't depend on the model's own max-output constant.
    const useManualThinking = this.protocol === 'anthropic' && this.isLegacyManualClaude(options.model)
    const unifiedReasoning = wire.canon && !useManualThinking
      ? (wire.canon === 'off' ? 'none' : wire.canon) as 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'
      : undefined
    const providerOptions = this.protocol === 'anthropic' && useManualThinking && wire.reasoningOn
      ? { anthropic: { thinking: { type: 'enabled' as const, budgetTokens: wire.budget ?? 8000 } } }
      : undefined
    const result = streamText({
      model: this.makeModel(options.model),
      system: systemContent,
      messages: await this.toModelMessages(nonSystem, options.model, options.signal, wire.mediaPolicy, mistral),
      ...(wire.omitSampling ? {} : { temperature: options.temperature ?? this.temperature }),
      ...(wire.omitSampling || this.topP === undefined ? {} : { topP: this.topP }),
      maxOutputTokens: wire.maxTokens,
      ...(unifiedReasoning ? { reasoning: unifiedReasoning } : {}),
      ...(providerOptions ? { providerOptions: providerOptions as never } : {}),
      abortSignal: options.signal,
      tools: options.tools?.length
        ? Object.fromEntries(options.tools.map((t) => [t.name, { description: t.description, inputSchema: jsonSchema(t.parameters) }]))
        : undefined,
    })

    const startedAt = Date.now()
    let firstTokenAt: number | undefined
    const idleMs = this.idleTimeoutMs
    const deadline = this.apiTimeoutMs != null ? startedAt + this.apiTimeoutMs : undefined
    const iterator = result.fullStream[Symbol.asyncIterator]()
    let lastOutputAt = Date.now()
    let timedOut: 'idle' | 'api' | undefined

    try {
      while (true) {
        const now = Date.now()
        if (deadline != null && now >= deadline) { timedOut = 'api'; break }
        if (idleMs != null && now - lastOutputAt >= idleMs) { timedOut = 'idle'; break }
        const waitMs = Math.min(idleMs != null ? idleMs - (now - lastOutputAt) : Infinity, deadline != null ? deadline - now : Infinity)
        const next = await this.nextOrTimeout(iterator, waitMs)
        if (next === 'timeout') {
          timedOut = deadline != null && Date.now() >= deadline ? 'api' : 'idle'
          break
        }
        const { done, value: part } = next
        if (done) break
        if (isOutputPart(part)) lastOutputAt = Date.now()
        if (part.type === 'text-delta') {
          if (firstTokenAt === undefined) firstTokenAt = Date.now()
          yield { type: 'text-delta', text: part.text }
        } else if (part.type === 'reasoning-delta') {
          yield { type: 'reasoning-delta', text: part.text }
        } else if (part.type === 'error') {
          yield { type: 'error', message: `stream failed: ${String(part.error)}`, status: errorStatus(part.error) }
          return
        }
      }
    } catch (error) {
      yield { type: 'error', message: `stream failed: ${String(error)}`, status: errorStatus(error) }
      return
    } finally {
      await iterator.return?.().catch(() => {})
    }
    if (timedOut === 'idle') { yield { type: 'error', message: IDLE_TIMEOUT_MESSAGE }; return }
    if (timedOut === 'api') { yield { type: 'error', message: API_TIMEOUT_MESSAGE }; return }

    try {
      const toolCalls = await result.toolCalls
      for (const tc of toolCalls ?? []) {
        const raw = tc as unknown as { toolCallId: string; toolName: string; args?: unknown; input?: unknown }
        yield { type: 'tool-call', id: raw.toolCallId, name: raw.toolName, args: raw.args ?? raw.input }
      }
    } catch { /* no tool calls */ }

    try {
      const [usage, finishReason] = await Promise.all([result.usage, result.finishReason])
      const firstTokenMs = firstTokenAt !== undefined ? firstTokenAt - startedAt : undefined
      yield {
        type: 'usage',
        inputTokens: usage?.inputTokens ?? 0,
        outputTokens: usage?.outputTokens ?? 0,
        cacheReadTokens: usage?.inputTokenDetails?.cacheReadTokens,
        cacheWriteTokens: usage?.inputTokenDetails?.cacheWriteTokens,
        reasoningTokens: usage?.outputTokenDetails?.reasoningTokens,
        firstTokenMs,
      }
      yield { type: 'finish', reason: finishReason ?? 'unknown' }
    } catch {
      yield { type: 'finish', reason: 'unknown' }
    }
  }

  private nextOrTimeout<T>(iterator: AsyncIterator<T>, timeoutMs: number): Promise<IteratorResult<T> | 'timeout'> {
    if (timeoutMs <= 0) return Promise.resolve('timeout')
    if (!Number.isFinite(timeoutMs)) return iterator.next()
    return new Promise<IteratorResult<T> | 'timeout'>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        resolve('timeout')
      }, timeoutMs)
      iterator.next().then(
        (result) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(result)
        },
        (error) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          reject(error)
        },
      )
    })
  }

  private imagePart(img: VisionImageInput, kind: 'tool' | 'user', shrinkBudget?: number | null): Record<string, unknown> | null {
    let data = img.data
    let mediaType = img.mimeType
    if (!data && img.path) {
      try {
        if (!existsSync(img.path)) return null
        const buf = readFileSync(img.path)
        if (buf.length > 8 * 1024 * 1024) return null
        data = buf.toString('base64')
        if (!mediaType) {
          const ext = extname(img.path).toLowerCase()
          mediaType = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/png'
        }
      } catch { return null }
    }
    if (!data) return null
    if (data.startsWith('data:')) {
      const m = /^data:([^;]+);base64,(.*)$/s.exec(data)
      if (!m) return null
      mediaType = mediaType ?? m[1]; data = m[2]
    }
    let b64 = data
    let mt = mediaType ?? 'image/png'
    if (shrinkBudget != null) {
      const shrunk = shrinkImageBase64(b64, mt, shrinkBudget)
      if (shrunk) { b64 = shrunk.b64; mt = shrunk.mediaType }
    }
    if (kind === 'tool') return { type: 'file', data: b64, mediaType: mt }
    return { type: 'image', image: b64, mediaType: mt }
  }

  private async toModelMessages(messages: readonly Message[], model?: string, signal?: AbortSignal, mediaPolicy: MediaPolicy = 'full', mistral = false): Promise<ModelMessage[]> {
    const out: ModelMessage[] = []
    const allowVision = mediaPolicy !== 'none' && modelSupportsVision(model, this.vision)
    let lastUserImageIdx = -1
    if (mediaPolicy === 'latestOnly') {
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]!.role === 'user' && messages[i]!.images?.length) { lastUserImageIdx = i; break }
      }
    }
    const mapId = (id: string) => (mistral ? mistralToolCallId(id) : id)
    let shrinkBudget: number | null = null
    if (mediaPolicy === 'shrink') {
      const count = messages.reduce((n, m) => n + (m.images?.length ?? 0), 0)
      if (count > 0) shrinkBudget = Math.max(MIN_PER_IMAGE_BYTES, Math.floor(IMAGE_SHRINK_TOTAL_BYTES / count))
    }
    const imageParts = async (img: VisionImageInput, kind: 'tool' | 'user', allowed: boolean): Promise<Array<Record<string, unknown>>> => {
      if (allowVision && allowed) {
        const part = this.imagePart(img, kind, shrinkBudget)
        return part ? [part] : []
      }
      const desc = await describeImageWithAuxModel(img, signal).catch(() => null)
      return [{ type: 'text', text: desc ? `[image description: ${desc}]` : imageMarkerText(img) }]
    }
    const toolMsg = async (m: Message): Promise<ModelMessage> => {
      const value: Array<Record<string, unknown>> = [{ type: 'text', text: m.content }]
      const allowToolImages = allowVision && (mediaPolicy === 'full' || mediaPolicy === 'shrink')
      if (m.images?.length) for (const img of m.images) for (const part of await imageParts(img, 'tool', allowToolImages)) value.push(part)
      return ({
        role: 'tool',
        content: [{ type: 'tool-result' as const, toolCallId: mapId(m.toolCallId ?? ''), toolName: m.name ?? 'tool', output: { type: 'content' as const, value } }],
      }) as unknown as ModelMessage
    }
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]!
      if (m.role === 'assistant' && m.toolCalls?.length) {
        const answered = new Set<string>()
        for (let j = i + 1; j < messages.length && messages[j]!.role === 'tool'; j++) {
          const id = messages[j]!.toolCallId
          if (id) answered.add(id)
        }
        const calls = m.toolCalls.filter((tc) => answered.has(tc.id))
        if (!calls.length) {
          if (m.content) out.push({ role: 'assistant', content: [{ type: 'text' as const, text: m.content }] } as ModelMessage)
          continue
        }
        out.push({
          role: 'assistant',
          content: calls.map((tc) => ({ type: 'tool-call' as const, toolCallId: mapId(tc.id), toolName: tc.name, input: tc.args })),
        } as unknown as ModelMessage)
        let j = i + 1
        for (; j < messages.length && messages[j]!.role === 'tool'; j++) {
          const tm = messages[j]!
          if (tm.toolCallId && calls.some((c) => c.id === tm.toolCallId)) out.push(await toolMsg(tm))
        }
        i = j - 1
        continue
      }
      if (m.role === 'tool') continue
      const parts: Array<Record<string, unknown>> = [{ type: 'text', text: m.content }]
      let hasExtra = false
      if (m.images?.length && (m.role === 'user' || m.role === 'assistant')) {
        const allowed = mediaPolicy === 'full' || mediaPolicy === 'shrink' || mediaPolicy === 'stripTool' || (mediaPolicy === 'latestOnly' && i === lastUserImageIdx)
        for (const img of m.images) for (const part of await imageParts(img, 'user', allowed)) { parts.push(part); hasExtra = true }
      }
      if (!hasExtra) out.push({ role: m.role, content: [{ type: 'text' as const, text: m.content }] } as ModelMessage)
      else out.push({ role: m.role, content: parts } as unknown as ModelMessage)
    }
    return out
  }
}

export class AnthropicAdapter extends NativeAdapter {
  constructor(config: Omit<NativeAdapterConfig, 'protocol'>) {
    super({ ...config, protocol: 'anthropic' })
  }
}

export class GeminiAdapter extends NativeAdapter {
  constructor(config: Omit<NativeAdapterConfig, 'protocol'>) {
    super({ ...config, protocol: 'gemini' })
  }
}

export default NativeAdapter
