/**
 * schedule parsing and next-fire computation.
 * Adapted from the parse_schedule / compute_next_run semantics of Hermes cron/jobs.py:
 *   - interval: '30m', 'every 30m', 'every 2h', 'every hour' (recurring)
 *   - once by duration: 'in 30m', 'in 2h' (fires once)
 *   - cron: 5-field expressions, plus natural language 'every monday 9am', 'weekdays at 9am'
 *   - once by ISO: '2026-06-01T09:00:00' (one-shot absolute time)
 * Additionally accepts s/w duration units to stay compatible with what the cronjob_manage tool has already stored.
 */

import { nextCron, cronCadenceSeconds, parseCron } from './cron-expr.ts'
import type { ParsedSchedule } from './types.ts'

const DURATION_MINUTES: Record<string, number> = {
  s: 1 / 60,
  m: 1,
  h: 60,
  d: 1440,
  w: 10080,
}

const DURATION_RE =
  /^(\d*)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks)$/

/** duration → minutes ('30m'->30, '2h'->120, '1d'->1440, bare unit defaults to 1). */
export function parseDuration(text: string): number {
  const s = text.trim().toLowerCase()
  const m = DURATION_RE.exec(s)
  if (!m) {
    throw new Error(
      `Invalid duration: '${text}'. Use format like '30m', '2h', '1d', or a bare unit like 'hour' (defaults to 1).`,
    )
  }
  const value = m[1] ? Number(m[1]) : 1
  return value * DURATION_MINUTES[m[2]![0]!]!
}

// weekday name → cron day-of-week field (0=Sunday … 6=Saturday).
const WEEKDAY_TO_DOW: Record<string, string> = {
  sunday: '0', sun: '0',
  monday: '1', mon: '1',
  tuesday: '2', tue: '2', tues: '2',
  wednesday: '3', wed: '3', weds: '3',
  thursday: '4', thu: '4', thur: '4', thurs: '4',
  friday: '5', fri: '5',
  saturday: '6', sat: '6',
}

const DAYSPEC_TO_DOW: Record<string, string> = {
  day: '*', daily: '*', everyday: '*',
  weekday: '1-5', weekdays: '1-5',
  weekend: '0,6', weekends: '0,6',
}

/** Parse '9am'/'9:30am'/'14:00'/'7'/'noon'/'midnight' → 24h (hour, minute); null when unrecognizable. */
function parseClockTime(text: string): [number, number] | null {
  const t = text.trim().toLowerCase().replace(/ /g, '')
  if (!t) return null
  if (t === 'noon' || t === 'midday') return [12, 0]
  if (t === 'midnight') return [0, 0]
  const m = /^(\d{1,2})(?::(\d{2}))?(am|pm)?$/.exec(t)
  if (!m) return null
  let hour = Number(m[1])
  const minute = m[2] ? Number(m[2]) : 0
  const meridiem = m[3]
  if (meridiem) {
    if (hour < 1 || hour > 12) return null
    hour = (hour % 12) + (meridiem === 'pm' ? 12 : 0)
  }
  if (hour > 23 || minute > 59) return null
  return [hour, minute]
}

/** 'every monday 9am' / 'weekdays at 9am' → 5-field cron; null when not adaptable. */
function naturalEveryToCron(rest: string): string | null {
  const tokens = rest.toLowerCase().replace(/,/g, ' ').split(/\s+/).filter(Boolean)
  if (!tokens.length) return null
  let dow = DAYSPEC_TO_DOW[tokens[0]!]
  let idx = 1
  if (dow === undefined) {
    const days: string[] = []
    idx = tokens.length
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!
      if (tok === 'and') continue
      const mapped = WEEKDAY_TO_DOW[tok]
      if (mapped === undefined) {
        idx = i
        break
      }
      if (!days.includes(mapped)) days.push(mapped)
    }
    if (!days.length) return null
    dow = days.join(',')
  }
  let timeTokens = tokens.slice(idx)
  if (timeTokens[0] === 'at') timeTokens = timeTokens.slice(1)
  if (!timeTokens.length) return null
  const parsed = parseClockTime(timeTokens.join(' '))
  if (parsed === null) return null
  const [hour, minute] = parsed
  return `${minute} ${hour} * * ${dow}`
}

const CRON_FIELD_RE = /^[A-Za-z0-9*,\-/,]+$/

/**
 * Parse a schedule text into ParsedSchedule; throws on invalid input.
 * Same order as Hermes parse_schedule: every natural-language → cron; every duration → interval;
 * 5-field cron; ISO timestamp → once; 'in 30m' → once by duration; bare duration → interval.
 */
export function parseSchedule(text: string, nowMs: number = Date.now()): ParsedSchedule {
  const schedule = (text || '').trim()
  if (!schedule) throw new Error('schedule is required')
  const original = schedule
  const lower = schedule.toLowerCase()
  const isEvery = lower.startsWith('every ')
  const rest = isEvery ? schedule.slice(6).trim() : lower

  const naturalCron = naturalEveryToCron(rest)
  if (naturalCron !== null) {
    parseCron(naturalCron)
    return { kind: 'cron', expr: naturalCron, display: original }
  }
  if (isEvery) {
    return { kind: 'interval', minutes: parseDuration(rest), display: `every ${rest}` }
  }

  // 5-field cron expression (named month/weekday allowed, validated by parseCron).
  const parts = schedule.split(/\s+/)
  if (parts.length >= 5 && parts.slice(0, 5).every((p) => CRON_FIELD_RE.test(p))) {
    const expr = parts.slice(0, 5).join(' ')
    parseCron(expr)
    return { kind: 'cron', expr, display: schedule }
  }

  // ISO timestamp (contains T or looks like a date).
  if (schedule.includes('T') || /^\d{4}-\d{2}-\d{2}/.test(schedule)) {
    const dt = Date.parse(schedule)
    if (Number.isNaN(dt)) throw new Error(`Invalid timestamp '${schedule}'`)
    return { kind: 'once', runAt: dt, display: schedule }
  }

  // 'in 30m': explicit one-shot by duration.
  if (lower.startsWith('in ')) {
    const minutes = parseDuration(schedule.slice(3).trim())
    return { kind: 'once', runAt: nowMs + minutes * 60_000, display: schedule }
  }

  // bare duration → recurring interval.
  try {
    const minutes = parseDuration(schedule)
    return { kind: 'interval', minutes, display: `every ${minutes}m` }
  } catch {
    throw new Error(
      `Invalid schedule '${original}'. Use: ` +
        `- Interval: '30m', 'every 30m', 'every 2h' (recurring)\n` +
        `  - One-shot delay: 'in 30m', 'in 2h' (fires once)\n` +
        `  - Weekly/daily: 'every monday 9am', 'weekdays at 9am' (recurring)\n` +
        `  - Cron: '0 9 * * *' (cron expression)\n` +
        `  - Timestamp: '2026-06-01T09:00:00' (one-shot at time)`,
    )
  }
}

/** Compute the next fire (epoch ms); once returns its fixed runAt, null when there's no next. */
export function computeNextRun(
  schedule: ParsedSchedule,
  baseMs: number,
  timezone?: string | null,
): number | null {
  switch (schedule.kind) {
    case 'interval':
      return baseMs + (schedule.minutes ?? 0) * 60_000
    case 'cron':
      return nextCron(schedule.expr ?? '', baseMs, timezone || undefined)
    case 'once':
      return schedule.runAt ?? null
    default:
      return null
  }
}

export const ONESHOT_GRACE_MS = 120_000

/** catch-up grace-window default lower bound (seconds); overridable via config cron.grace_min_seconds. */
export const DEFAULT_GRACE_MIN_SECONDS = 120
/** catch-up grace-window default upper bound (seconds); overridable via config cron.grace_max_seconds. */
export const DEFAULT_GRACE_MAX_SECONDS = 7200

/**
 * catch-up grace window (seconds): half a period, clamped between [min, max] —
 * adapted from Hermes _compute_grace_seconds: daily tasks can backfill, high-frequency tasks fast-forward.
 * Bounds overridable via config cron.grace_min_seconds / cron.grace_max_seconds.
 */
export function graceSeconds(
  schedule: ParsedSchedule,
  minSeconds: number = DEFAULT_GRACE_MIN_SECONDS,
  maxSeconds: number = DEFAULT_GRACE_MAX_SECONDS,
): number {
  let periodSec: number | null = null
  if (schedule.kind === 'interval' && schedule.minutes) {
    periodSec = schedule.minutes * 60
  } else if (schedule.kind === 'cron' && schedule.expr) {
    periodSec = cronCadenceSeconds(schedule.expr)
  }
  if (!periodSec) return minSeconds
  return Math.max(minSeconds, Math.min(Math.floor(periodSec / 2), maxSeconds))
}
