/**
 * Memory index layer (disposable sqlite FTS5; the truth is in MEMORY.md / USER.md / ontology.json / project docs):
 * dual FTS tables (unicode61 tokenizer for English, trigram for CJK substrings), same structure as session-query.
 * Index file defaults to `~/.deapth/index/memory.db`; if corrupt or deleted, reindex from the truth layer.
 */

import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'

export interface MemoryDoc {
  /** memory | user | project | entity | event | relation */
  kind: string
  /** Source identifier (entry id / entity id / event id / file path) */
  id: string
  text: string
  /** Additional display info (e.g. entity type, event time, owning file) */
  meta?: string
}

export interface MemorySearchHit extends MemoryDoc {
  score?: number
}

export class MemoryIndex {
  private db: DatabaseSync

  constructor(private readonly path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = openRecoverable(path)
  }

  close(): void {
    try {
      this.db.close()
    } catch {
      /* ignore */
    }
  }

  /** Full rebuild (memory entries are tiny in number, so a straight wipe-and-reload is simplest). */
  rebuild(docs: readonly MemoryDoc[]): void {
    try {
      this.db.exec('DELETE FROM docs_fts; DELETE FROM docs_trigram;')
      const ins = this.db.prepare('INSERT INTO docs_fts(kind, doc_id, meta, text) VALUES (?, ?, ?, ?)')
      const insT = this.db.prepare('INSERT INTO docs_trigram(kind, doc_id, meta, text) VALUES (?, ?, ?, ?)')
      this.db.exec('BEGIN')
      try {
        for (const d of docs) {
          ins.run(d.kind, d.id, d.meta ?? '', d.text)
          insT.run(d.kind, d.id, d.meta ?? '', d.text)
        }
        this.db.exec('COMMIT')
        try { this.db.exec('PRAGMA optimize') } catch { /* ignore */ }
      } catch (e) {
        this.db.exec('ROLLBACK')
        throw e
      }
    } catch (e) {
      // index corrupt: drop and rebuild once (disposable layer)
      this.reset()
      this.rebuildInNewDb(docs)
    }
  }

  private reset(): void {
    try {
      this.db.close()
    } catch {
      /* ignore */
    }
    try {
      // fall back to an in-memory DB: never block the main flow
      this.db = new DatabaseSync(':memory:')
      ensureSchema(this.db)
    } catch {
      /* ignore */
    }
  }

  private rebuildInNewDb(docs: readonly MemoryDoc[]): void {
    try {
      const ins = this.db.prepare('INSERT INTO docs_fts(kind, doc_id, meta, text) VALUES (?, ?, ?, ?)')
      const insT = this.db.prepare('INSERT INTO docs_trigram(kind, doc_id, meta, text) VALUES (?, ?, ?, ?)')
      for (const d of docs) {
        ins.run(d.kind, d.id, d.meta ?? '', d.text)
        insT.run(d.kind, d.id, d.meta ?? '', d.text)
      }
    } catch {
      /* ignore */
    }
  }

  private queryFts(table: 'docs_fts' | 'docs_trigram', match: string, limit: number): MemorySearchHit[] {
    const stmt = this.db.prepare(`SELECT kind, doc_id AS id, meta, text FROM ${table} WHERE ${table} MATCH ? ORDER BY rank LIMIT ?`)
    const rows = stmt.all(match, limit) as Array<{ kind: string; id: string; meta: string; text: string }>
    return rows.map((r) => ({ kind: r.kind, id: r.id, meta: r.meta, text: r.text }))
  }

  /** Keyword search: unicode61 token OR query + trigram substrings (CJK); LIKE fallback on failure. */
  search(query: string, opts: { limit?: number; kind?: string } = {}): MemorySearchHit[] {
    const q = String(query ?? '').trim()
    const limit = Math.max(1, Math.min(opts.limit ?? 20, 100))
    if (!q) return []
    const terms = q.split(/\s+/).filter(Boolean).slice(0, 8)
    const match = terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ')
    const out: MemorySearchHit[] = []
    const seen = new Set<string>()
    const push = (hits: MemorySearchHit[]) => {
      for (const h of hits) {
        const k = `${h.kind}\u0000${h.id}`
        if (seen.has(k)) continue
        if (opts.kind && h.kind !== opts.kind) continue
        seen.add(k)
        out.push(h)
        if (out.length >= limit) break
      }
    }
    try {
      push(this.queryFts('docs_fts', match, limit))
    } catch {
      /* FTS syntax error / corruption → LIKE fallback */
    }
    if (out.length < limit) {
      try {
        push(this.queryFts('docs_trigram', match, limit))
      } catch {
        /* ignore when trigram is unusable (tokens under 3 chars) */
      }
    }
    if (!out.length) {
      try {
        const stmt = this.db.prepare("SELECT kind, doc_id AS id, meta, text FROM docs_fts WHERE text LIKE ? LIMIT ?")
        push(stmt.all(`%${q}%`, limit) as unknown as MemorySearchHit[])
      } catch {
        /* ignore */
      }
    }
    return out
  }
}

function ensureSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
      kind UNINDEXED,
      doc_id UNINDEXED,
      meta UNINDEXED,
      text,
      tokenize = 'unicode61'
    )
  `)
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS docs_trigram USING fts5(
      kind UNINDEXED,
      doc_id UNINDEXED,
      meta UNINDEXED,
      text,
      tokenize = 'trigram'
    )
  `)
}

function openRecoverable(path: string): DatabaseSync {
  try {
    const db = new DatabaseSync(path)
    ensureSchema(db)
    // simple integrity probe
    db.prepare('SELECT count(*) AS n FROM docs_fts').get()
    return db
  } catch {
    try {
      // corrupt: delete the file and rebuild
      if (path !== ':memory:') rmSync(path, { force: true })
    } catch {
      /* ignore */
    }
    const db = new DatabaseSync(path)
    ensureSchema(db)
    return db
  }
}
