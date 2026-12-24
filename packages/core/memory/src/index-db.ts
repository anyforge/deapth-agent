/** Memory v2 SQLite read model (disposable, rebuildable from JSONL/MD): docs + facets + doc_entities + dual FTS5 tables + a file cursor. */
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { tokenizeForIndex } from './schema.ts'

export interface IndexDoc {
  id: string
  kind: string
  target?: string
  project_key?: string
  session_id?: string
  title?: string
  text: string
  summary?: string
  type?: string
  status?: string
  created_at?: string
  mentioned_at?: string
  importance?: number
  proof_count?: number
  content_hash?: string
  meta?: Record<string, unknown>
  facets?: Array<{ key: string; value: string }>
  entities?: string[]
  blobs?: Record<string, string>
}

export interface IndexHit extends IndexDoc {
  score: number
  route: 'tokens' | 'trigram'
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS docs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  target TEXT,
  project_key TEXT,
  session_id TEXT,
  title TEXT,
  text TEXT,
  summary TEXT,
  type TEXT,
  status TEXT DEFAULT 'active',
  created_at TEXT,
  mentioned_at TEXT,
  importance REAL DEFAULT 0,
  proof_count INTEGER DEFAULT 0,
  content_hash TEXT,
  meta_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_docs_kind ON docs(kind);
CREATE INDEX IF NOT EXISTS idx_docs_scope ON docs(project_key, session_id);
CREATE INDEX IF NOT EXISTS idx_docs_time ON docs(mentioned_at, created_at);
CREATE INDEX IF NOT EXISTS idx_docs_status ON docs(status);
CREATE TABLE IF NOT EXISTS facets (
  doc_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_facets_key ON facets(key, value);
CREATE INDEX IF NOT EXISTS idx_facets_doc ON facets(doc_id);
CREATE TABLE IF NOT EXISTS doc_entities (
  doc_id TEXT NOT NULL,
  entity TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_doc_entities ON doc_entities(entity, doc_id);
CREATE TABLE IF NOT EXISTS retrieval_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  session_id TEXT,
  query TEXT,
  returned TEXT,
  tokens_injected INTEGER DEFAULT 0,
  degraded INTEGER DEFAULT 0
);
CREATE VIRTUAL TABLE IF NOT EXISTS fts_tokens USING fts5(doc_id UNINDEXED, tokens, tokenize='unicode61');
CREATE VIRTUAL TABLE IF NOT EXISTS fts_trigram USING fts5(doc_id UNINDEXED, text, tokenize='trigram');
CREATE TABLE IF NOT EXISTS file_cursors (path TEXT PRIMARY KEY, offset INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
`

function escapeFts(s: string): string { return s.replace(/"/g, '""') }

export class MemoryIndexDb {
  private db: DatabaseSync

  constructor(private readonly path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    try { this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;') } catch { /* ignore */ }
    this.db.exec(SCHEMA)
  }

  close(): void { try { this.db.close() } catch { /* ignore */ } }

  integrity(): string {
    try { const row = this.db.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined; return row?.quick_check ?? 'unknown' } catch (e) { return `error: ${String((e as Error)?.message ?? e)}` }
  }

  count(): { docs: number; observations: number; facts: number } {
    const q = (sql: string) => Number((this.db.prepare(sql).get() as { n?: number } | undefined)?.n ?? 0)
    return {
      docs: q('SELECT COUNT(*) AS n FROM docs'),
      observations: q("SELECT COUNT(*) AS n FROM docs WHERE kind='observation'"),
      facts: q("SELECT COUNT(*) AS n FROM docs WHERE kind='fact'"),
    }
  }

  getCursor(file: string): number {
    const row = this.db.prepare('SELECT offset FROM file_cursors WHERE path=?').get(file) as { offset?: number } | undefined
    return Number(row?.offset ?? 0)
  }

  setCursor(file: string, offset: number): void {
    this.db.prepare('INSERT INTO file_cursors(path,offset) VALUES(?,?) ON CONFLICT(path) DO UPDATE SET offset=excluded.offset').run(file, offset)
  }

  metaGet(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key=?').get(key) as { value?: string } | undefined
    return row?.value ?? null
  }
  metaSet(key: string, value: string): void {
    this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value)
  }

  removeDoc(id: string): void {
    try {
      this.db.exec('BEGIN')
      this.db.prepare('DELETE FROM docs WHERE id=?').run(id)
      this.db.prepare('DELETE FROM facets WHERE doc_id=?').run(id)
      this.db.prepare('DELETE FROM doc_entities WHERE doc_id=?').run(id)
      this.db.prepare('DELETE FROM fts_tokens WHERE doc_id=?').run(id)
      this.db.prepare('DELETE FROM fts_trigram WHERE doc_id=?').run(id)
      this.db.exec('COMMIT')
    } catch { try { this.db.exec('ROLLBACK') } catch { /* ignore */ } }
  }

  upsertDoc(doc: IndexDoc): void {
    const tokens = tokenizeForIndex([doc.title ?? '', doc.summary ?? '', doc.text].join('\n')).join(' ')
    try {
      this.db.prepare(`INSERT INTO docs(id,kind,target,project_key,session_id,title,text,summary,type,status,created_at,mentioned_at,importance,proof_count,content_hash,meta_json)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,target=excluded.target,project_key=excluded.project_key,session_id=excluded.session_id,title=excluded.title,text=excluded.text,summary=excluded.summary,type=excluded.type,status=excluded.status,created_at=excluded.created_at,mentioned_at=excluded.mentioned_at,importance=excluded.importance,proof_count=excluded.proof_count,content_hash=excluded.content_hash,meta_json=excluded.meta_json`).run(
        doc.id, doc.kind, doc.target ?? null, doc.project_key ?? null, doc.session_id ?? null, doc.title ?? null,
        doc.text, doc.summary ?? null, doc.type ?? null, doc.status ?? 'active', doc.created_at ?? null,
        doc.mentioned_at ?? doc.created_at ?? null, doc.importance ?? 0, doc.proof_count ?? 0, doc.content_hash ?? null,
        doc.meta ? JSON.stringify(doc.meta) : null,
      )
      this.db.prepare('DELETE FROM facets WHERE doc_id=?').run(doc.id)
      for (const f of doc.facets ?? []) this.db.prepare('INSERT INTO facets(doc_id,key,value) VALUES(?,?,?)').run(doc.id, f.key, f.value)
      this.db.prepare('DELETE FROM doc_entities WHERE doc_id=?').run(doc.id)
      for (const e of doc.entities ?? []) this.db.prepare('INSERT INTO doc_entities(doc_id,entity) VALUES(?,?)').run(doc.id, e)
      this.db.prepare('DELETE FROM fts_tokens WHERE doc_id=?').run(doc.id)
      this.db.prepare('DELETE FROM fts_trigram WHERE doc_id=?').run(doc.id)
      this.db.prepare('INSERT INTO fts_tokens(doc_id,tokens) VALUES(?,?)').run(doc.id, tokens)
      this.db.prepare('INSERT INTO fts_trigram(doc_id,text) VALUES(?,?)').run(doc.id, [doc.title ?? '', doc.text, doc.summary ?? ''].join('\n'))
    } catch { /* a single-record index failure never corrupts the whole store */ }
  }

  rebuild(docs: readonly IndexDoc[]): void {
    this.db.exec('BEGIN')
    try {
      this.db.exec('DELETE FROM docs; DELETE FROM facets; DELETE FROM doc_entities; DELETE FROM fts_tokens; DELETE FROM fts_trigram;')
      this.db.exec('COMMIT')
    } catch { try { this.db.exec('ROLLBACK') } catch { /* ignore */ } }
    for (const d of docs) this.upsertDoc(d)
    try { this.db.exec('PRAGMA optimize') } catch { /* ignore */ }
  }

  updateStatus(id: string, status: string): void {
    try { this.db.prepare('UPDATE docs SET status=? WHERE id=?').run(status, id) } catch { /* ignore */ }
  }

  resetDocsByKinds(kinds: readonly string[]): void {
    try {
      const rows = this.db.prepare(`SELECT id FROM docs WHERE kind IN (${kinds.map(() => '?').join(',')})`).all(...kinds) as Array<{ id: string }>
      for (const r of rows) this.removeDoc(r.id)
    } catch { /* ignore */ }
  }

  resetAll(): void {
    this.db.exec('DELETE FROM docs; DELETE FROM facets; DELETE FROM doc_entities; DELETE FROM fts_tokens; DELETE FROM fts_trigram; DELETE FROM file_cursors;')
  }

  private filtersSql(filters: { kind?: string; kinds?: string[]; project_key?: string; session_id?: string; status?: string; type?: string; scope?: string }, alias = 'd'): { sql: string; params: Array<string | number | null> } {
    const clauses: string[] = []
    const params: Array<string | number | null> = []
    if (filters.kind) { clauses.push(`${alias}.kind=?`); params.push(filters.kind) }
    if (filters.kinds?.length) { clauses.push(`${alias}.kind IN (${filters.kinds.map(() => '?').join(',')})`); params.push(...filters.kinds) }
    if (filters.project_key) { clauses.push(`${alias}.project_key=?`); params.push(filters.project_key) }
    if (filters.session_id) { clauses.push(`${alias}.session_id=?`); params.push(filters.session_id) }
    if (filters.type) { clauses.push(`${alias}.type=?`); params.push(filters.type) }
    if (filters.status) { clauses.push(`${alias}.status=?`); params.push(filters.status) } else clauses.push(`${alias}.status != 'deprecated'`)
    if (filters.scope && filters.scope !== 'all') {
      if (filters.scope === 'project' && filters.project_key) { clauses.push(`${alias}.project_key=?`); params.push(filters.project_key) }
    }
    return { sql: clauses.length ? ` AND ${clauses.join(' AND ')}` : '', params }
  }

  private rowToDoc(r: Record<string, unknown>): IndexDoc {
    return {
      id: String(r.id), kind: String(r.kind), ...(r.target ? { target: String(r.target) } : {}),
      ...(r.project_key ? { project_key: String(r.project_key) } : {}), ...(r.session_id ? { session_id: String(r.session_id) } : {}),
      ...(r.title ? { title: String(r.title) } : {}), text: String(r.text ?? ''), ...(r.summary ? { summary: String(r.summary) } : {}),
      ...(r.type ? { type: String(r.type) } : {}), status: String(r.status ?? 'active'),
      ...(r.created_at ? { created_at: String(r.created_at) } : {}), ...(r.mentioned_at ? { mentioned_at: String(r.mentioned_at) } : {}),
      importance: Number(r.importance ?? 0), proof_count: Number(r.proof_count ?? 0), ...(r.content_hash ? { content_hash: String(r.content_hash) } : {}),
      ...(r.meta_json ? { meta: (() => { try { return JSON.parse(String(r.meta_json)) as Record<string, unknown> } catch { return {} } })() } : {}),
    }
  }

  searchTokens(tokens: readonly string[], filters: Parameters<MemoryIndexDb['filtersSql']>[0], limit = 50): IndexHit[] {
    if (!tokens.length) return []
    const f = this.filtersSql(filters)
    const run = (match: string): IndexHit[] => {
      try {
        const stmt = this.db.prepare(`SELECT d.*, bm25(fts_tokens) AS bm FROM fts_tokens JOIN docs d ON d.id=fts_tokens.doc_id WHERE fts_tokens MATCH ?${f.sql} ORDER BY bm LIMIT ?`)
        const rows = stmt.all(match, ...f.params, limit) as Record<string, unknown>[]
        return rows.map((r) => ({ ...this.rowToDoc(r), score: -Number(r.bm ?? 0), route: 'tokens' as const }))
      } catch { return [] }
    }
    const andQ = tokens.map((t) => `"${escapeFts(t)}"`).join(' AND ')
    const orQ = tokens.map((t) => `"${escapeFts(t)}"`).join(' OR ')
    const a = run(andQ)
    if (a.length) return a
    return run(orQ)
  }

  searchTrigram(raw: string, filters: Parameters<MemoryIndexDb['filtersSql']>[0], limit = 50): IndexHit[] {
    const q = raw.trim()
    if (q.length < 2) return []
    const f = this.filtersSql(filters)
    try {
      const stmt = this.db.prepare(`SELECT d.*, bm25(fts_trigram) AS bm FROM fts_trigram JOIN docs d ON d.id=fts_trigram.doc_id WHERE fts_trigram MATCH ?${f.sql} ORDER BY bm LIMIT ?`)
      const rows = stmt.all(`"${escapeFts(q)}"`, ...f.params, limit) as Record<string, unknown>[]
      return rows.map((r) => ({ ...this.rowToDoc(r), score: -Number(r.bm ?? 0), route: 'trigram' as const }))
    } catch { return [] }
  }

  searchFacets(key: string, value: string, filters: Parameters<MemoryIndexDb['filtersSql']>[0], limit = 30): IndexHit[] {
    const f = this.filtersSql(filters)
    try {
      const stmt = this.db.prepare(`SELECT d.* FROM facets f JOIN docs d ON d.id=f.doc_id WHERE f.key=? AND f.value LIKE ?${f.sql} LIMIT ?`)
      const rows = stmt.all(key, `%${value}%`, ...f.params, limit) as Record<string, unknown>[]
      return rows.map((r) => ({ ...this.rowToDoc(r), score: 1, route: 'tokens' as const }))
    } catch { return [] }
  }

  searchEntities(entities: readonly string[], filters: Parameters<MemoryIndexDb['filtersSql']>[0], limit = 30): IndexHit[] {
    if (!entities.length) return []
    const f = this.filtersSql(filters)
    try {
      const stmt = this.db.prepare(`SELECT DISTINCT d.* FROM doc_entities e JOIN docs d ON d.id=e.doc_id WHERE e.entity IN (${entities.map(() => '?').join(',')})${f.sql} LIMIT ?`)
      const rows = stmt.all(...entities, ...f.params, limit) as Record<string, unknown>[]
      return rows.map((r) => ({ ...this.rowToDoc(r), score: 0.8, route: 'tokens' as const }))
    } catch { return [] }
  }

  getDocs(ids: readonly string[]): IndexDoc[] {
    if (!ids.length) return []
    try {
      const stmt = this.db.prepare(`SELECT * FROM docs WHERE id IN (${ids.map(() => '?').join(',')})`)
      return (stmt.all(...ids) as Record<string, unknown>[]).map((r) => this.rowToDoc(r))
    } catch { return [] }
  }

  listRecent(filters: { kind?: string; kinds?: string[]; project_key?: string; session_id?: string; status?: string }, limit = 50): IndexDoc[] {
    const f = this.filtersSql(filters)
    try {
      const rows = this.db.prepare(`SELECT d.* FROM docs d WHERE 1=1${f.sql} ORDER BY COALESCE(d.mentioned_at,d.created_at) DESC LIMIT ?`).all(...f.params, limit) as Record<string, unknown>[]
      return rows.map((r) => this.rowToDoc(r))
    } catch { return [] }
  }

  logRetrieval(sessionId: string | undefined, query: string, ids: string[], tokensInjected: number, degraded: boolean): void {
    try {
      this.db.prepare('INSERT INTO retrieval_log(ts,session_id,query,returned,tokens_injected,degraded) VALUES(?,?,?,?,?,?)').run(new Date().toISOString(), sessionId ?? null, query, ids.join(','), tokensInjected, degraded ? 1 : 0)
    } catch { /* ignore */ }
  }

  auditCounts(): Record<string, unknown> {
    try {
      const rows = this.db.prepare('SELECT kind, status, COUNT(*) AS n FROM docs GROUP BY kind, status').all() as Array<{ kind: string; status: string; n: number }>
      const out: Record<string, Record<string, number>> = {}
      for (const r of rows) { (out[r.kind] ??= {})[r.status] = Number(r.n) }
      const dup = this.db.prepare('SELECT content_hash, COUNT(*) AS n FROM docs WHERE content_hash IS NOT NULL GROUP BY content_hash HAVING n>1 LIMIT 20').all() as Array<{ content_hash: string; n: number }>
      return { byKind: out, duplicateHashes: dup.length, duplicates: dup }
    } catch { return {} }
  }

  closeRaw(): DatabaseSync { return this.db }
}
