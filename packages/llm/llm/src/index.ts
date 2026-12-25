/**
 * LLM service (`ctx.llm`): model adapter registry + streaming-call API.
 * Structure adapted from the `LlmAdapter`/`LlmRuntime` of the reference implementation: adapters registered per provider route,
 * `stream()` returns `AsyncIterable<StreamChunk>`.
 *
 * Multi-provider routing + fallback failover + credential-pool rotation (adapted from Hermes's model-providers /
 * fallback_providers / credential_pool_strategies semantics):
 * - multi-provider: one adapter registered per provider, agent-loop routes by provider name.
 * - fallback: when the primary provider fails before producing any substantive content (error chunk / timeout / 429), switch down the chain and retry.
 * - credential pool: one provider can hold multiple credentials, rotated by strategy (fill_first / round_robin / random / least_used), switched after a failure cooldown.
 */

import { Context, Service } from '@deapth/cordis'

/** A conversation message. */
export * from './reasoning.ts'
export * from './wire-policy.ts'
export * from './vision-fallback.ts'
export * from './image-shrink.ts'

export interface ImageAttachment {
  /** Local file path or http(s) URL; data takes precedence. */
  path?: string
  /** base64 (without the data: prefix) */
  data?: string
  mimeType?: string
}

export interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  /** Reasoning/thinking text of an assistant message (replayed on routes that accept it — Hermes reasoning carriers). */
  reasoning?: string
  /** Multimodal image attachments (user-message or tool-result screenshots); the adapter decides whether to send based on the model's vision capability. */
  images?: ImageAttachment[]
  /** Tool calls of an assistant message. */
  toolCalls?: ReadonlyArray<{ id: string; name: string; args: unknown }>
  /** The call id the tool message corresponds to. */
  toolCallId?: string
  /** Tool name the tool message corresponds to (sent back to the model to distinguish tool results). */
  name?: string
}

/** Tool schema (sent to the model). */
export interface ToolSchema {
  name: string
  description: string
  parameters: Record<string, unknown>
}

/** Parameters of one generation request. */
export interface GenerateOptions {
  model: string
  messages: readonly Message[]
  signal?: AbortSignal
  temperature?: number
  maxTokens?: number
  /** Override reasoning effort for this call (none/minimal/low/medium/high/xhigh/max); defaults to the provider config */
  reasoningEffort?: string | null
  tools?: readonly ToolSchema[]
  [key: string]: unknown
}

/** Raw stream protocol emitted by adapters. */
export type StreamChunk =
  | { type: 'text-delta'; text: string }
  | { type: 'reasoning-delta'; text: string }
  | { type: 'tool-call'; id: string; name: string; args: unknown }
  | {
      type: 'usage'
      inputTokens: number
      outputTokens: number
      /** Cache-read (cached input) token count; undefined when the provider doesn't report it. */
      cacheReadTokens?: number
      /** Cache-write token count; undefined when the provider doesn't report it. */
      cacheWriteTokens?: number
      /** Thinking/reasoning token count; undefined when the provider doesn't report it. */
      reasoningTokens?: number
      /** First-token latency (milliseconds, from request start to the first text-delta). */
      firstTokenMs?: number
    }
  | { type: 'finish'; reason: string }
  | {
      type: 'error'
      message: string
      /** HTTP status code (401/429/5xx etc.); undefined when the provider doesn't report it. Used by fallback / credential pool to decide cooldown length. */
      status?: number
    }

/** Model adapter: implements `stream()`, turning one generation into a chunk stream. */
export abstract class LlmAdapter {
  abstract stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}

/** A fallback provider in the failover chain (can override the model). */
export interface FallbackProvider {
  provider: string
  model?: string
}

declare module '@deapth/cordis' {
  interface Context {
    llm: LlmRuntime
  }
}

/** Credential pool rotation strategy (adapted from Hermes `credential_pool_strategies`). */
export type CredentialPoolStrategy = 'fill_first' | 'round_robin' | 'random' | 'least_used'

// Cooldown length after a credential failure (a simplified version of Hermes `_exhausted_ttl`):
// - 401 is treated as a temporarily-invalid credential, brief cooldown (5 minutes) to allow single-credential recovery;
// - 429/other failures default to 1 hour; with a sole credential a short cooldown (60 seconds) avoids a long hard failure on a single key.
// Defaults overridable via config `llm.credential_cooldown_*_seconds` (injected through CredentialCooldownConfig).
const COOLDOWN_401_MS = 5 * 60 * 1000
const COOLDOWN_429_MS = 60 * 60 * 1000
const COOLDOWN_DEFAULT_MS = 60 * 60 * 1000
const COOLDOWN_SOLE_MS = 60 * 1000

/** Credential-failure cooldown config (adapted from Hermes `_exhausted_ttl`; injected by boot from config `llm.credential_cooldown_*`). */
export interface CredentialCooldownConfig {
  /** 401 brief cooldown (milliseconds, default 300_000 = 5 minutes). */
  cooldown401Ms?: number
  /** 429 rate-limit cooldown (milliseconds, default 3_600_000 = 1 hour). */
  cooldown429Ms?: number
  /** Default cooldown for other failures (milliseconds, default 3_600_000 = 1 hour). */
  cooldownDefaultMs?: number
  /** Short cooldown with a sole credential (milliseconds, default 60_000 = 60 seconds). */
  cooldownSoleMs?: number
}

function cooldownMs(status: number | undefined, sole: boolean, cfg: Required<CredentialCooldownConfig>): number {
  if (sole) return cfg.cooldownSoleMs
  if (status === 401) return cfg.cooldown401Ms
  if (status === 429) return cfg.cooldown429Ms
  return cfg.cooldownDefaultMs
}

interface CredentialPoolEntry {
  adapter: LlmAdapter
  requestCount: number
  cooldownUntil: number
}

/**
 * Credential-pool adapter: aggregates a provider's multiple credentials (one adapter per credential) into a single `LlmAdapter`.
 *
 * Semantics adapted from `_strategy_pick` + `_exhausted_ttl` of Hermes `CredentialPool`:
 * - each `stream()` picks one available credential by strategy (skipping cooldown ones).
 * - failure with no substantive output → cooldown that credential and switch to the next, until all are tried.
 * - success → count (least_used basis); round_robin moves the just-used credential to the back to rotate.
 * - a credential auto-recovers once its cooldown expires.
 */
export class CredentialPoolAdapter extends LlmAdapter {
  private readonly entries: CredentialPoolEntry[]
  private readonly strategy: CredentialPoolStrategy
  private readonly cooldowns: Required<CredentialCooldownConfig>

  constructor(adapters: readonly LlmAdapter[], strategy: CredentialPoolStrategy = 'fill_first', cooldowns: CredentialCooldownConfig = {}) {
    super()
    if (adapters.length === 0) throw new Error('credential pool requires at least one adapter')
    this.entries = adapters.map((adapter) => ({ adapter, requestCount: 0, cooldownUntil: 0 }))
    this.strategy = strategy
    this.cooldowns = {
      cooldown401Ms: cooldowns.cooldown401Ms ?? COOLDOWN_401_MS,
      cooldown429Ms: cooldowns.cooldown429Ms ?? COOLDOWN_429_MS,
      cooldownDefaultMs: cooldowns.cooldownDefaultMs ?? COOLDOWN_DEFAULT_MS,
      cooldownSoleMs: cooldowns.cooldownSoleMs ?? COOLDOWN_SOLE_MS,
    }
  }

  /** Number of credentials in the pool (diagnostics/tests). */
  get size(): number {
    return this.entries.length
  }

  private lastFailureStatus: number | undefined
  private lastFailureMessage: string | undefined
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    for (let attempt = 0; attempt < this.entries.length; attempt++) {
      if (options.signal?.aborted) {
        yield { type: 'error', message: 'aborted' }
        return
      }
      const entry = this.pick()
      if (!entry) {
        const detail = this.lastFailureMessage ? `: last error${this.lastFailureStatus ? ` ${this.lastFailureStatus}` : ''} — ${this.lastFailureMessage}` : ''
        yield { type: 'error', message: `credential pool exhausted (all ${this.entries.length} credentials in cooldown)${detail}`, ...(this.lastFailureStatus ? { status: this.lastFailureStatus } : {}) }
        return
      }
      const chunks: StreamChunk[] = []
      let hasSubstantive = false
      let failed = false
      let message: string | undefined
      let status: number | undefined
      try {
        for await (const chunk of entry.adapter.stream(options)) {
          chunks.push(chunk)
          if (chunk.type === 'error') {
            message = chunk.message
            status = chunk.status
            failed = true
            break
          }
          if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call') {
            hasSubstantive = true
          }
        }
      } catch (error) {
        message = String((error as Error)?.message ?? error)
        failed = true
      }
      if (options.signal?.aborted) {
        yield { type: 'error', message: 'aborted' }
        return
      }
      if (!failed) {
        this.onSuccess(entry)
        yield* chunks
        return
      }
      if (hasSubstantive) {
        // failed after producing content, can't fall back to another credential (stream already consumed), pass through as-is.
        yield* chunks
        return
      }
      // failed before producing content → cooldown that credential, switch to the next and retry.
      this.lastFailureStatus = status
      this.lastFailureMessage = message
      entry.cooldownUntil = Date.now() + cooldownMs(status, this.entries.length === 1, this.cooldowns)
    }
    yield { type: 'error', message: `credential pool exhausted after ${this.entries.length} attempts${this.lastFailureMessage ? `: last error${this.lastFailureStatus ? ` ${this.lastFailureStatus}` : ''} — ${this.lastFailureMessage}` : ''}`, ...(this.lastFailureStatus ? { status: this.lastFailureStatus } : {}) }
  }

  private pick(): CredentialPoolEntry | undefined {
    const now = Date.now()
    const available = this.entries.filter((e) => e.cooldownUntil <= now)
    if (available.length === 0) return undefined
    switch (this.strategy) {
      case 'random':
        return available[Math.floor(Math.random() * available.length)]
      case 'least_used':
        return available.reduce((a, b) => (b.requestCount < a.requestCount ? b : a))
      case 'round_robin':
      case 'fill_first':
      default:
        return available[0]
    }
  }

  private onSuccess(entry: CredentialPoolEntry): void {
    entry.requestCount += 1
    if (this.strategy === 'round_robin' && this.entries.length > 1) {
      const idx = this.entries.indexOf(entry)
      this.entries.splice(idx, 1)
      this.entries.push(entry)
    }
  }
}

/** Model catalog entry (provider-native listModels). */
export interface LlmModelInfo {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  inputModalities?: readonly string[]
  reasoningEfforts?: readonly string[]
  systemPromptMode?: 'in-history' | 'leading-only'
  description?: string
}
export interface LlmRetryPolicy {
  mode?: 'normal' | 'always'
  maxRetries?: number
  initialDelayMs?: number
  maxDelayMs?: number
  jitterRatio?: number
  retryOn?: readonly string[]
}
export interface LlmProviderMeta {
  displayName?: string
  /** Auth method (for diagnostics/selector display). */
  auth?: 'api-key' | 'oauth' | 'account' | 'cli' | 'none' | 'mixed'
  /** Default model for this route (used by the adapter/upper layer when a generation request omits model). */
  defaultModel?: string
  retryPolicy?: LlmRetryPolicy
  /** Native model catalog. */
  listModels?: () => Promise<LlmModelInfo[]> | LlmModelInfo[]
  /** Resolve a single model's capabilities (contextWindow / modalities / reasoning). */
  resolveCapabilities?: (model: string) => Promise<Partial<LlmModelInfo>> | Partial<LlmModelInfo>
}

/** `ctx.llm`: adapter registry + routing + fallback switching. */
export class LlmRuntime extends Service {
  private readonly adapters = new Map<string, LlmAdapter>()
  private readonly providerMeta = new Map<string, LlmProviderMeta>()
  private readonly fallbackChains = new Map<string, readonly FallbackProvider[]>()
  private readonly providerCooldownUntil = new Map<string, number>()
  private readonly fallbackListeners: Array<(info: { from: string; to: string; reason?: string }) => void> = []

  constructor(ctx: Context) {
    super(ctx, 'llm')
  }

  /** Subscribe to provider-fallback switches (the gateway turns these into user-visible notices). */
  onFallback(fn: (info: { from: string; to: string; reason?: string }) => void): () => void {
    this.fallbackListeners.push(fn)
    return () => { const i = this.fallbackListeners.indexOf(fn); if (i >= 0) this.fallbackListeners.splice(i, 1) }
  }

  /** Mark a provider unavailable for a cooldown after a fatal failure (Hermes fallback_providers cooldown). */
  private markProviderCooldown(provider: string): void {
    this.providerCooldownUntil.set(provider, Date.now() + 60_000)
  }

  /** Register an adapter for one or more providers; returns a disposer. */
  registerAdapter(providers: readonly string[], adapter: LlmAdapter, meta?: LlmProviderMeta): () => void {
    for (const provider of providers) {
      if (this.adapters.has(provider)) throw new Error(`duplicate llm adapter for provider "${provider}"`)
      this.adapters.set(provider, adapter)
      if (meta) this.providerMeta.set(provider, meta)
    }
    return () => {
      for (const provider of providers) {
        if (this.adapters.get(provider) === adapter) this.adapters.delete(provider)
        if (meta && this.providerMeta.get(provider) === meta) this.providerMeta.delete(provider)
      }
    }
  }

  /** Set/override route metadata (diagnostics, model catalog, capabilities, retryPolicy). */
  setProviderMeta(provider: string, meta: LlmProviderMeta): () => void {
    const prev = this.providerMeta.get(provider)
    this.providerMeta.set(provider, meta)
    return () => { if (this.providerMeta.get(provider) === meta) { if (prev) this.providerMeta.set(provider, prev); else this.providerMeta.delete(provider) } }
  }

  getProviderMeta(provider: string): LlmProviderMeta | undefined { return this.providerMeta.get(provider) }

  /** provider-native model catalog (empty array without listModels; thrown errors report upward for the caller). */
  async listModels(provider: string): Promise<LlmModelInfo[]> {
    const meta = this.providerMeta.get(provider)
    if (!meta?.listModels) return []
    const list = await meta.listModels()
    return Array.isArray(list) ? list : []
  }

  /** Resolve model capabilities: merge metadata resolveCapabilities + model catalog (empty object by default). */
  async resolveModelInfo(provider: string, model: string): Promise<Partial<LlmModelInfo>> {
    const meta = this.providerMeta.get(provider)
    if (!meta) return {}
    let base: Partial<LlmModelInfo> = {}
    try { const models = meta.listModels ? await meta.listModels() : []; base = models.find((m) => m.id === model) ?? {} } catch { /* list failure non-fatal */ }
    let extra: Partial<LlmModelInfo> = {}
    try { extra = (await meta.resolveCapabilities?.(model)) ?? {} } catch { /* ignore */ }
    return { ...base, ...extra }
  }

  /** provider-native capability description (for diagnostics). */
  providerCapabilities(provider: string): { route: string; registered: boolean; displayName?: string; auth?: string; defaultModel?: string; hasListModels: boolean; hasResolveCapabilities: boolean; retryPolicy?: LlmRetryPolicy } {
    const meta = this.providerMeta.get(provider)
    return { route: provider, registered: this.adapters.has(provider), ...(meta?.displayName ? { displayName: meta.displayName } : {}), ...(meta?.auth ? { auth: meta.auth } : {}), ...(meta?.defaultModel ? { defaultModel: meta.defaultModel } : {}), hasListModels: Boolean(meta?.listModels), hasResolveCapabilities: Boolean(meta?.resolveCapabilities), ...(meta?.retryPolicy ? { retryPolicy: meta.retryPolicy } : {}) }
  }

  /** Configure a primary provider's fallback chain (backup providers tried in order). */
  setFallbackChain(primary: string, chain: readonly FallbackProvider[]): void {
    this.fallbackChains.set(primary, chain)
  }

  /** List of registered providers (diagnostics/tests). */
  providers(): string[] {
    return [...this.adapters.keys()]
  }

  /** The fallback chain of a primary provider (empty array when unset). */
  fallbackChain(provider: string): readonly FallbackProvider[] {
    return this.fallbackChains.get(provider) ?? []
  }

  /** Get a provider's adapter (diagnostics/tests; undefined when unregistered). */
  adapter(provider: string): LlmAdapter | undefined {
    return this.adapters.get(provider)
  }

  /**
   * Route to an adapter by provider and stream a generation.
   *
   * fallback semantics (adapted from Hermes `fallback_providers`): when the primary provider fails
   * before producing any substantive content (text / reasoning / tool-call) — error chunk / thrown exception / 429 / timeout —
   * switch down the chain from `options.fallback` (explicit) or `setFallbackChain` (config) and retry;
   * a failure after content has been produced never falls back (the stream is already consumed). abort never triggers fallback.
   */
  async *stream(options: GenerateOptions & { provider?: string; fallback?: readonly FallbackProvider[] }): AsyncIterable<StreamChunk> {
    const primary = options.provider ?? 'default'
    const chain: Array<{ provider: string; model?: string }> = [
      { provider: primary, model: options.model },
      ...(options.fallback ?? this.fallbackChains.get(primary) ?? []),
    ]
    // Skip providers in cooldown so a dead primary is not re-paid on every round/retry (keep the chain if all are cooling).
    const nowTs = Date.now()
    const notCooling = chain.filter((st) => (this.providerCooldownUntil.get(st.provider) ?? 0) <= nowTs)
    const ordered = notCooling.length ? notCooling : chain
    if (ordered[0] && ordered[0].provider !== primary) {
      for (const fn of this.fallbackListeners) { try { fn({ from: primary, to: ordered[0].provider, reason: 'provider in cooldown' }) } catch { /* ignore */ } }
    }
    let lastError: string | undefined
    for (let ci = 0; ci < ordered.length; ci++) {
      const step = ordered[ci]!
      if (ci > 0) {
        for (const fn of this.fallbackListeners) { try { fn({ from: primary, to: step.provider, reason: lastError }) } catch { /* ignore */ } }
      }
      if (options.signal?.aborted) {
        yield { type: 'error', message: 'aborted' }
        return
      }
      const adapter = this.adapters.get(step.provider)
      if (!adapter) {
        lastError = `no llm adapter registered for provider "${step.provider}"`
        continue
      }
      const policy = this.providerMeta.get(step.provider)?.retryPolicy
      const maxRetries = policy?.mode === 'always' ? Infinity : Math.max(0, Math.min(20, policy?.maxRetries ?? (policy?.mode === 'normal' ? 5 : 0)))
      let message: string | undefined
      let status: number | undefined
      let fatal = false
      for (let attempt = 0; ; attempt++) {
        if (options.signal?.aborted) { yield { type: 'error', message: 'aborted' }; return }
        const buffer: StreamChunk[] = []
        let startedYielding = false
        let failed = false
        message = undefined; status = undefined
        try {
          for await (const chunk of adapter.stream({ ...options, provider: step.provider, model: step.model ?? options.model })) {
            const substantive = chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call'
            if (!startedYielding) {
              if (chunk.type === 'error') {
                message = chunk.message; status = chunk.status; failed = true; break
              }
              if (substantive) {
                startedYielding = true
                yield* buffer
                buffer.length = 0
                yield chunk
              } else buffer.push(chunk)
            } else {
              if (chunk.type === 'error') { message = chunk.message; status = chunk.status; failed = true }
              yield chunk
              if (chunk.type === 'error') break
            }
          }
        } catch (error) {
          message = String((error as Error)?.message ?? error)
          failed = true
        }
        if (options.signal?.aborted) { yield { type: 'error', message: 'aborted' }; return }
        if (!failed) { yield* buffer; return }
        if (startedYielding) return
        const retryable = status === 429 || (typeof status === 'number' && status >= 500) || (!status && /(timeout|timed out|ECONN|ENOTFOUND|fetch failed|network|rate limit)/i.test(message ?? ''))
        if (attempt < maxRetries && retryable) {
          const base = Math.max(0, policy?.initialDelayMs ?? 500)
          const cap = Math.max(base, policy?.maxDelayMs ?? 10_000)
          const delay = Math.min(cap, base * Math.pow(2, attempt))
          await new Promise<void>((resolve) => { const t = setTimeout(resolve, delay); (t as unknown as { unref?: () => void }).unref?.() })
          continue
        }
        fatal = true
        lastError = message
        this.markProviderCooldown(step.provider)
        break
      }
      if (fatal) continue
    }
    yield { type: 'error', message: `all providers failed${lastError ? `: ${lastError}` : ''}` }
  }
}

export default LlmRuntime
