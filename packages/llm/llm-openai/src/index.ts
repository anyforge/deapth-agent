/**
 * OpenAI-compatible streaming adapter, built on the Vercel AI SDK (`streamText` + `createOpenAI`).
 * Doesn't reimplement streaming/retry — the AI SDK has already smoothed those over; DeepSeek and other OpenAI-compatible APIs just swap `baseURL`.
 *
 * Timeout tiers (this adapter implements a deterministic watchdog): AI SDK v7's `timeout.totalMs/firstChunkMs/chunkMs`
 * options don't abort when a streaming response hangs (no data) (confirmed not to trigger by a local fake-stream smoke test), so here we
 * race each chunk of `fullStream` against an idle/total timeout, cancelling the underlying stream on timeout:
 * - idle timeout: before the first token + no new output chunk (text/reasoning/tool-call) in-stream for longer than `idleTimeoutSeconds` (default 120s).
 * - total timeout: the whole request exceeding `apiTimeoutSeconds` (default 300s).
 * Credentials come from config, never hardcoded.
 */

import { jsonSchema, streamText } from 'ai'
import { existsSync, readFileSync } from 'node:fs'
import { extname } from 'node:path'
import type { ModelMessage } from 'ai'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { LlmAdapter, buildReasoning, detectReasoningFamily, resolveModelOverride, normalizeEffort, modelSupportsVision, omitsSamplingParams, resolveMaxOutputTokens, describeImageWithAuxModel, imageMarkerText, isMistralRoute, mistralToolCallId, isPayloadTooLargeError, nextMediaPolicy, messagesHaveShrinkableImages, promptCacheKey, shrinkImageBase64, IMAGE_SHRINK_TOTAL_BYTES, MIN_PER_IMAGE_BYTES, type ReasoningBuildResult, type VisionImageInput, type MediaPolicy } from '@deapth/llm'
import type { GenerateOptions, Message, StreamChunk } from '@deapth/llm'

/** Best-effort extraction of the HTTP status code from an AI SDK error object (for fallback / credential-pool cooldown decisions). */
function errorStatus(error: unknown): number | undefined {
  const e = error as { statusCode?: number; status?: number } | null | undefined
  return e?.statusCode ?? e?.status
}

/** Which stream chunks count as "producing output" — used to reset the idle timer (adapted from AI SDK `isOutputChunk`'s core set). */
/** Routes (provider|baseURL|model) that answered 400/422 to reasoning / sampling fields: skipped from then on. */
const reasoningRejectedRoutes = new Set<string>()
const samplingRejectedRoutes = new Set<string>()
const replayRejectedRoutes = new Set<string>()
/** Routes that refuse reasoning-off (mandatory thinking): aux calls asking for off start at the 'low' floor (Hermes auxiliary_reasoning_floor). */
const reasoningFloorRoutes = new Set<string>()

/** Whether an error looks like the endpoint rejecting temperature / top_p (Hermes's universal
 *  "unsupported temperature" retry: e.g. "Unsupported value: 'temperature' does not support 0.1"). */
function isSamplingRejection(message: string, status?: number): boolean {
  if (status !== 400 && status !== 422) return false
  if (!/temperature|top_p|top_k|sampling/i.test(message)) return false
  return /unsupported|not supported|does not support|invalid|unknown|unrecognized|unexpected|not allowed|only the default/i.test(message)
}

/** Whether an error means the endpoint refuses replayed assistant reasoning fields (reasoning_content / reasoning_details). */
function isReplayRejection(message: string, status?: number): boolean {
  if (status !== 400 && status !== 422) return false
  return /reasoning_content|reasoning_details|reasoning[^.]{0,40}(?:not (?:supported|allowed)|unsupported|invalid|unexpected|unknown|does not exist)|(?:not (?:supported|allowed)|unsupported|invalid|unexpected|unknown)[^.]{0,40}reasoning/i.test(message)
}

/** Whether an error looks like the endpoint rejecting our reasoning fields (reasoning_effort / reasoning / thinking). */
function isReasoningRejection(message: string, status?: number): boolean {
  if (status !== 400 && status !== 422) return false
  return /reasoning_effort|reasoning effort|reasoning\.effort|(?:reasoning|thinking)[^.]{0,48}(?:unsupported|not supported|invalid|unknown|unrecognized|unexpected)|(?:unsupported|not supported|invalid|unknown|unrecognized|unexpected)[^.]{0,48}(?:reasoning|thinking)|reasoning[^.]{0,80}(?:cannot be disabled|mandatory|must be (?:be )?enabled)|(?:cannot disable|cannot be disabled)[^.]{0,40}reasoning/i.test(message)
}

function isOutputPart(part: { type: string }): boolean {
  return part.type === 'text-delta' || part.type === 'reasoning-delta' || part.type === 'tool-call'
}

/** error-chunk text triggered by the idle timeout (before first token / no new token in-stream). */
const IDLE_TIMEOUT_MESSAGE = '流式 idle 超时'
/** error-chunk text triggered by the total-request timeout (api timeout). */
const API_TIMEOUT_MESSAGE = '请求超时'

export interface OpenAiAdapterConfig {
  /** Injected from config.yaml/env, never committed to code. */
  apiKey: string
  /** OpenAI-compatible endpoint; defaults to the official OpenAI endpoint. */
  baseURL?: string
  /** provider name (from config model.provider / model_providers key). Non-official endpoints are served by @ai-sdk/openai-compatible so reasoning_content / reasoning deltas parse into thinking regardless of the provider label. */
  provider?: string
  /** Reasoning effort (config model.reasoning_effort; default medium): normalized per provider family before dispatch. */
  reasoningEffort?: string | null
  /** Per-model reasoning-effort overrides (config model.reasoning_overrides). */
  reasoningOverrides?: Record<string, string>
  /** Sampling parameter: temperature (model default when unset). */
  temperature?: number
  /** Sampling parameter: top_p. */
  topP?: number
  /** Output token cap (mapped to maxOutputTokens; model default when unset). */
  maxTokens?: number
  /** Explicit vision capability (config model.vision / detected model_capabilities); overrides the name heuristic. */
  vision?: boolean
  /** Detected / declared max output tokens for the model (clamps max_tokens). */
  maxOutputCap?: number
  /** Context window in tokens (clamps the output budget). */
  contextLength?: number
  /** Extra HTTP headers (config model/model_providers' default_headers + extra_headers). */
  headers?: Record<string, string>
  /** Extra request-body fields (merged into every request JSON; for provider-specific parameters). */
  extraBody?: Record<string, unknown>
  /** Total request timeout (seconds): whole-request cap; default 300; 0/negative disables. */
  apiTimeoutSeconds?: number
  /** Streaming idle timeout (seconds): before first token + no new token in-stream for this many seconds; default 120; <=0 disables. */
  idleTimeoutSeconds?: number
  /** Custom fetch (for tests/middleware; defaults to the global fetch). */
  fetch?: typeof fetch
}

export class OpenAiAdapter extends LlmAdapter {
  private readonly provider: ReturnType<typeof createOpenAI>
  private readonly config: OpenAiAdapterConfig
  private readonly providerName: string
  private readonly reasoningEffort?: string | null
  private readonly reasoningOverrides?: Record<string, string>
  private readonly temperature?: number
  private readonly topP?: number
  private readonly maxTokens?: number
  private readonly vision?: boolean
  private readonly maxOutputCap?: number
  private readonly contextLength?: number
  private readonly headers?: Record<string, string>
  private readonly extraBody?: Record<string, unknown>
  private readonly apiTimeoutMs: number | undefined
  private readonly idleTimeoutMs: number | undefined

  constructor(config: OpenAiAdapterConfig) {
    super()
    this.config = config
    this.providerName = config.provider ?? ''
    this.headers = config.headers
    this.provider = createOpenAI({ apiKey: config.apiKey, baseURL: config.baseURL || undefined, headers: config.headers, fetch: config.fetch })
    this.reasoningEffort = config.reasoningEffort
    this.reasoningOverrides = config.reasoningOverrides
    this.temperature = config.temperature
    this.topP = config.topP
    this.maxTokens = config.maxTokens
    this.vision = config.vision
    this.maxOutputCap = config.maxOutputCap
    this.contextLength = config.contextLength
    this.extraBody = config.extraBody
    const apiSeconds = config.apiTimeoutSeconds ?? 300
    this.apiTimeoutMs = apiSeconds > 0 ? Math.floor(apiSeconds * 1000) : undefined
    const idleSeconds = config.idleTimeoutSeconds ?? 120
    this.idleTimeoutMs = idleSeconds > 0 ? Math.floor(idleSeconds * 1000) : undefined
  }

  /**
   * Official OpenAI / Azure endpoints keep the OpenAI provider; every other OpenAI-compatible
   *  endpoint (including `provider: default` + a custom base_url) uses @ai-sdk/openai-compatible,
   *  which parses `reasoning_content` / `reasoning` stream deltas into thinking — the OpenAI chat
   *  parser drops them. */
  private isOfficialOpenAI(): boolean {
    const u = (this.config.baseURL ?? '').toLowerCase()
    if (u.includes('api.openai.com') || u.includes('openai.azure.com')) return true
    if (u) return false
    const p = this.providerName.toLowerCase()
    return p === '' || p === 'default' || p === 'openai' || p === 'azure-openai'
  }

  private compatChat(modelId: string, fetchImpl?: typeof fetch) {
    const p = this.providerName.toLowerCase()
    const baseURL = this.config.baseURL || (p.includes('deepseek') ? 'https://api.deepseek.com/v1' : 'https://api.openai.com/v1')
    const provider = createOpenAICompatible({
      name: this.providerName || 'openai-compatible',
      apiKey: this.config.apiKey,
      baseURL,
      headers: this.headers,
      includeUsage: true,
      fetch: fetchImpl ?? this.config.fetch,
    })
    return provider.chatModel(modelId)
  }

  /**
   * Reasoning carriers (Hermes `reasoning_carriers.py`): replay assistant `reasoning_content` only on
   * DeepSeek-wire routes (DeepSeek official / DeepSeek models on a relay). Strict hosts that reject
   * unknown assistant fields never see it; other gateways simply get no replay.
   */
  private replaysReasoning(model: string, family: ReturnType<typeof detectReasoningFamily>): boolean {
    if (family === 'deepseek') return true
    return String(this.config.baseURL ?? '').toLowerCase().includes('deepseek.com')
  }

  /** prompt_cache_key is only understood by OpenAI's own API (Hermes gates it on the api.openai.com host). */
  private supportsPromptCacheKey(): boolean {
    return this.isOfficialOpenAI()
  }

  /** Build the model for this request. When fields must be injected into the request JSON body (reasoning, extra_body), wrap a custom fetch to merge them in. */
  private makeModel(modelId: string, bodyInject: Record<string, unknown>) {
    const official = this.isOfficialOpenAI()
    if (!Object.keys(bodyInject).length) {
      return official ? this.provider.chat(modelId) : this.compatChat(modelId)
    }
    const baseFetch = this.config.fetch ?? fetch
    const mergedFetch: typeof fetch = async (input, init) => {
      try {
        const bodyText = init?.body
        if (typeof bodyText === 'string' && bodyText.trim().startsWith('{')) {
          const parsed = JSON.parse(bodyText) as Record<string, unknown>
          return await baseFetch(input as never, {
            ...(init ?? {}),
            body: JSON.stringify({ ...parsed, ...bodyInject }),
          } as never)
        }
      } catch {
        /* non-JSON body: forward as-is */
      }
      return baseFetch(input as never, init as never)
    }
    if (!official) return this.compatChat(modelId, mergedFetch)
    const p = createOpenAI({ apiKey: this.config.apiKey, baseURL: this.config.baseURL || undefined, headers: this.headers, fetch: mergedFetch })
    return p.chat(modelId)
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const family = detectReasoningFamily(this.providerName, this.config.baseURL, options.model)
    // reasoning effort: per-model override > global; mapped per provider family into its wire form (see @deapth/llm reasoning.ts)
    const effortOverride = resolveModelOverride(this.reasoningOverrides, options.model, this.providerName)
    const rawEffort = (options.reasoningEffort as string | null | undefined) ?? effortOverride ?? this.reasoningEffort ?? null
    const routeKey = `${this.providerName}|${this.config.baseURL ?? ''}|${options.model}`
    // Sampling params the model family rejects up-front (OpenAI reasoning families, Claude Opus 4.7+, Gemini 3.6+).
    let omitSampling = samplingRejectedRoutes.has(routeKey) || omitsSamplingParams(options.model)
    let dropReasoning = reasoningRejectedRoutes.has(routeKey)
    // 413 recovery ladder (Hermes): full images → drop tool-result images → keep only the newest user
    // message's images → text markers only.
    let mediaPolicy: MediaPolicy = 'full'
    for (let attempt = 0; attempt < 7; attempt++) {
      const replay = !replayRejectedRoutes.has(routeKey) && this.replaysReasoning(options.model, family)
      // Aux lanes request reasoning off; a route that refuses the disable steps up to the lowest level instead.
      const effectiveEffort = reasoningFloorRoutes.has(routeKey) && normalizeEffort(rawEffort) === 'off' ? 'low' : rawEffort
      const reasoning: ReasoningBuildResult = dropReasoning
        ? { applied: false, wire: null }
        : buildReasoning({ family, provider: this.providerName, baseURL: this.config.baseURL, model: options.model, effort: effectiveEffort })
      const thinkingOn = Boolean(reasoning.applied && reasoning.wire && !['off', 'none'].includes(String(reasoning.wire)))
      const maxTokens = resolveMaxOutputTokens({
        model: options.model,
        requested: options.maxTokens ?? this.maxTokens,
        maxOutputCap: this.maxOutputCap,
        contextLength: this.contextLength,
        thinkingOn,
        protocol: 'openai',
      })
      let produced = false
      let rejectedReasoning = false
      let rejectedSampling = false
      let rejectedReplay = false
      let sizeRetry: MediaPolicy | null = null
      for await (const chunk of this.streamOnce(options, { reasoning, omitSampling, maxTokens, mediaPolicy, replay })) {
        if (chunk.type === 'error' && !produced) {
          if (reasoning.applied && isReasoningRejection(chunk.message, chunk.status)) { rejectedReasoning = true; break }
          if (replay && isReplayRejection(chunk.message, chunk.status)) { rejectedReplay = true; break }
          if (!omitSampling && isSamplingRejection(chunk.message, chunk.status)) { rejectedSampling = true; break }
          if (mediaPolicy !== 'none' && isPayloadTooLargeError(chunk.message, chunk.status)) {
            // tool-result images are already text on this wire, so the ladder only considers user images
            const ladderMsgs = options.messages.map((m) => (m.role === 'tool' && m.images?.length ? { ...m, images: undefined } : m))
            const next = nextMediaPolicy(mediaPolicy, ladderMsgs, { shrinkable: messagesHaveShrinkableImages(options.messages) })
            if (next) { sizeRetry = next; break }
          }
        }
        if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call') produced = true
        yield chunk
      }
      if (rejectedReasoning) {
        // Aux lanes asked for "off" and the endpoint refuses to disable thinking: retry at the lowest
        // level ('low') and remember the route (Hermes auxiliary_reasoning_floor) instead of dropping
        // the field (which would let the server pick its default effort).
        if (normalizeEffort(rawEffort) === 'off' && !reasoningFloorRoutes.has(routeKey)) {
          reasoningFloorRoutes.add(routeKey)
          continue
        }
        // Otherwise: remember the route and retry once without reasoning fields
        // (Hermes's route-verdict tolerance — a reasoning knob must never make the model unusable).
        reasoningRejectedRoutes.add(routeKey)
        dropReasoning = true
        continue
      }
      if (rejectedSampling) {
        // "Unsupported parameter: temperature" — remember the route, omit sampling params and retry once.
        samplingRejectedRoutes.add(routeKey)
        omitSampling = true
        continue
      }
      if (rejectedReplay) {
        // Strict host refused replayed reasoning_content: remember the route and stop replaying there.
        replayRejectedRoutes.add(routeKey)
        continue
      }
      if (sizeRetry) { mediaPolicy = sizeRetry; continue }
      return
    }
  }

  private async *streamOnce(options: GenerateOptions, wire: { reasoning: ReasoningBuildResult; omitSampling: boolean; maxTokens: number; mediaPolicy: MediaPolicy; replay: boolean }): AsyncIterable<StreamChunk> {
    const { reasoning } = wire
    // AI SDK v7: system messages can't go in messages, must use the `system` option (instructions)
    const systemContent = options.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n') || undefined
    const nonSystem = options.messages.filter((m) => m.role !== 'system')
    const family = detectReasoningFamily(this.providerName, this.config.baseURL, options.model)
    const mistral = isMistralRoute(this.providerName, this.config.baseURL, options.model)
    // OpenAI official caches on a content-addressed prompt_cache_key (Hermes `_content_cache_key`); only sent to api.openai.com.
    const cacheKey = this.supportsPromptCacheKey()
      ? promptCacheKey({ system: systemContent, tools: options.tools, sessionId: String(options.sessionId ?? '') })
      : undefined
    const bodyInject: Record<string, unknown> = { ...(this.extraBody ?? {}), ...(reasoning.body ?? {}), ...(cacheKey ? { prompt_cache_key: cacheKey } : {}) }
    const result = streamText({
      // `.chat()` uses the Chat Completions API (OpenAI-compatible endpoints like DeepSeek); the default model uses the Responses API
      model: this.makeModel(options.model, bodyInject),
      system: systemContent,
      messages: await this.toModelMessages(nonSystem, options.model, options.signal, wire.mediaPolicy, mistral, wire.replay),
      ...(wire.omitSampling ? {} : { temperature: options.temperature ?? this.temperature }),
      ...(wire.omitSampling || this.topP === undefined ? {} : { topP: this.topP }),
      maxOutputTokens: wire.maxTokens,
      abortSignal: options.signal,
      tools: options.tools?.length
        ? Object.fromEntries(options.tools.map((t) => [t.name, { description: t.description, inputSchema: jsonSchema(t.parameters) }]))
        : undefined,
      ...(reasoning.providerOptions ? { providerOptions: reasoning.providerOptions as never } : {}),
    })

    const startedAt = Date.now()
    let firstTokenAt: number | undefined
    const idleMs = this.idleTimeoutMs
    const deadline = this.apiTimeoutMs != null ? startedAt + this.apiTimeoutMs : undefined

    // ── custom timeout watchdog: race each chunk against idle/total timeout (AI SDK timeout options don't fire on a hung stream) ──
    const iterator = result.fullStream[Symbol.asyncIterator]()
    let lastOutputAt = Date.now()
    let timedOut: 'idle' | 'api' | undefined

    try {
      while (true) {
        const now = Date.now()
        if (deadline != null && now >= deadline) { timedOut = 'api'; break }
        if (idleMs != null && now - lastOutputAt >= idleMs) { timedOut = 'idle'; break }
        const waitMs = Math.min(
          idleMs != null ? idleMs - (now - lastOutputAt) : Infinity,
          deadline != null ? deadline - now : Infinity,
        )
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
      // user abort (AbortError) or provider throw: pass through an error chunk (agent-loop uses signal.aborted to judge interruption)
      yield { type: 'error', message: `stream failed: ${String(error)}`, status: errorStatus(error) }
      return
    } finally {
      // cancel the underlying stream (release connection/reader), ignoring the cancel's own rejection
      await iterator.return?.().catch(() => {})
    }

    if (timedOut === 'idle') {
      yield { type: 'error', message: IDLE_TIMEOUT_MESSAGE }
      return
    }
    if (timedOut === 'api') {
      yield { type: 'error', message: API_TIMEOUT_MESSAGE }
      return
    }

    try {
      const toolCalls = await result.toolCalls
      for (const tc of toolCalls ?? []) {
        const raw = tc as unknown as { toolCallId: string; toolName: string; args?: unknown; input?: unknown }
        yield { type: 'tool-call', id: raw.toolCallId, name: raw.toolName, args: raw.args ?? raw.input }
      }
    } catch {
      // no tool calls or parse failure, ignore
    }

    try {
      const [usage, finishReason] = await Promise.all([result.usage, result.finishReason])
      const firstTokenMs = firstTokenAt !== undefined ? firstTokenAt - startedAt : undefined
      yield {
        type: 'usage',
        inputTokens: usage?.inputTokens ?? 0,
        outputTokens: usage?.outputTokens ?? 0,
        // cache/thinking tokens read best-effort from AI SDK usage: inputTokenDetails.cacheReadTokens/cacheWriteTokens
        // and outputTokenDetails.reasoningTokens; stays undefined when the provider doesn't report (no padding with 0, avoiding fabricated billing).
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

  /**
   * Race `iterator.next()` against a `timeoutMs` timer; returns `'timeout'` on timeout, otherwise the result,
   * and re-throws next()'s rejection (e.g. user abort). timeoutMs<=0 is treated as an immediate timeout; Infinity sets no timer and waits for next() directly.
   */
  private nextOrTimeout<T>(iterator: AsyncIterator<T>, timeoutMs: number): Promise<IteratorResult<T> | 'timeout'> {
    if (timeoutMs <= 0) return Promise.resolve('timeout')
    // Infinity (no timeout at all) → no timer, wait for next() directly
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

  /** Image content part for a vision-capable model; null when the file is missing / too large.
   *  When `shrinkBudget` is set (413 recovery), the payload is downscaled to fit that byte budget. */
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

  /**
   * Convert our messages to AI SDK model messages. Image parts are only attached when the model is
   * vision-capable (explicit capability beats the name heuristic) and the current media policy
   * allows them; other images are replaced by a cached auxiliary-vision description (Hermes
   * `vision_message_prep.py`) or a text marker pointing at `vision_analyze`. Mistral routes get
   * deterministic 9-char tool-call ids.
   */
  private async toModelMessages(messages: readonly Message[], model?: string, signal?: AbortSignal, mediaPolicy: MediaPolicy = 'full', mistral = false, replayReasoning = false): Promise<ModelMessage[]> {
    const out: ModelMessage[] = []
    const allowVision = mediaPolicy !== 'none' && modelSupportsVision(model, this.vision)
    let lastUserImageIdx = -1
    if (mediaPolicy === 'latestOnly') {
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]!.role === 'user' && messages[i]!.images?.length) { lastUserImageIdx = i; break }
      }
    }
    const mapId = (id: string) => (mistral ? mistralToolCallId(id) : id)
    // 413 recovery: share a total inline-image budget across every image in the request.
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
      // OpenAI chat completions cannot carry images inside tool messages: describe them with the aux
      // vision model (or marker) as text parts instead of embedding file parts.
      if (m.images?.length) {
        for (const img of m.images) {
          const desc = await describeImageWithAuxModel(img, signal).catch(() => null)
          value.push({ type: 'text', text: desc ? `[image: ${desc}]` : imageMarkerText(img) })
        }
      }
      return ({
        role: 'tool',
        content: [
          {
            type: 'tool-result' as const,
            toolCallId: mapId(m.toolCallId ?? ''),
            toolName: m.name ?? 'tool',
            output: { type: 'content' as const, value },
          },
        ],
      }) as unknown as ModelMessage
    }

    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]!
      if (m.role === 'assistant' && m.toolCalls?.length) {
        // pairing check: every tool_call must have a tool result immediately after it, otherwise the provider returns 400
        // (An assistant message with 'tool_calls' must be followed by tool messages…).
        // interruption/error can leave orphan tool_calls → drop calls without a response here.
        const answered = new Set<string>()
        for (let j = i + 1; j < messages.length && messages[j]!.role === 'tool'; j++) {
          const id = messages[j]!.toolCallId
          if (id) answered.add(id)
        }
        const calls = m.toolCalls.filter((tc) => answered.has(tc.id))
        const reasoningPart = replayReasoning && m.reasoning ? [{ type: 'reasoning' as const, text: m.reasoning }] : []
        if (!calls.length) {
          if (m.content || reasoningPart.length) out.push({ role: 'assistant', content: [...reasoningPart, ...(m.content ? [{ type: 'text' as const, text: m.content }] : [])] } as unknown as ModelMessage)
          continue
        }
        out.push({
          role: 'assistant',
          content: [...reasoningPart, ...calls.map((tc) => ({ type: 'tool-call' as const, toolCallId: mapId(tc.id), toolName: tc.name, input: tc.args }))],
        } as unknown as ModelMessage)
        let j = i + 1
        for (; j < messages.length && messages[j]!.role === 'tool'; j++) {
          const tm = messages[j]!
          if (tm.toolCallId && calls.some((c) => c.id === tm.toolCallId)) out.push(await toolMsg(tm))
        }
        i = j - 1
        continue
      }
      if (m.role === 'tool') {
        // drop orphan tool results (no preceding matching call)
        continue
      }
      const parts: Array<Record<string, unknown>> = [{ type: 'text', text: m.content }]
      let hasExtra = false
      if (m.images?.length && (m.role === 'user' || m.role === 'assistant')) {
        const allowed = mediaPolicy === 'full' || mediaPolicy === 'shrink' || mediaPolicy === 'stripTool' || (mediaPolicy === 'latestOnly' && i === lastUserImageIdx)
        for (const img of m.images) for (const part of await imageParts(img, 'user', allowed)) { parts.push(part); hasExtra = true }
      }
      if (m.role === 'assistant' && replayReasoning && m.reasoning) parts.unshift({ type: 'reasoning' as const, text: m.reasoning })
      if (hasExtra === false && parts.length === 1) out.push({ role: m.role, content: [{ type: 'text' as const, text: m.content }] } as ModelMessage)
      else out.push({ role: m.role, content: parts } as unknown as ModelMessage)
    }
    return out
  }
}

export default OpenAiAdapter
