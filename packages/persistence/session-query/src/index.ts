/**
 * SQLite FTS5 session search (a disposable index layer). Structure adapted from a similar implementation's `reference`:
 * a `sessions` metadata table + a `docs` FTS5 virtual table; the index can be dropped anytime and rebuilt from the jsonl truth layer.
 * Trimmed version: a single FTS table + `node:sqlite` (DatabaseSync), currently using unicode61 tokenization (CJK tokenization deferred).
 */

import { Context, Service } from '@deapth/cordis'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import type { SessionEvent, SessionHeader, SessionId, SessionUsage } from '@deapth/session'

export interface SessionQueryConfig {
  /** sqlite index file path (`:memory:` or a disk path; a disk path can be dropped and rebuilt anytime). */
  path: string
}

/** One full-text hit. */
export interface SessionSearchHit {
  readonly sessionId: SessionId
  readonly seq: number
  readonly type: string
  readonly text: string
}

/** Extract searchable text from an event: prefer the content/text field, else JSON-serialize. */
function textOf(event: SessionEvent): string {
  const d = event.data
  if (typeof d === 'string') return d
  if (d !== null && typeof d === 'object') {
    const o = d as Record<string, unknown>
    if (typeof o.content === 'string') return o.content
    if (typeof o.text === 'string') return o.text
  }
  return JSON.stringify(d ?? '')
}

/** Build the schema (tables + dual FTS5 indexes). */
function ensureSchema(db: DatabaseSync): void {
  db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id         TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      ) STRICT
    `)
  // usage/timestamp index (disposable): billing metadata per event, keyed by (session_id, seq).
  // independent of the FTS text index; only for aggregation/reads, never part of full-text search.
  db.exec(`
      CREATE TABLE IF NOT EXISTS event_usage (
        session_id  TEXT NOT NULL,
        seq         INTEGER NOT NULL,
        started_at  INTEGER,
        finished_at INTEGER,
        usage_json  TEXT,
        PRIMARY KEY (session_id, seq)
      ) STRICT
    `)
  // dual indexes (adapted from Hermes): docs uses unicode61 (English words), docs_trigram uses trigram (CJK substrings)
  db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS docs USING fts5(
        text,
        session_id UNINDEXED,
        seq UNINDEXED,
        type UNINDEXED,
        tokenize = 'unicode61'
      )
    `)
  db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS docs_trigram USING fts5(
        text,
        session_id UNINDEXED,
        seq UNINDEXED,
        type UNINDEXED,
        tokenize = 'trigram'
      )
    `)
}

/** Open (delete-and-rebuild once if corrupt): the index layer is disposable, the truth is in jsonl, re-index anytime. */
function openRecoverable(path: string, init: (db: DatabaseSync) => void): DatabaseSync {
  try {
    const db = new DatabaseSync(path)
    db.exec('PRAGMA journal_mode = WAL')
    init(db)
    return db
  } catch (error) {
    if (path === ':memory:') throw error
    try {
      rmSync(path, { force: true })
      rmSync(`${path}-wal`, { force: true })
      rmSync(`${path}-shm`, { force: true })
    } catch {
      // re-throw the original error if deletion fails
    }
    const db = new DatabaseSync(path)
    db.exec('PRAGMA journal_mode = WAL')
    init(db)
    return db
  }
}

export class SessionQueryService extends Service {
  private readonly db: DatabaseSync
  private closed = false

  constructor(ctx: Context, config: SessionQueryConfig) {
    super(ctx, 'sessionQuery')
    if (config.path !== ':memory:') {
      mkdirSync(dirname(config.path), { recursive: true, mode: 0o700 })
    }
    this.db = openRecoverable(config.path, (db) => ensureSchema(db))
    // release the sqlite handle / WAL over the context lifetime (otherwise files stay held until process exit).
    this.ctx.effect(() => () => this.close())
  }

  /** Index (or re-index) a session: upsert metadata + rebuild the dual indexes. */
  index(id: SessionId, header: SessionHeader, events: readonly SessionEvent[]): void {
    this.db.prepare('INSERT OR REPLACE INTO sessions (id, created_at) VALUES (?, ?)').run(String(id), header.createdAt)
    this.db.prepare('DELETE FROM docs WHERE session_id = ?').run(String(id))
    this.db.prepare('DELETE FROM docs_trigram WHERE session_id = ?').run(String(id))
    this.db.prepare('DELETE FROM event_usage WHERE session_id = ?').run(String(id))
    const insert = this.db.prepare('INSERT INTO docs (text, session_id, seq, type) VALUES (?, ?, ?, ?)')
    const insertTrigram = this.db.prepare('INSERT INTO docs_trigram (text, session_id, seq, type) VALUES (?, ?, ?, ?)')
    const insertUsage = this.db.prepare(
      'INSERT OR REPLACE INTO event_usage (session_id, seq, started_at, finished_at, usage_json) VALUES (?, ?, ?, ?, ?)',
    )
    for (const event of events) {
      const text = textOf(event)
      insert.run(text, String(id), event.seq, event.type)
      insertTrigram.run(text, String(id), event.seq, event.type)
      insertUsage.run(
        String(id),
        event.seq,
        event.startedAt ?? null,
        event.finishedAt ?? null,
        event.usage !== undefined ? JSON.stringify(event.usage) : null,
      )
    }
  }

  /** Full-text search: CJK uses the trigram substring index, otherwise the unicode61 word index. Queries are phrase-escaped to avoid operators. */
  search(query: string, limit = 50): SessionSearchHit[] {
    const q = query.trim()
    if (!q) return []
    const n = Number.isFinite(limit) && limit > 0 ? Math.min(Math.trunc(limit), 10000) : 50
    const hasHan = /\p{Script=Han}/u.test(q)
    if (hasHan) {
      // trigram needs at least a 3-char substring to match; 1-2 han chars (or a very short CJK query) fall back to a LIKE substring scan.
      const hanCount = (q.match(/\p{Script=Han}/gu) ?? []).length
      if (hanCount < 3) return this.likeSearch(q, n)
    }
    const safe = `"${q.replace(/"/g, '""')}"`
    const table = hasHan ? 'docs_trigram' : 'docs'
    const rows = this.db
      .prepare(`SELECT session_id, seq, type, text FROM ${table} WHERE ${table} MATCH ? ORDER BY rank LIMIT ?`)
      .all(safe, n) as Array<{ session_id: string; seq: number; type: string; text: string }>
    return rows.map((r) => ({ sessionId: r.session_id as SessionId, seq: r.seq, type: r.type, text: r.text }))
  }

  /** LIKE substring-scan fallback for short CJK queries (trigram can't hit <3-char substrings). */
  private likeSearch(query: string, limit: number): SessionSearchHit[] {
    const escaped = query.replace(/[\\%_]/g, (c) => `\\${c}`)
    const rows = this.db
      .prepare(`SELECT session_id, seq, type, text FROM docs_trigram WHERE text LIKE ? ESCAPE '\\' ORDER BY session_id, seq LIMIT ?`)
      .all(`%${escaped}%`, limit) as Array<{ session_id: string; seq: number; type: string; text: string }>
    return rows.map((r) => ({ sessionId: r.session_id as SessionId, seq: r.seq, type: r.type, text: r.text }))
  }

  /** Remove one session's index. */
  remove(id: SessionId): void {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(String(id))
    this.db.prepare('DELETE FROM docs WHERE session_id = ?').run(String(id))
    this.db.prepare('DELETE FROM docs_trigram WHERE session_id = ?').run(String(id))
    this.db.prepare('DELETE FROM event_usage WHERE session_id = ?').run(String(id))
  }

  /** Read a session's indexed usage/timestamps (ascending by seq). */
  usage(id: SessionId): Array<{ seq: number; startedAt?: number; finishedAt?: number; usage?: SessionUsage }> {
    const rows = this.db
      .prepare('SELECT seq, started_at, finished_at, usage_json FROM event_usage WHERE session_id = ? ORDER BY seq')
      .all(String(id)) as Array<{ seq: number; started_at: number | null; finished_at: number | null; usage_json: string | null }>
    return rows.map((r) => ({
      seq: r.seq,
      ...(r.started_at !== null ? { startedAt: r.started_at } : {}),
      ...(r.finished_at !== null ? { finishedAt: r.finished_at } : {}),
      ...(r.usage_json !== null ? { usage: JSON.parse(r.usage_json) as SessionUsage } : {}),
    }))
  }

  /** Number of indexed sessions. */
  get sessionCount(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}

export default SessionQueryService

declare module '@deapth/cordis' {
  interface Context {
    sessionQuery: SessionQueryService
  }
}
