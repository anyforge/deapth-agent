/**
 * 5-field cron expression evaluator (self-contained, no croniter dependency).
 * Adapted from croniter usage in Hermes cron/jobs.py: supports wildcards, steps, ranges, lists,
 * named months (JAN-DEC) and weekdays (SUN-SAT, 0/7=Sunday). Semantics adapted from Vixie cron:
 * when both the day-of-month (dom) and day-of-week (dow) fields are restricted, it's an OR; when only one is restricted, that one wins.
 */

export interface CronFields {
  /** null means `*` (unrestricted). */
  minute: number[] | null
  hour: number[] | null
  dom: number[] | null
  month: number[] | null
  dow: number[] | null
}

const MONTH_NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
}

const DOW_NAMES: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
}

function parseValue(token: string, names?: Record<string, number>): number {
  const t = token.trim()
  const named = names?.[t.toLowerCase()]
  if (named !== undefined) return named
  const n = Number(t)
  if (!Number.isInteger(n)) throw new Error(`invalid cron field value: ${token}`)
  return n
}

function parseField(field: string, min: number, max: number, names?: Record<string, number>): number[] | null {
  const text = field.trim()
  if (text === '*' || text === '?') return null
  const values: number[] = []
  for (const part of text.split(',')) {
    const stepMatch = /^(.+?)\/(\d+)$/.exec(part)
    let base = part
    let step = 1
    if (stepMatch) {
      base = stepMatch[1]!
      step = Number(stepMatch[2])
      // step must be >= 1: `*/0`, `1-5/0` would make the `for` loop below infinite.
      if (!Number.isInteger(step) || step < 1) throw new Error(`cron step must be a positive integer: ${part}`)
    }
    let lo: number
    let hi: number
    if (base === '*' || base === '?') {
      lo = min
      hi = max
    } else {
      const rangeMatch = /^(\S+?)-(\S+?)$/.exec(base)
      if (rangeMatch) {
        lo = parseValue(rangeMatch[1]!, names)
        hi = parseValue(rangeMatch[2]!, names)
      } else {
        lo = hi = parseValue(base, names)
      }
    }
    if (lo < min || hi > max || lo > hi) throw new Error(`cron field out of range: ${part}`)
    for (let v = lo; v <= hi; v += step) {
      if (!values.includes(v)) values.push(v)
    }
  }
  values.sort((a, b) => a - b)
  return values
}

/** Parse a 5-field cron expression; throws on invalid fields. */
export function parseCron(expr: string): CronFields {
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) {
    throw new Error(`cron expression must have 5 fields, got ${parts.length}: ${expr}`)
  }
  const dow = parseField(parts[4]!, 0, 7, DOW_NAMES)
  return {
    minute: parseField(parts[0]!, 0, 59),
    hour: parseField(parts[1]!, 0, 23),
    dom: parseField(parts[2]!, 1, 31),
    month: parseField(parts[3]!, 1, 12, MONTH_NAMES),
    // normalize 7 (Sunday) → 0
    dow: dow ? dow.map((d) => d % 7) : null,
  }
}

interface WallClock {
  minute: number
  hour: number
  day: number
  month: number
  weekday: number
}

const WEEKDAY_SHORT: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 }

/** Read the wall-clock components of an epoch ms under a target IANA timezone (no timezone = local). */
function wallClock(epochMs: number, timeZone?: string): WallClock {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    weekday: 'short',
  })
  const parts = fmt.formatToParts(new Date(epochMs))
  const num = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0)
  const wd = parts.find((p) => p.type === 'weekday')?.value ?? ''
  return {
    minute: num('minute'),
    hour: num('hour'),
    day: num('day'),
    month: num('month'),
    weekday: WEEKDAY_SHORT[wd.toLowerCase()] ?? 0,
  }
}

function matches(fields: CronFields, wc: WallClock): boolean {
  if (fields.minute && !fields.minute.includes(wc.minute)) return false
  if (fields.hour && !fields.hour.includes(wc.hour)) return false
  if (fields.month && !fields.month.includes(wc.month)) return false
  const domRestricted = fields.dom !== null
  const dowRestricted = fields.dow !== null
  if (domRestricted && dowRestricted) {
    const domOk = fields.dom!.includes(wc.day)
    const dowOk = fields.dow!.includes(wc.weekday)
    if (!domOk && !dowOk) return false
  } else if (domRestricted) {
    if (!fields.dom!.includes(wc.day)) return false
  } else if (dowRestricted) {
    if (!fields.dow!.includes(wc.weekday)) return false
  }
  return true
}

// scan upper bound (~400 days): covers daily/weekly/monthly/yearly periods; pathological expressions (e.g. Feb 31) return null.
const MAX_SCAN_MS = 400 * 24 * 60 * 60 * 1000

/** The next fire strictly after afterMs (epoch ms); null when there's no solution. */
export function nextCron(expr: string, afterMs: number, timeZone?: string): number | null {
  const fields = parseCron(expr)
  let t = Math.floor(afterMs / 60_000) * 60_000 + 60_000
  const bound = afterMs + MAX_SCAN_MS
  while (t <= bound) {
    if (matches(fields, wallClock(t, timeZone))) return t
    t += 60_000
  }
  return null
}

const cadenceCache = new Map<string, number | null>()

/** Approximate cadence (interval between two adjacent fires, seconds); null when unknown/unsolvable. Cached per expr with a bounded size. */
export function cronCadenceSeconds(expr: string): number | null {
  const hit = cadenceCache.get(expr)
  if (hit !== undefined) return hit
  let result: number | null = null
  try {
    const base = Date.now()
    const first = nextCron(expr, base)
    if (first != null) {
      const second = nextCron(expr, first)
      if (second != null) {
        const gap = (second - first) / 1000
        result = gap > 0 ? gap : null
      }
    }
  } catch {
    result = null
  }
  if (cadenceCache.size >= 256) cadenceCache.clear()
  cadenceCache.set(expr, result)
  return result
}
