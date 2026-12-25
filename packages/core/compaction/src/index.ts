/**
 * Context compaction (`ctx.compaction`): when the estimated tokens reach the threshold ratio, summarize the history
 * before the "protected tail" into a system summary, keeping the last N messages (protect_last_n) verbatim.
 * Adapted from the ratio semantics of the Hermes `compression` section: threshold is the context-window ratio trigger point,
 * target_ratio is the kept-tail budget (a ratio of threshold), protect_last_n is the minimum number of tail messages kept,
 * max_attempts is the compaction retry-round cap, enabled=false disables auto-compaction (manual /compress still works).
 */

import { Context, Service } from '@deapth/cordis'
import type { Message, StreamChunk } from '@deapth/llm'

export { CheckpointService } from './checkpoint.ts'
export type { CheckpointConfig } from './checkpoint.ts'

export type TailMode = 'lean' | 'legacy'

export interface CompactionConfig {
  /** compression.enabled: auto-compaction switch (default true). needsCompaction is always false when off. */
  enabled?: boolean
  /** compression.threshold: context-window trigger ratio (default 0.50). */
  threshold?: number
  /** compression.target_ratio: kept-tail budget = threshold × target_ratio (default 0.20, clamped [0.10, 0.80]). */
  targetRatio?: number
  /** compression.protect_last_n: minimum number of recent messages kept (default 20). */
  protectLastN?: number
  /** compression.tail_mode: lean | legacy (default lean). */
  tailMode?: TailMode
  /** compression.max_attempts: compaction retry-round cap (default 3, clamped [1, 10]). */
  maxAttempts?: number
  /** compression.checkpoint_required: persist the message list as a checkpoint before compacting (default false). */
  checkpointRequired?: boolean
  /** Model context-window token count (model.context_length, default 200_000); threshold is taken as a ratio of this. */
  contextLength?: number
  /** Token estimate ratio: every N characters ≈ 1 token (default 4). */
  charsPerToken?: number
  /** Character cap on the history transcript fed to the summarizer LLM (default 30000). */
  summaryTranscriptChars?: number
  /** Fallback truncation character count when summarization fails (default 2000). */
  summaryFallbackChars?: number
  provider?: string
  model?: string
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** Context-engine policy provider (plugin API registerContextEngine; the core built-in logic is the fallback without a plugin). */
export interface ContextEngineInfo {
  sessionId?: string
  force: boolean
  enabled: boolean
  thresholdTokens: number
  protectLastN: number
  tailTokenBudget: number
}
export interface ContextEngineProvider {
  id: string
  name?: string
  /** token estimate (falls back to the core estimate on undefined/invalid). */
  estimateTokens?: (messages: readonly Message[]) => number | undefined
  /** Whether compaction should trigger (async-capable); returning undefined defers to the core built-in judgment. */
  shouldCompact?: (info: { messages: readonly Message[]; estimateTokens: number; thresholdTokens: number; protectLastN: number; enabled: boolean }) => boolean | undefined | Promise<boolean | undefined>
  /** Custom compaction: returning Message[] completes the replacement; returning undefined/throwing falls back to the core (next() can run core compaction). */
  compact?: (messages: Message[], info: ContextEngineInfo, next: () => Promise<Message[]>) => Promise<Message[] | undefined> | Message[] | undefined
  /** Legacy-interface compat: compress has the same semantics as compact. */
  compress?: (messages: Message[], info: { sessionId?: string; force: boolean }, next: () => Promise<Message[]>) => Promise<Message[] | undefined> | Message[] | undefined
  /** Custom tail trimming; returning undefined/throwing falls back to the core. */
  trimTail?: (messages: Message[], budgetTokens: number) => Message[] | undefined | Promise<Message[] | undefined>
  /** Request assembly (can rewrite messages/tool list before the LLM call); returning undefined/throwing falls back to the core as-is. */
  assembleRequest?: (req: { messages: readonly Message[]; tools: readonly unknown[]; sessionId?: string; provider?: string; model?: string }, next: () => { messages: readonly Message[]; tools: readonly unknown[] }) => { messages?: readonly Message[]; tools?: readonly unknown[] } | undefined | Promise<{ messages?: readonly Message[]; tools?: readonly unknown[] } | undefined>
}

export class CompactionService extends Service {
  static inject = ['llm', 'checkpoint'] as const

  private readonly enabled: boolean
  private readonly threshold: number
  private readonly targetRatio: number
  private readonly protectLastN: number
  private readonly tailMode: TailMode
  private readonly maxAttempts: number
  /** compression.checkpoint_required: persist a checkpoint before compaction (default false). */
  private readonly checkpointRequired: boolean
  /** Absolute token trigger threshold derived from threshold × contextLength. */
  private thresholdTokens: number
  private contextLength: number
  private readonly provider: string
  private readonly model: string
  /** Token estimate ratio (every N characters ≈ 1 token, default 4). */
  private readonly charsPerToken: number
  /** Character cap on the history transcript fed to the summarizer LLM (default 30000). */
  private readonly summaryTranscriptChars: number
  /** Fallback truncation character count when summarization fails (default 2000). */
  private readonly summaryFallbackChars: number
  private engine: ContextEngineProvider | null = null

  constructor(ctx: Context, config: CompactionConfig = {}) {
    super(ctx, 'compaction')
    this.enabled = config.enabled ?? true
    this.threshold = clamp(config.threshold ?? 0.5, 0.05, 0.95)
    this.targetRatio = clamp(config.targetRatio ?? 0.2, 0.1, 0.8)
    this.protectLastN = Math.max(1, Math.trunc(config.protectLastN ?? 20))
    this.tailMode = config.tailMode === 'legacy' ? 'legacy' : 'lean'
    this.maxAttempts = clamp(Math.trunc(config.maxAttempts ?? 3), 1, 10)
    this.checkpointRequired = config.checkpointRequired ?? false
    const contextLength = Math.max(1, Math.trunc(config.contextLength ?? 128_000))
    this.contextLength = contextLength
    // Reserve output + system/tool-schema tokens (Hermes reserves the output budget): the provider carves max_tokens
    // out of the window, and the system prompt + tool schemas are not part of state.messages.
    const reserve = Math.max(0, Math.trunc((config as { reserveTokens?: number }).reserveTokens ?? Math.min(16_384, Math.floor(contextLength * 0.12))))
    this.thresholdTokens = Math.floor(this.threshold * Math.max(1, contextLength - reserve))
    this.provider = config.provider ?? 'default'
    this.model = config.model ?? 'gpt-4o-mini'
    this.charsPerToken = Math.max(1, Math.trunc(config.charsPerToken ?? 4))
    this.summaryTranscriptChars = Math.max(0, Math.trunc(config.summaryTranscriptChars ?? 30_000))
    this.summaryFallbackChars = Math.max(0, Math.trunc(config.summaryFallbackChars ?? 2000))
  }

  /** Dynamically update the context window (hot-applied by model.select / capability detection). */
  updateContextLength(contextLength: number): void {
    const n = Math.max(1, Math.trunc(contextLength))
    this.contextLength = n
    const reserve = Math.min(16_384, Math.floor(n * 0.12))
    this.thresholdTokens = Math.floor(this.threshold * Math.max(1, n - reserve))
  }

  /** Estimate the message token count. */
  estimateTokens(messages: readonly Message[]): number {
    const engine = this.engine
    if (engine?.estimateTokens) {
      try {
        const n = engine.estimateTokens(messages)
        if (typeof n === 'number' && Number.isFinite(n) && n >= 0) return Math.trunc(n)
      } catch { /* fallback */ }
    }
    // Charge everything that enters the prompt: text, tool-call arguments, reasoning and images
    // (Hermes _estimate_msg_budget_tokens). Charging only `content` made tool-heavy sessions look tiny.
    return messages.reduce((n, m) => {
      let t = Math.ceil((m.content?.length ?? 0) / this.charsPerToken)
      if (m.toolCalls?.length) t += Math.ceil(JSON.stringify(m.toolCalls).length / this.charsPerToken)
      if (m.reasoning) t += Math.ceil(m.reasoning.length / this.charsPerToken)
      if (m.images?.length) t += m.images.length * 512
      return n + t
    }, 0)
  }

  /** Register a context-engine provider (later registration overrides; disposer restores the previous/builtin one). */
  registerProvider(provider: ContextEngineProvider): () => void {
    const id = String(provider?.id ?? '').trim()
    if (!id) throw new Error('context engine provider requires an id')
    const prev = this.engine
    this.engine = provider
    return () => { if (this.engine === provider) this.engine = prev }
  }

  providerId(): string { return this.engine?.id ?? 'builtin' }

  /** Current context-engine diagnostics (for provider/tools/tests to read). */
  engineInfo(): { enabled: boolean; thresholdTokens: number; protectLastN: number; tailTokenBudget: number } {
    return { enabled: this.enabled, thresholdTokens: this.thresholdTokens, protectLastN: this.protectLastN, tailTokenBudget: this.tailTokenBudget }
  }

  /** Kept-tail budget (tokens): threshold × target_ratio × contextLength. */
  private get tailTokenBudget(): number {
    return Math.floor(this.thresholdTokens * this.targetRatio)
  }

  /**
   * Context-pressure judgment (called by the agent-loop preflight gate):
   * enabled, estimated tokens reach the threshold, and enough messages exist (history beyond the protected tail to compact).
   */
  private coreNeedsCompaction(messages: readonly Message[]): boolean {
    if (!this.enabled) return false
    if (messages.length <= this.protectLastN) return false
    return this.estimateTokens(messages) >= this.thresholdTokens
  }

  needsCompaction(messages: readonly Message[]): boolean {
    const core = this.coreNeedsCompaction(messages)
    const engine = this.engine
    if (!engine?.shouldCompact) return core
    try {
      const info = { messages, estimateTokens: this.estimateTokens(messages), thresholdTokens: this.thresholdTokens, protectLastN: this.protectLastN, enabled: this.enabled }
      const r = engine.shouldCompact(info)
      if (r && typeof (r as Promise<boolean | undefined>).then === 'function') return core // async provider cannot block sync gate; use hook via maybeCompact
      return typeof r === 'boolean' ? r : core
    } catch { return core }
  }

  /** Async compaction judgment: prefer engine.shouldCompact (async-capable); on failure/undefined fall back to the core sync judgment. */
  async needsCompactionAsync(messages: readonly Message[]): Promise<boolean> {
    const core = this.coreNeedsCompaction(messages)
    const engine = this.engine
    if (!engine?.shouldCompact) return core
    try {
      const info = { messages, estimateTokens: this.estimateTokens(messages), thresholdTokens: this.thresholdTokens, protectLastN: this.protectLastN, enabled: this.enabled }
      const r = await engine.shouldCompact(info)
      return typeof r === 'boolean' ? r : core
    } catch { return core }
  }

  /** Pre-LLM request assembly: prefer engine.assembleRequest (can rewrite messages/tool list); on failure fall back as-is. */
  async assembleContext(messages: readonly Message[], info: { sessionId?: string; provider?: string; model?: string; tools?: readonly unknown[] }): Promise<{ messages: readonly Message[]; tools: readonly unknown[] }> {
    const next = () => ({ messages, tools: info.tools ?? [] })
    const engine = this.engine
    if (!engine?.assembleRequest) return next()
    try {
      const r = await engine.assembleRequest({ messages, tools: info.tools ?? [], ...(info.sessionId ? { sessionId: info.sessionId } : {}), ...(info.provider ? { provider: info.provider } : {}), ...(info.model ? { model: info.model } : {}) }, next)
      if (!r) return next()
      return { messages: Array.isArray(r.messages) ? r.messages : messages, tools: Array.isArray(r.tools) ? r.tools : (info.tools ?? []) }
    } catch (e) { try { this.ctx.logger?.warn?.('context engine %s assembleRequest failed, falling back: %s', engine.id, (e as Error)?.message ?? e) } catch { /* ignore */ } return next() }
  }

  /** Compact when over threshold (history before the protected tail → one system summary), otherwise return as-is. Manual calls aren't gated by enabled. */
  async maybeCompact(messages: Message[], sessionId?: string, opts: { force?: boolean } = {}): Promise<Message[]> {
    const engine = this.engine
    const fullInfo: ContextEngineInfo = { sessionId, force: Boolean(opts.force), enabled: this.enabled, thresholdTokens: this.thresholdTokens, protectLastN: this.protectLastN, tailTokenBudget: this.tailTokenBudget }
    const coreNext = () => this.coreMaybeCompact(messages, sessionId, opts)
    if (engine?.compact) {
      try {
        const r = await engine.compact(messages, fullInfo, coreNext)
        if (Array.isArray(r)) return r
      } catch (e) { try { this.ctx.logger?.warn?.('context engine %s compact failed, falling back to builtin: %s', engine.id, (e as Error)?.message ?? e) } catch { /* ignore */ } }
      return await coreNext()
    }
    if (engine?.compress) {
      try {
        const custom = await engine.compress(messages, { sessionId, force: Boolean(opts.force) }, () => this.coreMaybeCompact(messages, sessionId, opts))
        if (Array.isArray(custom)) return custom
      } catch (e) { try { this.ctx.logger?.warn?.('context engine %s compress failed, falling back to builtin: %s', engine.id, (e as Error)?.message ?? e) } catch { /* ignore */ } }
      // next()/undefined → core compaction
      if (messages.length <= this.protectLastN) return messages
      if (!opts.force && this.estimateTokens(messages) < this.thresholdTokens) return messages
      return await this.coreMaybeCompact(messages, sessionId, opts)
    }
    return await this.coreMaybeCompact(messages, sessionId, opts)
  }

  private async coreMaybeCompact(messages: Message[], sessionId?: string, opts: { force?: boolean } = {}): Promise<Message[]> {
    if (messages.length <= this.protectLastN) return messages
    if (!opts.force && this.estimateTokens(messages) < this.thresholdTokens) return messages

    // checkpoint_required: persist the current message list as a checkpoint before compacting (silent failure, never blocks compaction).
    if (this.checkpointRequired && sessionId) {
      this.ctx.checkpoint.save(sessionId, messages)
    }

    // Never start the kept tail with orphan tool results: walk the cut forward past tool messages
    // (Hermes _remove_orphaned_tool_messages), then repair tool_call/tool pairs after trimming.
    let start = Math.max(0, messages.length - this.protectLastN)
    while (start < messages.length && messages[start]!.role === 'tool') start += 1
    const keep = messages.slice(start)
    const old = messages.slice(0, start)
    if (!old.length) return messages
    // tail budget: trim tail messages from the oldest end past the target_ratio budget (keep at least 1).
    const trimmedKeep = await this.trimTailToBudget(keep)
    const summary = await this.summarize(old)
    return this.repairToolPairs([{ role: 'system', content: `[Conversation summary]\n${summary}` }, ...trimmedKeep])
  }

  /** Drop orphan tool results and tool_calls whose partner was cut (Hermes _remove_orphaned_tool_messages). */
  private repairToolPairs(messages: Message[]): Message[] {
    const out: Message[] = []
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]!
      if (m.role === 'tool') {
        let ok = false
        for (let k = out.length - 1; k >= 0; k--) {
          const prev = out[k]!
          if (prev.role === 'assistant') { ok = Boolean(prev.toolCalls?.some((tc) => tc.id === m.toolCallId)); break }
          if (prev.role !== 'tool') break
        }
        if (ok) out.push(m)
        continue
      }
      if (m.role === 'assistant' && m.toolCalls?.length) {
        const ids = new Set<string>()
        for (let j = i + 1; j < messages.length && messages[j]!.role === 'tool'; j++) if (messages[j]!.toolCallId) ids.add(messages[j]!.toolCallId!)
        const calls = m.toolCalls.filter((tc) => ids.has(tc.id))
        if (calls.length) out.push({ ...m, toolCalls: calls })
        else if (m.content) out.push({ ...m, toolCalls: undefined })
        continue
      }
      out.push(m)
    }
    return out
  }

  /** Trim the protected tail from the oldest end by the target_ratio budget; return as-is when under budget. */
  private async trimTailToBudget(keep: Message[]): Promise<Message[]> {
    const budget = this.tailTokenBudget
    if (budget <= 0) return keep
    const engine = this.engine
    if (engine?.trimTail) {
      try {
        const r = await engine.trimTail(keep, budget)
        if (Array.isArray(r)) return r
      } catch { /* fallback */ }
    }
    let end = keep.length
    let tokens = this.estimateTokens(keep.slice(0, end))
    while (end > 1 && tokens > budget) {
      end -= 1
      tokens = this.estimateTokens(keep.slice(0, end))
    }
    return keep.slice(0, end)
  }

  private async summarize(messages: readonly Message[]): Promise<string> {
    const rendered = messages.map((m) => `${m.role}: ${m.content}${m.toolCalls?.length ? ` [tool_calls: ${JSON.stringify(m.toolCalls).slice(0, 4000)}]` : ''}`).join('\n')
    // Keep the most recent part of the range being compacted (the old slice kept the oldest and dropped the newest).
    const transcript = rendered.length > this.summaryTranscriptChars ? rendered.slice(-this.summaryTranscriptChars) : rendered
    const chunks: StreamChunk[] = []
    let failed = false
    try {
      for await (const chunk of this.ctx.llm.stream({
        // Resolve the route lazily: /model or a hot config change must re-route auxiliary calls too.
        provider: ((this.ctx as unknown as { agentLoop?: { provider?: string } }).agentLoop?.provider) || this.provider,
        model: ((this.ctx as unknown as { agentLoop?: { model?: string } }).agentLoop?.model) || this.model,
        // summarization is an auxiliary lane: no thinking (Hermes auxiliary lanes request reasoning off)
        reasoningEffort: 'off',
        maxTokens: Math.min(4096, Math.max(256, Math.floor(this.contextLength / 16))),
        signal: AbortSignal.timeout(60_000),
        messages: [
          { role: 'system', content: 'Summarize the following conversation into a concise summary, preserving key facts, decisions, and next steps.' },
          { role: 'user', content: transcript },
        ],
      })) {
        chunks.push(chunk)
        if (chunk.type === 'error') { failed = true; break }
      }
    } catch { failed = true }
    const text = failed ? '' : chunks.filter((c): c is Extract<StreamChunk, { type: 'text-delta' }> => c.type === 'text-delta').map((c) => c.text).join('')
    return text.trim() || `[Conversation summary unavailable — kept a truncated transcript]\n${transcript.slice(-this.summaryFallbackChars)}`
  }
}

export default CompactionService

declare module '@deapth/cordis' {
  interface Context {
    compaction: CompactionService
  }
}
