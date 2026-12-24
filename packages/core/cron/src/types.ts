/**
 * cron scheduler types. Fields stay consistent with the cronjob_manage tool's (packages/tools/builtin-tools/process-tools.ts)
 * JSON storage `~/.deapth/cron/jobs.json`; the scheduler reads the same store.
 */

export type ScheduleKind = 'interval' | 'once' | 'cron'

/** Parsed schedule (storage shape adapted from Hermes cron/jobs.py parse_schedule). */
export interface ParsedSchedule {
  kind: ScheduleKind
  /** interval: period (minutes, may be fractional, supports s/w extensions). */
  minutes?: number
  /** cron: 5-field cron expression. */
  expr?: string
  /** once: fire time (epoch ms). */
  runAt?: number
  display: string
}

export interface RepeatBudget {
  /** null = forever; >0 = finite count (Hermes semantics: completed accumulates, times untouched). */
  times: number | null
  completed?: number
}

export interface CronJob {
  id: string
  name: string
  prompt: string
  schedule: string
  schedule_display: string
  schedule_kind: ScheduleKind | 'natural'
  interval_ms?: number
  /** epoch ms; null = won't fire again. */
  next_run_at: number | null
  repeat: RepeatBudget
  deliver: string
  failure_deliver?: string | null
  skills: string[]
  script: string | null
  monitor: string | null
  no_agent: boolean
  context_from: string[] | null
  continuity: boolean
  enabled_toolsets: string[] | null
  workdir: string | null
  /** The owning workspace (default = the profile's default workspace). */
  workspace_id?: string | null
  timezone: string | null
  attach_to_session: boolean
  catch_up: boolean
  wrap_response: 'on' | 'off' | null
  enabled: boolean
  paused_reason: string | null
  pinned: boolean
  /** provider/model locked when pinned=true (captured from the main agent's current values on create/update) */
  provider?: string | null
  model?: string | null
  created_at: number
  last_run_at: number | null
  last_status: string | null
  last_error: string | null
  /** In-run stage hint (tool name / thinking / response, for status display; cleared when finished). */
  current_stage?: string | null
  progress_at?: number | null
  /** pid of the process owning the latest execution (for zombie-running detection / cross-process cancel). */
  last_pid?: number | null
  [key: string]: unknown
}

/** Single-run result (shared by the agent runner and script execution). */
export interface JobRunResult {
  success: boolean
  output?: string
  error?: string
  status?: string
}

/** Host-injected agent task-dispatch callback (no_agent script jobs bypass it); signal cancels in-flight jobs. */
export type AgentRunner = (job: CronJob, opts?: { signal?: AbortSignal }) => Promise<JobRunResult>

/** Single execution record (append-only `executions.jsonl`). */
export interface CronExecution {
  id: string
  jobId: string
  jobName: string
  trigger: 'schedule' | 'manual'
  startedAt: number
  finishedAt: number
  status: 'running' | 'ok' | 'error' | 'missed' | 'cancelled' | 'timeout'
  error?: string | null
  outputChars?: number
  sessionId?: string | null
}
