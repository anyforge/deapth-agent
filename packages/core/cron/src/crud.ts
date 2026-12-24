/**
 * cron job CRUD (pure data layer, all serialized through withCronLock; shared by tools / CLI / gateway).
 * Scheduling fires via CronService.tick; this only does validation, normalization, read-modify-write, and next_run_at computation.
 */

import { randomBytes } from 'node:crypto'
import { loadJobs, saveJobs, withCronLock } from './store.ts'
import { parseSchedule, computeNextRun } from './schedule.ts'
import type { CronJob, ParsedSchedule } from './types.ts'

export interface CreateJobInput {
  name?: string
  prompt?: string
  schedule: string
  repeat?: number | null
  deliver?: string
  failure_deliver?: string | null
  skills?: string[]
  script?: string | null
  monitor?: string | null
  no_agent?: boolean
  context_from?: string[] | null
  continuity?: boolean
  enabled_toolsets?: string[] | null
  workdir?: string | null
  workspace_id?: string | null
  timezone?: string | null
  attach_to_session?: boolean
  catch_up?: boolean
  wrap_response?: 'on' | 'off' | null
  pinned?: boolean
  provider?: string | null
  model?: string | null
}

export type UpdateJobInput = Partial<Omit<CreateJobInput, 'provider' | 'model'>> & {
  provider?: string | null
  model?: string | null
}

export interface JobRefResult {
  ok: boolean
  job?: CronJob
  error?: string
  message?: string
}

function newJobId(): string {
  return `job_${randomBytes(6).toString('hex')}`
}

function safeParse(schedule: string): { parsed?: ParsedSchedule; error?: string } {
  try {
    const parsed = parseSchedule(schedule)
    return { parsed }
  } catch (e) {
    return { error: String((e as Error)?.message ?? e) }
  }
}

function initialNextRun(parsed: ParsedSchedule, now: number, timezone?: string | null): number | null {
  if (parsed.kind === 'once') return parsed.runAt ?? null
  try {
    return computeNextRun(parsed, now, timezone ?? undefined)
  } catch {
    return null
  }
}

export function findJob(jobs: CronJob[], ref: string): CronJob | undefined {
  const q = String(ref ?? '').trim()
  if (!q) return undefined
  const exact = jobs.find((j) => j.id === q)
  if (exact) return exact
  const byName = jobs.find((j) => (j.name ?? '').toLowerCase() === q.toLowerCase())
  if (byName) return byName
  const byPrefix = jobs.filter((j) => j.id.startsWith(q))
  if (byPrefix.length === 1) return byPrefix[0]
  return undefined
}

export function normalizeTimeZone(tz: unknown): string | null {
  if (typeof tz !== 'string' || !tz.trim()) return null
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() })
    return tz.trim()
  } catch {
    return undefined as unknown as null // signal invalid
  }
}

export async function createJob(dir: string, input: CreateJobInput, now: number = Date.now()): Promise<JobRefResult & { job: CronJob }> {
  const prompt = String(input.prompt ?? '').trim()
  const skills = Array.isArray(input.skills) ? input.skills.map(String).filter(Boolean) : []
  const noAgent = input.no_agent === true
  const script = input.script ? String(input.script) : null
  if (noAgent && !script) return { ok: false, error: 'create with no_agent=true requires a script', job: undefined as never }
  if (!noAgent && !prompt && skills.length === 0) {
    return { ok: false, error: 'create requires either prompt or at least one skill', job: undefined as never }
  }
  const scheduleText = String(input.schedule ?? '').trim()
  const { parsed, error } = safeParse(scheduleText)
  if (!parsed) return { ok: false, error: error ?? 'invalid schedule', job: undefined as never }
  const tz = normalizeTimeZone(input.timezone)
  if (tz === undefined) return { ok: false, error: `Invalid timezone: '${String(input.timezone)}'`, job: undefined as never }
  const repeatTimes = input.repeat === undefined || input.repeat === null ? null : Math.max(1, Math.trunc(Number(input.repeat)))
  const wrap = input.wrap_response === 'on' || input.wrap_response === 'off' ? input.wrap_response : null
  const job = await withCronLock(dir, () => {
    const jobs = loadJobs(dir)
    let id = newJobId()
    while (jobs.some((j) => j.id === id)) id = newJobId()
    const j: CronJob = {
      id,
      name: (input.name && String(input.name).trim()) || prompt.slice(0, 60) || `job ${id.slice(-4)}`,
      prompt,
      schedule: scheduleText,
      schedule_display: parsed.display,
      schedule_kind: parsed.kind,
      ...(parsed.kind === 'interval' && parsed.minutes ? { interval_ms: Math.round(parsed.minutes * 60_000) } : {}),
      next_run_at: initialNextRun(parsed, now, tz),
      repeat: { times: repeatTimes, completed: 0 },
      deliver: input.deliver ? String(input.deliver) : 'local',
      ...(input.failure_deliver ? { failure_deliver: String(input.failure_deliver) } : {}),
      skills,
      script: noAgent ? script : script,
      monitor: input.monitor ? String(input.monitor) : null,
      no_agent: noAgent,
      context_from: Array.isArray(input.context_from) ? input.context_from.map(String).filter(Boolean) : null,
      continuity: input.continuity === true,
      enabled_toolsets: Array.isArray(input.enabled_toolsets) ? input.enabled_toolsets.map(String).filter(Boolean) : null,
      workdir: input.workdir ? String(input.workdir) : null,
      ...(input.workspace_id ? { workspace_id: String(input.workspace_id) } : {}),
      timezone: tz,
      attach_to_session: input.attach_to_session === true,
      catch_up: input.catch_up === true,
      wrap_response: wrap,
      enabled: true,
      paused_reason: null,
      pinned: input.pinned === true,
      ...(input.pinned === true ? { provider: input.provider ?? null, model: input.model ?? null } : {}),
      created_at: now,
      last_run_at: null,
      last_status: null,
      last_error: null,
    }
    jobs.push(j)
    saveJobs(dir, jobs)
    return j
  })
  return { ok: true, job }
}

export async function updateJob(dir: string, ref: string, patch: UpdateJobInput, now: number = Date.now()): Promise<JobRefResult> {
  return withCronLock(dir, () => {
    const jobs = loadJobs(dir)
    const job = findJob(jobs, ref)
    if (!job) return { ok: false, error: `Cron job '${ref}' not found.` }
    if (patch.name !== undefined) job.name = String(patch.name).trim() || job.name
    if (patch.prompt !== undefined) job.prompt = String(patch.prompt)
    if (patch.deliver !== undefined) job.deliver = String(patch.deliver || 'local')
    if (patch.failure_deliver !== undefined) job.failure_deliver = patch.failure_deliver ? String(patch.failure_deliver) : null
    if (patch.skills !== undefined) job.skills = (patch.skills ?? []).map(String).filter(Boolean)
    if (patch.script !== undefined) job.script = patch.script ? String(patch.script) : null
    if (patch.monitor !== undefined) job.monitor = patch.monitor ? String(patch.monitor) : null
    if (patch.no_agent !== undefined) job.no_agent = patch.no_agent === true
    if (patch.context_from !== undefined) job.context_from = patch.context_from ? patch.context_from.map(String).filter(Boolean) : null
    if (patch.continuity !== undefined) job.continuity = patch.continuity === true
    if (patch.enabled_toolsets !== undefined) job.enabled_toolsets = patch.enabled_toolsets ? patch.enabled_toolsets.map(String).filter(Boolean) : null
    if (patch.workdir !== undefined) job.workdir = patch.workdir ? String(patch.workdir) : null
    if (patch.workspace_id !== undefined) job.workspace_id = patch.workspace_id ? String(patch.workspace_id) : null
    if (patch.attach_to_session !== undefined) job.attach_to_session = patch.attach_to_session === true
    if (patch.catch_up !== undefined) job.catch_up = patch.catch_up === true
    if (patch.wrap_response !== undefined) job.wrap_response = patch.wrap_response === 'on' || patch.wrap_response === 'off' ? patch.wrap_response : null
    if (patch.timezone !== undefined) {
      const tz = normalizeTimeZone(patch.timezone)
      if (tz === undefined) return { ok: false, error: `Invalid timezone: '${String(patch.timezone)}'` }
      job.timezone = tz
    }
    if (patch.repeat !== undefined) {
      const times = patch.repeat === null ? null : Math.max(1, Math.trunc(Number(patch.repeat)))
      job.repeat = { times, completed: 0 }
    }
    if (patch.pinned !== undefined) {
      job.pinned = patch.pinned === true
      if (job.pinned) {
        job.provider = patch.provider ?? job.provider ?? null
        job.model = patch.model ?? job.model ?? null
      } else {
        job.provider = null
        job.model = null
      }
    }
    if (patch.schedule !== undefined) {
      const scheduleText = String(patch.schedule ?? '').trim()
      const { parsed, error } = safeParse(scheduleText)
      if (!parsed) return { ok: false, error: error ?? 'invalid schedule' }
      job.schedule = scheduleText
      job.schedule_display = parsed.display
      job.schedule_kind = parsed.kind
      if (parsed.kind === 'interval' && parsed.minutes) job.interval_ms = Math.round(parsed.minutes * 60_000)
      else delete job.interval_ms
      job.next_run_at = initialNextRun(parsed, now, job.timezone)
      if (job.enabled) { job.last_status = null; job.paused_reason = null }
    }
    if (patch.no_agent === true && !job.script) return { ok: false, error: 'no_agent=true requires script' }
    if (!job.no_agent && !String(job.prompt ?? '').trim() && (job.skills ?? []).length === 0) {
      return { ok: false, error: 'agent job requires prompt or at least one skill' }
    }
    saveJobs(dir, jobs)
    return { ok: true, job, message: `Updated cron job '${job.name}' (${job.id}).` }
  })
}

export async function pauseJob(dir: string, ref: string, reason: string | null = 'user'): Promise<JobRefResult> {
  return withCronLock(dir, () => {
    const jobs = loadJobs(dir)
    const job = findJob(jobs, ref)
    if (!job) return { ok: false, error: `Cron job '${ref}' not found.` }
    job.enabled = false
    job.paused_reason = reason
    saveJobs(dir, jobs)
    return { ok: true, job, message: `Paused cron job '${job.name}' (${job.id}).` }
  })
}

export async function resumeJob(dir: string, ref: string, now: number = Date.now()): Promise<JobRefResult> {
  return withCronLock(dir, () => {
    const jobs = loadJobs(dir)
    const job = findJob(jobs, ref)
    if (!job) return { ok: false, error: `Cron job '${ref}' not found.` }
    const { parsed } = safeParse(job.schedule)
    if (!parsed) return { ok: false, error: `Cannot resume: invalid schedule '${job.schedule}'.` }
    if (job.last_status === 'completed' || job.last_status === 'missed') {
      job.last_status = null
      job.last_error = null
      if (job.repeat?.times !== null && job.repeat?.times !== undefined) job.repeat = { times: job.repeat.times, completed: job.repeat.completed ?? 0 }
    }
    if (job.next_run_at === null || job.next_run_at <= now) {
      job.next_run_at = parsed.kind === 'once' ? (parsed.runAt ?? now + 60_000) : initialNextRun(parsed, now, job.timezone)
    }
    if (parsed.kind === 'once' && job.next_run_at !== null && job.next_run_at <= now) {
      return { ok: false, error: `Job '${job.name}' is a one-shot whose scheduled time has already passed (${String(parsed.display)}); update its schedule to re-arm.` }
    }
    job.enabled = true
    job.paused_reason = null
    saveJobs(dir, jobs)
    return { ok: true, job, message: `Resumed cron job '${job.name}' (${job.id}); next run at ${job.next_run_at ? new Date(job.next_run_at).toISOString() : 'unknown'}.` }
  })
}

export async function removeJob(dir: string, ref: string): Promise<JobRefResult> {
  return withCronLock(dir, () => {
    const jobs = loadJobs(dir)
    const job = findJob(jobs, ref)
    if (!job) return { ok: false, error: `Cron job '${ref}' not found.` }
    saveJobs(dir, jobs.filter((j) => j.id !== job.id))
    return { ok: true, job, message: `Removed cron job '${job.name}' (${job.id}).` }
  })
}
