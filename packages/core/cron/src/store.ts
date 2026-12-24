/**
 * JSON storage + cross-process file lock + execution history:
 *   - `~/.deapth/cron/jobs.json` (shared with the cronjob_manage tool)
 *   - `~/.deapth/cron/executions.jsonl` (each execution record, append-only)
 *   - `~/.deapth/cron/output/<jobId>/<ts>.md` (single-run output)
 *   - `~/.deapth/cron/deliveries/<jobId>/<ts>.md` (delivery copy, wrap_response-wrapped)
 * Lenient reads: accepts a bare array or Hermes's `{ jobs: [...] }`; writes use a bare array with atomic rename.
 * Cross-process lock: mkdir lock dir (atomic), stale timeout auto-reclaimed; all read-modify-writes go through withCronLock.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import type { CronExecution, CronJob } from './types.ts'

export function jobsFilePath(dir: string): string {
  return join(dir, 'jobs.json')
}

export function outputDir(dir: string): string {
  return join(dir, 'output')
}

export function loadJobs(dir: string): CronJob[] {
  const path = jobsFilePath(dir)
  if (!existsSync(path)) return []
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return []
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    try { renameSync(path, `${path}.corrupt-${Date.now()}`) } catch { /* ignore */ }
    return []
  }
  if (Array.isArray(raw)) return raw as CronJob[]
  if (raw && typeof raw === 'object' && Array.isArray((raw as { jobs?: unknown }).jobs)) {
    return (raw as { jobs: CronJob[] }).jobs
  }
  return []
}

export function saveJobs(dir: string, jobs: CronJob[]): void {
  mkdirSync(dir, { recursive: true })
  const path = jobsFilePath(dir)
  const tmp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`
  writeFileSync(tmp, JSON.stringify(jobs, null, 2), 'utf8')
  renameSync(tmp, path)
}

/** Persist a single run's output to `<dir>/output/<jobId>/<ts>.md`. */
export function saveJobOutput(dir: string, jobId: string, output: string): string | undefined {
  try {
    const d = join(outputDir(dir), jobId)
    mkdirSync(d, { recursive: true })
    const p = join(d, `${Date.now()}.md`)
    writeFileSync(p, output, 'utf8')
    return p
  } catch {
    return undefined
  }
}

/** The most recent output text (for context_from references / CLI viewing). */
export function readLatestOutput(dir: string, jobId: string): string | null {
  try {
    const d = join(outputDir(dir), jobId)
    if (!existsSync(d)) return null
    const files = readdirSync(d).filter((f) => f.endsWith('.md')).sort()
    if (!files.length) return null
    return readFileSync(join(d, files[files.length - 1]!), 'utf8')
  } catch {
    return null
  }
}

/** Persist the delivery copy (the final wrap_response-wrapped text). */
export function saveDelivery(dir: string, jobId: string, content: string): string | undefined {
  try {
    const d = join(dir, 'deliveries', jobId)
    mkdirSync(d, { recursive: true })
    const p = join(d, `${Date.now()}.md`)
    writeFileSync(p, content, 'utf8')
    return p
  } catch {
    return undefined
  }
}

/** Execution-record store: `<dir>/executions.db` (SQLite, adapted from Hermes cron/executions.db audit ledger). */
export function executionsDbPath(dir: string): string {
  return join(dir, 'executions.db')
}

function openExecDb(dir: string): DatabaseSync {
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(executionsDbPath(dir))
  try { db.exec('PRAGMA busy_timeout = 5000') } catch { /* ignore */ }
  db.exec(`
    CREATE TABLE IF NOT EXISTS executions (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      job_name TEXT,
      trigger TEXT,
      started_at INTEGER,
      finished_at INTEGER,
      status TEXT,
      error TEXT,
      output_chars INTEGER,
      session_id TEXT
    )
  `)
  db.exec('CREATE INDEX IF NOT EXISTS idx_exec_job_started ON executions(job_id, started_at DESC)')
  // one-time migration of the legacy executions.jsonl (original kept, renamed .migrated)
  const legacy = join(dir, 'executions.jsonl')
  if (existsSync(legacy)) {
    try {
      const ins = db.prepare(
        'INSERT OR IGNORE INTO executions (id, job_id, job_name, trigger, started_at, finished_at, status, error, output_chars, session_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      for (const line of readFileSync(legacy, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try {
          const r = JSON.parse(line) as CronExecution
          ins.run(r.id, r.jobId, r.jobName ?? null, r.trigger ?? null, r.startedAt ?? null, r.finishedAt ?? null, r.status ?? null, r.error ?? null, r.outputChars ?? null, r.sessionId ?? null)
        } catch { /* skip bad line */ }
      }
      renameSync(legacy, `${legacy}.migrated`)
    } catch { /* a migration failure doesn't affect using the new store */ }
  }
  return db
}

export function appendExecution(dir: string, rec: CronExecution): void {
  try {
    const db = openExecDb(dir)
    try {
      db.prepare(
        'INSERT OR REPLACE INTO executions (id, job_id, job_name, trigger, started_at, finished_at, status, error, output_chars, session_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(rec.id, rec.jobId, rec.jobName ?? null, rec.trigger ?? null, rec.startedAt ?? null, rec.finishedAt ?? null, rec.status ?? null, rec.error ?? null, rec.outputChars ?? null, rec.sessionId ?? null)
      // trim: keep the most recent 2000 (capacity-control idea adapted from Hermes MAX_TERMINAL_EXECUTIONS)
      db.exec("DELETE FROM executions WHERE id IN (SELECT id FROM executions ORDER BY started_at ASC LIMIT MAX(0, (SELECT COUNT(*) FROM executions) - 2000))")
    } finally {
      db.close()
    }
  } catch {
    /* an execution-record failure doesn't affect scheduling */
  }
}

export function listExecutions(dir: string, opts: { jobId?: string; limit?: number } = {}): CronExecution[] {
  try {
    if (!existsSync(executionsDbPath(dir)) && !existsSync(join(dir, 'executions.jsonl'))) return []
    const db = openExecDb(dir)
    try {
      const limit = Math.max(1, Math.min(opts.limit ?? 50, 500))
      const rows = opts.jobId
        ? (db.prepare('SELECT * FROM executions WHERE job_id = ? ORDER BY started_at DESC LIMIT ?').all(opts.jobId, limit) as any[])
        : (db.prepare('SELECT * FROM executions ORDER BY started_at DESC LIMIT ?').all(limit) as any[])
      return rows.map((r) => ({
        id: String(r.id),
        jobId: String(r.job_id),
        jobName: String(r.job_name ?? ''),
        trigger: (r.trigger ?? 'schedule') as CronExecution['trigger'],
        startedAt: Number(r.started_at ?? 0),
        finishedAt: Number(r.finished_at ?? 0),
        status: (r.status ?? 'unknown') as CronExecution['status'],
        ...(r.error ? { error: String(r.error) } : {}),
        ...(r.output_chars !== null && r.output_chars !== undefined ? { outputChars: Number(r.output_chars) } : {}),
        ...(r.session_id ? { sessionId: String(r.session_id) } : {}),
      }))
    } finally {
      db.close()
    }
  } catch {
    return []
  }
}

/** Delivery-record store (`<dir>/deliveries.db`, storage slot adapted from Hermes cron/deliveries.db; deapth has no external channel so the status is always stored). */
export function recordDelivery(dir: string, rec: { id: string; jobId: string; jobName: string; target: string; createdAt: number; status?: string; contentChars?: number; path?: string }): void {
  try {
    mkdirSync(dir, { recursive: true })
    const db = new DatabaseSync(join(dir, 'deliveries.db'))
    try {
      try { db.exec('PRAGMA busy_timeout = 5000') } catch { /* ignore */ }
      db.exec(`
        CREATE TABLE IF NOT EXISTS deliveries (
          id TEXT PRIMARY KEY,
          job_id TEXT NOT NULL,
          job_name TEXT,
          target TEXT,
          created_at INTEGER,
          status TEXT,
          content_chars INTEGER,
          path TEXT
        )
      `)
      db.prepare('INSERT OR REPLACE INTO deliveries (id, job_id, job_name, target, created_at, status, content_chars, path) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(rec.id, rec.jobId, rec.jobName ?? null, rec.target ?? null, rec.createdAt ?? null, rec.status ?? 'stored', rec.contentChars ?? null, rec.path ?? null)
    } finally {
      db.close()
    }
  } catch {
    /* a delivery-record failure doesn't affect the main flow */
  }
}

/**
 * Cross-process mutex (atomic mkdir creation + stale reclaim).
 * Returns fn's result; a lock held too long (> staleMs) is auto-cleared and retried; throws on timeout.
 */
export async function withCronLock<T>(dir: string, fn: () => T | Promise<T>, opts: { timeoutMs?: number; staleMs?: number } = {}): Promise<T> {
  mkdirSync(dir, { recursive: true })
  const lockDir = join(dir, '.lock')
  const timeoutMs = opts.timeoutMs ?? 15_000
  const staleMs = opts.staleMs ?? 30_000
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      mkdirSync(lockDir)
      break
    } catch (e) {
      // already exists: check whether it's stale (holding process crashed)
      try {
        const st = statSync(lockDir)
        if (Date.now() - st.mtimeMs > staleMs) {
          try { rmSync(lockDir, { recursive: true, force: true }) } catch { /* ignore */ }
          continue
        }
      } catch { /* lock just released, retry */ }
      if (Date.now() > deadline) throw new Error('cron lock timeout (another process is holding the cron lock)')
      await new Promise((r) => setTimeout(r, 40 + Math.floor(Math.random() * 40)))
    }
  }
  try {
    return await fn()
  } finally {
    try { rmSync(lockDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

/** Close out a job's leftover running execution records into a terminal state (for zombie reclaim / manual cleanup). */
export function closeRunningExecutions(dir: string, jobId: string, status: string, error: string): number {
  try {
    if (!existsSync(executionsDbPath(dir))) return 0
    const db = openExecDb(dir)
    try {
      const res = db.prepare("UPDATE executions SET status = ?, error = ?, finished_at = ? WHERE job_id = ? AND status = 'running'")
        .run(status, error, Date.now(), jobId)
      return Number((res as { changes?: number }).changes ?? 0)
    } finally {
      db.close()
    }
  } catch {
    return 0
  }
}
