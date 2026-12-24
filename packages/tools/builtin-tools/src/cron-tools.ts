/**
 * The `cronjob_manage` tool: cron job CRUD / manual run / cancel / history.
 * Everything delegates to `ctx.cron` (CronService — cross-process lock + execution history + cancel); this file only does param validation and text formatting,
 * holding no second job-store / fire logic (the old skeleton was removed to avoid drifting out of sync with the scheduler).
 */

import type { Context } from '@deapth/cordis'
import type { ToolDefinition } from '@deapth/tools'
import type { CreateJobInput, UpdateJobInput, CronJob, CronExecution } from '@deapth/cron'

const str = (a: Record<string, unknown>, k: string): string | undefined => {
  const v = a[k]
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}
const bool = (a: Record<string, unknown>, k: string): boolean | undefined => (typeof a[k] === 'boolean' ? (a[k] as boolean) : undefined)
const strArr = (a: Record<string, unknown>, k: string): string[] | null | undefined => {
  if (!(k in a)) return undefined
  const v = a[k]
  if (v === null) return null
  if (!Array.isArray(v)) return undefined
  return v.map(String).filter(Boolean)
}
const intOrNull = (a: Record<string, unknown>, k: string): number | null | undefined => {
  if (!(k in a)) return undefined
  const v = a[k]
  if (v === null) return null
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? Math.trunc(n) : undefined
}

function formatJobLine(j: CronJob, running: boolean): string {
  const next = j.next_run_at ? new Date(j.next_run_at).toISOString() : '—'
  const last = j.last_run_at ? new Date(j.last_run_at).toISOString() : '—'
  const state = j.last_status === 'running' ? 'running' : j.enabled ? 'active' : (j.paused_reason ? 'paused' : 'disabled')
  return `${j.id}  ${j.name}  [${state}${running ? ' (in-process)' : ''}]  schedule=${j.schedule} (${j.schedule_kind})  next=${next}  last=${last} status=${j.last_status ?? '—'}${j.last_error ? ` err=${j.last_error}` : ''}  deliver=${j.deliver}  repeat=${j.repeat?.times ?? '∞'}/${j.repeat?.completed ?? 0}`
}

function formatExecution(e: CronExecution): string {
  return `${new Date(e.startedAt).toISOString()}  ${e.jobName} (${e.jobId})  ${e.status}  ${((e.finishedAt - e.startedAt) / 1000).toFixed(1)}s  trigger=${e.trigger}${e.error ? `  err=${e.error}` : ''}`
}

const SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      description:
        'One of: create, list, update, pause, resume, remove, run, cancel, history. When action=create, the schedule and prompt (or skills) fields are REQUIRED.',
    },
    job_id: { type: 'string', description: 'Required for update/pause/resume/remove/run/cancel; optional for history. Accepts id, unique id prefix or exact name.' },
    name: { type: 'string', description: 'Optional human-friendly name.' },
    schedule: {
      type: 'string',
      description:
        "REQUIRED for create. Schedule forms: (1) recurring interval — '30m', 'every 2h', 'every hour'; (2) one-shot by duration — 'in 30m', 'in 2h'; (3) natural day/time — 'every monday 9am', 'weekdays at 9am', 'every day at 9am'; (4) cron syntax — '0 9 * * *'; (5) absolute one-shot — ISO timestamp '2026-06-01T09:00:00'.",
    },
    prompt: { type: 'string', description: 'For create/update: full self-contained prompt. For run: optional transient context (not persisted).' },
    repeat: { type: 'integer', description: 'Optional repeat count (agent-call budget). Omit for defaults (once for one-shot, forever for recurring). null resets to forever.' },
    deliver: {
      type: 'string',
      description:
        "Where the result goes when the job finishes. 'local' (default) saves output only under ~/.deapth/cron/output/. Any other value (e.g. 'origin') additionally writes a delivery copy under ~/.deapth/cron/deliveries/ (wrapped per wrap_response) and notifies connected TUI clients. Deapth has no external chat channels, so platform/bot-chat/inbox targets are not delivered externally.",
    },
    failure_deliver: { type: 'string', description: 'Delivery target used when a run fails; falls back to deliver.' },
    wrap_response: {
      type: 'string',
      enum: ['on', 'off', 'inherit'],
      description: "Per-job override for wrapping delivered output with a 'Cronjob Response: <name>' header and management footer. 'inherit' removes the override.",
    },
    skills: { type: 'array', items: { type: 'string', description: 'Skill name' }, description: 'Skill names to preload into the job prompt at run time.' },
    script: { type: 'string', description: 'Shell command for no_agent script jobs (stdout becomes the output).' },
    no_agent: { type: 'boolean', description: 'If true, run script directly as a shell job without an agent turn (requires script).' },
    monitor: { type: 'string', description: 'Optional monitor note stored with the job (diagnostics only).' },
    context_from: { type: 'array', items: { type: 'string', description: 'Source job id' }, description: 'Other job ids whose latest output is injected as context before the prompt.' },
    continuity: { type: 'boolean', description: 'Reuse a stable session id (cron-<jobId>) across runs so the job keeps conversation continuity.' },
    attach_to_session: { type: 'boolean', description: 'Reuse the stable cron session id (same as continuity) for attaching follow-ups.' },
    enabled_toolsets: { type: 'array', items: { type: 'string', description: 'Toolset name' }, description: 'Restrict tools visible to this job run to these toolsets.' },
    workdir: { type: 'string', description: 'Working directory for the job run (script cwd / session cwd).' },
    workspace_id: { type: 'string', description: 'Workspace id in the current profile for the job session (default: profile default workspace).' },
    timezone: { type: 'string', description: 'IANA timezone for cron/natural schedules (e.g. Asia/Shanghai).' },
    catch_up: { type: 'boolean', description: 'If true, a missed run within the grace window is fired once on next tick instead of being skipped.' },
    pinned: { type: 'boolean', description: 'Pin the current main agent model/provider onto this job (create/update); false unpins so it follows the main model.' },
    limit: { type: 'integer', description: 'For history: max records to return (default 20).' },
  },
  required: ['action'],
}

export function buildCronjobManageTool(ctx: Context): ToolDefinition {
  return {
    name: 'cronjob_manage',
    description:
      'Cron jobs: create/list/update/pause/resume/remove/run/cancel/history. Stored in ~/.deapth/cron/jobs.json; the scheduler fires by schedule in the background (cross-process single-fire lock). ' +
      'With no_agent=true + script, run the shell directly; otherwise the agent runner executes prompt (optional skill preload, context_from injection, enabled_toolsets narrowing, pinned model). ' +
      'deliver=\'local\' only writes output to disk; other values also write deliveries/ and notify connected TUI clients (no external chat channels are available in this runtime, so third-party delivery is not supported).',
    parameters: SCHEMA,
    execute: async (rawArgs: unknown) => {
      const a = (rawArgs ?? {}) as Record<string, unknown>
      const action = String(a.action ?? '').trim().toLowerCase()
      try {
        switch (action) {
          case 'create': {
            const input: CreateJobInput = {
              ...(str(a, 'name') ? { name: str(a, 'name') } : {}),
              ...(str(a, 'prompt') ? { prompt: str(a, 'prompt') } : {}),
              schedule: str(a, 'schedule') ?? '',
              ...(a.repeat !== undefined ? { repeat: intOrNull(a, 'repeat') ?? null } : {}),
              ...(str(a, 'deliver') ? { deliver: str(a, 'deliver') } : {}),
              ...(str(a, 'failure_deliver') ? { failure_deliver: str(a, 'failure_deliver') } : {}),
              ...(strArr(a, 'skills') !== undefined ? { skills: strArr(a, 'skills') ?? [] } : {}),
              ...(str(a, 'script') ? { script: str(a, 'script') } : {}),
              ...(str(a, 'monitor') ? { monitor: str(a, 'monitor') } : {}),
              ...(bool(a, 'no_agent') !== undefined ? { no_agent: bool(a, 'no_agent') } : {}),
              ...(strArr(a, 'context_from') !== undefined ? { context_from: strArr(a, 'context_from') ?? null } : {}),
              ...(bool(a, 'continuity') !== undefined ? { continuity: bool(a, 'continuity') } : {}),
              ...(strArr(a, 'enabled_toolsets') !== undefined ? { enabled_toolsets: strArr(a, 'enabled_toolsets') ?? null } : {}),
              ...(str(a, 'workdir') ? { workdir: str(a, 'workdir') } : {}),
              ...(str(a, 'workspace_id') ? { workspace_id: str(a, 'workspace_id') } : {}),
              ...(str(a, 'timezone') ? { timezone: str(a, 'timezone') } : {}),
              ...(bool(a, 'attach_to_session') !== undefined ? { attach_to_session: bool(a, 'attach_to_session') } : {}),
              ...(bool(a, 'catch_up') !== undefined ? { catch_up: bool(a, 'catch_up') } : {}),
              ...(a.wrap_response === 'on' || a.wrap_response === 'off' ? { wrap_response: a.wrap_response } : {}),
              ...(bool(a, 'pinned') !== undefined ? { pinned: bool(a, 'pinned') } : {}),
            }
            const r = await ctx.cron.create(input)
            return r.ok ? `${r.message ?? 'Created.'}` : `error: ${r.error}`
          }
          case 'list': {
            const jobs = ctx.cron.listJobs()
            if (!jobs.length) return 'No cron jobs.'
            const lines = jobs.map((j) => formatJobLine(j, ctx.cron.isRunning(j.id)))
            return `${jobs.length} cron job(s):\n${lines.join('\n')}`
          }
          case 'update': {
            const id = str(a, 'job_id')
            if (!id) return 'error: job_id is required for update.'
            const patch: UpdateJobInput = {}
            if (a.name !== undefined) patch.name = String(a.name ?? '')
            if (a.prompt !== undefined) patch.prompt = String(a.prompt ?? '')
            if (a.schedule !== undefined) patch.schedule = String(a.schedule ?? '')
            if (a.repeat !== undefined) patch.repeat = intOrNull(a, 'repeat') ?? null
            if (a.deliver !== undefined) patch.deliver = String(a.deliver ?? 'local')
            if (a.failure_deliver !== undefined) patch.failure_deliver = a.failure_deliver ? String(a.failure_deliver) : null
            if (a.skills !== undefined) patch.skills = strArr(a, 'skills') ?? []
            if (a.script !== undefined) patch.script = a.script ? String(a.script) : null
            if (a.monitor !== undefined) patch.monitor = a.monitor ? String(a.monitor) : null
            if (a.no_agent !== undefined) patch.no_agent = bool(a, 'no_agent') === true
            if (a.context_from !== undefined) patch.context_from = strArr(a, 'context_from') ?? null
            if (a.continuity !== undefined) patch.continuity = bool(a, 'continuity') === true
            if (a.enabled_toolsets !== undefined) patch.enabled_toolsets = strArr(a, 'enabled_toolsets') ?? null
            if (a.workdir !== undefined) patch.workdir = a.workdir ? String(a.workdir) : null
            if (a.workspace_id !== undefined) patch.workspace_id = a.workspace_id ? String(a.workspace_id) : null
            if (a.timezone !== undefined) patch.timezone = a.timezone ? String(a.timezone) : null
            if (a.attach_to_session !== undefined) patch.attach_to_session = bool(a, 'attach_to_session') === true
            if (a.catch_up !== undefined) patch.catch_up = bool(a, 'catch_up') === true
            if (a.wrap_response !== undefined) {
              patch.wrap_response = a.wrap_response === 'on' || a.wrap_response === 'off' ? a.wrap_response : null
            }
            if (a.pinned !== undefined) patch.pinned = bool(a, 'pinned') === true
            const r = await ctx.cron.update(id, patch)
            return r.ok ? `${r.message ?? 'Updated.'}` : `error: ${r.error}`
          }
          case 'pause': {
            const id = str(a, 'job_id')
            if (!id) return 'error: job_id is required for pause.'
            const r = await ctx.cron.pause(id)
            return r.ok ? `${r.message ?? 'Paused.'}` : `error: ${r.error}`
          }
          case 'resume': {
            const id = str(a, 'job_id')
            if (!id) return 'error: job_id is required for resume.'
            const r = await ctx.cron.resume(id)
            return r.ok ? `${r.message ?? 'Resumed.'}` : `error: ${r.error}`
          }
          case 'remove': {
            const id = str(a, 'job_id')
            if (!id) return 'error: job_id is required for remove.'
            const r = await ctx.cron.remove(id)
            return r.ok ? `${r.message ?? 'Removed.'}` : `error: ${r.error}`
          }
          case 'run': {
            const id = str(a, 'job_id')
            if (!id) return 'error: job_id is required for run.'
            const r = await ctx.cron.runNow(id)
            return r.ok ? `${r.message}${r.output ? `\n\n${r.output.slice(0, 4000)}` : ''}` : `error: ${r.message}`
          }
          case 'cancel': {
            const id = str(a, 'job_id')
            if (!id) return 'error: job_id is required for cancel.'
            const r = await ctx.cron.cancel(id)
            return r.ok ? r.message : `error: ${r.message}`
          }
          case 'history': {
            const id = str(a, 'job_id')
            const limit = typeof a.limit === 'number' && a.limit > 0 ? Math.min(Math.trunc(a.limit), 200) : 20
            const rows = ctx.cron.history({ ...(id ? { ref: id } : {}), limit })
            if (!rows.length) return 'No cron executions recorded.'
            return `${rows.length} execution(s):\n${rows.map(formatExecution).join('\n')}`
          }
          default:
            return `error: unknown action '${action}'. Use create, list, update, pause, resume, remove, run, cancel, history.`
        }
      } catch (e) {
        return `error: ${String((e as Error)?.message ?? e)}`
      }
    },
  }
}
