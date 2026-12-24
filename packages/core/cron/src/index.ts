/**
 * cron scheduler service (`ctx.cron`): periodic tick + schedule parsing + due dispatch + catch_up + CRUD + execution history + cancel.
 * Adapted from Hermes cron/jobs.py + cron/scheduler.py + tools/cronjob_tools.py:
 *   - periodic tick (default 60s, auto-cleaned up with the cordis context lifecycle)
 *   - cross-process single-fire: the tick atomically "claims" due jobs inside withCronLock (advance next_run_at then persist),
 *     then dispatches outside the lock; multiple processes (TUI gateway / resident gateway / CLI) never run the same occurrence twice
 *   - dispatch: no_agent scripts spawn directly (timeout SIGTERM→SIGKILL, AbortSignal cancel); agent tasks call the injected runner
 *   - repeat/once progression: completed accumulates, retired when exhausted / once completed (last_status=completed)
 *   - every execution writes to the SQLite audit db `executions.db` (adapted from Hermes cron/executions.db; including missed / cancelled / timeout), output written to `output/<id>/<ts>.md`; non-local delivery also writes `deliveries.db`
 *   - delivery: deliver=local only persists; non-local applies the wrap_response wrapper then writes `deliveries/<id>/<ts>.md` and calls deliveryHook
 */

import { Context, Service } from '@deapth/cordis'
import '@deapth/execution-subprocess'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  appendExecution,
  listExecutions,
  loadJobs,
  readLatestOutput,
  recordDelivery,
  closeRunningExecutions,
  saveDelivery,
  saveJobs,
  saveJobOutput,
  withCronLock,
} from './store.ts'
import {
  pauseJob,
  removeJob,
  resumeJob,
  updateJob,
  createJob,
  findJob,
  type CreateJobInput,
  type UpdateJobInput,
} from './crud.ts'
import {
  parseSchedule,
  computeNextRun,
  graceSeconds,
  ONESHOT_GRACE_MS,
  DEFAULT_GRACE_MIN_SECONDS,
  DEFAULT_GRACE_MAX_SECONDS,
} from './schedule.ts'
import type { AgentRunner, CronExecution, CronJob, JobRunResult, ParsedSchedule } from './types.ts'

export type { AgentRunner, CronExecution, CronJob, JobRunResult, ParsedSchedule, RepeatBudget, ScheduleKind } from './types.ts'
export { appendExecution, closeRunningExecutions, listExecutions, recordDelivery, executionsDbPath, loadJobs, saveJobs } from './store.ts'
export type { CreateJobInput, UpdateJobInput } from './crud.ts'

/** Cron scheduling provider (registered via plugin API registerCronProvider; defaults to the core built-in local scheduling). */
export interface CronProvider {
  id: string
  name?: string
  /** true means firing is externally hosted (e.g. NAS webhook); the core local tick stops claiming, driven by wake(). */
  externalTrigger?: boolean
  /** local=core local tick; external=external trigger; hybrid=local tick continues + external wake also usable. */
  mode?: 'local' | 'external' | 'hybrid'
  /** Called after task create/update/next-fire-time advance: the provider can arm a one-shot trigger externally. */
  arm?: (job: CronJob) => void | Promise<void>
  /** Called on task delete/disable: release the external trigger. */
  disarm?: (jobId: string) => void | Promise<void>
  /** Called when the core claims and starts executing a task. */
  onFired?: (job: CronJob) => void | Promise<void>
}

export interface CronServiceConfig {
  /** cron storage directory (default `~/.deapth/cron`). */
  dir: string
  /** tick interval in seconds; default 60. */
  tickIntervalSeconds?: number
  /** Global miss-catchup default; a task's own catch_up field wins. Default true. */
  catchUpMissed?: boolean
  /** no_agent script timeout in seconds; default 3600. */
  scriptTimeoutSeconds?: number
  /** Seconds after the timeout SIGTERM before forcing SIGKILL (cleans up orphans ignoring SIGTERM); default 5. */
  scriptKillGraceSeconds?: number
  /** catch-up grace window lower bound (seconds); default 120. */
  graceMinSeconds?: number
  /** catch-up grace window upper bound (seconds); default 7200. */
  graceMaxSeconds?: number
  /** One-shot task expiry grace (seconds, retired as missed past it); default 120. */
  oneshotGraceSeconds?: number
}

export interface CronChangeEvent {
  type: 'created' | 'updated' | 'paused' | 'resumed' | 'removed' | 'started' | 'finished'
  jobId?: string
}

export class CronService extends Service {
  static inject = ['subprocess'] as const
  private readonly dir: string
  private tickMs: number
  private catchUpMissed: boolean
  private scriptTimeoutMs: number
  private scriptKillGraceMs: number
  private graceMinSeconds: number
  private graceMaxSeconds: number
  private oneshotGraceMs: number
  private armTimer(): void {
    if (this.tickTimer) { clearInterval(this.tickTimer); this.tickTimer = undefined }
    this.tickTimer = setInterval(() => {
      void this.tick().catch((error) => {
        try { this.ctx.logger?.error?.('cron tick failed: %s', (error as Error)?.message ?? error) } catch { /* ctx may already be disposed */ }
      })
    }, this.tickMs)
  }

  /** Hot-apply cron.* config (called by gateway applyRuntimeConfig). */
  updateRuntimeConfig(patch: { tickIntervalSeconds?: number; catchUpMissed?: boolean; scriptTimeoutSeconds?: number; scriptKillGraceSeconds?: number; graceMinSeconds?: number; graceMaxSeconds?: number; oneshotGraceSeconds?: number }): void {
    if (patch.tickIntervalSeconds !== undefined && Number.isFinite(Number(patch.tickIntervalSeconds))) {
      const next = Math.max(1, Number(patch.tickIntervalSeconds)) * 1000
      if (next !== this.tickMs) { this.tickMs = next; this.armTimer() }
    }
    if (patch.catchUpMissed !== undefined) this.catchUpMissed = patch.catchUpMissed === true
    if (patch.scriptTimeoutSeconds !== undefined && Number.isFinite(Number(patch.scriptTimeoutSeconds))) this.scriptTimeoutMs = Math.max(1, Number(patch.scriptTimeoutSeconds)) * 1000
    if (patch.scriptKillGraceSeconds !== undefined && Number.isFinite(Number(patch.scriptKillGraceSeconds))) this.scriptKillGraceMs = Math.max(0, Number(patch.scriptKillGraceSeconds) * 1000)
    if (patch.graceMinSeconds !== undefined && Number.isFinite(Number(patch.graceMinSeconds))) this.graceMinSeconds = Math.max(0, Number(patch.graceMinSeconds))
    if (patch.graceMaxSeconds !== undefined && Number.isFinite(Number(patch.graceMaxSeconds))) this.graceMaxSeconds = Math.max(0, Number(patch.graceMaxSeconds))
    if (patch.oneshotGraceSeconds !== undefined && Number.isFinite(Number(patch.oneshotGraceSeconds))) this.oneshotGraceMs = Math.max(0, Number(patch.oneshotGraceSeconds) * 1000)
  }

  /** running jobId → AbortController (cancel support). */
  private readonly running = new Map<string, AbortController>()
  private agentRunner: AgentRunner | null = null
  private changeHook: ((ev: CronChangeEvent) => void) | undefined
  private deliveryHook: ((job: CronJob, text: string) => void) | undefined
  private provider: CronProvider | null = null
  private modelResolver: (() => { provider?: string; model?: string }) | undefined
  private readonly progressThrottle = new Map<string, { stage: string; at: number }>()
  private tickTimer?: ReturnType<typeof setInterval>

  constructor(ctx: Context, config: CronServiceConfig) {
    super(ctx, 'cron')
    this.dir = config.dir
    this.tickMs = (config.tickIntervalSeconds ?? 60) * 1000
    this.catchUpMissed = config.catchUpMissed ?? true
    this.scriptTimeoutMs = (config.scriptTimeoutSeconds ?? 3600) * 1000
    this.scriptKillGraceMs = Math.max(0, (config.scriptKillGraceSeconds ?? 5) * 1000)
    this.graceMinSeconds = config.graceMinSeconds ?? DEFAULT_GRACE_MIN_SECONDS
    this.graceMaxSeconds = config.graceMaxSeconds ?? DEFAULT_GRACE_MAX_SECONDS
    this.oneshotGraceMs = Math.max(0, (config.oneshotGraceSeconds ?? ONESHOT_GRACE_MS / 1000) * 1000)
    this.armTimer()
    this.ctx.effect(() => {
      return () => {
        if (this.tickTimer) { clearInterval(this.tickTimer); this.tickTimer = undefined }
        // process exit / service dispose: cancel in-flight tasks so they don't keep running on an invalidated ctx (inactive-context errors) or leave a running zombie state
        for (const ac of this.running.values()) {
          try { ac.abort() } catch { /* ignore */ }
        }
      }
    })
  }

  /** Register a scheduling provider (later registration overrides; disposer restores the previous/builtin local scheduling). */
  registerProvider(provider: CronProvider): () => void {
    const id = String(provider?.id ?? '').trim()
    if (!id) throw new Error('cron provider requires an id')
    const prev = this.provider
    this.provider = provider
    return () => { if (this.provider === provider) this.provider = prev }
  }

  providerId(): string { return this.provider?.id ?? 'builtin-local' }

  private callProvider(fn: (p: CronProvider) => void | Promise<void> | undefined): void {
    const p = this.provider
    if (!p) return
    try { void Promise.resolve(fn(p)).catch((e) => { try { this.ctx.logger?.warn?.('cron provider hook failed: %s', (e as Error)?.message ?? e) } catch { /* ignore */ } }) } catch { /* a provider exception doesn't affect core scheduling */ }
  }

  /** Storage root directory (where output/deliveries/executions live). */
  get rootDir(): string {
    return this.dir
  }

  /** Inject the agent task dispatch callback (no_agent script tasks spawn directly, bypassing this callback). */
  setAgentRunner(runner: AgentRunner): void {
    this.agentRunner = runner
  }

  /** Task/execution state-change callback (the gateway uses it to push `cron.changed` events). */
  setChangeHook(hook: ((ev: CronChangeEvent) => void) | undefined): void {
    this.changeHook = hook
  }

  /** Delivery callback (called on non-local delivery; the gateway can turn it into a notification event). */
  setDeliveryHook(hook: ((job: CronJob, text: string) => void) | undefined): void {
    this.deliveryHook = hook
  }

  /** Inject a "primary agent's current provider/model" resolver: grabbed and locked when creating/updating pinned tasks. */
  setMainModelResolver(resolver: (() => { provider?: string; model?: string }) | undefined): void {
    this.modelResolver = resolver
  }

  private resolvePinned(input: { pinned?: boolean; provider?: string | null; model?: string | null }): { provider?: string | null; model?: string | null } {
    if (input.pinned !== true) return {}
    if (input.model) return { provider: input.provider ?? null, model: input.model }
    try {
      const cur = this.modelResolver?.()
      return { provider: cur?.provider ?? input.provider ?? null, model: cur?.model ?? input.model ?? null }
    } catch {
      return { provider: input.provider ?? null, model: input.model ?? null }
    }
  }

  /** Report the run stage (tool name / thinking / responding), throttled into jobs.json's current_stage for status display. */
  async reportProgress(jobId: string, stage: string | null): Promise<void> {
    if (stage === null) {
      this.progressThrottle.delete(jobId)
      await this.patchJob(jobId, (j) => { j.current_stage = null; j.progress_at = null })
      return
    }
    const now = Date.now()
    const prev = this.progressThrottle.get(jobId)
    if (prev && prev.stage === stage && now - prev.at < 1500) return
    this.progressThrottle.set(jobId, { stage, at: now })
    await this.patchJob(jobId, (j) => { j.current_stage = stage; j.progress_at = now })
  }

  /** Recover zombie running (process dead or no progress for 10+ minutes): called by tick / status / gateway. Returns the count cleaned up. */
  async recoverStale(): Promise<number> {
    const now = Date.now()
    const STALE_MS = 10 * 60 * 1000
    const recovered: CronJob[] = []
    await withCronLock(this.dir, () => {
      const jobs = loadJobs(this.dir)
      let dirty = false
      for (const job of jobs) {
        if (job.last_status !== 'running' || this.running.has(job.id)) continue
        const hasPid = typeof job.last_pid === 'number' && job.last_pid > 0
        const pidDead = hasPid && !CronService.isPidAlive(job.last_pid)
        const tooOld = now - (job.progress_at ?? job.last_run_at ?? 0) > STALE_MS
        if (!(pidDead || tooOld)) continue
        job.last_status = 'error'
        job.last_error = 'stale running state recovered (process exited before finishing)'
        job.current_stage = null
        job.progress_at = null
        job.last_pid = null
        if (job.schedule_kind === 'once') { job.enabled = false; job.next_run_at = null }
        recovered.push({ ...job })
        dirty = true
      }
      if (dirty) saveJobs(this.dir, jobs)
    })
    for (const job of recovered) {
      closeRunningExecutions(this.dir, job.id, 'error', 'stale running state recovered')
      appendExecution(this.dir, {
        id: `exec_${randomBytes(4).toString('hex')}`, jobId: job.id, jobName: job.name, trigger: 'schedule',
        startedAt: job.last_run_at ?? now, finishedAt: now, status: 'error', error: 'stale running state recovered',
      })
      this.notify({ type: 'updated', jobId: job.id })
    }
    return recovered.length
  }

  private notify(ev: CronChangeEvent): void {
    try {
      this.changeHook?.(ev)
    } catch {
      /* a notify failure doesn't affect scheduling */
    }
  }

  isRunning(jobId: string): boolean {
    return this.running.has(jobId)
  }

  /** List all scheduled tasks (including disabled; for `/cron` and diagnostics). */
  listJobs(): CronJob[] {
    return loadJobs(this.dir)
  }

  getJob(ref: string): CronJob | undefined {
    return findJob(loadJobs(this.dir), ref)
  }

  // ── CRUD (cross-process lock + change notification) ──────────────────────

  async create(input: CreateJobInput): Promise<{ ok: boolean; job?: CronJob; error?: string; message?: string }> {
    const pinnedInfo = this.resolvePinned(input)
    const r = await createJob(this.dir, { ...input, ...pinnedInfo })
    if (r.ok) { this.notify({ type: 'created', jobId: r.job.id }); this.callProvider((p) => p.arm?.(r.job)) }
    return r.ok ? { ok: true, job: r.job, message: `Created cron job '${r.job.name}' (${r.job.id}), schedule '${r.job.schedule}'.` } : { ok: false, error: r.error }
  }

  async update(ref: string, patch: UpdateJobInput): Promise<{ ok: boolean; job?: CronJob; error?: string; message?: string }> {
    const pinnedInfo = this.resolvePinned(patch)
    const r = await updateJob(this.dir, ref, { ...patch, ...pinnedInfo })
    if (r.ok) this.notify({ type: 'updated', jobId: r.job?.id })
    return r
  }

  async pause(ref: string): Promise<{ ok: boolean; job?: CronJob; error?: string; message?: string }> {
    const r = await pauseJob(this.dir, ref)
    if (r.ok) this.notify({ type: 'paused', jobId: r.job?.id })
    return r
  }

  async resume(ref: string): Promise<{ ok: boolean; job?: CronJob; error?: string; message?: string }> {
    const r = await resumeJob(this.dir, ref)
    if (r.ok) this.notify({ type: 'resumed', jobId: r.job?.id })
    return r
  }

  async remove(ref: string): Promise<{ ok: boolean; job?: CronJob; error?: string; message?: string }> {
    const r = await removeJob(this.dir, ref)
    if (r.ok) {
      // cancel in-flight execution before deleting
      void this.cancel(ref)
      this.notify({ type: 'removed', jobId: r.job?.id })
      if (r.job?.id) this.callProvider((p) => p.disarm?.(r.job!.id))
    }
    return r
  }

  history(opts: { jobId?: string; ref?: string; limit?: number } = {}): CronExecution[] {
    const id = opts.jobId ?? (opts.ref ? this.getJob(opts.ref)?.id : undefined) ?? (opts.ref ?? undefined)
    return listExecutions(this.dir, { ...(id ? { jobId: id } : {}), ...(opts.limit ? { limit: opts.limit } : {}) })
  }

  latestOutput(ref: string): string | null {
    const job = this.getJob(ref)
    return job ? readLatestOutput(this.dir, job.id) : null
  }

  /** Run once immediately (manual trigger, doesn't affect the schedule; returns an execution summary). */
  async runNow(ref: string, opts: { signal?: AbortSignal } = {}): Promise<{ ok: boolean; status?: string; error?: string; message: string; output?: string }> {
    const job = this.getJob(ref)
    if (!job) return { ok: false, error: `Cron job '${ref}' not found.`, message: `Cron job '${ref}' not found.` }
    if (this.running.has(job.id)) return { ok: false, error: 'Job is already running.', message: `Cron job '${job.name}' is already running.` }
    const res = await this.dispatch(job, 'manual', opts.signal)
    if (res.status === 'ok') {
      return { ok: true, status: 'ok', message: `Ran cron job '${job.name}' (${job.id}): ok.`, ...(res.output ? { output: res.output } : {}) }
    }
    return { ok: false, status: res.status, error: res.error ?? res.status, message: `Ran cron job '${job.name}' (${job.id}): ${res.status}${res.error ? ` — ${res.error}` : ''}` }
  }

  private static isPidAlive(pid: number | null | undefined): boolean {
    if (!pid || !Number.isInteger(pid) || pid <= 0) return false
    try {
      process.kill(pid, 0)
      return true
    } catch (e) {
      return (e as NodeJS.ErrnoException)?.code === 'EPERM'
    }
  }

  private cancelMarker(jobId: string): string {
    return join(this.dir, `.cancel-${jobId}`)
  }

  /**
   * Cancel an in-flight execution; if no task is running in this process but the job state is stuck at running
   * (a zombie left by a killed process), immediately clear the state to cancelled and append an execution record.
   */
  async cancel(ref: string): Promise<{ ok: boolean; message: string }> {
    const job = this.getJob(ref)
    const id = job?.id ?? ref
    const ac = this.running.get(id)
    if (ac) {
      ac.abort()
      return { ok: true, message: `Cancelled running cron job '${job?.name ?? id}' (${id}).` }
    }
    if (job && job.last_status === 'running') {
      const now = Date.now()
      const hasPid = typeof job.last_pid === 'number' && job.last_pid > 0
      const alive = hasPid ? CronService.isPidAlive(job.last_pid) : now - (job.last_run_at ?? 0) <= 10 * 60 * 1000
      if (alive) {
        // another process (TUI gateway / another terminal) is running it: write a cross-process cancel marker; dispatch aborts once it polls it
        try {
          writeFileSync(this.cancelMarker(id), String(now), 'utf8')
          return { ok: true, message: `Cancel requested for running cron job '${job.name}' (${id}); the owning process will abort within ~1s.` }
        } catch { /* fall back to clearing state if writing the marker fails */ }
      }
      await this.patchJob(id, (j) => {
        j.last_status = 'cancelled'
        j.last_error = 'cancelled (stale running state cleared manually)'
        j.current_stage = null
        j.progress_at = null
        if (j.schedule_kind === 'once') {
          j.enabled = false
          j.next_run_at = null
        }
      })
      closeRunningExecutions(this.dir, id, 'cancelled', 'stale running state cleared manually')
      appendExecution(this.dir, {
        id: `exec_${randomBytes(4).toString('hex')}`,
        jobId: id,
        jobName: job.name,
        trigger: 'manual',
        startedAt: job.last_run_at ?? now,
        finishedAt: now,
        status: 'cancelled',
        error: 'stale running state cleared manually',
      })
      this.notify({ type: 'updated', jobId: id })
      return { ok: true, message: `Cleared stale running state for '${job.name}' (${id}); marked cancelled.` }
    }
    return { ok: false, message: `Cron job '${job?.name ?? ref}' is not running.` }
  }

  /** External-trigger wake (cron webhook / NAS): run once by job refs or due tasks; the core entry point for external mode. */
  async wake(refs?: string[]): Promise<{ ok: boolean; count: number; errors: string[] }> {
    const now = Date.now()
    const errors: string[] = []
    const claimed: CronJob[] = []
    const jobs = loadJobs(this.dir)
    const selected: CronJob[] = []
    if (refs && refs.length) {
      for (const ref of refs) { const j = findJob(jobs, ref); if (j) selected.push(j); else errors.push(`job '${ref}' not found`) }
    } else {
      for (const j of jobs) if (j.enabled !== false && typeof j.next_run_at === 'number' && j.next_run_at <= now) selected.push(j)
    }
    let dirty = false
    for (const job of selected) {
      if (job.enabled === false) { errors.push(`job '${job.id}' is disabled`); continue }
      const schedule = this.safeParse(job)
      if (schedule === null) { errors.push(`job '${job.id}' has invalid schedule`); continue }
      const nextRun = computeNextRun(schedule, now, job.timezone ?? undefined)
      const claimedJob: CronJob = { ...job, next_run_at: nextRun, last_run_at: now }
      job.next_run_at = nextRun
      job.last_run_at = now
      dirty = true
      claimed.push(claimedJob)
    }
    if (dirty) saveJobs(this.dir, jobs)
    for (const job of claimed) {
      this.callProvider((p) => p.arm?.(job))
      this.callProvider((p) => p.onFired?.(job))
      void this.dispatch(job, 'schedule').catch((e) => { this.ctx.logger?.error?.('cron wake dispatch failed: %s', (e as Error)?.message ?? e) })
    }
    return { ok: errors.length === 0, count: claimed.length, errors }
  }

  // ── scheduling tick (cross-process single-fire) ────────────────────────

  /**
   * Scan due tasks and dispatch them; returns the number of tasks claimed this round.
   * Key: "claim" inside withCronLock — advance next_run_at to the next occurrence (or null) and persist,
   * then dispatch outside the lock. So when multiple processes tick concurrently, the same occurrence is claimed by only one process.
   */
  async tick(): Promise<number> {
    // external mode: scheduling triggers are handled by the provider / external webhook, the local tick doesn't claim tasks
    if (this.provider?.externalTrigger === true || this.provider?.mode === 'external') return 0
    // global emergency stop (`deapth pause`): pause scheduling when states/paused.json exists (don't claim due tasks)
    try {
      if (existsSync(join(this.dir, '..', 'states', 'paused.json'))) return 0
    } catch { /* ignore */ }
    const now = Date.now()
    const claimed: CronJob[] = []
    const missed: CronJob[] = []
    const staleJobs: CronJob[] = []

    await withCronLock(this.dir, () => {
      const jobs = loadJobs(this.dir)
      let dirty = false
      const STALE_RUNNING_MS = 10 * 60 * 1000
      for (const job of jobs) {
        // zombie running recovery: the last process exited mid-execution (no terminal state written back) → mark error and record an unknown execution if not finished within 10 minutes
        const pidDead = typeof job.last_pid === 'number' && job.last_pid > 0 && !CronService.isPidAlive(job.last_pid)
        if (job.last_status === 'running' && !this.running.has(job.id) && (pidDead || now - (job.last_run_at ?? 0) > STALE_RUNNING_MS)) {
          job.last_status = 'error'
          job.last_error = 'stale running state recovered (process exited before finishing)'
          job.current_stage = null
          job.progress_at = null
          job.last_pid = null
          if (job.schedule_kind === 'once') {
            job.enabled = false
            job.next_run_at = null
          }
          staleJobs.push({ ...job })
          dirty = true
          continue
        }
        if (this.isTerminal(job)) continue
        if (!job.enabled) continue
        const schedule = this.safeParse(job)
        if (schedule === null) continue

        let next = job.next_run_at
        if (next === null && (schedule.kind === 'interval' || schedule.kind === 'cron')) {
          next = computeNextRun(schedule, now, job.timezone ?? undefined)
          if (next !== null) {
            job.next_run_at = next
            dirty = true
          } else {
            continue
          }
        }
        if (next === null || next > now) continue

        const latenessMs = now - next
        if (schedule.kind === 'once') {
          if (latenessMs > this.oneshotGraceMs) {
            job.enabled = false
            job.next_run_at = null
            job.last_status = 'missed'
            missed.push({ ...job })
            dirty = true
            continue
          }
          // claim: a one-shot task isn't rescheduled after firing
          const claimedJob: CronJob = { ...job, next_run_at: null }
          Object.assign(job, { next_run_at: null, last_run_at: now })
          claimed.push(claimedJob)
          dirty = true
          continue
        }

        // recurring task: later than the grace window → catch_up backfill or fast-forward skip
        if (latenessMs > graceSeconds(schedule, this.graceMinSeconds, this.graceMaxSeconds) * 1000) {
          if (!(job.catch_up ?? this.catchUpMissed)) {
            job.next_run_at = computeNextRun(schedule, now, job.timezone ?? undefined)
            dirty = true
            continue
          }
          // catch_up: backfill once, next pushed directly past now
        }
        const nextRun = computeNextRun(schedule, now, job.timezone ?? undefined)
        const claimedJob: CronJob = { ...job, next_run_at: nextRun }
        // claim: advance next_run_at first (cross-process mutual exclusion relies on this atomic write)
        job.next_run_at = nextRun
        if (nextRun === null) {
          job.last_status = 'error'
          job.last_error = 'failed to compute next run for recurring schedule'
        }
        job.last_run_at = now
        dirty = true
        claimed.push(claimedJob)
      }
      if (dirty) saveJobs(this.dir, jobs)
    })

    for (const job of staleJobs) {
      appendExecution(this.dir, {
        id: `exec_${randomBytes(4).toString('hex')}`,
        jobId: job.id,
        jobName: job.name,
        trigger: 'schedule',
        startedAt: job.last_run_at ?? now,
        finishedAt: now,
        status: 'error',
        error: 'stale running state recovered',
      })
      this.notify({ type: 'updated', jobId: job.id })
    }

    for (const job of missed) {
      appendExecution(this.dir, {
        id: `exec_${randomBytes(4).toString('hex')}`,
        jobId: job.id,
        jobName: job.name,
        trigger: 'schedule',
        startedAt: now,
        finishedAt: now,
        status: 'missed',
        error: 'one-shot expired past grace window',
      })
      this.notify({ type: 'updated', jobId: job.id })
    }

    for (const job of claimed) {
      this.callProvider((p) => p.arm?.(job))
      this.callProvider((p) => p.onFired?.(job))
      void this.dispatch(job, 'schedule').catch((e) => {
        this.ctx.logger?.error?.('cron dispatch failed: %s', (e as Error)?.message ?? e)
      })
    }
    return claimed.length
  }

  private isTerminal(job: CronJob): boolean {
    return job.last_status === 'completed' || job.last_status === 'missed'
  }

  private safeParse(job: CronJob): ParsedSchedule | null {
    try {
      return parseSchedule(job.schedule)
    } catch {
      return null
    }
  }

  // ── dispatch ───────────────────────────────────────────────────────────

  private async dispatch(
    job: CronJob,
    trigger: 'schedule' | 'manual',
    externalSignal?: AbortSignal,
  ): Promise<{ status: string; error?: string; output?: string }> {
    if (this.running.has(job.id)) return { status: 'skipped', error: 'already running' }
    // cross-process run lease: only one process may run the same job at a time (atomic mkdir lock + pid liveness/stale check)
    const runLock = join(this.dir, `.run-${job.id}.lock`)
    try {
      mkdirSync(runLock)
      writeFileSync(join(runLock, 'pid'), String(process.pid), 'utf8')
    } catch {
      let holder = 0
      try { holder = Number(readFileSync(join(runLock, 'pid'), 'utf8')) || 0 } catch { holder = 0 }
      const alive = holder > 0 && (() => { try { process.kill(holder, 0); return true } catch (e) { return (e as NodeJS.ErrnoException)?.code === 'EPERM' } })()
      if (alive) return { status: 'skipped', error: `already running in process ${holder}` }
      try { rmSync(runLock, { recursive: true, force: true }); mkdirSync(runLock); writeFileSync(join(runLock, 'pid'), String(process.pid), 'utf8') } catch { /* skip if preemption fails */ }
    }
    const releaseRunLock = () => { try { rmSync(runLock, { recursive: true, force: true }) } catch { /* ignore */ } }
    const ac = new AbortController()
    if (externalSignal) {
      if (externalSignal.aborted) ac.abort()
      else externalSignal.addEventListener('abort', () => ac.abort(), { once: true })
    }
    this.running.set(job.id, ac)
    // cross-process cancel: poll the cancel-marker file (written by the CLI / another gateway)
    const marker = this.cancelMarker(job.id)
    try { rmSync(marker, { force: true }) } catch { /* ignore */ }
    const cancelPoll = setInterval(() => {
      try {
        if (existsSync(marker)) ac.abort()
      } catch { /* ignore */ }
    }, 500)
    cancelPoll.unref?.()
    const startedAt = Date.now()
    let status: CronExecution['status'] = 'ok'
    let error: string | undefined
    let output = ''

    const execId = `exec_${randomBytes(4).toString('hex')}`
    await this.patchJob(job.id, (j) => {
      j.last_run_at = startedAt
      j.last_status = 'running'
      j.last_error = null
      j.current_stage = 'starting'
      j.progress_at = startedAt
      j.last_pid = process.pid
    })
    // persist a running execution record first, so history/status can see the in-progress task
    appendExecution(this.dir, {
      id: execId, jobId: job.id, jobName: job.name, trigger,
      startedAt, finishedAt: startedAt, status: 'running',
    })
    this.notify({ type: 'started', jobId: job.id })

    try {
      let result: JobRunResult
      if (job.no_agent && job.script) {
        result = await this.runScript(job, ac.signal)
      } else if (this.agentRunner) {
        result = await this.agentRunner(job, { signal: ac.signal })
      } else {
        result = { success: false, status: 'error', error: 'agent runner unavailable: start the gateway/runtime to execute agent cron jobs (or use no_agent=true with script)' }
      }
      output = result.output ?? ''
      if (ac.signal.aborted) {
        status = 'cancelled'
      } else if (result.success) {
        status = result.status === 'ok' || !result.status ? 'ok' : (result.status as CronExecution['status'])
      } else {
        status = result.status === 'timeout' ? 'timeout' : 'error'
        error = result.error ?? 'job failed'
      }
      if (output.trim()) {
        saveJobOutput(this.dir, job.id, output)
        this.deliver(job, output, status === 'ok')
      }
    } catch (e) {
      if (ac.signal.aborted) {
        status = 'cancelled'
      } else {
        status = 'error'
        error = String((e as Error)?.message ?? e)
      }
    } finally {
      this.running.delete(job.id)
      clearInterval(cancelPoll)
      try { rmSync(marker, { force: true }) } catch { /* ignore */ }
      releaseRunLock()
    }

    const finishedAt = Date.now()
    await this.finishRun(job.id, { status, error, trigger })
    appendExecution(this.dir, {
      id: execId,
      jobId: job.id,
      jobName: job.name,
      trigger,
      startedAt,
      finishedAt,
      status,
      ...(error ? { error } : {}),
      outputChars: output.length,
    })
    this.progressThrottle.delete(job.id)
    return { status, ...(error ? { error } : {}), ...(output ? { output } : {}) }
  }

  /** Delivery: deliver=local only writes output; non-local applies wrap_response, writes deliveries and calls deliveryHook. */
  private deliver(job: CronJob, output: string, success: boolean): void {
    const target = success ? (job.deliver || 'local') : (job.failure_deliver || job.deliver || 'local')
    if (!target || target === 'local') return
    const wrap = job.wrap_response !== 'off'
    const text = wrap
      ? `Cronjob Response: ${job.name}\n(job_id: ${job.id})\n\n${output}\n\nTo stop or manage this job, use /cron or the cronjob_manage tool (job_id: ${job.id}).`
      : output
    const path = saveDelivery(this.dir, job.id, text)
    recordDelivery(this.dir, {
      id: `dlv_${randomBytes(4).toString('hex')}`,
      jobId: job.id,
      jobName: job.name,
      target,
      createdAt: Date.now(),
      status: 'stored',
      contentChars: text.length,
      ...(path ? { path } : {}),
    })
    try {
      this.deliveryHook?.(job, text)
    } catch {
      /* a delivery-callback failure doesn't matter */
    }
  }

  /** Post-execution task state update (in-lock read-modify-write): repeat budget / once / terminal. */
  private async finishRun(jobId: string, info: { status: string; error?: string; trigger: string }): Promise<void> {
    let changed = false
    await this.patchJob(jobId, (job) => {
      changed = true
      const now = Date.now()
      job.last_run_at = job.last_run_at ?? now
      job.last_error = info.status === 'ok' ? null : (info.error ?? info.status)
      job.current_stage = null
      job.progress_at = null
      job.last_pid = null
      const completed = (job.repeat?.completed ?? 0) + 1
      const times = job.repeat?.times ?? null
      job.repeat = { times, completed }
      if (job.schedule_kind === 'once') {
        job.next_run_at = null
        job.enabled = false
        job.last_status = info.status === 'ok' ? 'completed' : info.status === 'error' ? 'error' : info.status
        return
      }
      const exhausted = times !== null && completed >= times
      if (exhausted) {
        job.next_run_at = null
        job.last_status = info.status !== 'error' ? (info.status === 'ok' ? 'completed' : info.status) : 'error'
        return
      }
      job.last_status = info.status
    })
    if (changed) this.notify({ type: 'finished', jobId })
  }

  /** Read-modify-write a single job's runtime fields inside the lock. */
  private async patchJob(jobId: string, fn: (job: CronJob) => void): Promise<void> {
    try {
      await withCronLock(this.dir, () => {
        const jobs = loadJobs(this.dir)
        const job = jobs.find((j) => j.id === jobId)
        if (!job) return
        fn(job)
        saveJobs(this.dir, jobs)
      })
    } catch (e) {
      try { this.ctx.logger?.warn?.('cron state update failed for %s: %s', jobId, (e as Error)?.message ?? e) } catch { /* ctx may already be disposed */ }
    }
  }

  /** Run a no_agent script task: ctx.subprocess (process group) + timeout/cancel + captured output. */
  private runScript(job: CronJob, signal: AbortSignal): Promise<JobRunResult> {
    return new Promise((resolve) => {
      let out = ''
      let settled = false
      let timedOut = false
      let killedBySignal = false
      const finish = (res: JobRunResult) => {
        if (settled) return
        settled = true
        resolve(res)
      }
      let handle: ReturnType<typeof this.ctx.subprocess.spawn>
      try {
        handle = this.ctx.subprocess.spawn({
          command: job.script!,
          shell: true,
          ...(job.workdir ? { cwd: job.workdir } : {}),
          detached: process.platform !== 'win32',
          stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', windowsHide: true,
          meta: { service: 'cron', jobId: job.id },
        })
      } catch (e) {
        finish({ success: false, status: 'error', error: `spawn failed: ${String((e as Error)?.message ?? e)}` })
        return
      }
      const stop = () => { void handle.terminate({ graceMs: this.scriptKillGraceMs }).catch(() => {}) }
      const timeout = setTimeout(() => { timedOut = true; stop() }, this.scriptTimeoutMs)
      timeout.unref?.()
      const onAbort = () => { killedBySignal = true; stop() }
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
      handle.onEvent((ev) => {
        if (ev.type === 'stdout' || ev.type === 'stderr') {
          if (out.length < 1_000_000) out += ev.chunk.toString()
        }
      })
      void handle.wait().then((exit) => {
        clearTimeout(timeout)
        signal.removeEventListener('abort', onAbort)
        if (exit.error) return finish({ success: false, status: 'error', error: `script error: ${exit.error}`, output: out })
        if (timedOut) return finish({ success: false, status: 'timeout', error: `script timed out after ${this.scriptTimeoutMs / 1000}s`, output: out })
        if (killedBySignal || signal.aborted) return finish({ success: false, status: 'cancelled', error: 'cancelled', output: out })
        if (exit.code === 0) return finish({ success: true, status: 'ok', output: out })
        finish({ success: false, status: 'error', error: `script exited ${exit.code ?? exit.signal ?? 'unknown'}`, output: out })
      })
    })
  }
}

export default CronService

declare module '@deapth/cordis' {
  interface Context {
    cron: CronService
  }
}
