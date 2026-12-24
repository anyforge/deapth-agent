/**
 * Subagents (`ctx.delegate`): isolated child sessions + independent agent loops, returning results.
 *
 * Phase B1 (full Hermes semantics + reference-implementation seam):
 *   - routed through the `ctx.subagents` provider registry (built-in `spawn-in-process`; capabilities declared and validated fail-loud before start);
 *   - toolset = the parent session's actual enabled set ∩ the requested set − the full blocked list (adapted from Hermes `toolsets.py`);
 *   - `paused` truly blocks (spawn/continue); steer is delivered at the agentLoop tool-call safety boundary + late-merged;
 *   - stop interrupts + cleans up background processes owned by that subagent; continue keeps the session id / route validation;
 *   - output_schema validation + exactly-once correction retry (`output-schema.ts`);
 *   - `subagent.*` events truly emitted (spawn_requested/start/thinking/tool/progress/complete) + live log + real list fields;
 *   - child sessions fully inherit profile/workspace/projectDir/artifactDir/agentPreset/parentSession/delegationDepth.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { Context, Service } from '@deapth/cordis'
import { SESSION_FORMAT_VERSION, SessionId } from '@deapth/session'
import type { SessionEvent, SessionHeader } from '@deapth/session'
import { Session } from '@deapth/session-store'
import { resolveToolset } from '@deapth/toolsets'
// import agent-loop to load the `ctx.agentLoop` module augmentation
import '@deapth/agent-loop'
// import tools to load the `ctx.tools` module augmentation
import '@deapth/tools'
// import the subagents seam to load the `ctx.subagents` module augmentation
import '@deapth/subagents'
import type { SubagentContinueRequest, SubagentProvider, SubagentStartRequest, SubagentStartResult } from '@deapth/subagents'
// import completions to load the `ctx.completions` module augmentation
import '@deapth/completions'
// import sessionPersistence to load the `ctx.sessionPersistence` module augmentation
import '@deapth/session-persistence'
import { appendOutputContract, buildRetryMessage, coerceOutputSchema, validateOutput } from './output-schema'

/** delegation.* config (adapted from the knobs in Hermes `agent/subagents/config.py` + the summary budget in `results.py`). */
export interface DelegationConfig {
  /** delegation.max_iterations: per-turn iteration cap for subagents (unlimited by default). */
  maxIterations?: number
  /** delegation.max_spawn_depth: max delegation depth (default 1: parent depth0 → child depth1, children cannot re-delegate). */
  maxSpawnDepth?: number
  /** delegation.max_concurrent_children: concurrent subagent semaphore cap (default 10, floor 1). */
  maxConcurrentChildren?: number
  /** delegation.child_timeout_seconds: subagent inactivity timeout in seconds (<=0 disables, off by default; floor 30s when enabled). */
  childTimeoutSeconds?: number
  /** delegation.inherit_mcp_toolsets: keep the parent's MCP toolsets when narrowing the toolset (default true). */
  inheritMcpToolsets?: boolean
  /** delegation.max_summary_chars: character cap per subagent summary (default 24000; 0 disables). */
  maxSummaryChars?: number
  /** delegation.oneshot_max_children: cap on total subagents dispatchable per session (default 2; 0 unlimited). */
  oneshotMaxChildren?: number
  /** Summary spillover directory (`cache/delegation`, injected by boot). */
  cacheDir?: string
  /** durable subagent ledger path (`states/delegations.jsonl`, injected by boot; persistence off by default). */
  ledgerPath?: string
  /** delegation.auto_resume: auto-resume interrupted subagents (opt-in, default false). */
  autoResume?: boolean
  /** delegation.auto_resume_deadline_minutes: minutes after the first interruption within which auto-resume is allowed (default 360). */
  autoResumeDeadlineMinutes?: number
  /** delegation.resumable_ttl_hours: hours resumable records are kept (default 48). */
  resumableTtlHours?: number
  /** delegation.max_resumable: max resumable records to keep (default 32; oldest loses its pin past that). */
  maxResumable?: number
  /** delegation.worktree_isolation: give each subagent an isolated git worktree (default false). */
  worktreeIsolation?: boolean
}

/** Optional parameters for a single dispatch. */
export interface DelegateRunOptions {
  /** Narrow the subagent's toolset (toolset names, intersected with parent tools after resolution). Default = inherit the parent's enabled tools. */
  toolsets?: readonly string[]
  /** Parent session id (for oneshot quota accounting / depth / events / inheritance). */
  parentSessionId?: string
  /** Tool names actually enabled in the parent session (the tools allowlist of agentLoop's current run; default = all available tools). */
  allowedTools?: readonly string[]
  /** Parent cancellation signal (optional). */
  signal?: AbortSignal
  /** (internal) already accounted for by spawnBackground. */
  __skipBudget?: boolean
  /** (internal) background delegation group id. */
  __backgroundGroupId?: string
  /** Default subagent provider route (default spawn-in-process; task-level subagent_provider wins). */
  subagentProvider?: string
}

/** A single subagent task (adapted from a tasks[] item of Hermes delegate_task). */
export interface DelegateTask {
  goal: string
  context?: string
  output_schema?: unknown
  images?: string[]
  /** 'leaf' (default, cannot re-delegate) | 'orchestrator' (may re-delegate when max_spawn_depth>1). */
  role?: 'leaf' | 'orchestrator'
  /** Subagent provider route (a ctx.subagents registered name, e.g. 'acp' / 'spawn-in-process' / 'fork-in-process'). */
  subagent_provider?: string
}

/** Online control actions for a running subagent (adapted from the action of Hermes delegate_task). */
export type DelegateAction = 'spawn' | 'list' | 'steer' | 'stop' | 'continue'

// defaults (adapted from Hermes config.py / results.py)
const DEFAULT_MAX_CONCURRENT_CHILDREN = 10
const DEFAULT_CHILD_TIMEOUT_SECONDS = 0 // None → disabled
const DEFAULT_MAX_SUMMARY_CHARS = 24000
const DEFAULT_ONESHOT_MAX_CHILDREN = 2
const DEFAULT_MAX_SPAWN_DEPTH = 1
const CHILD_TIMEOUT_FLOOR_SECONDS = 30
const MAX_AUTO_ATTEMPTS = 2
const DEFAULT_AUTO_RESUME_DEADLINE_MINUTES = 360
const DEFAULT_RESUMABLE_TTL_HOURS = 48
const DEFAULT_MAX_RESUMABLE = 32
const AUTO_RESUME_RETRY_DELAY_MS = 5000
const LEDGER_VERSION = 1

/** Tools blocked for subagents (adapted from Hermes `DELEGATE_BLOCKED_TOOLS`). */
const DELEGATE_BLOCKED_TOOLS: ReadonlySet<string> = new Set([
  'delegate_task',
  'clarify',
  'memory',
  'send_message',
  'cronjob_manage',
  'desktop_project',
])

type ChildStatus = 'queued' | 'running' | 'completed' | 'interrupted' | 'timeout' | 'failed' | 'error' | 'superseded'

/** In-process record of one dispatched subagent (for list/steer/stop/continue addressing + events/roster). */
interface ChildRecord {
  id: string
  goal: string
  status: ChildStatus
  startedAt: number
  finishedAt?: number
  result?: string
  session: Session
  controller: AbortController
  steerQueue: string[]
  parentId?: string
  depth: number
  delegationId: string
  taskIndex: number
  taskCount: number
  model?: string
  toolsets?: string[]
  role: 'leaf' | 'orchestrator'
  toolCount: number
  lastTool?: string
  thinking: string
  thinkingEmittedAt: number
  outputTail: Array<{ tool: string; preview: string; is_error: boolean }>
  liveLogPath?: string
  stopRequested: boolean
  timedOut: boolean
  outputSchema?: Record<string, unknown>
  schemaValid?: boolean
  schemaErrors?: string[]
  /** Offline (rebuilt from the ledger after a restart): the session hasn't loaded events from disk yet. */
  offline?: boolean
  background?: boolean
  backgroundGroupId?: string
  fork?: boolean
  worktreePath?: string
  worktreeRoot?: string
  stopCause?: string
  autoResume?: 'AUTO_AT' | 'AUTO_ON_BOOT'
  nextAttemptAt?: number
  autoAttempts?: number
  autoFirstStoppedAt?: number
  autoDeadlineAt?: number
  gaveUpReason?: string
  resumeSpec: {
    subagentProvider?: string
    provider?: string
    model?: string
    reasoningEffort?: string | null
    toolsets?: readonly string[]
    role: 'leaf' | 'orchestrator'
    instructions?: string
    allowedTools?: readonly string[]
  }
}

/** Simple semaphore (mirrors the in-package `@deapth/tools` implementation). */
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

/** Delegation policy provider (plugin API registerDelegationProvider; defaults to the core built-in inheritance behavior). */
export interface DelegationChildConfig {
  model?: string
  provider?: string
  reasoningEffort?: string | null
  toolsets?: readonly string[]
  maxIterations?: number
  timeoutSeconds?: number
  instructions?: string
  /** Choose the subagent provider (a ctx.subagents registered name; default spawn-in-process). */
  subagentProvider?: string
}

export interface DelegationProvider {
  id: string
  name?: string
  /** Adjust each task's policy before dispatch (e.g. inject default context/constraints); throwing aborts the batch dispatch. */
  prepareTask?: (task: DelegateTask, options: DelegateRunOptions, index: number) => DelegateTask | void | Promise<DelegateTask | void>
  /** Decide each subagent's run config (model/provider/toolset/iteration cap/timeout/extra instructions). */
  resolveChildConfig?: (req: { task: DelegateTask; options: DelegateRunOptions; index: number }) => DelegationChildConfig | void | Promise<DelegationChildConfig | void>
  /** Can take over a single subagent's execution (next() runs the core); returning undefined/throwing falls back to the core. */
  runChild?: (req: { task: DelegateTask; options: DelegateRunOptions; index: number; config: DelegationChildConfig }, next: () => Promise<string>) => Promise<string | undefined> | string | undefined
  /** Observe after a subagent completes (doesn't change the returned result). */
  onChildComplete?: (info: { goal: string; result: string; index: number }, options: DelegateRunOptions) => void | Promise<void>
}

interface ExecuteOverride {
  prompt?: string
  callbacks?: SubagentStartRequest['callbacks']
}

interface ExecuteOutcome {
  text: string
  status: ChildStatus
  sessionId: string
  schemaValid?: boolean
  schemaErrors?: string[]
}

export class DelegateService extends Service {
  /** `/agents pause`: pause new subagent dispatch (already-running ones continue). */
  private paused = false
  private provider: DelegationProvider | null = null

  setPaused(paused: boolean): void {
    this.paused = paused
  }

  get isPaused(): boolean {
    return this.paused
  }

  /** Hot-apply delegation.* config (called by gateway applyRuntimeConfig). */
  updateConfig(config: DelegationConfig): void {
    if (config.maxIterations !== undefined) this.maxIterations = config.maxIterations && config.maxIterations > 0 ? config.maxIterations : Infinity
    if (config.maxSpawnDepth !== undefined) this.maxDepth = Math.max(1, Math.trunc(config.maxSpawnDepth))
    if (config.maxConcurrentChildren !== undefined) {
      const next = Math.max(1, Math.trunc(config.maxConcurrentChildren))
      if (next !== this.maxConcurrentChildren) { this.maxConcurrentChildren = next; this.semaphore = new Semaphore(next) }
    }
    if (config.childTimeoutSeconds !== undefined) { const t = config.childTimeoutSeconds; this.childTimeoutSeconds = t > 0 ? Math.max(CHILD_TIMEOUT_FLOOR_SECONDS, t) : 0 }
    if (config.inheritMcpToolsets !== undefined) this.inheritMcpToolsets = config.inheritMcpToolsets
    if (config.maxSummaryChars !== undefined) this.maxSummaryChars = config.maxSummaryChars
    if (config.oneshotMaxChildren !== undefined) this.oneshotMaxChildren = Math.max(0, Math.trunc(config.oneshotMaxChildren))
    if (config.autoResume !== undefined) this.autoResume = config.autoResume === true
    if (config.autoResumeDeadlineMinutes !== undefined) this.autoResumeDeadlineMs = Math.max(0, config.autoResumeDeadlineMinutes) * 60_000
    if (config.resumableTtlHours !== undefined) this.resumableTtlMs = Math.max(0, config.resumableTtlHours) * 3_600_000
    if (config.maxResumable !== undefined) this.maxResumable = Math.max(0, Math.trunc(config.maxResumable))
    if (config.worktreeIsolation !== undefined) this.worktreeIsolation = config.worktreeIsolation === true
  }

  get maxConcurrent(): number { return this.maxConcurrentChildren }
  get maxSpawnDepth(): number { return this.maxDepth }
  get activeCount(): number { return [...this.children.values()].filter((c) => c.status === 'running' || c.status === 'queued').length }
  get runningCount(): number { return [...this.children.values()].filter((c) => c.status === 'running').length }

  providerId(): string { return this.provider?.id ?? 'builtin' }

  /** Register a delegation policy provider (later registration overrides; disposer restores the previous/builtin one). */
  registerProvider(provider: DelegationProvider): () => void {
    const id = String(provider?.id ?? '').trim()
    if (!id) throw new Error('delegation provider requires an id')
    const prev = this.provider
    this.provider = provider
    return () => { if (this.provider === provider) this.provider = prev }
  }

  static inject = ['agentLoop', 'sessions', 'tools', 'subagents', 'processes', 'sessionPersistence', 'completions'] as const

  private maxIterations: number
  private maxDepth: number
  private maxConcurrentChildren: number
  private childTimeoutSeconds: number
  private inheritMcpToolsets: boolean
  private maxSummaryChars: number
  private oneshotMaxChildren: number
  private readonly cacheDir: string
  private readonly ledgerPath: string
  private autoResume: boolean
  private autoResumeDeadlineMs: number
  private resumableTtlMs: number
  private maxResumable: number
  private worktreeIsolation: boolean
  private semaphore: Semaphore
  /** Background delegation groups (for handles). */
  private readonly backgroundGroups = new Map<string, { id: string; delegationId: string; status: string; startedAt: number; finishedAt?: number; taskCount: number }>()
  private ledgerLines = 0
  /** oneshot quota accounting: parent session id → subagents already dispatched. */
  private readonly oneshotSpent = new Map<string, number>()
  /** In-process registry of dispatched subagents (for list/steer/stop/continue addressing). */
  private readonly children = new Map<string, ChildRecord>()

  constructor(ctx: Context, config: DelegationConfig = {}) {
    super(ctx, 'delegate')
    this.maxIterations = config.maxIterations ?? Infinity
    this.maxDepth = Math.max(1, Math.trunc(config.maxSpawnDepth ?? DEFAULT_MAX_SPAWN_DEPTH))
    this.maxConcurrentChildren = Math.max(1, Math.trunc(config.maxConcurrentChildren ?? DEFAULT_MAX_CONCURRENT_CHILDREN))
    const timeout = config.childTimeoutSeconds ?? DEFAULT_CHILD_TIMEOUT_SECONDS
    this.childTimeoutSeconds = timeout > 0 ? Math.max(CHILD_TIMEOUT_FLOOR_SECONDS, timeout) : 0
    this.inheritMcpToolsets = config.inheritMcpToolsets ?? true
    this.maxSummaryChars = config.maxSummaryChars ?? DEFAULT_MAX_SUMMARY_CHARS
    this.oneshotMaxChildren = config.oneshotMaxChildren ?? DEFAULT_ONESHOT_MAX_CHILDREN
    this.cacheDir = config.cacheDir ?? ''
    this.ledgerPath = config.ledgerPath ?? ''
    this.autoResume = config.autoResume === true
    this.autoResumeDeadlineMs = Math.max(0, (config.autoResumeDeadlineMinutes ?? DEFAULT_AUTO_RESUME_DEADLINE_MINUTES)) * 60_000
    this.resumableTtlMs = Math.max(0, (config.resumableTtlHours ?? DEFAULT_RESUMABLE_TTL_HOURS)) * 3_600_000
    this.maxResumable = Math.max(0, Math.trunc(config.maxResumable ?? DEFAULT_MAX_RESUMABLE))
    this.worktreeIsolation = config.worktreeIsolation === true
    this.semaphore = new Semaphore(this.maxConcurrentChildren)

    // register the built-in providers into the ctx.subagents seam (capabilities validated before start).
    const caps = { outputSchema: true, toolFilter: true, depthLimit: true, persona: false, background: true, continue: true, steer: true }
    const builtin: SubagentProvider = {
      id: 'spawn-in-process',
      name: 'In-process spawn subagent',
      capabilities: caps,
      start: (req) => this.providerStart(req, false),
      continue: (req) => this.providerContinue(req),
    }
    const forkProvider: SubagentProvider = {
      id: 'fork-in-process',
      name: 'In-process fork subagent (parent transcript snapshot)',
      capabilities: { ...caps, inheritsParentContext: true },
      start: (req) => this.providerStart(req, true),
      continue: (req) => this.providerContinue(req),
    }
    try {
      const unreg = this.ctx.subagents.registerProvider(builtin)
      const unregFork = this.ctx.subagents.registerProvider(forkProvider)
      this.ctx.effect(() => () => { try { unreg() } catch { /* ignore */ } ; try { unregFork() } catch { /* ignore */ } })
    } catch { /* core calls still allowed when the seam is unavailable (backward compat) */ }

    // durable ledger load + orphan recovery + auto_resume scheduling (opt-in)
    this.loadLedger()
    this.ctx.effect(() => {
      const tick = () => { if (this.autoResume) void this.autoResumeTick() }
      const init = setTimeout(tick, 120)
      const timer = setInterval(tick, 2000)
      init.unref?.()
      timer.unref?.()
      return () => { clearTimeout(init); clearInterval(timer) }
    })
  }

  // ── durable ledger (states/delegations.jsonl, snapshot append + atomic compact) ────────
  private snapshot(record: ChildRecord): Record<string, any> {
    return {
      v: LEDGER_VERSION,
      id: record.id,
      goal: record.goal,
      status: record.status,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
      result: record.result ? record.result.slice(0, 20000) : undefined,
      parentId: record.parentId,
      depth: record.depth,
      delegationId: record.delegationId,
      taskIndex: record.taskIndex,
      taskCount: record.taskCount,
      model: record.model,
      toolsets: record.toolsets,
      role: record.role,
      toolCount: record.toolCount,
      lastTool: record.lastTool,
      liveLogPath: record.liveLogPath,
      outputSchema: record.outputSchema,
      schemaValid: record.schemaValid,
      schemaErrors: record.schemaErrors,
      background: record.background,
      backgroundGroupId: record.backgroundGroupId,
      fork: record.fork,
      worktreePath: record.worktreePath,
      worktreeRoot: record.worktreeRoot,
      stopCause: record.stopCause,
      autoResume: record.autoResume ?? null,
      nextAttemptAt: record.nextAttemptAt,
      autoAttempts: record.autoAttempts ?? 0,
      autoFirstStoppedAt: record.autoFirstStoppedAt,
      autoDeadlineAt: record.autoDeadlineAt,
      gaveUpReason: record.gaveUpReason,
      resumeSpec: record.resumeSpec,
    }
  }

  private persist(record: ChildRecord): void {
    if (!this.ledgerPath) return
    try {
      mkdirSync(dirname(this.ledgerPath), { recursive: true, mode: 0o700 })
      appendFileSync(this.ledgerPath, JSON.stringify(this.snapshot(record)) + '\n', { encoding: 'utf8', mode: 0o600 })
      this.ledgerLines += 1
      if (this.ledgerLines > 1000) this.compactLedger()
    } catch { /* persistence is best-effort, never breaks execution */ }
  }

  private compactLedger(): void {
    if (!this.ledgerPath) return
    try {
      mkdirSync(dirname(this.ledgerPath), { recursive: true, mode: 0o700 })
      const lines = [...this.children.values()].map((r) => JSON.stringify(this.snapshot(r))).join('\n')
      const tmp = join(dirname(this.ledgerPath), '.delegations.jsonl.tmp')
      writeFileSync(tmp, lines ? `${lines}\n` : '', { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, this.ledgerPath)
      this.ledgerLines = this.children.size
    } catch { /* ignore */ }
  }

  private loadLedger(): void {
    if (!this.ledgerPath || !existsSync(this.ledgerPath)) return
    let lines = 0
    try {
      const raw = readFileSync(this.ledgerPath, 'utf8')
      const folded = new Map<string, Record<string, any>>()
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue
        lines += 1
        try {
          const obj = JSON.parse(line) as Record<string, any>
          if (obj && typeof obj.id === 'string') folded.set(obj.id, obj)
        } catch { /* skip corrupt line */ }
      }
      const now = Date.now()
      const resumable: ChildRecord[] = []
      for (const obj of folded.values()) {
        const record = this.rehydrate(obj)
        if (!record) continue
        // orphan recovery: running/queued at last process exit → interrupted + AUTO_ON_BOOT
        if (record.status === 'running' || record.status === 'queued') {
          record.status = 'interrupted'
          record.finishedAt = now
          record.stopCause = 'gateway_shutdown'
          record.autoResume = 'AUTO_ON_BOOT'
          if (!record.autoFirstStoppedAt) record.autoFirstStoppedAt = now
          record.autoDeadlineAt = record.autoFirstStoppedAt + this.autoResumeDeadlineMs
          this.persist(record)
        }
        this.children.set(record.id, record)
        const stoppedAt = record.autoFirstStoppedAt ?? record.finishedAt ?? record.startedAt
        const keep = record.status === 'interrupted' || record.status === 'timeout' || record.status === 'failed' || Boolean(record.autoResume)
        if (keep && this.resumableTtlMs > 0 && now - stoppedAt > this.resumableTtlMs) {
          // TTL expiry: drop the pin (record kept but not auto-resumable)
          if (record.autoResume) {
            record.autoResume = undefined
            record.nextAttemptAt = undefined
            record.gaveUpReason = 'gave up: resumable record expired (delegation.resumable_ttl_hours)'
            this.persist(record)
          }
        } else if (keep && (record.autoResume || record.status === 'interrupted' || record.status === 'failed' || record.status === 'timeout')) {
          resumable.push(record)
        }
      }
      // max_resumable: oldest loses its pin
      resumable.sort((a, b) => (b.autoFirstStoppedAt ?? b.finishedAt ?? b.startedAt) - (a.autoFirstStoppedAt ?? a.finishedAt ?? a.startedAt))
      for (const r of resumable.slice(this.maxResumable)) {
        if (r.autoResume) {
          r.autoResume = undefined
          r.nextAttemptAt = undefined
          r.gaveUpReason = 'its worktree pin was dropped (delegation.max_resumable)'
          this.persist(r)
        }
      }
      this.ledgerLines = lines
      if (lines > Math.max(500, this.children.size * 4)) this.compactLedger()
    } catch { /* corrupt ledger best-effort: start empty */ }
  }

  private rehydrate(obj: Record<string, any>): ChildRecord | undefined {
    try {
      const id = String(obj.id)
      const header: SessionHeader = {
        version: SESSION_FORMAT_VERSION,
        id: SessionId(id),
        createdAt: Number(obj.startedAt ?? Date.now()),
        isSeeded: false,
        origin: 'subagent',
        ...(obj.parentId ? { parentSession: SessionId(String(obj.parentId)) } : {}),
        delegationDepth: Number(obj.depth ?? 1),
        ...(obj.model ? {} : {}),
      }
      const session = new Session(SessionId(id), header)
      const record: ChildRecord = {
        id,
        goal: String(obj.goal ?? ''),
        status: (obj.status ?? 'interrupted') as ChildStatus,
        startedAt: Number(obj.startedAt ?? Date.now()),
        ...(obj.finishedAt ? { finishedAt: Number(obj.finishedAt) } : {}),
        ...(obj.result ? { result: String(obj.result) } : {}),
        session,
        offline: true,
        controller: new AbortController(),
        steerQueue: [],
        ...(obj.parentId ? { parentId: String(obj.parentId) } : {}),
        depth: Number(obj.depth ?? 1),
        delegationId: String(obj.delegationId ?? `deleg-legacy-${id}`),
        taskIndex: Number(obj.taskIndex ?? 0),
        taskCount: Number(obj.taskCount ?? 1),
        ...(obj.model ? { model: String(obj.model) } : {}),
        ...(Array.isArray(obj.toolsets) ? { toolsets: obj.toolsets.map(String) } : {}),
        role: obj.role === 'orchestrator' ? 'orchestrator' : 'leaf',
        toolCount: Number(obj.toolCount ?? 0),
        ...(obj.lastTool ? { lastTool: String(obj.lastTool) } : {}),
        thinking: '',
        thinkingEmittedAt: 0,
        outputTail: [],
        ...(obj.liveLogPath ? { liveLogPath: String(obj.liveLogPath) } : {}),
        stopRequested: false,
        timedOut: false,
        ...(obj.outputSchema && typeof obj.outputSchema === 'object' ? { outputSchema: obj.outputSchema } : {}),
        ...(obj.schemaValid !== undefined ? { schemaValid: Boolean(obj.schemaValid) } : {}),
        ...(Array.isArray(obj.schemaErrors) ? { schemaErrors: obj.schemaErrors.map(String) } : {}),
        ...(obj.background ? { background: true } : {}),
        ...(obj.backgroundGroupId ? { backgroundGroupId: String(obj.backgroundGroupId) } : {}),
        ...(obj.fork ? { fork: true } : {}),
        ...(obj.worktreePath ? { worktreePath: String(obj.worktreePath) } : {}),
        ...(obj.worktreeRoot ? { worktreeRoot: String(obj.worktreeRoot) } : {}),
        ...(obj.stopCause ? { stopCause: String(obj.stopCause) } : {}),
        ...(obj.autoResume === 'AUTO_AT' || obj.autoResume === 'AUTO_ON_BOOT' ? { autoResume: obj.autoResume } : {}),
        ...(obj.nextAttemptAt ? { nextAttemptAt: Number(obj.nextAttemptAt) } : {}),
        autoAttempts: Number(obj.autoAttempts ?? 0),
        ...(obj.autoFirstStoppedAt ? { autoFirstStoppedAt: Number(obj.autoFirstStoppedAt) } : {}),
        ...(obj.autoDeadlineAt ? { autoDeadlineAt: Number(obj.autoDeadlineAt) } : {}),
        ...(obj.gaveUpReason ? { gaveUpReason: String(obj.gaveUpReason) } : {}),
        resumeSpec: {
          ...(obj.resumeSpec?.subagentProvider ? { subagentProvider: String(obj.resumeSpec.subagentProvider) } : {}),
          ...(obj.resumeSpec?.provider ? { provider: String(obj.resumeSpec.provider) } : {}),
          ...(obj.resumeSpec?.model ? { model: String(obj.resumeSpec.model) } : {}),
          ...(obj.resumeSpec?.reasoningEffort !== undefined ? { reasoningEffort: obj.resumeSpec.reasoningEffort } : {}),
          ...(Array.isArray(obj.resumeSpec?.toolsets) ? { toolsets: obj.resumeSpec.toolsets.map(String) } : {}),
          role: obj.resumeSpec?.role === 'orchestrator' || obj.role === 'orchestrator' ? 'orchestrator' : 'leaf',
          ...(obj.resumeSpec?.instructions ? { instructions: String(obj.resumeSpec.instructions) } : {}),
          ...(Array.isArray(obj.resumeSpec?.allowedTools) ? { allowedTools: obj.resumeSpec.allowedTools.map(String) } : {}),
        },
      }
      return record
    } catch {
      return undefined
    }
  }

  // ── events / live log ────────────────────────────────────────────────
  private emit(record: ChildRecord, type: string, extra: Record<string, unknown> = {}): void {
    try {
      const payload: Record<string, unknown> = {
        goal: record.goal,
        task_count: record.taskCount,
        task_index: record.taskIndex,
        subagent_id: record.id,
        parent_id: record.parentId ?? null,
        child_session_id: record.id,
        delegation_id: record.delegationId,
        depth: record.depth,
        model: record.model ?? null,
        tool_count: record.toolCount,
        toolsets: record.toolsets ?? null,
        ...(record.lastTool ? { tool_name: record.lastTool } : {}),
        ...extra,
      }
      const ctx = this.ctx as unknown as { emit?: (name: string, ...args: unknown[]) => void }
      ctx.emit?.('subagent/event', type, payload, record.parentId)
    } catch { /* an emit failure doesn't affect subagent execution */ }
  }

  private initLiveLog(record: ChildRecord): void {
    if (!this.cacheDir) return
    try {
      const path = join(this.cacheDir, 'live', record.delegationId, `task-${record.taskIndex + 1}.log`)
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      appendFileSync(path, `# subagent ${record.id} goal=${record.goal.slice(0, 200)}\n`)
      record.liveLogPath = path
      appendFileSync(path, `start ${new Date().toISOString()} depth=${record.depth} model=${record.model ?? '-'}\n`)
    } catch { /* a log failure doesn't affect execution */ }
  }

  private logLine(record: ChildRecord, text: string): void {
    if (!record.liveLogPath) return
    try {
      let line = text.replace(/\s+/g, ' ').trim()
      if (!line) return
      try {
        const redact = (this.ctx as unknown as { redact?: { redact?: (s: string) => string } }).redact
        if (redact?.redact) line = redact.redact(line)
      } catch { /* ignore */ }
      if (line.length > 2000) line = `${line.slice(0, 2000)}…`
      appendFileSync(record.liveLogPath, `${line}\n`)
    } catch { /* ignore */ }
  }

  // ── provider seam adaptation ─────────────────────────────────────────────
  private async providerStart(req: SubagentStartRequest, fork = false): Promise<SubagentStartResult> {
    const task: DelegateTask = {
      goal: req.goal,
      ...(req.context ? { context: req.context } : {}),
      ...(req.outputSchema ? { output_schema: req.outputSchema } : {}),
      ...(req.images?.length ? { images: req.images } : {}),
      ...(req.role ? { role: req.role } : {}),
    }
    const options: DelegateRunOptions = {
      ...(req.parentSessionId ? { parentSessionId: req.parentSessionId } : {}),
      ...(req.toolsets ? { toolsets: req.toolsets } : {}),
      ...(req.allowedTools ? { allowedTools: req.allowedTools } : {}),
      ...(req.signal ? { signal: req.signal } : {}),
    }
    const cfg: DelegationChildConfig = {
      ...(req.model ? { model: req.model } : {}),
      ...(req.provider ? { provider: req.provider } : {}),
      ...(req.reasoningEffort !== undefined ? { reasoningEffort: req.reasoningEffort } : {}),
      ...(req.maxIterations ? { maxIterations: req.maxIterations } : {}),
      ...(req.timeoutSeconds ? { timeoutSeconds: req.timeoutSeconds } : {}),
      ...(req.instructions ? { instructions: req.instructions } : {}),
      ...(req.toolsets ? { toolsets: req.toolsets } : {}),
      subagentProvider: fork ? 'fork-in-process' : 'spawn-in-process',
    }
    if (task.output_schema) {
      const coerced = coerceOutputSchema(task.output_schema)
      if (coerced.error) return { text: `[delegate] ${coerced.error}`, status: 'failed', error: coerced.error }
      task.output_schema = coerced.schema
    }
    const record = this.prepareChildRecord(task, options, cfg, {
      delegationId: `deleg-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
      taskIndex: Number(req.meta?.task_index ?? 0),
      taskCount: Number(req.meta?.task_count ?? 1),
      fork,
    })
    try { req.callbacks?.onStart?.({ sessionId: record.id }) } catch { /* ignore */ }
    const out = await this.withSemaphoreAndRun(record, task, options, cfg, { prompt: req.prompt, callbacks: req.callbacks })
    return {
      text: out.text,
      status: out.status === 'completed' ? 'completed' : out.status === 'interrupted' ? 'stopped' : out.status === 'timeout' ? 'timeout' : out.status === 'failed' ? 'failed' : 'error',
      sessionId: out.sessionId,
      ...(out.schemaValid !== undefined ? { schemaValid: out.schemaValid } : {}),
      ...(out.schemaErrors?.length ? { schemaErrors: out.schemaErrors } : {}),
      ...(out.status !== 'completed' ? { error: out.text.slice(0, 1000) } : {}),
    }
  }

  private async providerContinue(req: SubagentContinueRequest): Promise<SubagentStartResult> {
    const record = this.children.get(req.subagentId)
    if (!record) return { text: `[delegate] unknown subagent '${req.subagentId}'`, status: 'error', error: 'unknown subagent' }
    const text = await this.continueChild(req.subagentId, req.message, { ...(req.parentSessionId ? { parentSessionId: req.parentSessionId } : {}), ...(req.signal ? { signal: req.signal } : {}) })
    return { text, status: record.status === 'completed' ? 'completed' : record.status === 'interrupted' ? 'stopped' : record.status === 'timeout' ? 'timeout' : record.status === 'failed' ? 'failed' : 'error', sessionId: record.id }
  }

  // ── spawn ─────────────────────────────────────────────────────────
  /** Dispatch a batch of subtasks (tasks[]), run concurrently, return the merged result when done. */
  async spawn(tasks: readonly DelegateTask[], options: DelegateRunOptions = {}): Promise<string> {
    return this.spawnInternal(tasks, options, {})
  }

  /** Background dispatch (Hermes delegate_task(background=true)): returns a handle immediately; each completed subagent enters the CompletionQueue. */
  spawnBackground(tasks: readonly DelegateTask[], options: DelegateRunOptions = {}): string {
    if (!tasks.length) return '[delegate] tasks is empty: spawn requires at least one task (goal is required).'
    if (this.paused) return '[delegate] delegation is paused (/agents pause); run `/agents resume` before spawning subagents.'
    const parent = options.parentSessionId ? this.ctx.sessions.get(SessionId(options.parentSessionId)) : undefined
    const parentDepth = parent?.header?.delegationDepth ?? 0
    if (options.parentSessionId && parentDepth >= this.maxDepth) {
      return `[delegate] maximum delegation depth reached (delegation.max_spawn_depth=${this.maxDepth}, parent depth=${parentDepth}). Complete the task in this session.`
    }
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i]!
      if (t.role !== undefined && t.role !== 'leaf' && t.role !== 'orchestrator') return `[delegate] task ${i + 1}: invalid role '${String(t.role)}' (expected leaf|orchestrator)`
      if (t.output_schema !== undefined && t.output_schema !== null) {
        const coerced = coerceOutputSchema(t.output_schema)
        if (coerced.error) return `[delegate] task ${i + 1}: ${coerced.error}`
      }
    }
    const budgetError = this.chargeOneshot(options.parentSessionId, tasks.length)
    if (budgetError) return budgetError
    const groupId = `bg-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
    const group: { id: string; delegationId: string; status: string; startedAt: number; finishedAt?: number; taskCount: number } = { id: groupId, delegationId: '', status: 'running', startedAt: Date.now(), taskCount: tasks.length }
    this.backgroundGroups.set(groupId, group)
    // runs async; the result isn't returned here (delivered as a new turn via CompletionQueue once the subagent completes)
    void this.spawnInternal(tasks, options, { skipBudget: true, backgroundGroupId: groupId, group }).then((res) => {
      group.status = 'completed'
      group.finishedAt = Date.now()
      if (typeof res === 'string' && res.startsWith('[delegate]')) {
        // precheck/capability failure: no child record to deliver → enqueue an error completion directly, notify the parent session
        try {
          this.ctx.completions?.enqueue({
            kind: 'subagent', sourceId: groupId, ...(options.parentSessionId ? { ownerSessionId: options.parentSessionId } : {}),
            title: `Background subagent dispatch failed`, text: res, payload: { task_id: groupId, status: 'failed', error: res, background_group_id: groupId },
          })
        } catch { /* ignore */ }
      }
    }).catch((e) => {
      group.status = 'failed'
      group.finishedAt = Date.now()
      const text = `[delegate] background delegation failed: ${String((e as Error)?.message ?? e)}`
      try {
        this.ctx.completions?.enqueue({
          kind: 'subagent', sourceId: groupId, ...(options.parentSessionId ? { ownerSessionId: options.parentSessionId } : {}),
          title: 'Background subagent dispatch failed', text, payload: { task_id: groupId, status: 'failed', error: text, background_group_id: groupId },
        })
      } catch { /* completion enqueue failure is best-effort; group status is still failed */ }
    })
    return JSON.stringify({ background: true, task_id: groupId, taskId: groupId, status: 'started', kind: 'delegate', tasks: tasks.length, note: 'Results are delivered as a new turn via CompletionQueue when finished; use action=list to check progress.' })
  }

  private async spawnInternal(
    tasks: readonly DelegateTask[],
    options: DelegateRunOptions = {},
    internal: { skipBudget?: boolean; backgroundGroupId?: string; group?: { id: string; delegationId: string; status: string; startedAt: number; finishedAt?: number; taskCount: number } } = {},
  ): Promise<string> {
    if (!tasks.length) return '[delegate] tasks is empty: spawn requires at least one task (goal is required).'
    if (this.paused) return '[delegate] delegation is paused (/agents pause); run `/agents resume` before spawning subagents.'
    const parent = options.parentSessionId ? this.ctx.sessions.get(SessionId(options.parentSessionId)) : undefined
    const parentDepth = parent?.header?.delegationDepth ?? 0
    if (options.parentSessionId && parentDepth >= this.maxDepth) {
      return `[delegate] maximum delegation depth reached (delegation.max_spawn_depth=${this.maxDepth}, parent depth=${parentDepth}). Complete the task in this session.`
    }
    const budgetError = internal.skipBudget ? undefined : this.chargeOneshot(options.parentSessionId, tasks.length)
    if (budgetError) return budgetError

    const delegationId = `deleg-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
    if (internal.group) internal.group.delegationId = delegationId
    const provider = this.provider
    const prepared: DelegateTask[] = []
    const childConfigs: DelegationChildConfig[] = []
    for (let i = 0; i < tasks.length; i++) {
      const original = tasks[i]!
      let next = { ...original }
      if (next.role !== undefined && next.role !== 'leaf' && next.role !== 'orchestrator') {
        return `[delegate] task ${i + 1}: invalid role '${String(next.role)}' (expected leaf|orchestrator)`
      }
      if (next.output_schema !== undefined && next.output_schema !== null) {
        const coerced = coerceOutputSchema(next.output_schema)
        if (coerced.error) return `[delegate] task ${i + 1}: ${coerced.error}`
        next.output_schema = coerced.schema
      }
      if (provider?.prepareTask) {
        try {
          const adjusted = await provider.prepareTask(next, options, i)
          if (adjusted && typeof adjusted === 'object') next = { ...next, ...adjusted, goal: String(adjusted.goal ?? next.goal) }
        } catch (e) {
          return `[delegate] provider '${provider.id}' rejected task ${i + 1}: ${String((e as Error)?.message ?? e)}`
        }
      }
      // built-in / external provider capability negotiation (fail-loud before start)
      let cfg: DelegationChildConfig = {}
      if (provider?.resolveChildConfig) {
        try { const c = await provider.resolveChildConfig({ task: next, options, index: i }); if (c && typeof c === 'object') cfg = c } catch (e) {
          return `[delegate] provider '${provider.id}' resolveChildConfig failed for task ${i + 1}: ${String((e as Error)?.message ?? e)}`
        }
      }
      if (next.subagent_provider && next.subagent_provider.trim()) cfg.subagentProvider = next.subagent_provider.trim()
      else if (!cfg.subagentProvider && options.subagentProvider) cfg.subagentProvider = options.subagentProvider
      const subagentProviderId = cfg.subagentProvider ?? (this.ctx.subagents?.defaultProvider?.() ?? 'spawn-in-process')
      const needed: Array<'outputSchema' | 'toolFilter' | 'depthLimit' | 'persona' | 'background' | 'continue' | 'steer'> = []
      if (next.output_schema) needed.push('outputSchema')
      if (cfg.toolsets?.length || options.toolsets?.length) needed.push('toolFilter')
      if (next.role === 'orchestrator') needed.push('depthLimit')
      if (internal.backgroundGroupId) needed.push('background' as never)
      try {
        this.ctx.subagents?.assertCapabilities(subagentProviderId, needed)
      } catch (e) {
        return `[delegate] task ${i + 1}: ${String((e as Error)?.message ?? e)}`
      }
      cfg.subagentProvider = subagentProviderId
      prepared.push(next)
      childConfigs.push(cfg)
    }

    if (this.paused) return '[delegate] delegation is paused (/agents pause); run `/agents resume` before spawning subagents.'
    const records: ChildRecord[] = []
    for (let i = 0; i < prepared.length; i++) {
      const cfgI = childConfigs[i] ?? {}
      const isFork = cfgI.subagentProvider === 'fork-in-process'
      const record = this.prepareChildRecord(prepared[i]!, options, cfgI, {
        delegationId, taskIndex: i, taskCount: prepared.length,
        ...(internal.backgroundGroupId ? { backgroundGroupId: internal.backgroundGroupId } : {}),
        ...(isFork ? { fork: true } : {}),
      })
      records.push(record)
      this.emit(record, 'subagent.spawn_requested', { status: 'queued', ...(record.background ? { background: true } : {}) })
    }

    const results = await Promise.all(
      prepared.map((task, i) => {
        const cfg = childConfigs[i] ?? {}
        const record = records[i]!
        const subagentProviderId = cfg.subagentProvider ?? 'spawn-in-process'
        let corePromise: Promise<ExecuteOutcome> | undefined
        const runCore = () => {
          if (!corePromise) {
            corePromise = (subagentProviderId === 'spawn-in-process' || subagentProviderId === 'fork-in-process')
              ? this.withSemaphoreAndRun(record, task, options, cfg)
              : this.runExternalProvider(record, task, options, cfg, subagentProviderId)
          }
          return corePromise
        }
        const run = provider?.runChild
          ? (async () => {
              try {
                const r = await provider.runChild!({ task, options, index: i, config: cfg }, async () => (await runCore()).text)
                if (r !== null && r !== undefined) {
                  record.status = 'completed'
                  record.finishedAt = Date.now()
                  record.result = String(r)
                  return { text: String(r), status: record.status, sessionId: record.id } satisfies ExecuteOutcome
                }
              } catch { /* fall through to core */ }
              return await runCore()
            })()
          : runCore()
        return run.then(async (out) => {
          const text = await this.applySummaryBudget(out.text)
          if (provider?.onChildComplete) {
            try { await provider.onChildComplete({ goal: task.goal, result: text, index: i }, options) } catch { /* observer failure never changes result */ }
          }
          return { text, record }
        })
      }),
    )
    const header = `[Dispatched ${prepared.length} subagent(s)]`
    const blocks = results.map(({ text, record }, i) => `## ${record.id}\n${text}`)
    return [header, ...blocks].join('\n\n')
  }

  private async withSemaphoreAndRun(
    record: ChildRecord,
    task: DelegateTask,
    options: DelegateRunOptions,
    cfg: DelegationChildConfig,
    override?: ExecuteOverride,
  ): Promise<ExecuteOutcome> {
    await this.semaphore.acquire()
    try {
      if (this.paused) {
        record.status = 'failed'
        record.finishedAt = Date.now()
        const text = '[delegate] delegation is paused (/agents pause); this subtask was not executed.'
        record.result = text
        this.logLine(record, text)
        this.persist(record)
        this.emit(record, 'subagent.complete', { status: 'failed', summary: text, duration_seconds: 0 })
        this.enqueueSubagentCompletion(record, text)
        return { text, status: 'failed', sessionId: record.id }
      }
      return await this.executeRecord(record, task, options, cfg, override)
    } finally {
      this.semaphore.release()
    }
  }

  private async runExternalProvider(
    record: ChildRecord,
    task: DelegateTask,
    options: DelegateRunOptions,
    cfg: DelegationChildConfig,
    providerId: string,
  ): Promise<ExecuteOutcome> {
    await this.semaphore.acquire()
    try {
      if (this.paused) {
        record.status = 'failed'
        record.finishedAt = Date.now()
        const text = '[delegate] delegation is paused (/agents pause); this subtask was not executed.'
        record.result = text
        this.persist(record)
        this.emit(record, 'subagent.complete', { status: 'failed', summary: text, duration_seconds: 0 })
        this.enqueueSubagentCompletion(record, text)
        return { text, status: 'failed', sessionId: record.id }
      }
      const prov = this.ctx.subagents.provider(providerId)
      record.status = 'running'
      this.emit(record, 'subagent.start', { status: 'running' })
      this.logLine(record, `provider=${providerId} external start`)
      const res = await prov.start({
        parentSessionId: options.parentSessionId,
        goal: task.goal,
        prompt: this.buildChildPrompt(task) + (cfg.instructions ? `\n\n<delegation_instructions>\n${cfg.instructions}\n</delegation_instructions>` : ''),
        ...(task.context ? { context: task.context } : {}),
        ...(task.output_schema ? { outputSchema: task.output_schema } : {}),
        ...(task.images ? { images: task.images } : {}),
        ...(task.role ? { role: task.role } : {}),
        ...(cfg.toolsets ?? options.toolsets ? { toolsets: cfg.toolsets ?? options.toolsets } : {}),
        ...(options.allowedTools ? { allowedTools: options.allowedTools } : {}),
        resolvedTools: this.resolveChildTools(cfg.toolsets ?? options.toolsets, options, record.role, record.depth - 1),
        ...(record.role ? { role: record.role } : {}),
        ...(cfg.model ? { model: cfg.model } : {}),
        ...(cfg.provider ? { provider: cfg.provider } : {}),
        ...(cfg.reasoningEffort !== undefined ? { reasoningEffort: cfg.reasoningEffort } : {}),
        ...(cfg.maxIterations ? { maxIterations: cfg.maxIterations } : {}),
        ...(cfg.timeoutSeconds ? { timeoutSeconds: cfg.timeoutSeconds } : {}),
        ...(cfg.instructions ? { instructions: cfg.instructions } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        meta: { delegation_id: record.delegationId, task_index: record.taskIndex, task_count: record.taskCount, subagent_id: record.id },
        callbacks: {
          onThinking: (t: string) => { record.thinking += t; this.emit(record, 'subagent.thinking', { text: t, status: 'running' }); this.logLine(record, `thinking: ${t.slice(0, 400)}`) },
          onToolStart: (call: { id: string; name: string; args?: Record<string, unknown> }) => {
            record.toolCount += 1; record.lastTool = call.name
            const preview = call.args ? JSON.stringify(call.args).slice(0, 200) : ''
            this.logLine(record, `tool start ${call.name}: ${preview}`)
            this.emit(record, 'subagent.tool', { status: 'running', tool_name: call.name, tool_preview: preview })
          },
          onToolEnd: (res: { id: string; name: string; isError: boolean; content?: string }) => {
            const content = (res.content ?? '').slice(0, 600)
            this.logLine(record, `tool ${res.name} ${res.isError ? 'error' : 'ok'}: ${content.slice(0, 400)}`)
            this.emit(record, 'subagent.progress', { status: 'running', text: `${res.name}${res.isError ? ' (error)' : ''}: ${content.replace(/\s+/g, ' ').slice(0, 160)}` })
          },
        },
      })
      const status: ChildStatus = res.status === 'completed' ? 'completed' : res.status === 'stopped' ? 'interrupted' : res.status === 'timeout' ? 'timeout' : res.status === 'failed' ? 'failed' : 'error'
      record.status = status
      record.finishedAt = Date.now()
      record.result = res.text
      if (res.schemaValid !== undefined) record.schemaValid = res.schemaValid
      if (res.schemaErrors?.length) record.schemaErrors = res.schemaErrors
      this.logLine(record, `complete status=${status} chars=${res.text.length}`)
      this.persist(record)
      this.emit(record, 'subagent.complete', { status, summary: res.text.slice(0, 4000), duration_seconds: Math.round((record.finishedAt - record.startedAt) / 1000) })
      this.enqueueSubagentCompletion(record, res.text)
      return { text: res.text, status, sessionId: res.sessionId ?? record.id, ...(res.schemaValid !== undefined ? { schemaValid: res.schemaValid } : {}), ...(res.schemaErrors?.length ? { schemaErrors: res.schemaErrors } : {}) }
    } catch (e) {
      record.status = 'error'
      record.finishedAt = Date.now()
      const text = `[delegate] provider '${providerId}' failed: ${String((e as Error)?.message ?? e)}`
      record.result = text
      this.persist(record)
      this.emit(record, 'subagent.complete', { status: 'error', summary: text, duration_seconds: 0 })
      this.enqueueSubagentCompletion(record, text)
      return { text, status: 'error', sessionId: record.id }
    } finally {
      this.semaphore.release()
    }
  }

  private prepareChildRecord(
    task: DelegateTask,
    options: DelegateRunOptions,
    childConfig: DelegationChildConfig,
    meta: { delegationId: string; taskIndex: number; taskCount: number; backgroundGroupId?: string; fork?: boolean },
  ): ChildRecord {
    const id = SessionId(`delegate-${Date.now()}-${randomBytes(4).toString('hex')}`)
    const parent = options.parentSessionId ? this.ctx.sessions.get(SessionId(options.parentSessionId)) : undefined
    const ph = parent?.header as (SessionHeader & { workspaceId?: string; profileId?: string }) | undefined
    let profileId = ph?.profileId
    if (!profileId) {
      try { profileId = String((this.ctx as unknown as { get?: (n: string) => any }).get?.('deapthProfileId') ?? 'default') } catch { profileId = 'default' }
    }
    const depth = (ph?.delegationDepth ?? 0) + 1
    let worktree: { path: string; root: string } | undefined
    if (this.worktreeIsolation) {
      try { worktree = this.createWorktree(String(id), ph?.projectDir ?? ph?.cwd) } catch { worktree = undefined }
    }
    const header: SessionHeader = {
      version: SESSION_FORMAT_VERSION,
      id,
      createdAt: Date.now(),
      isSeeded: false,
      origin: 'subagent',
      parentSession: options.parentSessionId ? SessionId(options.parentSessionId) : undefined,
      delegationDepth: depth,
      ...(profileId ? { profileId } : {}),
      ...(ph?.workspaceId ? { workspaceId: ph.workspaceId } : {}),
      ...(worktree?.path ? { cwd: worktree.path } : ph?.cwd ? { cwd: ph.cwd } : {}),
      ...(worktree?.path ? { projectDir: worktree.path } : ph?.projectDir ? { projectDir: ph.projectDir } : {}),
      ...(ph?.artifactDir ? { artifactDir: ph.artifactDir } : {}),
      ...(ph?.agentPreset ? { agentPreset: ph.agentPreset } : {}),
    }
    const session = new Session(id, header)
    const role = task.role === 'orchestrator' ? 'orchestrator' : 'leaf'
    const model = childConfig.model ?? (this.ctx.agentLoop as unknown as { model?: string })?.model
    const toolsets = childConfig.toolsets ?? options.toolsets
    const record: ChildRecord = {
      id: String(id),
      goal: task.goal,
      status: 'queued',
      startedAt: Date.now(),
      session,
      controller: new AbortController(),
      steerQueue: [],
      ...(options.parentSessionId ? { parentId: options.parentSessionId } : {}),
      depth,
      delegationId: meta.delegationId,
      taskIndex: meta.taskIndex,
      taskCount: meta.taskCount,
      ...(model ? { model } : {}),
      ...(toolsets ? { toolsets: [...toolsets] } : {}),
      role,
      toolCount: 0,
      thinking: '',
      thinkingEmittedAt: 0,
      outputTail: [],
      stopRequested: false,
      timedOut: false,
      ...(task.output_schema ? { outputSchema: task.output_schema as Record<string, unknown> } : {}),
      ...(meta.backgroundGroupId ? { background: true, backgroundGroupId: meta.backgroundGroupId } : {}),
      ...(meta.fork ? { fork: true } : {}),
      ...(worktree ? { worktreePath: worktree.path, worktreeRoot: worktree.root } : {}),
      autoAttempts: 0,
      resumeSpec: {
        ...(childConfig.subagentProvider ? { subagentProvider: childConfig.subagentProvider } : {}),
        ...(childConfig.provider ? { provider: childConfig.provider } : {}),
        ...(childConfig.model ? { model: childConfig.model } : {}),
        ...(childConfig.reasoningEffort !== undefined ? { reasoningEffort: childConfig.reasoningEffort } : {}),
        ...(toolsets ? { toolsets: [...toolsets] } : {}),
        role,
        ...(childConfig.instructions ? { instructions: childConfig.instructions } : {}),
        ...(options.allowedTools ? { allowedTools: [...options.allowedTools] } : {}),
      },
    }
    this.initLiveLog(record)
    this.children.set(record.id, record)
    this.persist(record)
    return record
  }

  /** Create an isolated git worktree for the subagent (delegation.worktree_isolation; the parent cwd must be a git repo). */
  private createWorktree(childId: string, parentDir: string | undefined): { path: string; root: string } | undefined {
    if (!parentDir || !this.cacheDir) return undefined
    const top = spawnSync('git', ['-C', parentDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 5000 })
    if (top.status !== 0 || !String(top.stdout ?? '').trim()) return undefined
    const root = String(top.stdout).trim()
    const path = join(this.cacheDir, 'worktrees', childId)
    try { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }) } catch { /* ignore */ }
    const add = spawnSync('git', ['-C', root, 'worktree', 'add', '--detach', path, 'HEAD'], { encoding: 'utf8', timeout: 15000 })
    if (add.status !== 0) return undefined
    return { path, root }
  }

  private removeWorktree(record: ChildRecord): void {
    if (!record.worktreePath || !record.worktreeRoot) return
    try {
      spawnSync('git', ['-C', record.worktreeRoot, 'worktree', 'remove', '--force', record.worktreePath], { encoding: 'utf8', timeout: 15000 })
    } catch { /* ignore */ }
  }

  private async forkSnapshot(parentSessionId: string | undefined): Promise<string> {
    if (!parentSessionId) return ''
    let parent = this.ctx.sessions.get(SessionId(parentSessionId))
    if (!parent) parent = (await this.loadSessionFromDisk(parentSessionId)) ?? undefined
    if (!parent) return ''
    const parts: string[] = []
    for (const ev of parent.events()) {
      const data = (ev as { data?: Record<string, unknown> }).data ?? {}
      const type = (ev as { type?: string }).type ?? ''
      if (type === 'user/message') {
        const t = String(data.content ?? data.text ?? '').trim()
        if (t) parts.push(`User: ${t}`)
      } else if (type === 'assistant/message') {
        const t = String(data.content ?? data.text ?? '').trim()
        if (t) parts.push(`Assistant: ${t}`)
      }
    }
    if (!parts.length) return ''
    let out = parts.slice(-20).join('\n\n')
    if (out.length > 12000) out = out.slice(-12000)
    return `[Parent session snapshot (fork)]\n${out}\n[/Parent session snapshot]`
  }

  private async loadSessionFromDisk(id: string): Promise<Session | undefined> {
    try {
      const handle = await this.ctx.sessionPersistence.open(SessionId(id), 'read')
      try {
        const inspection = await handle.read()
        const header = inspection.header as SessionHeader
        const events = ((inspection.events ?? []) as unknown) as SessionEvent[]
        return new Session(SessionId(id), header, events)
      } finally {
        await handle.close().catch(() => {})
      }
    } catch {
      return undefined
    }
  }

  private buildSubagentCompletionText(record: ChildRecord, text: string): string {
    return [
      '[Background subagent completed]',
      `subagent_id: ${record.id}`,
      `goal: ${record.goal}`,
      `status: ${record.status}`,
      'result:',
      text,
    ].join('\n')
  }

  private enqueueSubagentCompletion(record: ChildRecord, text: string, force = false): void {
    if ((!record.background && !force) || !record.parentId) return
    try {
      this.ctx.completions?.enqueue({
        kind: 'subagent',
        sourceId: record.id,
        ownerSessionId: record.parentId,
        title: record.goal,
        text: this.buildSubagentCompletionText(record, text),
        payload: {
          task_id: record.id,
          kind: 'subagent',
          subagent_id: record.id,
          child_session_id: record.id,
          delegation_id: record.delegationId,
          goal: record.goal,
          status: record.status,
          session_id: record.parentId,
          ...(record.backgroundGroupId ? { background_group_id: record.backgroundGroupId } : {}),
          task_index: record.taskIndex,
          task_count: record.taskCount,
        },
      })
    } catch { /* ignore */ }
  }

  private async executeRecord(
    record: ChildRecord,
    task: DelegateTask,
    options: DelegateRunOptions,
    cfg: DelegationChildConfig,
    override?: ExecuteOverride,
  ): Promise<ExecuteOutcome> {
    record.status = 'running'
    this.persist(record)
    const leave = this.ctx.sessions.enter(record.session)
    const onParentAbort = () => {
      if (record.status !== 'running') return
      record.stopRequested = true
      record.stopCause = 'cancelled'
      try { record.controller.abort() } catch { /* ignore */ }
      void this.stopChildProcesses(record.id)
    }
    if (options.signal) {
      if (options.signal.aborted) onParentAbort()
      else options.signal.addEventListener('abort', onParentAbort, { once: true })
    }
    try {
      this.ctx.sessions.announce(record.session)
      const tools = this.resolveChildTools(cfg.toolsets ?? options.toolsets, options, record.role, record.depth - 1)
      let prompt = override?.prompt ?? (this.buildChildPrompt(task) + (cfg.instructions ? `\n\n<delegation_instructions>\n${cfg.instructions}\n</delegation_instructions>` : ''))
      if (record.fork) {
        const snap = await this.forkSnapshot(record.fork ? record.parentId : undefined)
        if (snap) prompt = `${snap}\n\n${prompt}`
      }
      this.logLine(record, `prompt: ${prompt.slice(0, 400)}`)
      this.emit(record, 'subagent.start', { status: 'running' })
      let text = ''
      let stopped = false
      let timedOut = false
      for (;;) {
        const pass = await this.runPass(record, prompt, tools, cfg, override?.callbacks)
        text = pass.text
        if (pass.stopped) { stopped = true; break }
        if (pass.timedOut) { timedOut = true; break }
        // steering: continue the next segment as a user message (the subagent keeps the same session/transcript); agentLoop also consumes the queue at tool boundaries
        const steer = record.steerQueue.shift()
        if (steer === undefined) break
        prompt = steer
      }
      // late steer (arrived after the run ended) merges into one extra instruction
      if (!stopped && !timedOut && record.steerQueue.length) {
        const late = record.steerQueue.splice(0).join('\n\n')
        this.logLine(record, `late steer merged: ${late.slice(0, 200)}`)
        const pass = await this.runPass(record, late, tools, cfg, override?.callbacks)
        text = pass.text
        if (pass.stopped) stopped = true
        if (pass.timedOut) timedOut = true
      }
      // output_schema: validate + exactly-one correction retry (feed the error text back + re-attach the contract)
      let schemaValid: boolean | undefined
      let schemaErrors: string[] | undefined
      const schema = record.outputSchema
      if (schema && !stopped && !timedOut && text.trim()) {
        let verdict = validateOutput(text, schema)
        if (!verdict.valid) {
          schemaErrors = verdict.errors
          this.logLine(record, `output_schema invalid: ${verdict.errors.join('; ').slice(0, 300)}`)
          this.emit(record, 'subagent.progress', { text: `output_schema validation failed; performing 1 correction retry (${verdict.errors[0] ?? ''})`, status: 'running' })
          const retryPrompt = appendOutputContract(buildRetryMessage(verdict.errors), schema)
          const retry = await this.runPass(record, retryPrompt, tools, cfg, override?.callbacks)
          if (retry.text.trim()) text = retry.text
          verdict = validateOutput(text, schema)
          if (!verdict.valid) {
            schemaErrors = verdict.errors
            text = `[output_schema validation failed after 1 retry]\n${verdict.errors.map((e) => `- ${e}`).join('\n')}\n\n${text}`
          } else {
            schemaErrors = undefined
          }
        }
        schemaValid = verdict.valid
        record.schemaValid = schemaValid
        if (schemaErrors?.length) record.schemaErrors = schemaErrors
      }
      record.finishedAt = Date.now()
      if (stopped) record.status = 'interrupted'
      else if (timedOut) record.status = 'timeout'
      else record.status = 'completed'
      record.result = text
      this.logLine(record, `complete status=${record.status} chars=${text.length}`)
      this.persist(record)
      this.emit(record, 'subagent.complete', {
        status: record.status,
        summary: text.slice(0, 4000),
        duration_seconds: Math.round((record.finishedAt - record.startedAt) / 1000),
        ...(schemaValid !== undefined ? { schema_valid: schemaValid } : {}),
        ...(record.background ? { background: true } : {}),
      })
      this.enqueueSubagentCompletion(record, text)
      return { text, status: record.status, sessionId: record.id, ...(schemaValid !== undefined ? { schemaValid } : {}), ...(schemaErrors?.length ? { schemaErrors } : {}) }
    } catch (e) {
      record.status = 'failed'
      record.finishedAt = Date.now()
      const text = `[Subagent failed] ${String((e as Error)?.message ?? e)}`
      record.result = text
      this.logLine(record, text)
      this.persist(record)
      this.emit(record, 'subagent.complete', { status: 'failed', summary: text, duration_seconds: Math.round(((record.finishedAt ?? Date.now()) - record.startedAt) / 1000) })
      this.enqueueSubagentCompletion(record, text)
      return { text, status: 'failed', sessionId: record.id }
    } finally {
      options.signal?.removeEventListener('abort', onParentAbort)
      // clean up background processes owned by the subagent as it ends (handoff-transferred owners unaffected)
      try { await this.stopChildProcesses(record.id) } catch { /* ignore */ }
      // isolated worktree cleanup (best-effort)
      try { this.removeWorktree(record) } catch { /* ignore */ }
      // child session end: leave → session/disposed → session-bridge closes the write lease
      leave()
    }
  }

  private async stopChildProcesses(sessionId: string): Promise<void> {
    try {
      const reg = (this.ctx as unknown as { processes?: { stopAll?: (sid?: string) => Promise<number> | number } }).processes
      if (reg?.stopAll) await reg.stopAll(sessionId)
    } catch { /* ignore */ }
  }

  /** Single-segment agent loop (with inactivity timeout + stop interrupt + steer safety-boundary callbacks). */
  private async runPass(
    record: ChildRecord,
    prompt: string,
    tools: readonly string[] | undefined,
    childConfig: DelegationChildConfig = {},
    callbacks?: SubagentStartRequest['callbacks'],
  ): Promise<{ text: string; stopped: boolean; timedOut: boolean }> {
    const controller = record.controller
    record.stopRequested = false
    record.timedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutSeconds = childConfig.timeoutSeconds && childConfig.timeoutSeconds > 0 ? Math.max(CHILD_TIMEOUT_FLOOR_SECONDS, childConfig.timeoutSeconds) : this.childTimeoutSeconds
    const reset = () => {
      if (timer) clearTimeout(timer)
      if (timeoutSeconds > 0) {
        timer = setTimeout(() => {
          record.timedOut = true
          try { controller.abort() } catch { /* ignore */ }
        }, timeoutSeconds * 1000)
        timer.unref?.()
      }
    }
    reset()
    const flushThinking = (force = false) => {
      const t = record.thinking.trim()
      if (!t) return
      const now = Date.now()
      if (!force && now - record.thinkingEmittedAt < 300) return
      record.thinkingEmittedAt = now
      record.thinking = ''
      this.emit(record, 'subagent.thinking', { text: t, status: record.status === 'completed' ? 'completed' : 'running' })
      this.logLine(record, `thinking: ${t.slice(0, 400)}`)
    }
    try {
      const raw = await this.ctx.agentLoop.run(record.session, prompt, {
        tools,
        signal: controller.signal,
        onActivity: () => {
          reset()
          callbacks?.onActivity?.()
        },
        maxIterations: childConfig.maxIterations && childConfig.maxIterations > 0 ? childConfig.maxIterations : this.maxIterations,
        ...(childConfig.provider ? { provider: childConfig.provider } : {}),
        ...(childConfig.model ? { model: childConfig.model } : {}),
        ...(childConfig.reasoningEffort !== undefined ? { reasoningEffort: childConfig.reasoningEffort } : {}),
        takeSteer: () => {
          const s = record.steerQueue.shift()
          if (s !== undefined) {
            this.logLine(record, `steer delivered: ${s.slice(0, 300)}`)
            this.emit(record, 'subagent.progress', { text: `Steering instruction received: ${s.slice(0, 300)}`, status: 'running' })
          }
          return s
        },
        onThinking: (t) => {
          record.thinking += t
          callbacks?.onThinking?.(t)
          flushThinking(false)
        },
        onToolStart: (call) => {
          record.toolCount += 1
          record.lastTool = call.name
          const preview = call.args ? JSON.stringify(call.args).slice(0, 200) : ''
          this.logLine(record, `tool start ${call.name}: ${preview}`)
          this.emit(record, 'subagent.tool', { status: 'running', tool_name: call.name, tool_preview: preview })
          callbacks?.onToolStart?.({ id: call.id, name: call.name, ...(call.args ? { args: call.args } : {}) })
        },
        onToolEnd: (result) => {
          const content = (result.content ?? '').slice(0, 600)
          record.outputTail.push({ tool: result.name || 'tool', preview: content.slice(0, 200), is_error: Boolean(result.isError) })
          if (record.outputTail.length > 20) record.outputTail.shift()
          this.logLine(record, `tool ${result.name} ${result.isError ? 'error' : 'ok'}: ${content.slice(0, 400)}`)
          this.emit(record, 'subagent.progress', {
            status: result.isError ? 'running' : 'running',
            text: `${result.name}${result.isError ? ' (error)' : ''}: ${content.replace(/\s+/g, ' ').slice(0, 160)}`,
            output_tail: record.outputTail,
          })
          callbacks?.onToolEnd?.({ id: result.id, name: result.name, isError: result.isError, ...(result.content !== undefined ? { content: result.content } : {}) })
        },
        review: false,
      })
      flushThinking(true)
      if (record.stopRequested || record.status === 'interrupted') {
        return { text: `[Subagent stopped] subagent '${record.id}' was stopped early (partial result below):\n${raw}`, stopped: true, timedOut: false }
      }
      if (record.timedOut || controller.signal.aborted) {
        return {
          text:
            `[Subagent timeout] subagent made no progress for ${timeoutSeconds}s and was aborted (delegation.child_timeout_seconds).` +
            `Complete this task in the current session, or increase the timeout and retry.`,
          stopped: false,
          timedOut: true,
        }
      }
      return { text: raw, stopped: false, timedOut: false }
    } catch (e) {
      if (record.stopRequested || record.status === 'interrupted') {
        return { text: `[Subagent stopped] subagent '${record.id}' was stopped early: ${String((e as Error)?.message ?? e)}`, stopped: true, timedOut: false }
      }
      if (record.timedOut) {
        return { text: `[Subagent timeout] subagent made no progress for ${timeoutSeconds}s and was aborted (delegation.child_timeout_seconds).`, stopped: false, timedOut: true }
      }
      throw e
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  // ── control plane ────────────────────────────────────────────────────────
  /** List dispatched subagents (running + completed), for the list action. */
  list(): string {
    const entries = [...this.children.values()]
    if (!entries.length) return '(no subagents)'
    return entries
      .map((r) => `- ${r.id}: [${r.status}] ${r.goal}${r.finishedAt ? ` (${Math.round((r.finishedAt - r.startedAt) / 1000)}s)` : ''}`)
      .join('\n')
  }

  /** Structured subagent records (for gateway subagent.list / delegation.status; real fields, no placeholders). */
  listRecords(): Array<{
    id: string
    goal: string
    status: string
    startedAt: number
    finishedAt?: number
    parentId?: string
    delegationId: string
    taskIndex: number
    taskCount: number
    depth: number
    model?: string
    toolCount: number
    lastTool?: string
    toolsets?: string[]
    schemaValid?: boolean
    offline?: boolean
    background?: boolean
    backgroundGroupId?: string
    fork?: boolean
    worktreePath?: string
    resumeMode?: string
    nextAttemptAt?: number
    autoAttempts: number
    autoFirstStoppedAt?: number
    autoDeadlineAt?: number
    gaveUpReason?: string
    stopCause?: string
    result?: string
  }> {
    return [...this.children.values()].map((r) => ({
      id: r.id,
      goal: r.goal,
      status: r.status,
      startedAt: r.startedAt,
      ...(r.finishedAt ? { finishedAt: r.finishedAt } : {}),
      ...(r.parentId ? { parentId: r.parentId } : {}),
      delegationId: r.delegationId,
      taskIndex: r.taskIndex,
      taskCount: r.taskCount,
      depth: r.depth,
      ...(r.model ? { model: r.model } : {}),
      toolCount: r.toolCount,
      ...(r.lastTool ? { lastTool: r.lastTool } : {}),
      ...(r.toolsets ? { toolsets: r.toolsets } : {}),
      ...(r.schemaValid !== undefined ? { schemaValid: r.schemaValid } : {}),
      ...(r.offline ? { offline: true } : {}),
      ...(r.background ? { background: true } : {}),
      ...(r.backgroundGroupId ? { backgroundGroupId: r.backgroundGroupId } : {}),
      ...(r.fork ? { fork: true } : {}),
      ...(r.worktreePath ? { worktreePath: r.worktreePath } : {}),
      ...(r.autoResume ? { resumeMode: r.autoResume } : {}),
      ...(r.nextAttemptAt ? { nextAttemptAt: r.nextAttemptAt } : {}),
      autoAttempts: r.autoAttempts ?? 0,
      ...(r.autoFirstStoppedAt ? { autoFirstStoppedAt: r.autoFirstStoppedAt } : {}),
      ...(r.autoDeadlineAt ? { autoDeadlineAt: r.autoDeadlineAt } : {}),
      ...(r.gaveUpReason ? { gaveUpReason: r.gaveUpReason } : {}),
      ...(r.stopCause ? { stopCause: r.stopCause } : {}),
      ...(r.result ? { result: r.result.slice(0, 4000) } : {}),
    }))
  }

  /** gateway subagent.tail: prefer the live log file, otherwise rebuild from child-session events + final summary. */
  tail(subagentId: string, maxChars = 20000): { subagent_id: string; available: boolean; text: string; truncated: boolean } | null {
    const record = this.children.get(subagentId)
    if (!record) return null
    let full = ''
    if (record.liveLogPath) {
      try {
        full = readFileSync(record.liveLogPath, 'utf8').trim()
      } catch { /* fallback below */ }
    }
    if (!full && !record.result) {
      const parts: string[] = []
      try {
        for (const ev of record.offline ? [] : record.session.events?.() ?? []) {
          const data = (ev as { data?: Record<string, unknown> }).data ?? {}
          const type = (ev as { type?: string }).type ?? ''
          if (type === 'user/message') {
            const t = String(data.content ?? data.text ?? '').trim()
            if (t) parts.push(`> ${t}`)
          } else if (type === 'assistant/message') {
            const t = String(data.content ?? data.text ?? '').trim()
            if (t) parts.push(t)
          } else if (type === 'tool/result') {
            const name = String(data.name ?? 'tool')
            const out = String(data.content ?? data.text ?? data.output ?? '').trim()
            if (out) parts.push(`[${name}] ${out.slice(0, 600)}`)
          }
        }
      } catch { /* ignore */ }
      if (record.result) {
        const r = record.result.trim()
        if (r && !parts.some((p) => p.includes(r))) parts.push(r)
      }
      full = parts.join('\n\n').trim()
    }
    if (!full && record.result) full = record.result.trim()
    if (!full && record.result) full = record.result.trim()
    if (full && record.result) {
      const r = record.result.trim()
      if (r && !full.includes(r)) full = `${full}\n\n${r}`
    }
    if (!full) return { subagent_id: subagentId, available: record.status === 'running' || record.status === 'queued', text: '', truncated: false }
    const truncated = full.length > maxChars
    const text = truncated ? full.slice(-maxChars) : full
    return { subagent_id: subagentId, available: true, text, truncated }
  }

  /** Queue correction text to a running subagent (doesn't stop it; delivered as a user message after the current tool-call safety boundary). */
  steer(subagentId: string, message: string): string {
    const record = this.children.get(subagentId)
    if (!record) return `[delegate] unknown subagent '${subagentId}' (use action='list').`
    if (record.status !== 'running' && record.status !== 'queued') return `[delegate] subagent '${subagentId}' has status ${record.status}; only running subagents can be steered.`
    if (!message.trim()) return `[delegate] steer requires message (correction text).`
    const provId = record.resumeSpec.subagentProvider
    if (provId && provId !== 'spawn-in-process' && provId !== 'fork-in-process') {
      try {
        const prov = this.ctx.subagents.provider(provId)
        if (prov.steer && prov.steer(subagentId, message.trim())) {
          this.logLine(record, `steer queued (external): ${message.trim().slice(0, 200)}`)
          return `[delegate] queued steering for subagent '${subagentId}' (delivered after its current response).`
        }
        return `[delegate] provider '${provId}' does not accept steer.`
      } catch { /* fall through */ }
    }
    record.steerQueue.push(message.trim())
    this.logLine(record, `steer queued: ${message.trim().slice(0, 200)}`)
    return `[delegate] queued steering for subagent '${subagentId}' (delivered after its current tool call).`
  }

  /** Terminate a running subagent early (partial results still returned); also cleans up its background processes. */
  stop(subagentId: string): string {
    const record = this.children.get(subagentId)
    if (!record) return `[delegate] unknown subagent '${subagentId}' (use action='list').`
    if (record.status !== 'running' && record.status !== 'queued') return `[delegate] subagent '${subagentId}' has status ${record.status}; only running subagents can be stopped.`
    record.status = 'interrupted'
    record.stopRequested = true
    record.stopCause = 'manual_stop'
    record.autoResume = undefined
    record.nextAttemptAt = undefined
    record.finishedAt = Date.now()
    this.persist(record)
    try { record.controller.abort() } catch { /* ignore */ }
    const provIdStop = record.resumeSpec.subagentProvider
    if (provIdStop && provIdStop !== 'spawn-in-process' && provIdStop !== 'fork-in-process') {
      try { this.ctx.subagents.provider(provIdStop).stop?.(subagentId, 'stopped by parent') } catch { /* ignore */ }
    }
    void this.stopChildProcesses(record.id)
    this.logLine(record, 'stop requested')
    this.emit(record, 'subagent.progress', { text: 'Stop requested; interrupting…', status: 'running' })
    return `[delegate] requested stop for subagent '${subagentId}' (partial result will follow).`
  }

  /** Append instructions to a completed/resumable subagent, continuing the same subagent/session (supports restoring the session from disk after a restart). */
  async continueChild(subagentId: string, message: string, options: DelegateRunOptions = {}): Promise<string> {
    return this.continueChildCore(subagentId, message, options, false)
  }

  private async continueChildCore(subagentId: string, message: string, options: DelegateRunOptions, automatic: boolean): Promise<string> {
    const record = this.children.get(subagentId)
    if (!record) return `[delegate] unknown subagent '${subagentId}' (use action='list').`
    if (record.status === 'running' || record.status === 'queued') return `[delegate] subagent '${subagentId}' has status ${record.status} and cannot be continued.`
    if (!message.trim()) return '[delegate] continue requires message (the next instruction).'
    if (!automatic && this.paused) return '[delegate] delegation is paused (/agents pause); run `/agents resume` before continuing.'
    if (options.parentSessionId && record.parentId && options.parentSessionId !== record.parentId) {
      return `[delegate] subagent '${subagentId}' belongs to session ${record.parentId}; session ${options.parentSessionId} cannot continue it.`
    }
    if (options.toolsets && record.toolsets && options.toolsets.join(',') !== record.toolsets.join(',')) {
      return `[delegate] subagent '${subagentId}' toolset (${record.toolsets.join(',')}) differs from creation time; continue refused.`
    }
    if (!automatic) {
      const budgetError = this.chargeOneshot(options.parentSessionId, 1)
      if (budgetError) return budgetError
    }
    // External provider (e.g. ACP): doesn't use local session events; hand off to provider.continue.
    const extProvId = record.resumeSpec.subagentProvider
    if (extProvId && extProvId !== 'spawn-in-process' && extProvId !== 'fork-in-process') {
      let prov
      try { prov = this.ctx.subagents.provider(extProvId) } catch (e) { return `[delegate] provider '${extProvId}' unavailable: ${String((e as Error)?.message ?? e)}` }
      if (!prov.continue) return `[delegate] provider '${extProvId}' does not support continue`
      record.status = 'running'
      record.controller = new AbortController()
      record.finishedAt = undefined
      record.stopRequested = false
      record.timedOut = false
      record.stopCause = undefined
      if (!automatic) { record.autoResume = undefined; record.nextAttemptAt = undefined }
      this.persist(record)
      this.emit(record, 'subagent.start', { status: 'running', ...(automatic ? { automatic_resume: true } : {}) })
      try {
        const res = await prov.continue({ subagentId: record.id, message: message.trim(), ...(record.parentId ? { parentSessionId: record.parentId } : {}), signal: record.controller.signal })
        const status: ChildStatus = res.status === 'completed' ? 'completed' : res.status === 'stopped' ? 'interrupted' : res.status === 'timeout' ? 'timeout' : res.status === 'failed' ? 'failed' : 'error'
        record.status = status
        record.finishedAt = Date.now()
        record.result = res.text
        if (res.schemaValid !== undefined) record.schemaValid = res.schemaValid
        if (res.schemaErrors?.length) record.schemaErrors = res.schemaErrors
        if (status === 'completed') { record.autoResume = undefined; record.nextAttemptAt = undefined; record.gaveUpReason = undefined }
        else { if (!record.autoFirstStoppedAt) record.autoFirstStoppedAt = record.finishedAt; record.autoDeadlineAt = record.autoFirstStoppedAt + this.autoResumeDeadlineMs }
        this.persist(record)
        this.logLine(record, `continue complete status=${status} chars=${res.text.length}`)
        this.emit(record, 'subagent.complete', { status, summary: res.text.slice(0, 4000), duration_seconds: Math.round((record.finishedAt - record.startedAt) / 1000) })
        this.enqueueSubagentCompletion(record, res.text, automatic)
        return this.applySummaryBudget(res.text)
      } catch (e) {
        record.status = 'failed'
        record.finishedAt = Date.now()
        const text = `[Subagent continue failed] ${String((e as Error)?.message ?? e)}`
        record.result = text
        this.persist(record)
        this.emit(record, 'subagent.complete', { status: 'failed', summary: text })
        this.enqueueSubagentCompletion(record, text, automatic)
        return text
      }
    }
    // post-restart / offline record: load the full event history from sessionPersistence
    if (record.offline) {
      let loaded: Session | undefined
      const live = this.ctx.sessions.get(SessionId(record.id))
      if (live) loaded = live as Session
      else loaded = await this.loadSessionFromDisk(record.id)
      if (!loaded) {
        record.status = 'error'
        record.gaveUpReason = 'session transcript not found on disk; cannot rebuild'
        this.persist(record)
        return `[delegate] cannot restore session transcript for subagent '${subagentId}' (missing on disk).`
      }
      record.session = loaded
      record.offline = false
    }
    record.status = 'running'
    record.controller = new AbortController()
    record.finishedAt = undefined
    record.steerQueue = []
    record.stopRequested = false
    record.timedOut = false
    record.stopCause = undefined
    if (!automatic) {
      record.autoResume = undefined
      record.nextAttemptAt = undefined
    }
    this.persist(record)
    const cfg: DelegationChildConfig = {
      ...(record.resumeSpec.provider ? { provider: record.resumeSpec.provider } : {}),
      ...(record.resumeSpec.model ? { model: record.resumeSpec.model } : {}),
      ...(record.resumeSpec.reasoningEffort !== undefined ? { reasoningEffort: record.resumeSpec.reasoningEffort } : {}),
      ...(record.resumeSpec.toolsets ? { toolsets: record.resumeSpec.toolsets } : {}),
      ...(record.resumeSpec.instructions ? { instructions: record.resumeSpec.instructions } : {}),
      subagentProvider: 'spawn-in-process',
    }
    const leave = this.ctx.sessions.enter(record.session)
    try {
      this.ctx.sessions.announce(record.session)
      this.emit(record, 'subagent.start', { status: 'running', ...(automatic ? { automatic_resume: true } : {}) })
      const tools = this.resolveChildTools(options.toolsets ?? cfg.toolsets ?? options.toolsets, { ...options, allowedTools: options.allowedTools ?? record.resumeSpec.allowedTools }, record.role, record.depth - 1)
      let text = ''
      const pass = await this.runPass(record, message.trim(), tools, cfg)
      text = pass.text
      // late steer merge
      if (!pass.stopped && !pass.timedOut && record.steerQueue.length) {
        const late = record.steerQueue.splice(0).join('\n\n')
        const more = await this.runPass(record, late, tools, cfg)
        text = more.text
        if (more.stopped) { record.status = 'interrupted' } else if (more.timedOut) { record.status = 'timeout' }
      } else if (pass.stopped) record.status = 'interrupted'
      else if (pass.timedOut) record.status = 'timeout'
      else record.status = 'completed'
      // schema validation + one retry (also applies to the continue scenario)
      if (record.outputSchema && record.status === 'completed' && text.trim()) {
        let verdict = validateOutput(text, record.outputSchema)
        if (!verdict.valid) {
          const retry = await this.runPass(record, appendOutputContract(buildRetryMessage(verdict.errors), record.outputSchema), tools, cfg)
          if (retry.text.trim()) text = retry.text
          verdict = validateOutput(text, record.outputSchema)
          if (!verdict.valid) text = `[output_schema validation failed after 1 retry]\n${verdict.errors.map((e) => `- ${e}`).join('\n')}\n\n${text}`
        }
        record.schemaValid = verdict.valid
        record.schemaErrors = verdict.valid ? undefined : verdict.errors
      }
      record.finishedAt = Date.now()
      record.result = text
      if (record.status === 'completed') {
        record.autoResume = undefined
        record.nextAttemptAt = undefined
        record.gaveUpReason = undefined
      } else {
        if (!record.autoFirstStoppedAt) record.autoFirstStoppedAt = record.finishedAt
        record.autoDeadlineAt = record.autoFirstStoppedAt + this.autoResumeDeadlineMs
      }
      this.persist(record)
      this.logLine(record, `continue complete status=${record.status} chars=${text.length}`)
      this.emit(record, 'subagent.complete', { status: record.status, summary: text.slice(0, 4000), duration_seconds: Math.round((record.finishedAt - record.startedAt) / 1000) })
      this.enqueueSubagentCompletion(record, text, automatic)
      return this.applySummaryBudget(text)
    } catch (e) {
      record.status = 'failed'
      record.finishedAt = Date.now()
      const text = `[Subagent continue failed] ${String((e as Error)?.message ?? e)}`
      record.result = text
      if (!record.autoFirstStoppedAt) record.autoFirstStoppedAt = record.finishedAt
      record.autoDeadlineAt = record.autoFirstStoppedAt + this.autoResumeDeadlineMs
      this.persist(record)
      this.emit(record, 'subagent.complete', { status: 'failed', summary: text })
      this.enqueueSubagentCompletion(record, text, automatic)
      return text
    } finally {
      try { await this.stopChildProcesses(record.id) } catch { /* ignore */ }
      try { this.removeWorktree(record) } catch { /* ignore */ }
      leave()
    }
  }

  // ── auto_resume (opt-in; only AUTO_AT/AUTO_ON_BOOT; attempt cap/TTL/parent-session-end supersede) ──
  private giveUpAutoResume(record: ChildRecord, reason: string): void {
    record.autoResume = undefined
    record.nextAttemptAt = undefined
    record.gaveUpReason = reason
    this.persist(record)
    this.emit(record, 'subagent.progress', { text: reason, status: record.status })
  }

  private async parentExists(parentId: string): Promise<boolean> {
    if (this.ctx.sessions.get(SessionId(parentId))) return true
    if (!this.ledgerPath) return false
    const home = dirname(dirname(this.ledgerPath))
    return existsSync(join(home, 'sessions', parentId, 'header.json'))
  }

  private async autoResumeTick(): Promise<void> {
    if (!this.autoResume || this.paused) return
    const now = Date.now()
    for (const record of [...this.children.values()]) {
      if (!record.autoResume) continue
      if (record.status === 'running' || record.status === 'queued') continue
      if (record.autoResume === 'AUTO_AT' && (record.nextAttemptAt ?? 0) > now) continue
      if ((record.autoAttempts ?? 0) >= MAX_AUTO_ATTEMPTS) {
        this.giveUpAutoResume(record, `gave up after ${MAX_AUTO_ATTEMPTS} automatic attempts (last stop: ${record.stopCause ?? record.status})`)
        continue
      }
      const first = record.autoFirstStoppedAt ?? record.finishedAt ?? record.startedAt
      const deadline = record.autoDeadlineAt ?? first + this.autoResumeDeadlineMs
      record.autoDeadlineAt = deadline
      if (this.autoResumeDeadlineMs <= 0 || now > deadline) {
        this.giveUpAutoResume(record, 'gave up: the automatic-resume deadline passed')
        continue
      }
      if (record.parentId && !(await this.parentExists(record.parentId))) {
        record.status = 'superseded'
        record.autoResume = undefined
        record.nextAttemptAt = undefined
        record.gaveUpReason = 'superseded: its parent session ended'
        this.persist(record)
        this.emit(record, 'subagent.progress', { text: record.gaveUpReason, status: 'superseded' })
        continue
      }
      const mode = record.autoResume
      record.autoAttempts = (record.autoAttempts ?? 0) + 1
      if (!record.autoFirstStoppedAt) record.autoFirstStoppedAt = now
      record.autoDeadlineAt = record.autoFirstStoppedAt + this.autoResumeDeadlineMs
      record.autoResume = undefined
      record.nextAttemptAt = undefined
      record.gaveUpReason = undefined
      this.persist(record)
      this.emit(record, 'subagent.progress', { text: `Auto-resume (attempt ${record.autoAttempts}/${MAX_AUTO_ATTEMPTS}; ${mode})`, status: 'running' })
      try {
        await this.continueChildCore(record.id, 'Auto-resume: continue and finish the original task from where it was interrupted.', {
          ...(record.parentId ? { parentSessionId: record.parentId } : {}),
          ...(record.resumeSpec.allowedTools ? { allowedTools: record.resumeSpec.allowedTools } : {}),
        }, true)
      } catch { /* record status set by core */ }
      if (record.status === 'completed') {
        record.autoResume = undefined
        record.nextAttemptAt = undefined
        record.gaveUpReason = undefined
        this.persist(record)
      } else if ((record.autoAttempts ?? 0) >= MAX_AUTO_ATTEMPTS) {
        this.giveUpAutoResume(record, `gave up after ${MAX_AUTO_ATTEMPTS} automatic attempts (last stop: ${record.status})`)
      } else if (Date.now() > deadline) {
        this.giveUpAutoResume(record, 'gave up: the automatic-resume deadline passed')
      } else {
        record.autoResume = 'AUTO_AT'
        record.nextAttemptAt = Date.now() + AUTO_RESUME_RETRY_DELAY_MS
        this.persist(record)
        this.emit(record, 'subagent.progress', { text: `waiting to resume at ${new Date(record.nextAttemptAt).toISOString()} (attempt ${record.autoAttempts + 1} of ${MAX_AUTO_ATTEMPTS})`, status: 'interrupted' })
      }
    }
  }

  /** oneshot quota: consume count subagents at once, refuse past the cap (adapted from Hermes `_oneshot_spawn_budget`). */
  private chargeOneshot(parentSessionId: string | undefined, count: number): string | undefined {
    if (!parentSessionId || this.oneshotMaxChildren <= 0 || count <= 0) return undefined
    const spent = this.oneshotSpent.get(parentSessionId) ?? 0
    if (spent + count > this.oneshotMaxChildren) {
      return (
        `[Subagent quota exhausted] Delegation budget for this session is exhausted (${spent}/${this.oneshotMaxChildren} ` +
        `subagents used; tried to spawn ${count} more; delegation.oneshot_max_children). Do the remaining work ` +
        `yourself in this session — do not delegate further.`
      )
    }
    this.oneshotSpent.set(parentSessionId, spent + count)
    return undefined
  }

  /** Assemble the task's goal/context/output_schema/images into the subagent's first user input (schema as an OUTPUT CONTRACT block). */
  private buildChildPrompt(task: DelegateTask): string {
    let base = task.goal
    if (task.context) base += `\n\n<context>\n${task.context}\n</context>`
    if (task.images?.length) base += `\n\n<images>\n${task.images.join('\n')}\n</images>`
    if (task.output_schema && typeof task.output_schema === 'object') {
      base = appendOutputContract(base, task.output_schema as Record<string, unknown>)
    }
    return base
  }

  private matchesAllowed(name: string, allowed: readonly string[]): boolean {
    for (const a of allowed) {
      if (a === name) return true
      if (a.endsWith('*') && name.startsWith(a.slice(0, -1))) return true
    }
    return false
  }

  /** Resolve tools visible to the subagent: parent session's actual enabled set ∩ requested toolsets − the full blocked list; an orchestrator can keep delegate_task by depth. */
  private resolveChildTools(toolsets: readonly string[] | undefined, options: DelegateRunOptions, role: 'leaf' | 'orchestrator', parentDepth: number): readonly string[] {
    const registered = new Map<string, boolean>()
    for (const tool of this.ctx.tools.list()) {
      let available = true
      try { available = this.ctx.tools.isAvailable(tool.name) } catch { available = true }
      if (available) registered.set(tool.name, true)
    }
    const parentNames = new Set([...registered.keys()].filter((n) => !options.allowedTools || this.matchesAllowed(n, options.allowedTools)))
    let narrowed: Set<string>
    if (!toolsets || toolsets.length === 0) {
      narrowed = new Set(parentNames)
    } else {
      narrowed = new Set<string>()
      for (const name of toolsets) {
        for (const tool of resolveToolset(name)) {
          if (parentNames.has(tool)) narrowed.add(tool)
        }
      }
      if (this.inheritMcpToolsets) {
        for (const name of parentNames) {
          if (name.startsWith('mcp__') || name.startsWith('mcp_')) narrowed.add(name)
        }
      }
    }
    const blocked = new Set(DELEGATE_BLOCKED_TOOLS)
    const childDepth = parentDepth + 1
    if (role === 'orchestrator' && this.maxDepth > 1 && childDepth < this.maxDepth) blocked.delete('delegate_task')
    for (const b of blocked) narrowed.delete(b)
    return [...narrowed]
  }

  /** Summary budget: past `maxSummaryChars`, head+tail truncate + spill the full text to disk + a footer hint. */
  private async applySummaryBudget(summary: string): Promise<string> {
    if (this.maxSummaryChars <= 0 || summary.length <= this.maxSummaryChars) return summary
    const cap = this.maxSummaryChars
    const originalLen = summary.length
    const headBudget = Math.floor(cap * 0.75)
    const tailBudget = cap - headBudget
    let head = summary.slice(0, headBudget)
    let tail = summary.slice(-tailBudget)
    // line-boundary snapping: head truncation point steps back to the previous newline, tail start jumps to the next newline
    const headNl = head.lastIndexOf('\n')
    if (headNl > headBudget * 0.5) head = head.slice(0, headNl)
    const tailNl = tail.indexOf('\n')
    if (tailNl >= 0 && tailNl < tailBudget * 0.5) tail = tail.slice(tailNl + 1)

    const spillPath = await this.spillSummary(summary)
    const footerLines = [
      '',
      '─'.repeat(8) + ' [SUMMARY TRUNCATED] ' + '─'.repeat(8),
      `Showing ${head.length} chars (head) + ${tail.length} chars (tail) of ${originalLen} total — ` +
        `trimmed to protect the parent's context window.`,
    ]
    if (spillPath) {
      footerLines.push(`Full subagent output saved to: ${spillPath}`)
      footerLines.push(
        `To read the omitted middle: read_file path="${spillPath}" offset=${head.split('\n').length + 1} limit=200 ` +
        `(the file is the complete summary; raise/lower offset to page through it).`,
      )
    } else {
      footerLines.push('Full output could not be stored to disk; the head+tail above is all that was preserved.')
    }
    footerLines.push('─'.repeat(37))
    return head + '\n\n[... middle omitted — see footer ...]\n\n' + tail + '\n' + footerLines.join('\n')
  }

  /** Spill the full summary to disk (cache/delegation); returns undefined on failure, still returns head+tail. */
  private async spillSummary(summary: string): Promise<string | undefined> {
    if (!this.cacheDir) return undefined
    try {
      await mkdir(this.cacheDir, { recursive: true })
      const name = `subagent-summary-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`
      const path = join(this.cacheDir, name)
      await writeFile(path, summary, 'utf8')
      return path
    } catch {
      return undefined
    }
  }
}

export default DelegateService

declare module '@deapth/cordis' {
  interface Context {
    delegate: DelegateService
  }
}

export { appendOutputContract, buildRetryMessage, coerceOutputSchema, validateOutput } from './output-schema.ts'
