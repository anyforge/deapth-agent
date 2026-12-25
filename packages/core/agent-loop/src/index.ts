/**
 * Agent loop (`ctx.agentLoop`): wires llm + tools + sessions into a single turn loop.
 * Adapted from Hermes's `conversation_loop.py` phase pipeline + the reference implementation's `ReactLoopAgent` per-session loop.
 *
 * Full phase pipeline (matching Hermes's `_run_conversation_turn` main loop):
 *   begin_iteration (budget consumption + hard-cap double gate)
 * → preflight (context pressure check → triggers compaction)
 * → api_call (retry + exponential backoff)
 * → normalize (parse chunks → text / toolCalls)
 * → tool_round (execute tools in parallel and backfill) | finalize (final text)
 * → verdict tri-state: `return` (end turn) / `break` (gracefully end this round) / `continue` (keep iterating)
 */

import { Context, Service } from '@deapth/cordis'
import type { GenerateOptions, Message, StreamChunk, ToolSchema } from '@deapth/llm'
// import session-store to load the `ctx.sessions` module augmentation
import { SessionStoreService } from '@deapth/session-store'
// import compaction to load the `ctx.compaction` module augmentation
import '@deapth/compaction'
// import plan to load the `ctx.planMode` module augmentation
import '@deapth/plan'
// import system-prompt to load the `ctx.systemPrompt` module augmentation
import '@deapth/system-prompt'
// import self-improve to load the `ctx.selfImprove` module augmentation
import '@deapth/self-improve'
// import redact to load the `ctx.redact` module augmentation
import '@deapth/redact'
import type { Session } from '@deapth/session'
import type { SessionEvent, SessionUsage } from '@deapth/session'
import type { ToolDefinition } from '@deapth/tools'

export interface AgentLoopConfig {
  provider?: string
  model?: string
  /** Max model-call rounds per turn — hard cap (turn truncation ceiling, adapted from Hermes `agent.max_turns: null`). */
  maxIterations?: number
  /** Iteration budget — a consume/refund counter independent of `maxIterations` (adapted from Hermes `agent.max_iterations` / `IterationBudget`). */
  iterationBudget?: number
  /** Max retries for a single API call failure (adapted from Hermes `agent.api_max_retries`, default 3). */
  maxRetries?: number
  /** Exponential backoff base (milliseconds, default 2000, adapted from Hermes `jittered_backoff(base_delay=2.0)`). */
  retryBaseDelayMs?: number
  /** Exponential backoff cap (milliseconds, default 60000, adapted from Hermes `jittered_backoff(max_delay=60.0)`). */
  retryMaxDelayMs?: number
  /** Auto-recovery rounds for transient errors (timeout/5xx/rate-limit) after retries are exhausted (adapted from Hermes agent.auto_recovery_cycles, default 5; 0 disables). */
  autoRecoveryCycles?: number
  /** Cap on consecutive ineffective preflight context-compaction attempts (adapted from Hermes `max_compression_attempts`, default 3). */
  maxCompressionAttempts?: number
  /** verify-on-stop: prompt once before finishing when code was edited without running verification (adapted from Hermes agent.verify_on_stop, default false). */
  verifyOnStop?: boolean
}

/** Per-run parameters for a single run (for subagent dispatch: timeout cancellation / toolset narrowing / activity heartbeat / iteration cap). */
export interface AgentLoopRunOptions {
  /** Abort signal (passed to the LLM adapter to cancel in-flight requests). */
  signal?: AbortSignal
  /** Override the provider for this run (used by cron pinned tasks; defaults to the primary provider). */
  provider?: string
  /** Override the model for this run (used by cron pinned tasks; defaults to the primary model). */
  model?: string
  /** Override the reasoning effort for this run (none/minimal/low/medium/high/xhigh/max; defaults to the provider config). */
  reasoningEffort?: string | null
  /** Unattended context (cron, etc.): passed to the tool approval gate, adjudicated per approvals.cron_mode instead of hanging waiting for a human. */
  unattended?: 'cron' | 'single_query' | 'platform'
  /** Tool-name allowlist narrowing what a subagent can see (default = inherit all parent tools). */
  tools?: readonly string[]
  /** Absolute paths of images attached to the user message (multimodal input; also persisted as session events). */
  images?: readonly string[]
  /** Activity heartbeat: fired once per iteration round (new LLM call + each batch of tool results), for callers to reset inactivity timeouts. */
  onActivity?: () => void
  /** Override the iteration cap for this run (subagents use delegation.max_iterations; defaults to the constructor config). */
  maxIterations?: number
  /** Override the iteration budget for this run (defaults to the constructor config). */
  iterationBudget?: number
  /** Whether to trigger a background self-improvement review after the turn ends (off by default for subagents to avoid noise). */
  review?: boolean
  /** Streaming token callback (fired live on text-delta, for gateway/TUI to relay token events). */
  onToken?: (text: string) => void
  /** Streaming thinking callback (fired live on reasoning-delta, for gateway/TUI to relay thinking events). */
  onThinking?: (text: string) => void
  /** Model HTTP stream start/end (excluding tool execution/retry backoff), for the WAIT prompt and streaming-state detection. */
  onStreamState?: (open: boolean) => void
  /** Callback when an LLM call failed and is retrying (backoff wait / auto-reconnect): attempt starts at 1 (the attempt+1-th try). */
  onRetry?: (info: { attempt: number; maxAttempts: number; delayMs: number; message: string; autoRecovery?: { cycle: number; total: number } }) => void
  /** Usage callback for one successful LLM call (adapted from Hermes billing events; not fired for failed retry rounds). */
  onUsage?: (usage: SessionUsage) => void
  /** Tool-start callback (fired per tool when a tool_round is launched). */
  onToolStart?: (call: { id: string; name: string; args?: Record<string, unknown>; parallel?: boolean; batchSize?: number; batchIndex?: number }) => void
  /** Tool-end callback (fired once per result; content is the raw result text, for the gateway to extract sources/paths). */
  onToolEnd?: (result: { id: string; name: string; isError: boolean; content?: string; spilledTo?: string; images?: readonly string[]; value?: unknown; startedAt?: number; finishedAt?: number }) => void
  /** Tool progress callback (reported by tools via context.onProgress). */
  onToolProgress?: (update: { tool_id?: string; tool_name?: string; text?: string; percent?: number }) => void
  /** In-run steer fetcher: called after each batch of tool calls / before the final reply; a non-empty return is injected as a user message to continue (subagent correction safety boundary). */
  takeSteer?: () => string | undefined
}

/** Session event types (adapted from Hermes event names). */
const EVENT_USER = 'user/message'
const EVENT_ASSISTANT = 'assistant/message'
const EVENT_THINKING = 'assistant/thinking'
const EVENT_TOOL = 'tool/result'

/** phase verdict tri-state + fallthrough (adapted from the `action` of each `turn_*.py` verdict in Hermes). */
type PhaseAction = 'return' | 'break' | 'continue' | 'fallthrough'

/** Result of one API call (including the retry loop). */
interface ApiCallOutcome {
  action: PhaseAction
  chunks?: StreamChunk[]
  /** Start timestamp of this round's (successful) LLM call (epoch ms). */
  startedAt?: number
  /** End timestamp of this round's (successful) LLM call (epoch ms). */
  finishedAt?: number
  /** Last error message when retries are exhausted. */
  lastError?: string
}

/**
 * turn loop state (adapted from Hermes `_LoopState`, trimmed to the fields @deapth needs).
 * `messages` mutates in place; no copy-back through the verdict is needed.
 */
interface TurnState {
  sessionId: string
  provider?: string
  model?: string
  reasoningEffort?: string | null
  messages: Message[]
  schemas: ToolSchema[]
  /** Number of model calls already issued this turn. */
  apiCallCount: number
  /** Consecutive ineffective preflight compaction attempt counter. */
  compressionAttempts: number
  /** Why the loop ended (for diagnostics). */
  exitReason: string
  /** Last error message on failure (surfaced by graceful shutdown, avoiding a silent empty string). */
  lastError?: string
  failed: boolean
  /** Whether it was truncated due to a hard cap / budget exhaustion. */
  truncated: boolean
  /** Final text produced this turn (surfacing the already-streamed part on soft interrupt, adapted from Hermes interrupt-scaffold semantics). */
  partialText?: string
}

/**
 * Iteration budget (adapted from `IterationBudget` in Hermes `agent/iteration_budget.py`):
 * a thread-safe (sequential under single-threaded JS) consume/refund counter, separate from the `maxIterations` hard cap.
 */
class IterationBudget {
  private used = 0

  constructor(public readonly maxTotal: number) {}

  /** Try to consume one iteration; returns false when the budget is exhausted. */
  consume(): boolean {
    if (this.used >= this.maxTotal) return false
    this.used += 1
    return true
  }

  /** Refund one iteration (cheap RPC-style calls like execute_code don't consume budget, adapted from Hermes `refund`). */
  refund(): void {
    if (this.used > 0) this.used -= 1
  }

  get remaining(): number {
    return Math.max(0, this.maxTotal - this.used)
  }
}


/** Provider context-overflow rejection: "This model's maximum context length is N tokens" / prompt too long / too many tokens. */
function isContextOverflowError(message: string, status?: number): boolean {
  if (status !== 400 && status !== 413 && status !== 422) return false
  return /context.?length|maximum context|prompt is too long|too many tokens|reduce the length|context window|exceeds the context|input is too long|token limit/i.test(message)
}

export class AgentLoop extends Service {
  static inject = ['llm', 'tools', 'sessions', 'compaction', 'systemPrompt', 'planMode', 'selfImprove', 'redact', 'memory'] as const

  /** Current provider name (for `/model` and diagnostics). */
  readonly provider: string
  /** Current model name (for `/model` and diagnostics). */
  model: string
  private maxIterations: number
  private iterationBudget: number
  private maxRetries: number
  private retryBaseDelayMs: number
  private retryMaxDelayMs: number
  private autoRecoveryCycles: number
  private readonly maxCompressionAttempts: number
  private verifyOnStop: boolean
  /** Per-session verification state (edited-not-verified / verified). */
  private readonly verifyState = new Map<string, { edited: boolean; lastEditAt: number | null; lastVerifyAt: number | null; lastVerifyCommand: string | null }>()
  /** File-level checkpoint snapshot callback (injected by boot into ctx.checkpoint.snapshotFiles). */
  private checkpointHook: ((session: Session) => void) | undefined

  /** Per-session soft-interrupt state (isolated across concurrent clients/subagents). */
  private readonly interruptStates = new Map<string, { requested: boolean; message: string | null; controllers: Set<AbortController> }>()
  private readonly defaultInterruptKey = '__default__'

  private interruptState(sessionId?: string): { requested: boolean; message: string | null; controllers: Set<AbortController> } {
    const key = sessionId ?? this.defaultInterruptKey
    let st = this.interruptStates.get(key)
    if (!st) { st = { requested: false, message: null, controllers: new Set() }; this.interruptStates.set(key, st) }
    return st
  }

  private isInterruptRequested(sessionId?: string): boolean {
    if (sessionId !== undefined) return this.interruptStates.get(sessionId)?.requested === true
    for (const st of this.interruptStates.values()) if (st.requested) return true
    return false
  }

  constructor(ctx: Context, config: AgentLoopConfig = {}) {
    super(ctx, 'agentLoop')
    this.provider = config.provider ?? 'default'
    this.model = config.model ?? 'gpt-4o-mini'
    this.maxIterations = config.maxIterations ?? Infinity
    this.iterationBudget = config.iterationBudget ?? Infinity
    this.maxRetries = this.normalizeMaxRetries(config.maxRetries)
    this.retryBaseDelayMs = config.retryBaseDelayMs ?? 2000
    this.retryMaxDelayMs = config.retryMaxDelayMs ?? 60000
    this.autoRecoveryCycles = Math.max(0, Math.trunc(config.autoRecoveryCycles ?? 5))
    this.maxCompressionAttempts = config.maxCompressionAttempts ?? 3
    this.verifyOnStop = config.verifyOnStop === true
  }

  /** Hot-apply agent.* / llm.* runtime config (rounds, retries, backoff, recovery, verification). */
  applyRuntimeConfig(patch: { maxIterations?: number; iterationBudget?: number; maxRetries?: number; retryBaseDelayMs?: number; retryMaxDelayMs?: number; autoRecoveryCycles?: number; verifyOnStop?: boolean }): void {
    if (patch.maxIterations !== undefined) this.maxIterations = patch.maxIterations > 0 ? Math.trunc(patch.maxIterations) : Infinity
    if (patch.iterationBudget !== undefined) this.iterationBudget = patch.iterationBudget > 0 ? Math.trunc(patch.iterationBudget) : Infinity
    if (patch.maxRetries !== undefined) this.maxRetries = this.normalizeMaxRetries(patch.maxRetries)
    if (patch.retryBaseDelayMs !== undefined) this.retryBaseDelayMs = Math.max(100, Math.trunc(patch.retryBaseDelayMs))
    if (patch.retryMaxDelayMs !== undefined) this.retryMaxDelayMs = Math.max(this.retryBaseDelayMs, Math.trunc(patch.retryMaxDelayMs))
    if (patch.autoRecoveryCycles !== undefined) this.autoRecoveryCycles = Math.max(0, Math.trunc(patch.autoRecoveryCycles))
    if (patch.verifyOnStop !== undefined) this.verifyOnStop = patch.verifyOnStop === true
  }

  /**
   * Soft interrupt (adapted from Hermes `interrupt()`  /**
   * Soft interrupt (adapted from Hermes `interrupt()` / `_interrupt_requested` + `_interrupt_message`):
   * sets the interrupt flag + attaches a message; run()'s streaming loop stops at tool/chunk boundaries (doesn't abort in-flight requests).
   * When `message` is non-empty it's used as interjection content; the gateway consumes it to open a new turn.
   */
  interrupt(message?: string, sessionId?: string): void {
    if (sessionId !== undefined) {
      const st = this.interruptState(sessionId)
      st.requested = true
      if (message != null && message !== '') st.message = message
      return
    }
    // legacy no-session call: broadcast to all current sessions (doesn't overwrite future new-session state).
    const states = this.interruptStates.size ? [...this.interruptStates.values()] : [this.interruptState(undefined)]
    for (const st of states) {
      st.requested = true
      if (message != null && message !== '') st.message = message
    }
  }

  /** Hard interrupt (adapted from Hermes `hard_interrupt()`): soft interrupt + immediately abort that session's in-flight LLM request. */
  hardInterrupt(message?: string, sessionId?: string): void {
    this.interrupt(message, sessionId)
    if (sessionId !== undefined) {
      for (const c of this.interruptState(sessionId).controllers) { try { c.abort() } catch { /* ignore */ } }
    } else {
      for (const st of this.interruptStates.values()) for (const c of st.controllers) { try { c.abort() } catch { /* ignore */ } }
    }
  }

  /** Clear the soft-interrupt flag (called at the start of a new turn; `message` is kept for the gateway to consume). */
  clearInterrupt(sessionId?: string): void {
    if (sessionId !== undefined) { const st = this.interruptStates.get(sessionId); if (st) st.requested = false; return }
    for (const st of this.interruptStates.values()) st.requested = false
  }

  /** Take and clear the interrupt message (the gateway consumes it once after the turn ends, to open a new turn). */
  takeInterruptMessage(sessionId?: string): string | null {
    if (sessionId !== undefined) {
      const st = this.interruptStates.get(sessionId)
      if (!st) return null
      const msg = st.message
      st.message = null
      return msg
    }
    for (const st of this.interruptStates.values()) {
      if (st.message !== null) { const msg = st.message; st.message = null; return msg }
    }
    return null
  }

  /** Whether there is a pending interrupt (can query per session; without a session returns any session's state). */
  isInterruptPending(sessionId?: string): boolean {
    if (sessionId !== undefined) { const st = this.interruptStates.get(sessionId); return Boolean(st && (st.requested || st.message !== null)) }
    for (const st of this.interruptStates.values()) if (st.requested || st.message !== null) return true
    return false
  }

  /** Inject the file-level checkpoint snapshot callback (boot / tests). */
  setCheckpointHook(fn: ((session: Session) => void) | undefined): void {
    this.checkpointHook = fn
  }

  /** Current verification status (for gateway verification.status; read-only, runs no checks). */
  verificationStatus(sessionId: string): { status: 'unknown' | 'verified' | 'unverified'; edited_since_verify: boolean; last_edit_at: number | null; last_verify_at: number | null; last_verify_command: string | null } {
    const st = this.verifyState.get(sessionId)
    if (!st) return { status: 'unknown', edited_since_verify: false, last_edit_at: null, last_verify_at: null, last_verify_command: null }
    return {
      status: st.edited ? 'unverified' : st.lastVerifyAt ? 'verified' : 'unknown',
      edited_since_verify: st.edited,
      last_edit_at: st.lastEditAt,
      last_verify_at: st.lastVerifyAt,
      last_verify_command: st.lastVerifyCommand,
    }
  }

  /** Switch model at runtime (/model). */
  setModel(model: string): void {
    const next = String(model ?? '').trim()
    if (next) this.model = next
  }

  /** Whether there is a pending interrupt message (for diagnostics). */
  get interruptPending(): boolean {
    return this.isInterruptPending()
  }

  /** Rebuild LLM messages from session history events. */
  private messagesFromEvents(events: readonly SessionEvent[]): Message[] {
    const messages: Message[] = []
    let pendingThinking = ''
    for (const event of events) {
      const data = event.data as Record<string, unknown> | undefined
      if (!data) continue
      if (event.type === 'context/compaction') {
        const list = data.messages as Message[] | undefined
        if (Array.isArray(list)) messages.splice(0, messages.length, ...list)
        continue
      }
      if (event.type === EVENT_THINKING) {
        pendingThinking += String(data.content ?? '')
      } else if (event.type === EVENT_USER) {
        pendingThinking = ''
        messages.push({ role: 'user', content: String(data.content ?? ''), ...(Array.isArray(data.images) ? { images: (data.images as string[]).map((p) => ({ path: p })) } : {}) })
      } else if (event.type === EVENT_ASSISTANT) {
        messages.push({
          role: 'assistant',
          content: String(data.content ?? ''),
          toolCalls: (data.toolCalls as Message['toolCalls']) ?? undefined,
          ...(pendingThinking ? { reasoning: pendingThinking } : {}),
        })
        pendingThinking = ''
      } else if (event.type === EVENT_TOOL) {
        messages.push({
          role: 'tool',
          content: String(data.content ?? ''),
          ...(Array.isArray(data.images) ? { images: (data.images as string[]).map((p) => ({ path: p })) } : {}),
          toolCallId: String(data.id ?? ''),
          name: data.name ? String(data.name) : undefined,
        })
      }
    }
    return messages
  }

  /** Trigger background self-improvement review after the turn ends (fire-and-forget, doesn't block the foreground turn). */
  private triggerBackgroundReview(session: Session): void {
    const events = session.events()
    const transcript = this.messagesFromEvents(events)
      .filter((m) => m.role !== 'system')
      .map((m) => `${m.role.toUpperCase()}: ${m.content}`)
      .join('\n')
    // Count this turn's tool-call iteration rounds (after the last user/message) and whether memory / skill_manage were used (adapted from Hermes counters)
    let lastUser = -1
    for (let i = events.length - 1; i >= 0; i--) { if (events[i]?.type === 'user/message') { lastUser = i; break } }
    let toolIterations = 0
    const usedTools = new Set<string>()
    for (const ev of events.slice(Math.max(0, lastUser + 1))) {
      if (ev.type !== 'assistant/message') continue
      const calls = ((ev.data ?? {}) as { toolCalls?: Array<{ name?: string }> }).toolCalls
      if (Array.isArray(calls) && calls.length) {
        toolIterations += 1
        for (const c of calls) if (c?.name) usedTools.add(String(c.name))
      }
    }
    this.ctx.selfImprove.afterTurn(transcript, {
      sessionId: String(session.id),
      toolIterations,
      usedMemory: usedTools.has('memory') || usedTools.has('memory_admin'),
      usedSkillManage: usedTools.has('skill_manage'),
    })
  }

  /** Plugin memory provider: syncTurn at the end of each turn (fail silently). */
  private notifyPluginMemorySync(session: Session, userContent: string, reply: string): void {
    try {
      const mem = (this.ctx as unknown as { get?: (n: string) => unknown }).get?.('memory') as { getExternalProvider?: () => { syncTurn?: (m: unknown[]) => unknown } | undefined } | undefined
      const provider = mem?.getExternalProvider?.()
      if (!provider?.syncTurn) return
      void Promise.resolve(provider.syncTurn([{ role: 'user', content: userContent }, { role: 'assistant', content: reply }])).catch(() => {})
    } catch { /* ignore */ }
  }

  /** Single turn: run one full round (user input → final assistant reply). */
  async run(session: Session, userContent: string, options: AgentLoopRunOptions = {}): Promise<string> {
    const { signal, tools, onActivity, maxIterations, iterationBudget, review, onToken, onThinking, onStreamState, onRetry, onUsage, onToolStart, onToolEnd, onToolProgress, takeSteer, provider, model, reasoningEffort, unattended } = options
    const launchFlags = ((session.header as unknown as { launch?: Record<string, unknown> })?.launch) ?? {}
    let systemPrompt = await this.ctx.systemPrompt.buildSystemPrompt({ cwd: session.header?.cwd, projectDir: session.header?.projectDir ?? session.header?.cwd, sessionId: String(session.id), ...(session.header?.artifactDir ? { artifactDir: session.header.artifactDir } : {}), ignoreRules: launchFlags.ignore_rules === true, ignoreUserConfig: launchFlags.ignore_user_config === true })
    if (launchFlags.pass_session_id === true) systemPrompt += `\n\n[Session ID: ${String(session.id)}]`
    // Automatic pre-recall: inject a few highly relevant memories per turn from the user input in the main session (local retrieval, no LLM, failure doesn't block)
    if (userContent?.trim() && !session.header?.parentSession && !((session.header?.delegationDepth ?? 0) > 0)) {
      try {
        const mem = (this.ctx as unknown as { memory?: { autoRecall?: (q: string, o: { sessionId?: string; projectKey?: string }) => Promise<{ text: string } | null> } }).memory
        const auto = await mem?.autoRecall?.(userContent, { sessionId: String(session.id), projectKey: session.header?.projectDir ?? session.header?.cwd })
        if (auto?.text) systemPrompt = `${systemPrompt}\n\n${auto.text}`
      } catch { /* auto-recall failure doesn't affect the main turn */ }
    }
    let messages = this.messagesFromEvents(session.events())
    if (systemPrompt) messages.unshift({ role: 'system', content: systemPrompt })
    // plan mode: emit a plan and wait for approval first (inject guidance → model calls exit_plan_mode, blocking until approved)
    if (this.ctx.planMode.isActive(String(session.id))) {
      messages.unshift({ role: 'system', content: this.ctx.planMode.section })
    }
    const userImages = (options.images ?? []).filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    messages.push({ role: 'user', content: userContent, ...(userImages.length ? { images: userImages.map((p) => ({ path: p })) } : {}) })
    session.append(EVENT_USER, { content: userContent, ...(userImages.length ? { images: userImages } : {}) })

    const schemas = this.toolSchemas(tools, session.header?.agentPreset, { ...(options.provider ? { provider: options.provider } : {}), ...(options.model ? { model: options.model } : {}), sessionId: String(session.id) })
    const limit = maxIterations ?? this.maxIterations
    const budget = new IterationBudget(iterationBudget ?? this.iterationBudget)
    const sessionKey = String(session.id)
    const state: TurnState = {
      sessionId: sessionKey,
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      messages,
      schemas,
      apiCallCount: 0,
      compressionAttempts: 0,
      exitReason: 'unknown',
      failed: false,
      truncated: false,
    }

    // ── interrupt wiring (per-session; avoids clients/subagents clearing each other's flags) ──
    // New turn start: only clear this session's soft-interrupt flag (message kept for the gateway to consume).
    const istate = this.interruptState(sessionKey)
    istate.requested = false
    let editedThisTurn = false
    let verifyNudged = false
    // This turn's abort controller: hard interrupt aborts it; an external signal (subagent timeout cancellation) is merged via AbortSignal.any.
    const internalController = new AbortController()
    istate.controllers.add(internalController)
    const effectiveSignal = signal ? AbortSignal.any([signal, internalController.signal]) : internalController.signal

    // ── phase pipeline main loop (adapted from Hermes `while allows_another_model_call(...)`) ──
    while (true) {
      // Soft interrupt: stop at iteration boundaries (adapted from Hermes main-loop iteration-boundary interrupt checks)
      if (this.isInterruptRequested(state.sessionId) || effectiveSignal.aborted) {
        state.exitReason = 'interrupted'
        break
      }
      // begin_iteration: budget consumption + hard-cap double gate
      if (this.beginIteration(state, budget, limit, effectiveSignal) === 'break') break
      onActivity?.()

      // preflight: context pressure check → triggers compaction
      const preflight = await this.preflight(state, budget, session)
      if (preflight === 'break') break
      if (preflight === 'continue') continue

      // api_call: retry + exponential backoff (token/thinking streaming callbacks passed through to the LLM stream)
      const call = await this.apiCall(state, effectiveSignal, { onToken, onThinking, onStreamState, onRetry })
      if (call.action === 'break') break

      // This round's LLM call start/end timestamps (always present on the apiCall success path; fallback to now)
      const startedAt = call.startedAt ?? Date.now()
      const finishedAt = call.finishedAt ?? startedAt

      // normalize: parse chunks → text / reasoning / toolCalls
      const { text, reasoning, toolCalls } = this.normalize(call.chunks!)
      // Record this turn's final text (soft interrupt surfaces the already-streamed part; later tool rounds overwrite it with the latest segment)
      if (text) state.partialText = text
      const usage = this.usageOf(call.chunks!)
      // Billing event: one successful LLM call fires one usage (failed retry rounds are discarded inside apiCall, never fired)
      if (usage) onUsage?.(usage)

      // Thinking (reasoning): if present, emit an assistant/thinking event first (adapted from the Hermes thinking section)
      if (reasoning) {
        session.append(EVENT_THINKING, { content: reasoning }, { startedAt, finishedAt })
      }

      if (toolCalls.length > 0) {
        // tool_round: execute tools in parallel and backfill (adapted from Hermes `run_tool_round`)
        state.messages.push({
          role: 'assistant',
          content: text || '',
          ...(reasoning ? { reasoning } : {}),
          toolCalls: toolCalls.map((tc) => ({ id: tc.id, name: tc.name, args: tc.args })),
        })
        session.append(EVENT_ASSISTANT, {
          content: text || '',
          toolCalls: toolCalls.map((tc) => ({ id: tc.id, name: tc.name, args: tc.args })),
        }, { startedAt, finishedAt, usage })

        const toolRoundStartedAt = Date.now()
        // Tool activity event: emit tool_start per tool before launch; mark multiple parallel-capable tools (non-serialOnly) in the same batch as parallel
        const parallelEligible = toolCalls.filter((tc) => !(this.ctx as unknown as { tools: { get: (n: string) => { serialOnly?: boolean } | undefined } }).tools.get(tc.name)?.serialOnly).length
        const parallelIds = new Set<string>()
        for (let batchIndex = 0; batchIndex < toolCalls.length; batchIndex++) {
          const tc = toolCalls[batchIndex]!
          const serialOnly = Boolean((this.ctx as unknown as { tools: { get: (n: string) => { serialOnly?: boolean } | undefined } }).tools.get(tc.name)?.serialOnly)
          const parallel = parallelEligible > 1 && !serialOnly
          if (parallel) parallelIds.add(tc.id)
          onToolStart?.({ id: tc.id, name: tc.name, args: tc.args as Record<string, unknown> | undefined, parallel, batchSize: toolCalls.length, batchIndex })
        }
        // File-level checkpoint: if this round contains mutating tools, snapshot cwd first (failure doesn't block)
        const MUTATING = new Set(['write_file', 'patch', 'terminal', 'execute_code'])
        if (toolCalls.some((tc) => MUTATING.has(tc.name)) && launchFlags.checkpoints !== false) {
          try {
            this.checkpointHook?.(session)
          } catch { /* snapshot failure doesn't block tools */ }
        }
        const pluginLoader = launchFlags.accept_hooks === false ? undefined : (this.ctx as unknown as { get?: (n: string) => unknown }).get?.('pluginLoader') as { runHook?: (name: string, payload: Record<string, unknown>) => Promise<Record<string, unknown> | undefined> } | undefined
        // pre_tool_call: a plugin can block the whole batch (returns {action:'block', reason})
        let blocked: Record<string, unknown> | null = null
        if (pluginLoader?.runHook && toolCalls.length) {
          const pre = await pluginLoader.runHook('pre_tool_call', { sessionId: String(session.id), tools: toolCalls.map((tc) => tc.name), args: toolCalls.map((tc) => tc.args), session })
          if (pre && pre.action === 'block') blocked = pre
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        // Plan mode tool hard gate: consult the planMode provider per tool before actual execution (disallowed ones return a structured error, not executed)
        const planGated = new Map<string, { id: string; name: string; content: string; isError: true }>()
        let callsToRun = toolCalls
        try {
          const pm = this.ctx.planMode as unknown as { isActive: (sid?: string) => boolean; checkToolAsync?: (sid: string | undefined, name: string, args: unknown) => Promise<{ allow: boolean; reason?: string }> }
          if (pm?.isActive(String(session.id))) {
            const allowedCalls: typeof toolCalls = []
            for (const tc of toolCalls) {
              const verdict = await pm.checkToolAsync?.(String(session.id), tc.name, tc.args)
              if (verdict && verdict.allow === false) planGated.set(tc.id, { id: tc.id, name: tc.name, content: `blocked by plan mode: ${verdict.reason ?? 'tool not allowed while planning'}`, isError: true })
              else allowedCalls.push(tc)
            }
            callsToRun = allowedCalls
          }
        } catch { /* plan gating failure never blocks tool execution */ }
        let results: any = blocked
          ? toolCalls.map((tc) => ({ id: tc.id, name: tc.name, content: `blocked by plugin hook: ${String(blocked.reason ?? 'policy')}`, isError: true }))
          : (callsToRun.length ? await this.ctx.tools.execute(
              callsToRun.map((tc) => ({ id: tc.id, name: tc.name, args: tc.args })),
              { sessionId: String(session.id), ...(session.header?.parentSession ? { parentSessionId: String(session.header.parentSession) } : {}), ...(session.header?.origin === 'subagent' ? { subagent: true } : {}), ...(tools ? { allowedTools: tools } : {}), cwd: session.header?.cwd, projectDir: session.header?.projectDir ?? session.header?.cwd, ...(session.header?.cwd ? { workspaceRoot: session.header.cwd } : {}), ...(session.header?.artifactDir ? { artifactDir: session.header.artifactDir } : {}), ...(session.header?.agentPreset ? { agentPreset: session.header.agentPreset } : {}), ...(options.provider ? { provider: options.provider } : {}), ...(options.model ? { model: options.model } : {}), ...(unattended ? { unattended } : {}), ...(onToolProgress ? { onProgress: onToolProgress } : {}), signal: effectiveSignal },
            ) : [])
        if (planGated.size) {
          const byId = new Map<string, unknown>(results.map((r: any) => [r.id, r]))
          results = toolCalls.map((tc) => planGated.get(tc.id) ?? byId.get(tc.id)).filter(Boolean)
        }
        if (!blocked && pluginLoader?.runHook) {
          // post_tool_call / transform_tool_result: plugins can observe or rewrite the result text
          const post = await pluginLoader.runHook('post_tool_call', { sessionId: String(session.id), results, toolCalls, session })
          if (post?.replace && typeof post.content === 'string') {
            results = results.map((r: { content: string }) => ({ ...r, content: String(post.content) }))
          }
        }
        // Verification state tracking: write file/patch → unverified; successfully run a verification command → verified
        for (const result of results) {
          const tc = toolCalls.find((x) => x.id === result.id)
          if (!tc || result.isError) continue
          if (tc.name === 'write_file' || tc.name === 'patch') {
            editedThisTurn = true
            const st = this.verifyState.get(String(session.id)) ?? { edited: false, lastEditAt: null, lastVerifyAt: null, lastVerifyCommand: null }
            st.edited = true
            st.lastEditAt = Date.now()
            this.verifyState.set(String(session.id), st)
          } else if (tc.name === 'terminal' || tc.name === 'execute_code') {
            const args = (tc.args ?? {}) as Record<string, unknown>
            const cmd = String(args.command ?? args.cmd ?? args.code ?? '').toLowerCase()
            if (/(^|[\s;&|])(pnpm|npm|yarn|bun|npx|pytest|vitest|jest|tsc|cargo|go|make|gradle|mvn)\b/.test(cmd) && /(test|lint|tsc|typecheck|check|build|\bcheck\b)/.test(cmd)) {
              const st = this.verifyState.get(String(session.id)) ?? { edited: false, lastEditAt: null, lastVerifyAt: null, lastVerifyCommand: null }
              st.edited = false
              st.lastVerifyAt = Date.now()
              st.lastVerifyCommand = cmd.slice(0, 200)
              this.verifyState.set(String(session.id), st)
              editedThisTurn = false
            }
          }
        }
        const toolRoundFinishedAt = Date.now()
        for (const result of results) {
          const toolName = toolCalls.find((tc) => tc.id === result.id)?.name ?? ''
          // Tool activity event: fire tool_end once per result
          onToolEnd?.({ id: result.id, name: toolName, isError: result.isError, content: typeof result.content === 'string' ? result.content : undefined, ...(result.spilledTo ? { spilledTo: result.spilledTo } : {}), ...(result.images?.length ? { images: result.images } : {}), ...(result.value !== undefined ? { value: result.value } : {}), ...(result.startedAt !== undefined ? { startedAt: result.startedAt } : {}), ...(result.finishedAt !== undefined ? { finishedAt: result.finishedAt } : {}) })
          // Double safety: redact once more before entering context/session (idempotent; runOne already redacted, this is a backstop against leaks)
          const content = this.ctx.redact.redact(result.content)
          state.messages.push({ role: 'tool', content, ...(result.images?.length ? { images: result.images.map((p: string) => ({ path: p })) } : {}), toolCallId: result.id, name: toolName || undefined })
          session.append(EVENT_TOOL, {
            id: result.id,
            name: toolName,
            content,
            isError: result.isError,
            spilledTo: result.spilledTo,
            ...(result.images?.length ? { images: result.images } : {}),
            ...(parallelIds.has(result.id) ? { parallel: true } : {}),
            ...(toolCalls.find((x) => x.id === result.id)?.args !== undefined ? { args: toolCalls.find((x) => x.id === result.id)?.args } : {}),
          }, {
            // Parallel tool execution: prefer per-tool timing (ToolResult), fall back to the whole-batch window
            startedAt: result.startedAt ?? toolRoundStartedAt,
            finishedAt: result.finishedAt ?? toolRoundFinishedAt,
          })
        }
        onActivity?.()
        // steer safety boundary: the current batch of tool results is backfilled; take one correction as a user message, visible to the LLM on the very next round
        const steering = takeSteer?.()
        if (steering && steering.trim()) {
          const steerText = steering.trim()
          state.messages.push({ role: 'user', content: steerText })
          session.append(EVENT_USER, { content: steerText })
          state.partialText = ''
          onActivity?.()
        }
        continue
      }

      // steer (before the final reply with no tool calls): if there is a queued correction in-run, don't end the turn, continue to the next round
      {
        const lateSteering = takeSteer?.()
        if (lateSteering && lateSteering.trim()) {
          const steerText = lateSteering.trim()
          state.messages.push({ role: 'user', content: steerText })
          session.append(EVENT_USER, { content: steerText })
          state.partialText = ''
          continue
        }
      }

      // verify-on-stop: this turn edited code but ran no verification → inject a reminder once and continue (only once)
      if (this.verifyOnStop && editedThisTurn && !verifyNudged) {
        verifyNudged = true
        state.messages.push({ role: 'system', content: '[verify-on-stop] You edited files this turn without running any verification (tests/lint/typecheck/build). Run the relevant check and fix any failures before finishing, or state clearly why verification is not applicable.' })
        continue
      }

      // finalize: final text reply → return (end turn)
      session.append(EVENT_ASSISTANT, { content: text }, { startedAt, finishedAt, usage })
      await this.flushSafe(session)
      istate.controllers.delete(internalController)
      if (review !== false) this.triggerBackgroundReview(session)
      this.notifyMemoryTurn(session, userContent, text, state)
      this.notifyPluginMemorySync(session, userContent, text)
      return text
    }

    // Main loop exit (break): graceful end (hard-cap truncation / failure / interrupt)
    // The finalized text must also be persisted as an assistant/message event, otherwise this reply disappears after replay/recovery.
    const finalized = this.finalizeTurn(state)
    const breakStatus = state.exitReason === 'interrupted' || state.exitReason === 'cancelled'
      ? 'interrupted'
      : state.failed ? 'failed' : state.truncated ? 'truncated' : (state.exitReason || 'stopped')
    if (finalized || breakStatus === 'interrupted') {
      session.append(EVENT_ASSISTANT, { content: finalized, status: breakStatus, ...(state.failed ? { failed: true } : {}), ...(state.truncated ? { truncated: true } : {}) })
    }
    await this.flushSafe(session)
    istate.controllers.delete(internalController)
    if (review !== false) this.triggerBackgroundReview(session)
    this.notifyMemoryTurn(session, userContent, finalized, state)
    this.notifyPluginMemorySync(session, userContent, finalized)
    return finalized
  }

  /** A flush failure must not turn an already-completed/generated reply into an RPC error (failures are only logged/warned). */
  private async flushSafe(session: Session): Promise<void> {
    try {
      await this.ctx.sessions.flush(session)
    } catch (e) {
      try { this.ctx.logger?.warn?.(`[agent-loop] session flush failed session=${String(session.id)}: ${String((e as Error)?.message ?? e)}`) } catch { /* ignore */ }
    }
  }

  /**
   * phase: begin_iteration (adapted from Hermes `begin_iteration` + `allows_another_model_call`).
   * A hard cap (`apiCallCount >= maxIterations`) and the iteration budget (`budget.remaining <= 0`) form a double gate;
   * either exhausting triggers `break` (graceful turn_truncation end).
   */
  private beginIteration(state: TurnState, budget: IterationBudget, limit: number, signal?: AbortSignal): PhaseAction {
    if (signal?.aborted) {
      state.exitReason = 'interrupted'
      return 'break'
    }
    if (state.apiCallCount >= limit || budget.remaining <= 0) {
      state.exitReason =
        state.apiCallCount >= limit
          ? `max_iterations_reached(${state.apiCallCount}/${limit})`
          : 'iteration_budget_exhausted'
      state.truncated = true
      return 'break'
    }
    budget.consume()
    state.apiCallCount += 1
    this.ctx.tools.resetTurnCounters()
    return 'fallthrough'
  }

  /**
   * phase: preflight (adapted from Hermes `run_preflight_gate` / `run_preflight_compression`).
   * Context pressure check: when the estimated tokens exceed the threshold, trigger compaction; after compacting, `continue` to re-measure
   * (also refund the iteration budget — compaction never reached the provider, adapted from Hermes `_refund_api_call`, so no round is wasted);
   * when compaction can't make progress (too few messages, etc.) and consecutive ineffective attempts exceed the cap, `break` (graceful end).
   */
  private async preflight(state: TurnState, budget: IterationBudget, session?: Session): Promise<PhaseAction> {
    const sessionId = session ? String(session.id) : undefined
    const needCompact = typeof (this.ctx.compaction as unknown as { needsCompactionAsync?: (m: unknown) => Promise<boolean> }).needsCompactionAsync === 'function'
      ? await (this.ctx.compaction as unknown as { needsCompactionAsync: (m: unknown) => Promise<boolean> }).needsCompactionAsync(state.messages)
      : this.ctx.compaction.needsCompaction(state.messages)
    if (!needCompact) return 'fallthrough'
    const before = state.messages
    const compacted = await this.ctx.compaction.maybeCompact(state.messages, sessionId)
    // Compaction committed (returned a new array) → reset the consecutive failure count, refund this round's budget and re-enter the loop to re-measure
    if (compacted !== before) {
      // maybeCompact returns only the summary + kept tail, dropping the original system prompt; the current turn needs to keep it.
      const leadingSystem: Message[] = []
      for (const m of before) {
        if (m.role !== 'system') break
        leadingSystem.push(m)
      }
      // Persist the compacted result without the original system prompt (the next run rebuilds the system prompt; avoids duplication).
      if (session) session.append('context/compaction', { messages: compacted })
      state.messages = leadingSystem.length ? [...leadingSystem, ...compacted] : compacted
      // Only refund / reset the attempt counter when the estimate actually dropped under the threshold;
      // an ineffective compaction counts against max compression attempts (Hermes max_compression_attempts).
      const stillOver = (() => { try { return this.ctx.compaction.needsCompaction(state.messages) } catch { return false } })()
      if (stillOver) {
        state.compressionAttempts += 1
        if (state.compressionAttempts >= this.maxCompressionAttempts) {
          state.exitReason = 'context_compression_exhausted'
          state.failed = true
          return 'break'
        }
        return 'continue'
      }
      state.compressionAttempts = 0
      budget.refund()
      state.apiCallCount -= 1
      return 'continue'
    }
    state.messages = compacted
    // Compaction made no progress (not compactable): graceful end if consecutive ineffective attempts exceed the cap, otherwise send as-is
    state.compressionAttempts += 1
    if (state.compressionAttempts >= this.maxCompressionAttempts) {
      state.exitReason = 'context_compression_exhausted'
      state.failed = true
      return 'break'
    }
    return 'fallthrough'
  }

  /**
   * phase: api_call (adapted from Hermes `_run_api_retry_loop`).
   * A single model call + failure retry (exponential backoff + jitter). While `retry_count < max_retries`,
   * an error chunk / thrown exception backs off and retries; exhausted retries or an interrupt signal `break`s.
   */
  private async apiCall(
    state: TurnState,
    signal?: AbortSignal,
    stream: {
      onToken?: (text: string) => void
      onThinking?: (text: string) => void
      onStreamState?: (open: boolean) => void
      onRetry?: (info: { attempt: number; maxAttempts: number; delayMs: number; message: string; autoRecovery?: { cycle: number; total: number } }) => void
    } = {},
  ): Promise<ApiCallOutcome> {
    let lastError: string | undefined
    let lastErrorStatus: number | undefined
    let recoveryCycle = 0
    for (;;) {
    for (let attempt = 0; attempt < this.maxRetries; attempt++) {
      if (signal?.aborted || this.isInterruptRequested(state.sessionId)) {
        state.exitReason = 'interrupted'
        return { action: 'break' }
      }
      let chunks: StreamChunk[]
      let startedAt: number
      let finishedAt: number
      stream.onStreamState?.(true)
      try {
        let reqMessages: readonly Message[] = state.messages
        let reqSchemas: readonly ToolSchema[] = state.schemas
        try {
          const comp = this.ctx.compaction as unknown as { assembleContext?: (m: readonly Message[], info: { sessionId?: string; provider?: string; model?: string; tools?: readonly unknown[] }) => Promise<{ messages: readonly Message[]; tools: readonly unknown[] }> }
          if (comp.assembleContext) {
            const asm = await comp.assembleContext(state.messages, { ...(state.provider ? { provider: state.provider } : {}), ...(state.model ? { model: state.model } : {}), tools: state.schemas })
            if (asm?.messages) reqMessages = asm.messages as Message[]
            if (asm?.tools) reqSchemas = asm.tools as ToolSchema[]
          }
        } catch { /* fallback to raw state */ }
        const collected = await this.collect(reqMessages as Message[], reqSchemas as ToolSchema[], signal, stream.onToken, stream.onThinking, state.provider, state.model, state.reasoningEffort, state.sessionId)
        chunks = collected.chunks
        startedAt = collected.startedAt
        finishedAt = collected.finishedAt
      } catch (error) {
        chunks = [{ type: 'error', message: String(error) }]
        startedAt = Date.now()
        finishedAt = startedAt
      } finally {
        stream.onStreamState?.(false)
      }
      // Soft interrupt stops at chunk boundaries (already broken inside collect); backstop here: don't retry the already-streamed part as an error
      if (this.isInterruptRequested(state.sessionId)) {
        // Soft interrupt: keep whatever streamed before the break (previously the partial reply was discarded).
        try { const partial = this.normalize(chunks); if (partial.text) state.partialText = partial.text } catch { /* ignore */ }
        state.exitReason = 'interrupted'
        return { action: 'break' }
      }
      const err = chunks.find((c): c is Extract<StreamChunk, { type: 'error' }> => c.type === 'error')
      if (!err) return { action: 'fallthrough', chunks, startedAt, finishedAt }
      lastError = err.message
      lastErrorStatus = err.status
      if (signal?.aborted || this.isInterruptRequested(state.sessionId)) {
        try { const partial = this.normalize(chunks); if (partial.text) state.partialText = partial.text } catch { /* ignore */ }
        state.exitReason = 'interrupted'
        return { action: 'break' }
      }
      // Context overflow (provider 400): force one compaction and retry the call (Hermes _provider_overflow_recovery)
      // instead of failing the turn.
      if (isContextOverflowError(err.message, err.status) && !(state as unknown as { overflowRetried?: boolean }).overflowRetried) {
        try {
          const before = state.messages
          const compacted = await this.ctx.compaction.maybeCompact(state.messages, state.sessionId, { force: true })
          if (Array.isArray(compacted) && compacted !== before) {
            const leading: Message[] = []
            for (const lm of before) { if (lm.role !== 'system') break; leading.push(lm) }
            state.messages = leading.length ? [...leading, ...compacted] : compacted
            ;(state as unknown as { overflowRetried?: boolean }).overflowRetried = true
            attempt = Math.max(0, attempt - 1)
            continue
          }
        } catch { /* ignore and fall through to the normal error path */ }
      }
      // No backoff after the last attempt (adapted from Hermes `while retry_count < max_retries`: maxRetries calls total)
      if (attempt >= this.maxRetries - 1) break
      // Exponential backoff (interruptible): give up immediately on abort; notify before retrying (TUI shows waiting + auto-reconnect)
      const delayMs = this.backoffDelay(attempt + 1)
      stream.onRetry?.({ attempt, maxAttempts: this.maxRetries, delayMs, message: lastError ?? 'unknown error' })
      const completed = await this.sleep(delayMs, signal)
      if (!completed) {
        state.exitReason = 'interrupted'
        return { action: 'break' }
      }
    }
      // After retries are exhausted: transient errors (timeout/connection/5xx/rate-limit) go through the auto-recovery ladder (adapted from Hermes turn_recovery_autorecover)
      const transient = lastError !== undefined && this.isTransientError(lastError, lastErrorStatus)
      if (
        transient &&
        recoveryCycle < this.autoRecoveryCycles &&
        !signal?.aborted &&
        !this.isInterruptRequested(state.sessionId)
      ) {
        recoveryCycle += 1
        const waitMs = this.recoveryDelayMs(recoveryCycle)
        stream.onRetry?.({
          attempt: this.maxRetries,
          maxAttempts: this.maxRetries,
          delayMs: waitMs,
          message: lastError!,
          autoRecovery: { cycle: recoveryCycle, total: this.autoRecoveryCycles },
        })
        const ok = await this.sleep(waitMs, signal)
        if (!ok) {
          state.exitReason = 'interrupted'
          return { action: 'break' }
        }
        continue
      }
      break
    }
    state.exitReason = 'api_retries_exhausted'
    state.failed = true
    state.lastError = lastError
    return { action: 'break', lastError }
  }

  /** phase: normalize (adapted from Hermes `normalize_model_response`): chunks → text + reasoning + toolCalls. */
  private normalize(chunks: StreamChunk[]): {
    text: string
    reasoning: string
    toolCalls: Extract<StreamChunk, { type: 'tool-call' }>[]
  } {
    const text = chunks
      .filter((c): c is Extract<StreamChunk, { type: 'text-delta' }> => c.type === 'text-delta')
      .map((c) => c.text)
      .join('')
    const reasoning = chunks
      .filter((c): c is Extract<StreamChunk, { type: 'reasoning-delta' }> => c.type === 'reasoning-delta')
      .map((c) => c.text)
      .join('')
    const toolCalls = chunks.filter((c): c is Extract<StreamChunk, { type: 'tool-call' }> => c.type === 'tool-call')
    return { text, reasoning, toolCalls }
  }

  /** Extract the usage chunk → SessionUsage from the chunk stream (undefined if absent). */
  private usageOf(chunks: StreamChunk[]): SessionUsage | undefined {
    const u = chunks.find((c): c is Extract<StreamChunk, { type: 'usage' }> => c.type === 'usage')
    if (!u) return undefined
    return {
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      ...(u.cacheReadTokens !== undefined ? { cacheReadTokens: u.cacheReadTokens } : {}),
      ...(u.cacheWriteTokens !== undefined ? { cacheWriteTokens: u.cacheWriteTokens } : {}),
      ...(u.reasoningTokens !== undefined ? { reasoningTokens: u.reasoningTokens } : {}),
      ...(u.firstTokenMs !== undefined ? { firstTokenMs: u.firstTokenMs } : {}),
    }
  }

  /** Graceful shutdown on hard cap / failure / interrupt (turn_truncation). */
  private finalizeTurn(state: TurnState): string {
    if (state.exitReason === 'interrupted') {
      // Interrupt is not an error: surface the already-streamed partial text (adapted from Hermes interrupt-scaffold semantics); empty string if none.
      return state.partialText ?? ''
    }
    if (state.failed) {
      // Backstop: failure isn't a silent empty string — surface the reason and last error (adapted from Hermes failed_turn_notice semantics)
      const detail = state.lastError ? `: ${state.lastError}` : ''
      return `[turn failed] ${state.exitReason}${detail} — the transcript keeps any tool results already produced; send a follow-up to retry.`
    }
    if (state.truncated) {
      // Graceful end: give an actionable hint rather than a silent empty string (adapted from Hermes budget-exhaustion fallback semantics)
      return (
        `[turn truncated] ${state.exitReason} — stopping here rather than continuing without budget. ` +
        `The transcript keeps the tool results already produced; send a follow-up to continue.`
      )
    }
    return ''
  }

  /** Exponential backoff + jitter (adapted from Hermes `jittered_backoff`: `min(base * 2^(n-1), max) + jitter∈[0, 0.5*delay]`). */
  private backoffDelay(retry: number): number {
    const base = Math.min(this.retryBaseDelayMs * Math.pow(2, retry - 1), this.retryMaxDelayMs)
    return base + Math.random() * 0.5 * base
  }

  // ── auto-recovery ladder (adapted from Hermes turn_recovery_autorecover) ──────────────────

  /** Only transient errors (timeout / connection / 5xx / rate-limit / overload) enter auto-recovery; format/auth/content-policy/billing classes do not. */
  private isTransientError(message: string, status?: number): boolean {
    // Prefer classifying by HTTP status code (accurate; not misled by numbers in the error body like "500 tokens")
    if (typeof status === 'number' && Number.isFinite(status)) {
      if (status === 408 || status === 409 || status === 425 || status === 429) return true
      if (status >= 500 && status <= 599) return true
      if (status >= 400 && status <= 499) return false
    }
    // No status code (connection layer / timeout / parse failure): match message keywords, but explicit 4xx semantics never enter
    if (/invalid_request|bad request|authentication|unauthorized|content.?policy|billing|insufficient|context.?length|invalid.*format/i.test(message)) {
      return false
    }
    return /timeout|timed out|etimedout|econn|socket hang up|fetch failed|network|rate.?limit|overload|stalled|idle/i.test(message)
  }

  /** Recovery ladder wait (15/30/60/60/60s, ±20% jitter; adapted from Hermes `_LADDER_BASE_DELAY_S=15`, cap 60). */
  private recoveryDelayMs(cycle: number): number {
    const base = Math.min(15000 * Math.pow(2, cycle - 1), 60000)
    return Math.round(base * (0.8 + Math.random() * 0.4))
  }

  /**
   * Normalize the retry cap (adapted from `max(int(api_max_retries), 1)` in Hermes `agent_init.py`):
   * at least 1 (1 = send once, no retry, never zero sends due to 0/negative); NaN/Infinity/unset fall back to default 3.
   */
  private normalizeMaxRetries(maxRetries: number | undefined): number {
    if (maxRetries == null || !Number.isFinite(maxRetries)) return 3
    return Math.max(1, Math.floor(maxRetries))
  }

  /** Interruptible sleep: returns false immediately on abort (adapted from Hermes `interruptible_backoff_sleep` semantics). */
  private sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer)
        resolve(false)
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort)
        resolve(true)
      }, ms)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /** Collect all chunks of one streaming call (on error keep the error chunk, handled by apiCall's retry loop), and record call start/end timestamps.
   *  token/thinking streaming callbacks fire live as chunks arrive (adapted from Hermes streaming-section semantics). */
  private async collect(
    messages: Message[],
    tools: ToolSchema[],
    signal?: AbortSignal,
    onToken?: (text: string) => void,
    onThinking?: (text: string) => void,
    provider?: string,
    model?: string,
    reasoningEffort?: string | null,
    sessionId?: string,
  ): Promise<{ chunks: StreamChunk[]; startedAt: number; finishedAt: number }> {
    const startedAt = Date.now()
    const options: GenerateOptions = {
      provider: provider ?? this.provider,
      model: model ?? this.model,
      messages,
      tools,
      signal,
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(sessionId ? { sessionId } : {}),
    }
    const chunks: StreamChunk[] = []
    for await (const chunk of this.ctx.llm.stream(options)) {
      chunks.push(chunk)
      if (chunk.type === 'text-delta') onToken?.(chunk.text)
      else if (chunk.type === 'reasoning-delta') onThinking?.(chunk.text)
      if (chunk.type === 'error') break
      // Soft interrupt: stop at chunk boundaries (adapted from Hermes streaming-section soft-interrupt semantics; hard interrupt surfaces an error chunk via signal.aborted through the adapter)
      if (this.isInterruptRequested(sessionId)) break
    }
    return { chunks, startedAt, finishedAt: Date.now() }
  }

  /** Memory v2: hand {user, assistant} to the observer queue at turn end (non-blocking; mode/budget/switch decided by MemoryService). */
  private notifyMemoryTurn(session: { id?: unknown; header?: { projectDir?: string; cwd?: string; parentSession?: unknown; delegationDepth?: number } }, user: string, assistant: string, state?: unknown): void {
    try {
      // subagent sessions don't write memory (avoids fan-out pollution); only the main session is captured
      if (session.header?.parentSession || (session.header?.delegationDepth ?? 0) > 0) return
      const mem = (this.ctx as unknown as { memory?: { enqueueTurn?: (input: Record<string, unknown>) => void } }).memory
      if (!mem?.enqueueTurn) return
      if (!user?.trim() && !assistant?.trim()) return
      // Take the messages after the last user message this turn (including tool results) as observation context, avoiding stuffing the entire history into the observer
      const all = ((state as { messages?: Array<{ role: string; content?: unknown; toolCalls?: ReadonlyArray<{ name?: string }> }> } | undefined)?.messages ?? [])
      let start = all.length - 1
      for (let i = all.length - 1; i >= 0; i--) { if (all[i]?.role === 'user') { start = i; break } }
      const recent = all.slice(Math.max(0, start)).map((m) => {
        const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')
        const tools = m.toolCalls?.length ? ` [tools: ${m.toolCalls.map((t) => t.name).filter(Boolean).join(',')}]` : ''
        return { role: m.role, content: `${content}${tools}` }
      }).filter((m) => m.content.trim())
      const messages = recent.length ? recent : [{ role: 'user', content: String(user ?? '') }, { role: 'assistant', content: String(assistant ?? '') }]
      mem.enqueueTurn({
        sessionId: String(session.id ?? ''),
        projectKey: session.header?.projectDir ?? session.header?.cwd,
        messages,
      })
    } catch { /* observer failure doesn't affect the main turn */ }
  }

  /** Generate tool schemas from the registry (sent to the model); the `tools` allowlist narrows what a subagent sees. */
  private toolSchemas(tools?: readonly string[], agentPreset?: string, route?: { provider?: string; model?: string; sessionId?: string }): ToolSchema[] {
    const allowList = tools ? [...tools] : undefined
    const allow = allowList ? new Set(allowList.filter((t) => !t.endsWith('*'))) : undefined
    const allowPrefixes = allowList ? allowList.filter((t) => t.endsWith('*')).map((t) => t.slice(0, -1)) : []
    const allowed = (name: string) => !allowList || Boolean(allow?.has(name)) || allowPrefixes.some((p) => name.startsWith(p))
    return this.ctx.tools
      .list()
      .filter((tool: ToolDefinition) => this.ctx.tools.isAvailable(tool.name) && allowed(tool.name) && (!tool.agentPreset || tool.agentPreset === agentPreset) && (!tool.readiness || (() => { try { return tool.readiness!(route ?? {}) } catch { return false } })()))
      .map((tool: ToolDefinition) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      }))
  }
}

export default AgentLoop

declare module '@deapth/cordis' {
  interface Context {
    agentLoop: AgentLoop
  }
}
