/**
 * Tool registry (`ctx.tools`) + parallel execution + result spill-to-disk + loop protection.
 * Structure adapted from similar implementations' `core/tools`, semantics adapted from Hermes `tools/registry.py` + `results.py` + `tool_executor.py`:
 * concurrency (8) + serialOnly serialization + original result order + check_fn availability probing (TTL) + execution timeout + tool_output budget
 * + loop_caps (per-turn caps for web_search/subagent) + failure counting (guardrail warning).
 */

import { Context, Service } from '@deapth/cordis'
import { maybePersistToolResult, truncateResult, DEFAULT_RESULT_SIZE_CHARS, DEFAULT_SPILLOVER_PREVIEW_CHARS } from './results.ts'
// import redact to load the `ctx.redact` module augmentation
import '@deapth/redact'

export interface ToolExecutionContext {
  /** Current request model route (for per-request readiness). */
  provider?: string
  model?: string
  /** The current session's agentPreset (used to filter/deny tools per preset). */
  agentPreset?: string
  sessionId?: string
  /** Parent session id (only on subagent sessions; used by process_manage handoff etc.). */
  parentSessionId?: string
  /** Subagent-session flag (non-interactive approval: dangerous actions denied by default, see delegation.subagent_auto_approve). */
  subagent?: boolean
  /** Tool allowlist actually enabled in the parent session's current run (agentLoop tools option; inherited by delegate_task children). */
  allowedTools?: readonly string[]
  /** Session workspace cwd (relative-path base for file/sandbox tools). */
  cwd?: string
  /** Project directory (launch dir / repo root): used for project memory (AGENTS.md/CLAUDE.md) etc.; defaults to cwd. */
  projectDir?: string
  /** Session workspace root (immutable; sandbox writable boundary). Defaults to cwd. */
  workspaceRoot?: string
  /** Session artifact directory (workspaceDir/artifacts, always writable under workspace-write). */
  artifactDir?: string
  /** Owning workspace directory (<profileHome>/workspace/<id>; the parent of artifactDir). */
  workspaceDir?: string
  /** Unattended context category (cron / single query / platform): the approval gate adjudicates per cron_mode etc. instead of waiting for a human. */
  unattended?: 'cron' | 'single_query' | 'platform'
  signal?: AbortSignal
  /** Tools can report incremental progress (gateway → tool.progress events). */
  onProgress?: (update: { tool_id?: string; tool_name?: string; text?: string; percent?: number }) => void
}

export interface ToolDefinition {
  /** Optional: visible/executable only for sessions with the given agentPreset (adapted from similar implementations' cua agentPreset scoping). */
  agentPreset?: string
  name: string
  description: string
  /** JSON Schema (sent to the model). */
  parameters: Record<string, unknown>
  execute(args: unknown, context: ToolExecutionContext): unknown | Promise<unknown>
  /** Force serial (for tools like terminal that require ordering/side-effect isolation). */
  serialOnly?: boolean
  /** Per-tool result budget (default 100k chars). */
  maxResultSizeChars?: number
  /** Availability probe (adapted from Hermes check_fn: probes external state like Docker/browser to decide whether the tool is usable). */
  checkFn?: () => boolean
  /** Per-request readiness check (e.g. web_search/web_fetch temporarily withdrawn by model route/credential); when false the request isn't exposed/executable. */
  readiness?: (ctx: { provider?: string; model?: string; sessionId?: string }) => boolean
  /** Execution timeout (seconds, default 300). */
  executionTimeout?: number
}

export interface ToolCall {
  id: string
  name: string
  args: unknown
}

export interface ToolResult {
  id: string
  content: string
  isError: boolean
  /** Spillover file path (for oversized output). */
  spilledTo?: string
  /** Loop-protection warning (injected into the next round when a guardrail triggers). */
  guardrailWarning?: string
  /** Tool execution start timestamp (epoch ms). */
  startedAt?: number
  /** Tool execution end timestamp (epoch ms). */
  finishedAt?: number
  /** Multimodal tool-result images (local paths or data URLs); converted to native vision attachments by the LLM layer. */
  images?: string[]
  /** Structured return value (for PTC / programmatic calls; never enters the model's text context). */
  value?: unknown
}

/** tool_output budget (adapted from Hermes config_defaults). */
export interface ToolOutputBudget {
  maxBytes: number
  maxLines: number
  maxLineLength: number
}

/** tool_loop_guardrails (adapted from Hermes config_defaults). */
export interface GuardrailConfig {
  warningsEnabled: boolean
  hardStopEnabled: boolean
  nonInteractiveHardStopEnabled: boolean
  warnAfter: { exactFailure: number; sameToolFailure: number; idempotentNoProgress: number }
  hardStopAfter: { exactFailure: number; sameToolFailure: number; idempotentNoProgress: number }
  loopCaps: { maxWebSearches: number; maxSubagents: number }
}

const DEFAULT_TOOL_OUTPUT: ToolOutputBudget = { maxBytes: 50_000, maxLines: 2_000, maxLineLength: 2_000 }
const DEFAULT_GUARDRAILS: GuardrailConfig = {
  warningsEnabled: true,
  hardStopEnabled: false,
  nonInteractiveHardStopEnabled: true,
  warnAfter: { exactFailure: 2, sameToolFailure: 3, idempotentNoProgress: 2 },
  hardStopAfter: { exactFailure: 5, sameToolFailure: 8, idempotentNoProgress: 5 },
  loopCaps: { maxWebSearches: 50, maxSubagents: 50 },
}

/** Concurrency cap (adapted from Hermes `_MAX_TOOL_WORKERS=8`). */
const MAX_PARALLEL = 8
/** check_fn probe-result TTL (avoids probing external state on every call). */
const CHECK_FN_TTL_MS = 30_000

/** Simple semaphore. */
class Semaphore {
  private readonly waiters: Array<() => void> = []

  constructor(private count: number) {}

  async acquire(): Promise<void> {
    if (this.count > 0) {
      this.count -= 1
      return
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve))
  }

  release(): void {
    const next = this.waiters.shift()
    if (next) next()
    else this.count += 1
  }
}

/** Trim by UTF-8 byte count without cutting multibyte characters / surrogate pairs (`maxBytes` is a byte budget, not a code-unit slice). */
function truncateUtf8(text: string, maxBytes: number): string {
  let out = ''
  let bytes = 0
  for (const ch of text) {
    const b = Buffer.byteLength(ch, 'utf8')
    if (bytes + b > maxBytes) break
    out += ch
    bytes += b
  }
  return out
}

/** tool_output budget: over-long lines → over line count → over bytes, truncated layer by layer. */
function applyToolOutputBudget(text: string, budget: ToolOutputBudget): string {
  let result = text
  if (budget.maxLineLength > 0) {
    result = result
      .split('\n')
      .map((l) => (l.length > budget.maxLineLength ? l.slice(0, budget.maxLineLength) + '…' : l))
      .join('\n')
  }
  if (budget.maxLines > 0) {
    const lines = result.split('\n')
    if (lines.length > budget.maxLines) {
      const half = Math.floor(budget.maxLines / 2)
      result = [...lines.slice(0, half), `… [截断 ${lines.length - budget.maxLines} 行] …`, ...lines.slice(-half)].join('\n')
    }
  }
  if (budget.maxBytes > 0) {
    const bytes = Buffer.byteLength(result, 'utf8')
    if (bytes > budget.maxBytes) {
      result = truncateUtf8(result, budget.maxBytes) + `… [截断 ${bytes - budget.maxBytes} 字节] …`
    }
  }
  return result
}

/** Recursively redact structured values (JSON shapes only; cycles/over-depth return undefined to prevent runaway). */
function redactStructuredValue(value: unknown, redact: (s: string) => string, depth = 0, seen = new WeakSet<object>()): unknown {
  if (depth > 32) return undefined
  if (typeof value === 'string') return redact(value)
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value !== 'object') return undefined
  if (seen.has(value as object)) return undefined
  seen.add(value as object)
  if (Array.isArray(value)) return value.map((v) => redactStructuredValue(v, redact, depth + 1, seen))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === undefined) continue
    const rv = redactStructuredValue(v, redact, depth + 1, seen)
    if (rv !== undefined) out[k] = rv
  }
  return out
}

export class ToolsService extends Service {
  static inject = ['redact'] as const

  private readonly tools = new Map<string, ToolDefinition>()
  private readonly spilloverDir: string
  private readonly toolOutput: ToolOutputBudget
  private readonly guardrails: GuardrailConfig
  /** Tool parallel-execution cap (adapted from Hermes `_MAX_TOOL_WORKERS=8`). */
  private maxParallel: number
  /** Default single-tool execution timeout (seconds, applies when a tool sets no `executionTimeout`, default 300). */
  private executionTimeoutSeconds: number
  /** Tool availability probe (check_fn) cache TTL (milliseconds, default 30000). */
  private checkFnTtlMs: number
  /** Per-tool result character budget (default 100k; past it, head+tail truncate and spill to disk). */
  private readonly maxResultChars: number
  /** Preview length kept in context from the spillover file (default 2000). */
  private readonly spilloverPreviewChars: number
  /** check_fn probe cache (TTL). */
  private readonly checkFnCache = new Map<string, { verdict: boolean; time: number }>()
  /** Tools disabled at runtime (/tools disable; empty by default = all available per the registry). */
  private readonly disabledTools = new Set<string>()
  /** Per-turn counters (loop_caps: web_search/subagent etc.). */
  private readonly turnCounters = new Map<string, number>()
  private readonly turnCallHashes = new Map<string, number>()
  /** Per-turn failure counter (exact_failure: consecutive failures of the same tool). */
  private readonly turnFailures = new Map<string, number>()

  constructor(ctx: Context, config: {
    spilloverDir: string
    toolOutput?: Partial<ToolOutputBudget>
    guardrails?: Partial<GuardrailConfig>
    maxParallel?: number
    executionTimeoutSeconds?: number
    checkFnTtlMs?: number
    maxResultChars?: number
    spilloverPreviewChars?: number
    disabledTools?: string[]
  }) {
    super(ctx, 'tools')
    this.spilloverDir = config.spilloverDir
    for (const name of config.disabledTools ?? []) if (typeof name === 'string' && name) this.disabledTools.add(name)
    this.toolOutput = { ...DEFAULT_TOOL_OUTPUT, ...config.toolOutput }
    this.guardrails = {
      ...DEFAULT_GUARDRAILS,
      ...config.guardrails,
      warnAfter: { ...DEFAULT_GUARDRAILS.warnAfter, ...config.guardrails?.warnAfter },
      hardStopAfter: { ...DEFAULT_GUARDRAILS.hardStopAfter, ...config.guardrails?.hardStopAfter },
      loopCaps: { ...DEFAULT_GUARDRAILS.loopCaps, ...config.guardrails?.loopCaps },
    }
    this.maxParallel = Math.max(1, Math.trunc(config.maxParallel ?? MAX_PARALLEL))
    this.executionTimeoutSeconds = Math.max(1, Math.trunc(config.executionTimeoutSeconds ?? 300))
    this.checkFnTtlMs = Math.max(0, Math.trunc(config.checkFnTtlMs ?? CHECK_FN_TTL_MS))
    this.maxResultChars = Math.max(0, Math.trunc(config.maxResultChars ?? DEFAULT_RESULT_SIZE_CHARS))
    this.spilloverPreviewChars = Math.max(0, Math.trunc(config.spilloverPreviewChars ?? DEFAULT_SPILLOVER_PREVIEW_CHARS))
  }

  /** Hot-apply tools.* config (hot update from the basic settings page). */
  updateConfig(patch: { maxParallel?: number; executionTimeoutSeconds?: number; checkFnTtlMs?: number }): void {
    if (patch.maxParallel !== undefined) this.maxParallel = Math.max(1, Math.trunc(Number(patch.maxParallel)))
    if (patch.executionTimeoutSeconds !== undefined) this.executionTimeoutSeconds = Math.max(1, Math.trunc(Number(patch.executionTimeoutSeconds)))
    if (patch.checkFnTtlMs !== undefined) this.checkFnTtlMs = Math.max(0, Math.trunc(Number(patch.checkFnTtlMs)))
  }

  register(tool: ToolDefinition): () => void {
    if (this.tools.has(tool.name)) throw new Error(`duplicate tool "${tool.name}"`)
    this.tools.set(tool.name, tool)
    return () => {
      this.tools.delete(tool.name)
    }
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name)
  }

  list(): ToolDefinition[] {
    return [...this.tools.values()]
  }

  /** Enable/disable a set of tools at runtime (/tools enable|disable); returns the names that actually changed. */
  setToolsDisabled(names: Iterable<string>, disabled: boolean): string[] {
    const changed: string[] = []
    for (const name of names) {
      if (!this.tools.has(name)) continue
      if (disabled) {
        if (!this.disabledTools.has(name)) {
          this.disabledTools.add(name)
          changed.push(name)
        }
      } else if (this.disabledTools.delete(name)) {
        changed.push(name)
      }
    }
    return changed
  }

  /** Tool names currently disabled at runtime. */
  listDisabled(): string[] {
    return [...this.disabledTools]
  }

  /** Tool availability (checkFn + TTL cache + runtime-disabled set). */
  isAvailable(name: string): boolean {
    const tool = this.tools.get(name)
    if (!tool) return false
    if (this.disabledTools.has(name)) return false
    if (!tool.checkFn) return true
    const cached = this.checkFnCache.get(name)
    const now = Date.now()
    if (cached && now - cached.time < this.checkFnTtlMs) return cached.verdict
    let verdict = true
    try {
      verdict = tool.checkFn()
    } catch {
      verdict = false
    }
    this.checkFnCache.set(name, { verdict, time: now })
    return verdict
  }

  /** Reset per-turn counters (called at the start of each agent-loop round). */
  resetTurnCounters(): void {
    this.turnCounters.clear()
    this.turnFailures.clear()
    this.turnCallHashes.clear()
  }

  /** Execute a batch of tool calls in parallel (serialOnly ones serialized), results returned in original call order. */
  async execute(calls: readonly ToolCall[], context: ToolExecutionContext = {}): Promise<ToolResult[]> {
    const results = new Array<ToolResult>(calls.length)
    const extraWarn = new Array<string | undefined>(calls.length)
    const semaphore = new Semaphore(this.maxParallel)
    let serialChain: Promise<void> = Promise.resolve()

    await Promise.all(
      calls.map((call, index) => {
        // loop_caps counting (per-turn caps for web_search/subagent)
        const capKey = call.name === 'web_search' ? 'web_search' : call.name === 'delegate_task' ? 'subagent' : null
        if (capKey) {
          const count = (this.turnCounters.get(capKey) ?? 0) + 1
          this.turnCounters.set(capKey, count)
          const cap = capKey === 'web_search' ? this.guardrails.loopCaps.maxWebSearches : this.guardrails.loopCaps.maxSubagents
          if (cap > 0 && count > cap) {
            results[index] = {
              id: call.id,
              content: `loop_cap exceeded: ${capKey} called ${count} times this turn (cap ${cap}). [guardrail] 超过每 turn ${capKey} 上限（${cap} 次），停止继续调用该工具。`,
              isError: true,
              guardrailWarning: `超过每 turn ${capKey} 上限（${cap} 次），停止继续调用该工具。`,
            }
            return Promise.resolve()
          }
        }
        // Loop guardrails (Hermes tool_loop_guardrails): per-call hash counting for exact-failure / idempotent-no-progress
        // warnings and hard stops, plus same-tool-failure hard stop.
        const hashKey = `${call.name}:${(() => { try { return JSON.stringify(call.args ?? {}) } catch { return '' } })()}`
        const callCount = (this.turnCallHashes.get(hashKey) ?? 0) + 1
        this.turnCallHashes.set(hashKey, callCount)
        const hardOn = this.guardrails.hardStopEnabled || (context.unattended !== undefined && this.guardrails.nonInteractiveHardStopEnabled)
        const sameToolFails = this.turnFailures.get(call.name) ?? 0
        const guardMsg: string[] = []
        if (this.guardrails.warningsEnabled) {
          if (callCount >= this.guardrails.warnAfter.idempotentNoProgress) guardMsg.push(`相同的 ${call.name} 调用已重复 ${callCount} 次（相同参数），结果可能不会改变，请更换参数或改用其他方式。`)
          if (sameToolFails >= this.guardrails.warnAfter.sameToolFailure) guardMsg.push(`工具 ${call.name} 本轮已失败 ${sameToolFails} 次，考虑改用其他工具。`)
        }
        if (hardOn && sameToolFails >= this.guardrails.hardStopAfter.sameToolFailure) {
          const w = `hard_stop: 工具 ${call.name} 本轮已失败 ${sameToolFails} 次，已停止继续调用。`
          results[index] = { id: call.id, content: w, isError: true, guardrailWarning: w }
          return Promise.resolve()
        }
        if (hardOn && (callCount >= this.guardrails.hardStopAfter.exactFailure || callCount >= this.guardrails.hardStopAfter.idempotentNoProgress)) {
          const w = `hard_stop: 相同的 ${call.name} 调用已重复 ${callCount} 次，已停止继续调用（不要重复同一调用）。`
          results[index] = { id: call.id, content: w, isError: true, guardrailWarning: w }
          return Promise.resolve()
        }
        if (guardMsg.length) extraWarn[index] = guardMsg.join(' ')
        // Allowlist is enforced at execution time too (fail closed): a model that emits an out-of-allowlist
        // tool name (hallucination, injected content, stale replay) must not execute it.
        if (Array.isArray(context.allowedTools) && context.allowedTools.length) {
          const exact = new Set(context.allowedTools.filter((t) => !t.endsWith('*')))
          const prefixes = context.allowedTools.filter((t) => t.endsWith('*')).map((t) => t.slice(0, -1))
          if (!exact.has(call.name) && !prefixes.some((p) => call.name.startsWith(p))) {
            results[index] = { id: call.id, content: `tool "${call.name}" is not allowed in this session`, isError: true }
            return Promise.resolve()
          }
        }
        const tool = this.tools.get(call.name)
        if (!tool) {
          results[index] = { id: call.id, content: `tool "${call.name}" not found`, isError: true }
          return Promise.resolve()
        }
        if (!this.isAvailable(call.name)) {
          results[index] = { id: call.id, content: `tool "${call.name}" is not available in this environment`, isError: true }
          return Promise.resolve()
        }
        if (tool.readiness && !tool.readiness({ ...(context.provider ? { provider: context.provider } : {}), ...(context.model ? { model: context.model } : {}), ...(context.sessionId ? { sessionId: context.sessionId } : {}) })) {
          results[index] = { id: call.id, content: `tool "${call.name}" is not ready for the current model route`, isError: true }
          return Promise.resolve()
        }
        if (tool.agentPreset && tool.agentPreset !== context.agentPreset) {
          results[index] = { id: call.id, content: `tool "${call.name}" is not available for agent preset '${String(context.agentPreset ?? 'default')}'`, isError: true }
          return Promise.resolve()
        }
        const run = async () => {
          results[index] = await this.runOne(call, tool, context)
        }
        if (tool.serialOnly) {
          serialChain = serialChain.then(run)
          return serialChain
        }
        return semaphore.acquire().then(run).finally(() => semaphore.release())
      }),
    )

    // Inject idempotent/same-tool warnings into the model-visible tool output.
    for (let i = 0; i < results.length; i++) {
      const w = extraWarn[i]
      const r = results[i]
      if (!w || !r || r.guardrailWarning) continue
      results[i] = { ...r, content: `${r.content}\n[guardrail] ${w}`, guardrailWarning: w }
    }
    return results
  }

  private async runOne(call: ToolCall, tool: ToolDefinition, context: ToolExecutionContext): Promise<ToolResult> {
    const startedAt = Date.now()
    try {
      const timeout = tool.executionTimeout ?? this.executionTimeoutSeconds
      const controller = new AbortController()
      let timedOut = false
      const timeoutTimer = setTimeout(() => {
        timedOut = true
        try { controller.abort() } catch { /* ignore */ }
      }, timeout * 1000)
      const onOuterAbort = () => { try { controller.abort() } catch { /* ignore */ } }
      if (context.signal?.aborted) onOuterAbort()
      else context.signal?.addEventListener('abort', onOuterAbort, { once: true })
      let raw: unknown
      try {
        const childContext: ToolExecutionContext = { ...context, signal: controller.signal, ...(context.onProgress ? { onProgress: (u: { tool_id?: string; tool_name?: string; text?: string; percent?: number }) => context.onProgress?.({ ...u, tool_id: call.id, tool_name: tool.name }) } : {}) }
        const runPromise = Promise.resolve().then(() => tool.execute(call.args, childContext))
        // after timeout/cancel the tool may reject late; attach a handler to prevent unhandledRejection (the race still takes the original result).
        void runPromise.catch(() => { /* handled by race */ })
        raw = await Promise.race([
          runPromise,
          new Promise<never>((_, reject) => {
            const onAbort = () => {
              const err = Object.assign(
                new Error(timedOut ? `tool "${tool.name}" timed out after ${timeout}s` : 'tool execution cancelled'),
                { __deapthToolError: { kind: timedOut ? 'timeout' : 'cancelled', timed_out: timedOut, cancelled: !timedOut } },
              )
              reject(err)
            }
            if (controller.signal.aborted) onAbort()
            else controller.signal.addEventListener('abort', onAbort, { once: true })
          }),
        ])
      } finally {
        clearTimeout(timeoutTimer)
        context.signal?.removeEventListener('abort', onOuterAbort)
      }
      const finishedAt = Date.now()
      // success: clear the failure counter
      this.turnFailures.delete(tool.name)
      const rawObj = raw && typeof raw === 'object' ? raw as { __skipRedaction?: boolean; content?: string; images?: unknown; value?: unknown } : undefined
      const images = Array.isArray(rawObj?.images) ? rawObj!.images.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 8) : undefined
      const skipRedaction = rawObj?.__skipRedaction === true && typeof rawObj.content === 'string'
      const text = typeof rawObj?.content === 'string' ? rawObj.content : (typeof raw === 'string' ? raw : JSON.stringify(raw ?? ''))
      // output redaction: credentials never enter context/logs/sessions (before spilling + entering context, adapted from Hermes redact semantics)
      // skipRedaction only lets a tool do its own Hermes-style redaction (e.g. CDP binary-field exemption); never off by default
      const redacted = skipRedaction ? text : this.ctx.redact.redact(text)
      const budgeted = applyToolOutputBudget(redacted, this.toolOutput)
      // Spill the full (budgeted) output to a file first and keep a head+tail preview in context;
      // hard truncation only when spilling fails (previously truncation ran first, so nothing ever spilled).
      const resultBudget = tool.maxResultSizeChars ?? this.maxResultChars
      let content = budgeted
      let spilledTo: string | undefined
      try {
        const outcome = await maybePersistToolResult(budgeted, this.spilloverDir, {
          resultSizeChars: resultBudget,
          previewChars: this.spilloverPreviewChars,
        })
        content = outcome.content
        spilledTo = outcome.spilledTo
      } catch {
        content = truncateResult(budgeted, resultBudget)
      }
      // structured return value: an explicit { content, value } wins; otherwise auto-derived from JSON strings / plain objects (only JSON-serializable, within-budget values kept).
      let structured: unknown
      try {
        const hasExplicitValue = Boolean(rawObj && Object.prototype.hasOwnProperty.call(rawObj, 'value') && rawObj.value !== undefined)
        if (hasExplicitValue) {
          structured = redactStructuredValue(rawObj!.value, (s) => this.ctx.redact.redact(s))
        } else if (rawObj && typeof rawObj.content !== 'string') {
          structured = redactStructuredValue(rawObj, (s) => this.ctx.redact.redact(s))
        } else if (typeof raw === 'string') {
          const trimmedText = text.trim()
          if ((trimmedText.startsWith('{') || trimmedText.startsWith('[')) && text.length <= 500_000) {
            try {
              const parsed = JSON.parse(redacted) as unknown
              structured = redactStructuredValue(parsed, (s) => this.ctx.redact.redact(s))
            } catch { /* not JSON: plain-text result remains string in PTC */ }
          }
        } else if (raw !== null && typeof raw !== 'object') {
          structured = raw
        }
        if (structured !== undefined) {
          let serialized = ''
          try { serialized = JSON.stringify(structured) ?? '' } catch { serialized = '' }
          const valueBudget = Math.max(1_000, tool.maxResultSizeChars ?? this.maxResultChars)
          if (!serialized || serialized.length > valueBudget) structured = undefined
        }
      } catch { structured = undefined }
      return { id: call.id, content, isError: false, spilledTo, startedAt, finishedAt, ...(images?.length ? { images } : {}), ...(structured !== undefined ? { value: structured } : {}) }
    } catch (error) {
      const finishedAt = Date.now()
      // failure counting (exact_failure guardrail)
      const failures = (this.turnFailures.get(tool.name) ?? 0) + 1
      this.turnFailures.set(tool.name, failures)
      let guardrailWarning: string | undefined
      if (this.guardrails.warningsEnabled && failures >= this.guardrails.warnAfter.exactFailure) {
        guardrailWarning = `工具 ${tool.name} 已连续失败 ${failures} 次，检查参数或改用其他方式，不要重复同样调用。`
      } else if (this.guardrails.warningsEnabled && failures >= this.guardrails.warnAfter.sameToolFailure) {
        guardrailWarning = `工具 ${tool.name} 本轮已失败 ${failures} 次，考虑改用其他工具。`
      }
      // failure output must go through the exact same redact/budget/truncate/spill pipeline as success (prevents exception text leaking credentials or bloating the session).
      const rawError = `error: ${String(error)}`
      const redactedError = this.ctx.redact.redact(rawError)
      const budgetedError = applyToolOutputBudget(redactedError, this.toolOutput)
      const errBudget = tool.maxResultSizeChars ?? this.maxResultChars
      let errContent = budgetedError
      let errSpilledTo: string | undefined
      try {
        const outcome = await maybePersistToolResult(budgetedError, this.spilloverDir, {
          resultSizeChars: errBudget,
          previewChars: this.spilloverPreviewChars,
        })
        errContent = outcome.content
        errSpilledTo = outcome.spilledTo
      } catch {
        errContent = truncateResult(budgetedError, errBudget)
      }
      const toolErrorMeta = (error as { __deapthToolError?: unknown } | null)?.__deapthToolError
      let metaValue: unknown
      if (toolErrorMeta !== undefined) {
        try { metaValue = redactStructuredValue(toolErrorMeta, (s) => this.ctx.redact.redact(s)) } catch { metaValue = undefined }
      }
      return { id: call.id, content: guardrailWarning ? `${errContent}\n[guardrail] ${guardrailWarning}` : errContent, isError: true, ...(metaValue !== undefined ? { value: metaValue } : {}), ...(errSpilledTo ? { spilledTo: errSpilledTo } : {}), guardrailWarning, startedAt, finishedAt }
    }
  }
  /** Plugins register a Web search backend (selectable by the builtin web_search). */
  registerWebSearchProvider(provider: WebSearchProviderDef): () => void { return registerWebSearchProvider(provider) }
  /** Plugins register a cloud browser backend (selectable by browser auto-launch). */
  registerBrowserProvider(provider: BrowserProviderDef): () => void { return registerBrowserProvider(provider) }
  registerImageGenProvider(provider: ImageGenProviderDef): () => void { return registerImageGenProvider(provider) }
  registerVideoGenProvider(provider: VideoGenProviderDef): () => void { return registerVideoGenProvider(provider) }
}

export interface ImageGenProviderDef {
  name: string
  displayName?: string
  keyEnv?: string
  available: () => boolean
  generate: (args: Record<string, unknown>, opts: { artifactDir?: string }) => Promise<Record<string, unknown>>
}
export interface VideoGenProviderDef {
  name: string
  displayName?: string
  keyEnv?: string
  available: () => boolean
  generate: (args: Record<string, unknown>, opts: { artifactDir?: string }) => Promise<Record<string, unknown>>
}
const imageGenProviders = new Map<string, ImageGenProviderDef>()
const videoGenProviders = new Map<string, VideoGenProviderDef>()
export function registerImageGenProvider(p: ImageGenProviderDef): () => void { imageGenProviders.set(p.name, p); return () => { if (imageGenProviders.get(p.name) === p) imageGenProviders.delete(p.name) } }
export function registerVideoGenProvider(p: VideoGenProviderDef): () => void { videoGenProviders.set(p.name, p); return () => { if (videoGenProviders.get(p.name) === p) videoGenProviders.delete(p.name) } }
export function listImageGenProviders(): ImageGenProviderDef[] { return [...imageGenProviders.values()] }
export function listVideoGenProviders(): VideoGenProviderDef[] { return [...videoGenProviders.values()] }
export function selectImageGenProvider(preferred?: string): ImageGenProviderDef | undefined {
  const list = [...imageGenProviders.values()]
  if (preferred) { const n = preferred.trim().toLowerCase(); const p = list.find((x) => x.name === n); if (p) return p; }
  return list.find((p) => { try { return p.available() } catch { return false } }) ?? list[0]
}
export function selectVideoGenProvider(preferred?: string): VideoGenProviderDef | undefined {
  const list = [...videoGenProviders.values()]
  if (preferred) { const n = preferred.trim().toLowerCase(); const p = list.find((x) => x.name === n); if (p) return p; }
  return list.find((p) => { try { return p.available() } catch { return false } }) ?? list[0]
}

// ── plugin provider registry (adapted from Hermes register_web_search_provider / register_browser_provider) ──
export interface WebSearchProviderDef {
  name: string
  displayName?: string
  keyEnv?: string
  available: () => boolean
  /** Public keyless free tier (last-resort fallback only; must not make available() true). */
  isKeylessAvailable?: () => boolean
  supportsSearch?: () => boolean
  supportsExtract?: () => boolean
  search?: (query: string, limit: number, timeoutMs: number) => Promise<Array<{ title: string; url: string; description: string; position?: number }>>
  extract?: (urls: string[], timeoutMs: number) => Promise<Array<{ url: string; title?: string; content?: string; raw_content?: string; metadata?: Record<string, unknown>; error?: string }>>
  getSetupSchema?: () => Record<string, unknown>
}
export interface BrowserProviderDef {
  name: string
  displayName?: string
  available: () => boolean
  createSession: (taskId: string) => Promise<{ sessionId: string; cdpUrl: string; expiresAt?: string; features?: Record<string, unknown>; sessionName?: string }>
  closeSession: (sessionId: string) => Promise<boolean | void> | boolean | void
  emergencyCleanup?: (sessionId: string) => void
  getSetupSchema?: () => Record<string, unknown>
}
const webSearchProviders = new Map<string, WebSearchProviderDef>()
const browserProviders = new Map<string, BrowserProviderDef>()
export function registerWebSearchProvider(p: WebSearchProviderDef): () => void {
  webSearchProviders.set(p.name, p)
  return () => { if (webSearchProviders.get(p.name) === p) webSearchProviders.delete(p.name) }
}
export function listWebSearchProviders(): WebSearchProviderDef[] { return [...webSearchProviders.values()] }
export function getWebSearchProvider(name: string): WebSearchProviderDef | undefined { return webSearchProviders.get(name) }
export function registerBrowserProvider(p: BrowserProviderDef): () => void {
  browserProviders.set(p.name, p)
  return () => { if (browserProviders.get(p.name) === p) browserProviders.delete(p.name) }
}
export function listBrowserProviders(): BrowserProviderDef[] { return [...browserProviders.values()] }
export function getBrowserProvider(name: string): BrowserProviderDef | undefined { return browserProviders.get(name) }

// ── provider resolution (adapted from Hermes web_search_registry semantics) ──
export interface WebProviderConfig {
  backend?: string
  search_backend?: string
  extract_backend?: string
  keyless_fallback?: boolean
}
const LEGACY_PREFERENCE = ['firecrawl', 'parallel', 'tavily', 'perplexity', 'exa', 'searxng', 'brave-free', 'ddgs'] as const
const KEYLESS_PREFERENCE = ['exa', 'parallel', 'firecrawl', 'keenable'] as const
const WEB_ALIASES: Record<string, string> = { 'brave': 'brave-free', 'brave_free': 'brave-free', 'bravefree': 'brave-free', 'duckduckgo': 'ddgs', 'openainative': 'openai-native', 'openai_native': 'openai-native', 'searx': 'searxng' }
export function normalizeWebProviderName(name: string): string { const n = name.trim().toLowerCase(); return WEB_ALIASES[n] ?? n }
let keylessCursor = 0
export function resolveWebProvider(capability: 'search' | 'extract', cfg: WebProviderConfig = {}): { provider?: WebSearchProviderDef; error?: string; keyless?: boolean; reason?: string } {
  const snapshot = listWebSearchProviders()
  const capable = (p: WebSearchProviderDef) => capability === 'search' ? (p.supportsSearch ? p.supportsSearch() : Boolean(p.search)) : (p.supportsExtract ? p.supportsExtract() : Boolean(p.extract))
  const available = (p: WebSearchProviderDef) => { try { return Boolean(p.available()) } catch { return false } }
  const configuredRaw = ((capability === 'search' ? (cfg.search_backend || cfg.backend) : (cfg.extract_backend || cfg.backend)) || '').trim().toLowerCase()
  if (configuredRaw && configuredRaw !== 'auto') {
    const configured = configuredRaw === 'nous' ? (capability === 'search' ? 'perplexity' : 'firecrawl') : normalizeWebProviderName(configuredRaw)
    const p = snapshot.find((x) => x.name === configured || normalizeWebProviderName(x.name) === configured)
    if (!p) return { error: `web ${capability} backend '${configuredRaw}' is not registered (install/enable the plugin or choose another provider)` }
    if (!capable(p)) return { error: `web provider '${p.name}' is registered but does not support ${capability}` }
    if (!available(p)) {
      let keyless = false
      try { keyless = Boolean(p.isKeylessAvailable?.()) } catch { keyless = false }
      if (!keyless) return { error: `web provider '${p.name}' is unavailable${p.keyEnv ? ` (missing/invalid ${p.keyEnv})` : ''}` }
      return { provider: p, keyless: true, reason: 'configured-keyless' }
    }
    return { provider: p, reason: 'configured' }
  }
  const eligible = snapshot.filter((p) => capable(p) && available(p))
  if (eligible.length === 1) return { provider: eligible[0], reason: 'only-eligible' }
  for (const name of LEGACY_PREFERENCE) {
    const p = eligible.find((x) => normalizeWebProviderName(x.name) === name)
    if (p) return { provider: p, reason: 'legacy-preference' }
  }
  if (cfg.keyless_fallback !== false) {
    for (let i = 0; i < KEYLESS_PREFERENCE.length; i++) {
      const name = KEYLESS_PREFERENCE[(keylessCursor + i) % KEYLESS_PREFERENCE.length]!
      const p = snapshot.find((x) => normalizeWebProviderName(x.name) === name && capable(x))
      if (!p) continue
      try { if (p.isKeylessAvailable?.()) { keylessCursor = (keylessCursor + i + 1) % KEYLESS_PREFERENCE.length; return { provider: p, keyless: true, reason: 'keyless-ring' } } } catch { /* ignore */ }
    }
  }
  return { error: `no available web ${capability} provider. Install/enable a provider plugin (plugins/web/*), set ${capability === 'search' ? 'web.search_backend' : 'web.extract_backend'} / API keys in ~/.deapth/.env, or configure web.backend.` }
}
/** Candidate chain in auto mode (legacy preference + keyless ring, deduped); an explicit config returns a single provider. */
export function resolveWebProviderChain(capability: 'search' | 'extract', cfg: WebProviderConfig = {}): { providers: WebSearchProviderDef[]; explicit: boolean; errors: string[] } {
  const configuredRaw = ((capability === 'search' ? (cfg.search_backend || cfg.backend) : (cfg.extract_backend || cfg.backend)) || '').trim().toLowerCase()
  if (configuredRaw && configuredRaw !== 'auto') {
    const r = resolveWebProvider(capability, cfg)
    return { providers: r.provider ? [r.provider] : [], explicit: true, errors: r.error ? [r.error] : [] }
  }
  const snapshot = listWebSearchProviders()
  const capable = (p: WebSearchProviderDef) => capability === 'search' ? (p.supportsSearch ? p.supportsSearch() : Boolean(p.search)) : (p.supportsExtract ? p.supportsExtract() : Boolean(p.extract))
  const available = (p: WebSearchProviderDef) => { try { return Boolean(p.available()) } catch { return false } }
  const ordered: WebSearchProviderDef[] = []
  const add = (p?: WebSearchProviderDef) => { if (p && capable(p) && available(p) && !ordered.includes(p)) ordered.push(p) }
  for (const name of LEGACY_PREFERENCE) add(snapshot.find((x) => normalizeWebProviderName(x.name) === name))
  for (const p of snapshot) add(p)
  // the auto chain only includes "configured-available (keyed / explicitly available)" plugin providers; keyless-only plugins don't join the automatic fallback,
  // the core built-in search fallback (bing/baidu/ddg) handles no-config fallback (adapted from browser local-launch fallback semantics).
  return { providers: ordered, explicit: false, errors: [] }
}

export function autoBrowserProviderName(): string | null {
  for (const p of listBrowserProviders()) { try { if (p.available()) return p.name } catch { /* ignore */ } }
  return null
}

export default ToolsService

declare module '@deapth/cordis' {
  interface Context {
    tools: ToolsService
  }
}
