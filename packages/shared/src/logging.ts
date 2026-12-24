/**
 * Deapth unified app logging (standard filenames: logs/deapth-cli.log, deapth-tui.log, deapth-gateway.log, deapth-acp.log).
 *
 * - JSON Lines: { ts, level, app, component, pid, msg, ...fields, err? }
 * - logs stay structurally in English (not translated with the UI i18n), for grep/troubleshooting; UI text goes through i18n.
 * - unified redaction: sensitive field names (api_key/token/secret/password/authorization/cookie/...) and in-string
 *   `key=value`/Bearer fragments → [REDACTED]; credentials never touch disk.
 * - rotation: by per-file size (logging.max_size like "10m") + retention count (logging.retain), files named `<app>.log`
 *   archived as `<app>.<YYYY-MM-DD>.<N>.log`.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type LogLevel = 'error' | 'warn' | 'info' | 'debug' | 'trace'
export type LogFields = Record<string, unknown>

export interface AppLoggerOptions {
  /** App id: deapth-cli | deapth-tui | deapth-gateway | deapth-acp | other lowercase kebab. */
  app: string
  /** profile home (default DEAPTH_HOME or ~/.deapth); log dir `<home>/logs`. */
  home?: string
  /** Standalone log dir (default `<home>/logs`). */
  dir?: string
  /** Minimum recorded level (default DEAPTH_LOG_LEVEL or info). */
  level?: string
  /** Per-file size cap (bytes or "10m"/"512k"). */
  maxSize?: number | string
  /** Number of archives to retain. */
  retain?: number
  /** Extra fixed fields. */
  fields?: LogFields
  /** Whether to write to stderr (default false; the CLI itself owns terminal UX output). */
  stderr?: boolean
}

export interface AppLogger {
  readonly app: string
  readonly level: LogLevel
  readonly file: string
  error(msg: string, fields?: LogFields, err?: unknown): void
  warn(msg: string, fields?: LogFields, err?: unknown): void
  info(msg: string, fields?: LogFields, err?: unknown): void
  debug(msg: string, fields?: LogFields, err?: unknown): void
  trace(msg: string, fields?: LogFields, err?: unknown): void
  child(fields: LogFields): AppLogger
}

const LEVEL_WEIGHT: Record<LogLevel, number> = { trace: 0, debug: 1, info: 2, warn: 3, error: 4 }
const SECRET_KEY_RE = /(api[_-]?key|apikey|access[_-]?key|token|secret|password|passwd|authorization|cookie|private[_-]?key|session[_-]?key|sign)$/i
const SECRET_TEXT_PATTERNS: Array<[RegExp, string]> = [
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]'],
  [/([?&](?:api_key|apikey|token|access_token|sign|loginName)=)[^&\s"']+/gi, '$1[REDACTED]'],
  [/((?:api[_-]?key|apikey|token|secret|password|passwd|authorization|sign)\s*[=:]\s*["']?)[^\s"',;&]+/gi, '$1[REDACTED]'],
  [/\b(sk-[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]'],
]
const REDACTED = '[REDACTED]'

export function normalizeAppName(raw: string): string {
  const s = String(raw ?? '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return s || 'deapth'
}

export function normalizeLogLevel(raw: unknown, fallback: LogLevel = 'info'): LogLevel {
  const s = String(raw ?? '').trim().toLowerCase()
  if (s === 'error' || s === 'fatal') return 'error'
  if (s === 'warn' || s === 'warning') return 'warn'
  if (s === 'debug') return 'debug'
  if (s === 'trace') return 'trace'
  if (s === 'info') return 'info'
  return fallback
}

export function redactLogString(input: string): string {
  let out = input
  for (const [re, rep] of SECRET_TEXT_PATTERNS) out = out.replace(re, rep)
  return out
}

export function redactLogValue(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[TRUNCATED]'
  if (typeof value === 'string') return redactLogString(value)
  if (value === null || typeof value !== 'object') return value
  if (value instanceof Error) return { name: value.name, message: redactLogString(value.message), stack: value.stack ? redactLogString(value.stack) : undefined }
  if (Array.isArray(value)) return value.map((v) => redactLogValue(v, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_RE.test(k) || /(?:^|[_-])(?:key|token|secret|password)$/i.test(k)) out[k] = REDACTED
    else out[k] = redactLogValue(v, depth + 1)
  }
  return out
}

export function parseByteSize(input: number | string | undefined, fallbackBytes = 10 * 1024 * 1024): number {
  if (typeof input === 'number' && Number.isFinite(input) && input > 0) return Math.trunc(input)
  const m = /^\s*(\d+(?:\.\d+)?)\s*([kmgt]?)b?\s*$/i.exec(String(input ?? ''))
  if (!m) return fallbackBytes
  const n = Number(m[1])
  const unit = (m[2] ?? '').toLowerCase()
  const mult = unit === 'k' ? 1024 : unit === 'm' ? 1024 ** 2 : unit === 'g' ? 1024 ** 3 : unit === 't' ? 1024 ** 4 : 1
  return Math.max(1024, Math.trunc(n * mult))
}

export function resolveLogDir(home?: string, dir?: string): string {
  const d = dir?.trim()
  if (d) return d
  const h = home?.trim() || process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth')
  return join(h, 'logs')
}

function pad2(n: number): string { return String(n).padStart(2, '0') }

function rotateIfNeeded(file: string, maxBytes: number, retain: number, app: string): void {
  try {
    if (!existsSync(file)) return
    const st = statSync(file)
    if (st.size < maxBytes) return
    const d = new Date()
    const stamp = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
    let n = 1
    let target = `${file.replace(/\.log$/, '')}.${stamp}.${n}.log`
    while (existsSync(target)) { n += 1; target = `${file.replace(/\.log$/, '')}.${stamp}.${n}.log` }
    renameSync(file, target)
    // clean up archives beyond retain (oldest-first by mtime)
    try {
      const base = file.replace(/\.log$/, '')
      const prefix = `${app}.`
      const archived = readdirSync(join(file, '..'))
        .filter((f) => f.startsWith(prefix) && f.endsWith('.log') && f !== `${app}.log`)
        .map((f) => join(file, '..', f))
        .sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs)
      while (archived.length > Math.max(1, retain)) {
        const old = archived.shift()
        if (old) { try { rmSync(old, { force: true }) } catch { /* ignore */ } }
      }
    } catch { /* ignore */ }
  } catch { /* a rotation failure never blocks logging */ }
}

export function createAppLogger(options: AppLoggerOptions): AppLogger {
  const app = normalizeAppName(options.app)
  const dir = resolveLogDir(options.home, options.dir)
  const file = join(dir, `${app}.log`)
  const envLevel = process.env.DEAPTH_LOG_LEVEL
  const level = normalizeLogLevel(options.level ?? (envLevel && envLevel.trim() ? envLevel : undefined), 'info')
  const maxBytes = parseByteSize(options.maxSize, 10 * 1024 * 1024)
  const retain = Math.max(1, Math.min(200, Number(options.retain ?? 14) || 14))
  const baseFields = { ...(options.fields ?? {}) }
  const threshold = LEVEL_WEIGHT[level]

  const make = (fields: LogFields): AppLogger => {
    const emit = (lvl: LogLevel, msg: string, extra: LogFields | undefined, err: unknown): void =>
      write(lvl, msg, { ...fields, ...(extra ?? {}) }, err)
    return {
      app,
      level,
      file,
      error: (msg, f, err) => emit('error', msg, f, err),
      warn: (msg, f, err) => emit('warn', msg, f, err),
      info: (msg, f, err) => emit('info', msg, f, err),
      debug: (msg, f, err) => emit('debug', msg, f, err),
      trace: (msg, f, err) => emit('trace', msg, f, err),
      child: (extra) => make({ ...fields, ...extra }),
    }
  }

  const write = (lvl: LogLevel, msg: string, fields: LogFields | undefined, err: unknown): void => {
    if (LEVEL_WEIGHT[lvl] < threshold) return
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      rotateIfNeeded(file, maxBytes, retain, app)
      const rec: Record<string, unknown> = {
        ts: new Date().toISOString(),
        level: lvl,
        app,
        component: String(fields?.component ?? baseFields.component ?? 'app'),
        pid: process.pid,
        ...(baseFields.component ? {} : {}),
        ...redactLogValue({ ...baseFields, ...(fields ?? {}) }) as Record<string, unknown>,
        msg: redactLogString(String(msg ?? '')).slice(0, 20000),
      }
      // fixed-field override (prevents fields from clobbering app/level/ts/pid)
      rec.ts = new Date().toISOString(); rec.level = lvl; rec.app = app; rec.pid = process.pid
      rec.component = String(fields?.component ?? baseFields.component ?? 'app')
      if (err !== undefined) {
        const e = err instanceof Error ? err : undefined
        rec.err = e ? { type: e.name, message: redactLogString(e.message), stack: e.stack ? redactLogString(e.stack) : undefined } : redactLogValue(err)
      }
      const line = JSON.stringify(rec) + '\n'
      appendFileSync(file, line, { encoding: 'utf8', mode: 0o600 })
      if (options.stderr) process.stderr.write(line)
    } catch { /* a logging failure never affects the main flow */ }
  }

  return make({})
}

/** Current process app id (DEAPTH_APP/DEAPTH_APP_NAME set by each entry). */
export function currentAppName(fallback = 'deapth-cli'): string {
  return normalizeAppName(process.env.DEAPTH_APP?.trim() || process.env.DEAPTH_APP_NAME?.trim() || fallback)
}

let cachedDefault: AppLogger | undefined
let cachedKey = ''

/** Process-level default logger (cached by app+home); components scope with child({ component }). */
export function appLogger(fallbackApp = 'deapth-cli', options: Partial<AppLoggerOptions> = {}): AppLogger {
  const app = normalizeAppName(options.app ?? currentAppName(fallbackApp))
  const home = options.home ?? process.env.DEAPTH_HOME ?? join(homedir(), '.deapth')
  const key = `${app}|${home}|${options.level ?? ''}|${options.dir ?? ''}`
  if (cachedDefault && cachedKey === key) return cachedDefault
  cachedDefault = createAppLogger({ app, ...options })
  cachedKey = key
  return cachedDefault
}

/** Clear the default-logger cache (for tests / switching home). */
export function resetAppLogger(): void { cachedDefault = undefined; cachedKey = '' }
