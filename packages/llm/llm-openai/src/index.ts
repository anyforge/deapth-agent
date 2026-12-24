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
import { createDeepSeek } from '@ai-sdk/deepseek'
import { LlmAdapter, buildReasoning, detectReasoningFamily, resolveModelOverride, type ReasoningFamily } from '@deapth/llm'
import type { GenerateOptions, Message, StreamChunk } from '@deapth/llm'

/** Best-effort extraction of the HTTP status code from an AI SDK error object (for fallback / credential-pool cooldown decisions). */
function errorStatus(error: unknown): number | undefined {
  const e = error as { statusCode?: number; status?: number } | null | undefined
  return e?.statusCode ?? e?.status
}

/** Which stream chunks count as "producing output" — used to reset the idle timer (adapted from AI SDK `isOutputChunk`'s core set). */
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
  /** provider name (from config model.provider / model_providers key): deepseek uses the DeepSeek native provider (parsing reasoning_content as reasoning-delta). */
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
  private readonly deepseek?: ReturnType<typeof createDeepSeek>
  private readonly config: OpenAiAdapterConfig
  private readonly providerName: string
  private readonly family: ReasoningFamily
  private readonly reasoningEffort?: string | null
  private readonly reasoningOverrides?: Record<string, string>
  private readonly temperature?: number
  private readonly topP?: number
  private readonly maxTokens?: number
  private readonly headers?: Record<string, string>
  private readonly extraBody?: Record<string, unknown>
  private readonly apiTimeoutMs: number | undefined
  private readonly idleTimeoutMs: number | undefined

  constructor(config: OpenAiAdapterConfig) {
    super()
    this.config = config
    this.providerName = config.provider ?? ''
    this.family = detectReasoningFamily(config.provider, config.baseURL)
    this.headers = config.headers
    this.provider = createOpenAI({ apiKey: config.apiKey, baseURL: config.baseURL, headers: config.headers, fetch: config.fetch })
    if ((config.provider ?? '').toLowerCase().includes('deepseek')) {
      this.deepseek = createDeepSeek({ apiKey: config.apiKey, baseURL: config.baseURL, headers: config.headers, fetch: config.fetch })
    }
    this.reasoningEffort = config.reasoningEffort
    this.reasoningOverrides = config.reasoningOverrides
    this.temperature = config.temperature
    this.topP = config.topP
    this.maxTokens = config.maxTokens
    this.extraBody = config.extraBody
    const apiSeconds = config.apiTimeoutSeconds ?? 300
    this.apiTimeoutMs = apiSeconds > 0 ? Math.floor(apiSeconds * 1000) : undefined
    const idleSeconds = config.idleTimeoutSeconds ?? 120
    this.idleTimeoutMs = idleSeconds > 0 ? Math.floor(idleSeconds * 1000) : undefined
  }

  /**
   * Build the underlying model for this request. When fields need injecting into the request JSON body
   * (OpenRouter reasoning, extra_body), wrap a custom fetch to merge them in; otherwise reuse the constructor's provider instance.
   */
  private makeModel(modelId: string, bodyInject: Record<string, unknown>) {
    if (!Object.keys(bodyInject).length) {
      return this.deepseek ? this.deepseek.chat(modelId) : this.provider.chat(modelId)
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
    if (this.deepseek) {
      const ds = createDeepSeek({ apiKey: this.config.apiKey, baseURL: this.config.baseURL, headers: this.headers, fetch: mergedFetch })
      return ds.chat(modelId)
    }
    const p = createOpenAI({ apiKey: this.config.apiKey, baseURL: this.config.baseURL, headers: this.headers, fetch: mergedFetch })
    return p.chat(modelId)
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    // AI SDK v7: system messages can't go in messages, must use the `system` option (instructions)
    const systemContent = options.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n') || undefined
    const nonSystem = options.messages.filter((m) => m.role !== 'system')
    // reasoning effort: per-model override > global; mapped per provider family into its wire form (see @deapth/llm reasoning.ts)
    const effortOverride = resolveModelOverride(this.reasoningOverrides, options.model, this.providerName)
    const reasoning = buildReasoning({
      family: this.family,
      model: options.model,
      effort: (options.reasoningEffort as string | null | undefined) ?? effortOverride ?? this.reasoningEffort ?? null,
    })
    const bodyInject: Record<string, unknown> = { ...(this.extraBody ?? {}), ...(reasoning.body ?? {}) }
    const result = streamText({
      // `.chat()` uses the Chat Completions API (OpenAI-compatible endpoints like DeepSeek); the default model uses the Responses API
      model: this.makeModel(options.model, bodyInject),
      system: systemContent,
      messages: this.toModelMessages(nonSystem),
      temperature: options.temperature ?? this.temperature,
      ...(this.topP !== undefined ? { topP: this.topP } : {}),
      maxOutputTokens: options.maxTokens ?? this.maxTokens,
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

  /** Rough vision-capability check: only attach images for models whose name has a common multimodal family, otherwise fall back to plain text (adapted from Hermes native-vision fast-path semantics). */
  private modelSupportsVision(model?: string): boolean {
    const m = String(model ?? '').toLowerCase()
    if (!m) return false
    if (/^(deepseek-(chat|reasoner|v3|r1)|o1-mini|o3-mini)/.test(m)) return false
    return /(gpt-4o|gpt-4\.1|gpt-5|chatgpt-4o|claude-(3|4)|gemini|qwen.*(vl|omni)|glm-.*v|llava|pixtral|vision|llama-.*vision|internvl)/.test(m)
  }

  private imagePart(img: { path?: string; data?: string; mimeType?: string }, kind: 'tool' | 'user'): Record<string, unknown> | null {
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
    if (kind === 'tool') return { type: 'file', data, mediaType: mediaType ?? 'image/png' }
    return { type: 'image', image: data, mediaType: mediaType ?? 'image/png' }
  }

  private toModelMessages(messages: readonly Message[], model?: string): ModelMessage[] {
    const out: ModelMessage[] = []
    const allowVision = this.modelSupportsVision(model)
    const toolMsg = (m: Message): ModelMessage => {
      const value: Array<Record<string, unknown>> = [{ type: 'text', text: m.content }]
      if (allowVision && m.images?.length) for (const img of m.images) { const part = this.imagePart(img, 'tool'); if (part) value.push(part) }
      return ({
        role: 'tool',
        content: [
          {
            type: 'tool-result' as const,
            toolCallId: m.toolCallId ?? '',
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
        if (!calls.length) {
          if (m.content) out.push({ role: 'assistant', content: [{ type: 'text' as const, text: m.content }] } as ModelMessage)
          continue
        }
        out.push({
          role: 'assistant',
          content: calls.map((tc) => ({ type: 'tool-call' as const, toolCallId: tc.id, toolName: tc.name, input: tc.args })),
        } as unknown as ModelMessage)
        let j = i + 1
        for (; j < messages.length && messages[j]!.role === 'tool'; j++) {
          const tm = messages[j]!
          if (tm.toolCallId && calls.some((c) => c.id === tm.toolCallId)) out.push(toolMsg(tm))
        }
        i = j - 1
        continue
      }
      if (m.role === 'tool') {
        // drop orphan tool results (no preceding matching call)
        continue
      }
      if (allowVision && m.images?.length && (m.role === 'user' || m.role === 'assistant')) {
        const parts: Array<Record<string, unknown>> = [{ type: 'text', text: m.content }]
        for (const img of m.images) { const part = this.imagePart(img, 'user'); if (part) parts.push(part) }
        out.push({ role: m.role, content: parts } as unknown as ModelMessage)
      } else {
        out.push({ role: m.role, content: [{ type: 'text' as const, text: m.content }] } as ModelMessage)
      }
    }
    return out
  }
}

export default OpenAiAdapter
