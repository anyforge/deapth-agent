/**
 * Ontology / knowledge-graph module (the ontology layer of memory): entities + relations + events.
 *
 * Adapted from Hermes's learning-graph idea, but extended into a reasonable ontology:
 * - entity: id / name / type / aliases / attrs (string attributes)
 * - relation: from --predicate--> to, with since/until/source; predicates have a schema:
 *   inverse (works_at ↔ employs), symmetric (knows / friend_of / related_to),
 *   transitive (is_a / part_of / located_in / depends_on)
 * - event: title / time / participants / place / summary / tags — supports event-entity inference
 * - inference (not persisted, computed on demand):
 *   1) inverse / symmetric edges
 *   2) transitive closure (with paths, cycle-safe)
 *   3) type inheritance: A is_a B (closure) → A inherits B's attrs (with source)
 *   4) colleague rule: a and b both works_at X → colleague_of(a, b)
 *   5) event derivation: participants of the same event → event_co_participant; participant → at_event_place of event.place
 * - graph search: neighbors / subgraph / shortestPath / queryRelations
 * - storage: `<dir>/ontology/ontology.jsonl` append-only log (archived under `<dir>/ontology/archive/`) (one upsert/add/delete/remove record per line, replayed on load to rebuild; O(1) append never rewrites the whole graph; auto-compacts into snapshot lines when the log gets too long); retrieval goes through MemoryIndex
 */

import { access, appendFile, mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { withFileLock } from '@deapth/shared/file-lock'
import { join } from 'node:path'

export interface OntEntity {
  id: string
  name: string
  type: string
  aliases?: string[]
  attrs?: Record<string, string>
  createdAt: number
  updatedAt: number
}

export interface OntRelation {
  id: string
  from: string
  predicate: string
  to: string
  since?: string
  until?: string
  source?: string
  createdAt: number
  /** Marker for inferred edges (infer) */
  inferred?: boolean
  /** Inference basis (path/rule) */
  via?: string
}

export interface OntEvent {
  id: string
  title: string
  time?: string
  participants?: string[]
  place?: string
  summary?: string
  tags?: string[]
  createdAt: number
}

/** append-only log record (one per ontology.jsonl line; replayed in order on load to rebuild the in-memory graph). */
interface OntLogRecord {
  v: 1
  op: 'entity' | 'relation' | 'event'
  action: 'upsert' | 'delete' | 'add' | 'remove'
  ts: number
  /** Full snapshot of an entity upsert */
  entity?: OntEntity
  /** id of an entity delete */
  id?: string
  /** Full snapshot of a relation add / id list of a relation remove */
  relation?: OntRelation
  ids?: string[]
  /** Full snapshot of an event add */
  event?: OntEvent
}

/** Ontology quotas and log caps (all from the ontology section of config.yaml, not hardcoded in callers). */
export interface OntologyLimits {
  /** Entity cap (rejects new adds past it). */
  maxEntities: number
  /** Relation cap. */
  maxRelations: number
  /** Event cap. */
  maxEvents: number
  /** Max characters per record (entity / relation / event JSON); 0 disables. */
  recordMaxChars: number
  /** Max bytes of ontology.jsonl (forces compaction past it); 0 disables. */
  maxLogBytes: number
  /** Event retention days (auto-archive + delete by event.time expiry; 0 disables). */
  eventTtlDays: number
  /** Minimum line-count threshold for auto-compaction. */
  compactMinLines: number
  /** Auto-compaction line factor (triggered when logLines > live object count × this value). */
  compactLineFactor: number
  /** Quota soft-limit reminder percentage (a warning is appended to the return message at this ratio). */
  softLimitPct: number
  /** Forward inference / forward-chain steps: max transitive-closure iteration rounds (0 disables the transitive closure; 1~32). */
  inferForwardSteps: number
  /** Backward inference / reverse query step cap: max graph-traversal steps for neighbors/shortestPath etc. (1~32). */
  inferBackwardSteps: number
  /** Cap on inferred edge count (prevents rule-combination explosion). */
  maxInferredEdges: number
  /** Number of archived history-log files to keep on compaction (0 = keep none / user-managed). */
  archiveKeep: number
}

export const DEFAULT_ONTOLOGY_LIMITS: OntologyLimits = {
  maxEntities: 2000,
  maxRelations: 5000,
  maxEvents: 1000,
  recordMaxChars: 1000,
  maxLogBytes: 2 * 1024 * 1024,
  eventTtlDays: 365,
  compactMinLines: 1500,
  compactLineFactor: 6,
  softLimitPct: 80,
  inferForwardSteps: 8,
  inferBackwardSteps: 5,
  maxInferredEdges: 2000,
  archiveKeep: 10,
}

/** Predicate semantics: inverse reverse relation; symmetric symmetric; transitive transitive. */
export const RELATION_SPECS: Record<string, { inverse?: string; symmetric?: boolean; transitive?: boolean; label?: string }> = {
  is_a: { transitive: true, label: '是一种' },
  instance_of: { label: '实例' },
  part_of: { transitive: true, inverse: 'has_part', label: '属于' },
  has_part: { inverse: 'part_of', label: '包含' },
  located_in: { transitive: true, label: '位于' },
  works_at: { inverse: 'employs', label: '就职于' },
  employs: { inverse: 'works_at', label: '雇佣' },
  knows: { symmetric: true, label: '认识' },
  friend_of: { symmetric: true, label: '朋友' },
  colleague_of: { symmetric: true, label: '同事' },
  family_of: { symmetric: true, label: '家人' },
  owns: { inverse: 'owned_by', label: '拥有' },
  owned_by: { inverse: 'owns', label: '属于' },
  leads: { inverse: 'led_by', label: '领导' },
  led_by: { inverse: 'leads', label: '由…领导' },
  member_of: { inverse: 'has_member', label: '成员' },
  has_member: { inverse: 'member_of', label: '有成员' },
  uses: { inverse: 'used_by', label: '使用' },
  used_by: { inverse: 'uses', label: '被使用' },
  depends_on: { transitive: true, inverse: 'required_by', label: '依赖' },
  required_by: { inverse: 'depends_on', label: '被依赖' },
  parent_of: { inverse: 'child_of', label: '父/母' },
  child_of: { inverse: 'parent_of', label: '子/女' },
  related_to: { symmetric: true, transitive: true, label: '相关' },
}

const TRANSITIVE_SPEC = (p: string): boolean => RELATION_SPECS[p]?.transitive === true

function stemName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9\u4e00-\u9fff-]/g, '')
    .slice(0, 64)
}

export class OntologyStore {
  private entities = new Map<string, OntEntity>()
  private relations: OntRelation[] = []
  private events: OntEvent[] = []
  private seq = 0
  private logLines = 0
  private logBytes = 0
  private writeChain: Promise<unknown> = Promise.resolve()
  private changeHook?: () => void
  readonly limits: OntologyLimits

  /** Register a change callback (MemoryService uses it to trigger index rebuilds). */
  setChangeHook(hook: (() => void) | undefined): void {
    this.changeHook = hook
  }

  private notifyChange(): void {
    try {
      this.changeHook?.()
    } catch {
      /* index rebuild failure doesn't affect ontology writes */
    }
  }

  constructor(private readonly dir: string, private readonly now: () => number = Date.now, limits: Partial<OntologyLimits> = {}) {
    this.limits = { ...DEFAULT_ONTOLOGY_LIMITS, ...limits }
  }

  /** Ontology subdirectory (separate from MEMORY.md / JSONL memory, avoiding stray files): <memories>/ontology/. */
  private get ontologyDir(): string {
    return join(this.dir, 'ontology')
  }

  /** Archive directory: old-log rotation + expired-event archive: <memories>/ontology/archive/. */
  private get archiveDir(): string {
    return join(this.ontologyDir, 'archive')
  }

  /** append-only log (truth layer): <memories>/ontology/ontology.jsonl. */
  private get file(): string {
    return join(this.ontologyDir, 'ontology.jsonl')
  }

  /** Legacy full JSON snapshot (memories/ontology.json, used only for one-time migration). */
  private get legacyFile(): string {
    return join(this.dir, 'ontology.json')
  }

  /** Legacy-location log (memories/ontology.jsonl, migrated into the ontology/ subdirectory). */
  private get legacyLogFile(): string {
    return join(this.dir, 'ontology.jsonl')
  }

  /** Event archive file path (archive/events-archive.jsonl). */
  private get eventsArchiveFile(): string {
    return join(this.archiveDir, 'events-archive.jsonl')
  }

  private async pathExists(fp: string): Promise<boolean> {
    try { await access(fp); return true } catch { return false }
  }

  private archiveStamp(): string {
    return new Date(this.now()).toISOString().replace(/[:.]/g, '-')
  }

  /** Startup migration: legacy top-level ontology.jsonl / ontology.json / events-archive.jsonl → ontology/ and ontology/archive/. */
  private async migrateLayout(): Promise<void> {
    await mkdir(this.ontologyDir, { recursive: true, mode: 0o700 })
    await mkdir(this.archiveDir, { recursive: true, mode: 0o700 })
    // legacy top-level ontology.jsonl → ontology/ontology.jsonl
    if (await this.pathExists(this.legacyLogFile)) {
      if (!(await this.pathExists(this.file))) {
        await rename(this.legacyLogFile, this.file).catch(() => undefined)
      } else {
        const dest = join(this.archiveDir, `legacy-ontology-${this.archiveStamp()}.jsonl`)
        await rename(this.legacyLogFile, dest).catch(() => undefined)
      }
    }
    // legacy top-level events-archive.jsonl → ontology/archive/events-archive.jsonl (if already present, merge then delete the old file)
    const legacyEvents = join(this.dir, 'events-archive.jsonl')
    if (await this.pathExists(legacyEvents)) {
      try {
        const legacyBody = await readFile(legacyEvents, 'utf8')
        if (legacyBody.trim()) await appendFile(this.eventsArchiveFile, legacyBody.endsWith('\n') ? legacyBody : `${legacyBody}\n`, 'utf8')
        await unlink(legacyEvents).catch(() => undefined)
      } catch { /* keep the old file on migration failure */ }
    }
  }

  async load(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    await this.migrateLayout()
    this.entities.clear()
    this.relations = []
    this.events = []
    this.logLines = 0
    // one-time legacy ontology.json → ontology.jsonl migration (old file renamed as backup)
    let hasLog = true
    try {
      await access(this.file)
    } catch {
      hasLog = false
    }
    if (!hasLog) {
      try {
        const parsed = JSON.parse(await readFile(this.legacyFile, 'utf8')) as { entities?: OntEntity[]; relations?: OntRelation[]; events?: OntEvent[] }
        const ts = this.now()
        const lines: string[] = []
        for (const entity of parsed.entities ?? []) lines.push(JSON.stringify({ v: 1, op: 'entity', action: 'upsert', ts: entity.createdAt ?? ts, entity }))
        for (const relation of parsed.relations ?? []) lines.push(JSON.stringify({ v: 1, op: 'relation', action: 'add', ts: relation.createdAt ?? ts, relation }))
        for (const event of parsed.events ?? []) lines.push(JSON.stringify({ v: 1, op: 'event', action: 'add', ts: event.createdAt ?? ts, event }))
        await mkdir(this.ontologyDir, { recursive: true, mode: 0o700 })
        await writeFile(this.file, lines.length ? `${lines.join('\n')}\n` : '', 'utf8')
        await rename(this.legacyFile, join(this.archiveDir, 'ontology.json.migrated')).catch(() => undefined)
      } catch {
        /* no legacy file → empty graph */
      }
    }
    // replay the log (tolerates empty lines / truncated bad lines)
    try {
      const text = await readFile(this.file, 'utf8')
      this.logBytes = Buffer.byteLength(text, 'utf8')
      for (const line of text.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        this.logLines += 1
        try {
          this.applyRecord(JSON.parse(trimmed) as OntLogRecord)
        } catch {
          /* skip bad lines */
        }
      }
    } catch {
      /* no log (empty graph) */
    }
    this.seq = this.entities.size + this.relations.length + this.events.length
    // event TTL: archive too-old events to events-archive.jsonl and remove them from the log
    if (this.limits.eventTtlDays > 0 && this.events.length) {
      await this.pruneExpiredEvents().catch(() => undefined)
    }
  }

  /** Replay one log record into memory (no disk write). */
  private applyRecord(rec: OntLogRecord): void {
    if (!rec || rec.v !== 1) return
    if (rec.op === 'entity') {
      if (rec.action === 'upsert' && rec.entity?.id) {
        const prev = this.entities.get(rec.entity.id)
        this.entities.set(rec.entity.id, prev ? { ...prev, ...rec.entity, createdAt: prev.createdAt } : rec.entity)
      } else if (rec.action === 'delete' && rec.id && this.entities.has(rec.id)) {
        this.deleteEntityInMemory(rec.id)
      }
      return
    }
    if (rec.op === 'relation') {
      if (rec.action === 'add' && rec.relation?.id) {
        if (!this.relations.some((r) => r.id === rec.relation!.id)) this.relations.push(rec.relation)
      } else if (rec.action === 'remove' && rec.ids?.length) {
        const ids = new Set(rec.ids.map(String))
        this.relations = this.relations.filter((r) => !ids.has(r.id))
      }
      return
    }
    if (rec.op === 'event') {
      if (rec.action === 'add' && rec.event?.id) {
        if (!this.events.some((e) => e.id === rec.event!.id)) this.events.push(rec.event)
      } else if (rec.action === 'remove' && rec.ids?.length) {
        const ids = new Set(rec.ids.map(String))
        this.events = this.events.filter((e) => !ids.has(e.id))
      }
    }
  }

  /** Delete an entity and the relation/event references hanging off it (memory only; the log is appended by callers). */
  private deleteEntityInMemory(id: string): { relations: number; events: number } {
    const beforeR = this.relations.length
    const beforeE = this.events.length
    this.relations = this.relations.filter((r) => r.from !== id && r.to !== id)
    this.events = this.events
      .filter((ev) => !(ev.participants?.length === 1 && ev.participants[0] === id))
      .map((ev) => ({ ...ev, participants: ev.participants?.filter((p) => p !== id), ...(ev.place === id ? { place: undefined } : {}) }))
    this.entities.delete(id)
    return { relations: beforeR - this.relations.length, events: beforeE - this.events.length }
  }

  /** Append one log record (single-line append, O(1), no full-graph rewrite); auto-compacts to a snapshot when the log gets too long. */
  private async appendRecord(rec: OntLogRecord): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const line = `${JSON.stringify(rec)}\n`
    await appendFile(this.file, line, 'utf8')
    this.logLines += 1
    this.logBytes += Buffer.byteLength(line, 'utf8')
    const live = Math.max(1, this.entities.size + this.relations.length + this.events.length)
    const linesOver = this.logLines > Math.max(this.limits.compactMinLines, live * this.limits.compactLineFactor)
    const bytesOver = this.limits.maxLogBytes > 0 && this.logBytes > this.limits.maxLogBytes
    if (linesOver || bytesOver) {
      await this.compactFile()
    }
  }

  /** Write the current in-memory state as a snapshot log (temp file + rename overwrite), lowering replay cost. */
  private async compactFile(): Promise<void> {
    await mkdir(this.ontologyDir, { recursive: true, mode: 0o700 })
    await mkdir(this.archiveDir, { recursive: true, mode: 0o700 })
    // rotate-archive the old log (keep the latest archiveKeep, avoiding loss of historical operations)
    try {
      const st = await stat(this.file)
      if (st.size > 0) {
        const dest = join(this.archiveDir, `ontology-${this.archiveStamp()}.jsonl`)
        await rename(this.file, dest).catch(() => undefined)
        await this.pruneArchives()
      }
    } catch { /* no old log */ }
    const lines: string[] = []
    const ts = this.now()
    for (const entity of this.entities.values()) lines.push(JSON.stringify({ v: 1, op: 'entity', action: 'upsert', ts, entity } satisfies OntLogRecord))
    for (const relation of this.relations) lines.push(JSON.stringify({ v: 1, op: 'relation', action: 'add', ts, relation } satisfies OntLogRecord))
    for (const event of this.events) lines.push(JSON.stringify({ v: 1, op: 'event', action: 'add', ts, event } satisfies OntLogRecord))
    const tmp = `${this.file}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`
    const body = lines.length ? `${lines.join('\n')}\n` : ''
    await writeFile(tmp, body, 'utf8')
    await rename(tmp, this.file)
    this.logLines = lines.length
    this.logBytes = Buffer.byteLength(body, 'utf8')
  }

  /** Archive rotation cleanup: keep only the latest archiveKeep ontology-*.jsonl history logs (0 disables cleanup). */
  private async pruneArchives(): Promise<void> {
    const keep = Math.max(0, Math.min(1000, Math.floor(this.limits.archiveKeep)))
    if (!keep) return
    try {
      const files = (await readdir(this.archiveDir)).filter((f) => /^ontology-.*\.jsonl$/.test(f)).sort()
      const drop = files.slice(0, Math.max(0, files.length - keep))
      for (const f of drop) await unlink(join(this.archiveDir, f)).catch(() => undefined)
    } catch { /* ignore */ }
  }

  /** Manually compact the log (returns line counts before/after). */
  async compact(): Promise<{ ok: boolean; before: number; after: number; message: string }> {
    return this.withLock(async () => {
      const before = this.logLines
      await this.compactFile()
      return { ok: true, before, after: this.logLines, message: `Compacted ontology log: ${before} → ${this.logLines} lines.` }
    })
  }

  /** Current log line count (for diagnostics). */
  get logLineCount(): number {
    return this.logLines
  }

  /** Quota usage (returned by stats / the graph tool). */
  stats(): {
    entities: { count: number; max: number; pct: number }
    relations: { count: number; max: number; pct: number }
    events: { count: number; max: number; pct: number }
    log: { lines: number; bytes: number; maxBytes: number }
  } {
    const pct = (n: number, max: number) => (max > 0 ? Math.floor((n / max) * 100) : 0)
    return {
      entities: { count: this.entities.size, max: this.limits.maxEntities, pct: pct(this.entities.size, this.limits.maxEntities) },
      relations: { count: this.relations.length, max: this.limits.maxRelations, pct: pct(this.relations.length, this.limits.maxRelations) },
      events: { count: this.events.length, max: this.limits.maxEvents, pct: pct(this.events.length, this.limits.maxEvents) },
      log: { lines: this.logLines, bytes: this.logBytes, maxBytes: this.limits.maxLogBytes },
    }
  }

  /** Quota soft reminder: returns a hint text at softLimitPct, otherwise an empty string. */
  private quotaNote(kind: 'entities' | 'relations' | 'events'): string {
    const st = this.stats()[kind]
    if (st.max > 0 && st.pct >= this.limits.softLimitPct) {
      return ` Warning: ${kind} at ${st.count}/${st.max} (${st.pct}%); delete stale items or raise ontology.max_${kind} in config.yaml.`
    }
    return ''
  }

  /** Single-record size check: returns an error message past recordMaxChars, otherwise null. */
  private recordTooLarge(record: unknown, what: string): string | null {
    if (!(this.limits.recordMaxChars > 0)) return null
    const size = JSON.stringify(record).length
    if (size <= this.limits.recordMaxChars) return null
    return `${what} record is ${size} chars (limit ${this.limits.recordMaxChars}). Shorten summary/attrs/aliases or raise ontology.record_max_chars in config.yaml.`
  }

  /** Prune expired events by event.time: archive to events-archive.jsonl + append a remove log. Returns the removed count. */
  async pruneExpiredEvents(): Promise<{ ok: boolean; removed: number; message: string }> {
    if (!(this.limits.eventTtlDays > 0)) return { ok: true, removed: 0, message: 'Event TTL disabled (event_ttl_days=0).' }
    return this.withLock(async () => {
      const now = this.now()
      const ttlMs = this.limits.eventTtlDays * 24 * 60 * 60 * 1000
      const expired = this.events.filter((ev) => {
        if (!ev.time) return false
        const t = Date.parse(ev.time)
        return Number.isFinite(t) && now - t > ttlMs
      })
      if (!expired.length) return { ok: true, removed: 0, message: 'No expired events.' }
      try {
        const ts = now
        const lines = expired.map((ev) => JSON.stringify({ ts, target: 'event', reason: 'ttl', event: ev })).join('\n')
        await mkdir(this.archiveDir, { recursive: true, mode: 0o700 })
        await appendFile(this.eventsArchiveFile, `${lines}\n`, 'utf8')
      } catch {
        /* archive failure doesn't block deletion */
      }
      const ids = expired.map((e) => e.id)
      await this.appendRecord({ v: 1, op: 'event', action: 'remove', ts: now, ids })
      const set = new Set(ids)
      this.events = this.events.filter((e) => !set.has(e.id))
      return { ok: true, removed: ids.length, message: `Archived & removed ${ids.length} expired event(s) (>${this.limits.eventTtlDays}d).` }
    })
  }

  /** Replay the log from disk inside the lock (cross-process consistency: read records other processes appended before each write). */
  private async reloadFromLog(): Promise<void> {
    this.entities.clear()
    this.relations = []
    this.events = []
    this.logLines = 0
    this.logBytes = 0
    try {
      const text = await readFile(this.file, 'utf8')
      this.logBytes = Buffer.byteLength(text, 'utf8')
      for (const line of text.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        this.logLines += 1
        try {
          this.applyRecord(JSON.parse(trimmed) as OntLogRecord)
        } catch {
          /* skip bad lines */
        }
      }
    } catch {
      /* no log yet */
    }
    this.seq = this.entities.size + this.relations.length + this.events.length
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(
      () =>
        withFileLock(`${this.file}.lock`, async () => {
          // cross-process lock + in-lock replay: consistent with Hermes flock semantics, avoiding multiple processes overwriting each other over a stale in-memory graph
          await this.reloadFromLog().catch(() => undefined)
          return fn()
        }),
      () =>
        withFileLock(`${this.file}.lock`, async () => {
          await this.reloadFromLog().catch(() => undefined)
          return fn()
        }),
    )
    this.writeChain = run.catch(() => undefined)
    return run.then((result) => {
      this.notifyChange()
      return result
    })
  }

  private nextId(prefix: string): string {
    this.seq += 1
    return `${prefix}_${this.now().toString(36)}_${this.seq.toString(36)}`
  }

  // ── entity CRUD ──────────────────────────────────────────────────────

  listEntities(): OntEntity[] {
    return [...this.entities.values()].map((e) => ({ ...e, aliases: e.aliases ? [...e.aliases] : undefined, attrs: e.attrs ? { ...e.attrs } : undefined }))
  }

  resolveEntity(nameOrId: string | undefined | null): OntEntity | undefined {
    if (!nameOrId) return undefined
    const q = String(nameOrId).trim()
    if (!q) return undefined
    const byId = this.entities.get(q)
    if (byId) return byId
    const lower = q.toLowerCase()
    for (const e of this.entities.values()) {
      if (e.name.toLowerCase() === lower || stemName(e.name) === lower) return e
      if (e.aliases?.some((a) => a.toLowerCase() === lower)) return e
    }
    for (const e of this.entities.values()) {
      if (e.name.toLowerCase().includes(lower)) return e
    }
    return undefined
  }

  getEntity(nameOrId: string): { entity: OntEntity; relations: OntRelation[]; events: OntEvent[] } | null {
    const e = this.resolveEntity(nameOrId)
    if (!e) return null
    return {
      entity: e,
      relations: this.relations.filter((r) => r.from === e.id || r.to === e.id),
      events: this.events.filter((ev) => ev.participants?.includes(e.id) || ev.place === e.id),
    }
  }

  async addEntity(input: { name: string; type?: string; aliases?: string[]; attrs?: Record<string, string> }): Promise<{ ok: boolean; entity?: OntEntity; message: string; created?: boolean }> {
    return this.withLock(() => this.addEntityUnlocked(input))
  }

  /** Lock-free entity creation (for inlined calls from addRelation/addEvent that already hold withLock, avoiding nested-lock deadlock). */
  private async addEntityUnlocked(input: { name: string; type?: string; aliases?: string[]; attrs?: Record<string, string> }): Promise<{ ok: boolean; entity?: OntEntity; message: string; created?: boolean }> {
    const name = String(input.name ?? '').trim()
    if (!name) return { ok: false, message: 'entity name is required' }
    const existing = this.resolveEntity(name)
    if (existing && existing.name.toLowerCase() === name.toLowerCase()) {
      return { ok: true, entity: existing, created: false, message: `Entity '${name}' already exists (${existing.id}).` }
    }
    if (this.limits.maxEntities > 0 && this.entities.size >= this.limits.maxEntities) {
      return {
        ok: false,
        message: `Entity quota reached (${this.entities.size}/${this.limits.maxEntities}). Delete obsolete entities or raise ontology.max_entities in config.yaml.`,
      }
    }
    const ts = this.now()
    const entity: OntEntity = {
      id: stemName(name) || this.nextId('ent'),
      name,
      type: (input.type ?? 'thing').trim() || 'thing',
      ...(input.aliases?.length ? { aliases: input.aliases.filter(Boolean) } : {}),
      ...(input.attrs && Object.keys(input.attrs).length ? { attrs: { ...input.attrs } } : {}),
      createdAt: ts,
      updatedAt: ts,
    }
    const tooLarge = this.recordTooLarge(entity, 'Entity')
    if (tooLarge) return { ok: false, message: tooLarge }
    await this.appendRecord({ v: 1, op: 'entity', action: 'upsert', ts, entity })
    this.entities.set(entity.id, entity)
    return { ok: true, entity, created: true, message: `Entity '${name}' created (${entity.id}, type=${entity.type}).${this.quotaNote('entities')}` }
  }

  async updateEntity(nameOrId: string, patch: { name?: string; type?: string; aliases?: string[]; attrs?: Record<string, string> }): Promise<{ ok: boolean; entity?: OntEntity; message: string }> {
    const e = this.resolveEntity(nameOrId)
    if (!e) return { ok: false, message: `Entity '${nameOrId}' not found.` }
    return this.withLock(async () => {
      const fresh = this.entities.get(e.id) ?? e
      const next: OntEntity = {
        ...fresh,
        ...(fresh.aliases ? { aliases: [...fresh.aliases] } : {}),
        ...(fresh.attrs ? { attrs: { ...fresh.attrs } } : {}),
      }
      if (patch.name !== undefined) next.name = String(patch.name).trim() || next.name
      if (patch.type !== undefined) next.type = String(patch.type).trim() || next.type
      if (patch.aliases !== undefined) next.aliases = patch.aliases.filter(Boolean)
      if (patch.attrs !== undefined) {
        next.attrs = { ...(next.attrs ?? {}), ...patch.attrs }
        for (const [k, v] of Object.entries(patch.attrs)) {
          if (v === '' || (v as unknown) === null) delete next.attrs[k]
        }
      }
      next.updatedAt = this.now()
      const tooLarge = this.recordTooLarge(next, 'Entity')
      if (tooLarge) return { ok: false, message: tooLarge }
      await this.appendRecord({ v: 1, op: 'entity', action: 'upsert', ts: next.updatedAt, entity: next })
      this.entities.set(next.id, next)
      return { ok: true, entity: next, message: `Entity '${next.name}' updated.` }
    })
  }

  async deleteEntity(nameOrId: string): Promise<{ ok: boolean; message: string; removedRelations: number; removedEvents: number }> {
    const e = this.resolveEntity(nameOrId)
    if (!e) return { ok: false, message: `Entity '${nameOrId}' not found.`, removedRelations: 0, removedEvents: 0 }
    return this.withLock(async () => {
      await this.appendRecord({ v: 1, op: 'entity', action: 'delete', ts: this.now(), id: e.id })
      const removed = this.deleteEntityInMemory(e.id)
      return {
        ok: true,
        message: `Entity '${e.name}' deleted.`,
        removedRelations: removed.relations,
        removedEvents: removed.events,
      }
    })
  }

  // ── relation CRUD ──────────────────────────────────────────────────────

  listRelations(): OntRelation[] {
    return this.relations.map((r) => ({ ...r }))
  }

  async addRelation(input: { from: string; predicate: string; to: string; since?: string; until?: string; source?: string }): Promise<{ ok: boolean; relation?: OntRelation; message: string; inferredInverse?: string }> {
    const pred = String(input.predicate ?? '').trim().toLowerCase()
    if (!pred) return { ok: false, message: 'predicate is required' }
    if (!input.from || !input.to) return { ok: false, message: 'from and to are required' }
    return this.withLock(async () => {
      let from: OntEntity | undefined = this.resolveEntity(input.from)
      let to: OntEntity | undefined = this.resolveEntity(input.to)
      let created = ''
      if (!from) {
        const r = await this.addEntityUnlocked({ name: String(input.from), type: 'thing' })
        from = r.entity
        created += ` (created entity '${from?.name}')`
      }
      if (!to) {
        const r = await this.addEntityUnlocked({ name: String(input.to), type: 'thing' })
        to = r.entity
        created += ` (created entity '${to?.name}')`
      }
      if (!from || !to) return { ok: false, message: 'could not resolve or create relation endpoints' }
      const fromEnt: OntEntity = from
      const toEnt: OntEntity = to
      const exists = this.relations.find((r) => r.from === fromEnt.id && r.predicate === pred && r.to === toEnt.id)
      if (exists) return { ok: true, relation: exists, message: `Relation already exists: ${fromEnt.name} ${pred} ${toEnt.name}.` }
      if (this.limits.maxRelations > 0 && this.relations.length >= this.limits.maxRelations) {
        return {
          ok: false,
          message: `Relation quota reached (${this.relations.length}/${this.limits.maxRelations}). Delete obsolete relations or raise ontology.max_relations in config.yaml.`,
        }
      }
      const relation: OntRelation = {
        id: this.nextId('rel'),
        from: fromEnt.id,
        predicate: pred,
        to: toEnt.id,
        ...(input.since ? { since: String(input.since) } : {}),
        ...(input.until ? { until: String(input.until) } : {}),
        ...(input.source ? { source: String(input.source) } : {}),
        createdAt: this.now(),
      }
      const tooLarge = this.recordTooLarge(relation, 'Relation')
      if (tooLarge) return { ok: false, message: tooLarge }
      await this.appendRecord({ v: 1, op: 'relation', action: 'add', ts: relation.createdAt, relation })
      this.relations.push(relation)
      return { ok: true, relation, message: `Linked: ${fromEnt.name} ${pred} ${toEnt.name}${created}.${this.quotaNote('relations')}`, inferredInverse: RELATION_SPECS[pred]?.inverse }
    })
  }

  async removeRelation(input: { id?: string; from?: string; predicate?: string; to?: string }): Promise<{ ok: boolean; message: string; removed: number }> {
    return this.withLock(async () => {
      let ids: string[] = []
      if (input.id) {
        ids = this.relations.filter((r) => r.id === input.id).map((r) => r.id)
      } else if (input.from && input.predicate && input.to) {
        const f = this.resolveEntity(input.from)
        const t = this.resolveEntity(input.to)
        const pred = String(input.predicate).toLowerCase()
        if (!f || !t) return { ok: false, message: 'from/to entity not found.', removed: 0 }
        ids = this.relations.filter((r) => r.from === f.id && r.predicate === pred && r.to === t.id).map((r) => r.id)
      } else {
        return { ok: false, message: 'removeRelation needs id or (from, predicate, to).', removed: 0 }
      }
      if (!ids.length) return { ok: false, removed: 0, message: 'No matching relation.' }
      await this.appendRecord({ v: 1, op: 'relation', action: 'remove', ts: this.now(), ids })
      const set = new Set(ids)
      this.relations = this.relations.filter((r) => !set.has(r.id))
      return { ok: true, removed: ids.length, message: `Removed ${ids.length} relation(s).` }
    })
  }

  // ── event CRUD ──────────────────────────────────────────────────────

  listEvents(): OntEvent[] {
    return this.events.map((e) => ({ ...e }))
  }

  async addEvent(input: { title: string; time?: string; participants?: string[]; place?: string; summary?: string; tags?: string[] }): Promise<{ ok: boolean; event?: OntEvent; message: string }> {
    const title = String(input.title ?? '').trim()
    if (!title) return { ok: false, message: 'event title is required' }
    return this.withLock(async () => {
      const participants: string[] = []
      for (const p of input.participants ?? []) {
        const ent = this.resolveEntity(p) ?? (await this.addEntityUnlocked({ name: String(p), type: 'thing' })).entity
        if (ent && !participants.includes(ent.id)) participants.push(ent.id)
      }
      let placeId: string | undefined
      if (input.place) {
        const ent = this.resolveEntity(input.place) ?? (await this.addEntityUnlocked({ name: String(input.place), type: 'place' })).entity
        placeId = ent?.id
      }
      const event: OntEvent = {
        id: this.nextId('evt'),
        title,
        ...(input.time ? { time: String(input.time) } : {}),
        ...(participants.length ? { participants } : {}),
        ...(placeId ? { place: placeId } : {}),
        ...(input.summary ? { summary: String(input.summary) } : {}),
        ...(input.tags?.length ? { tags: input.tags.filter(Boolean) } : {}),
        createdAt: this.now(),
      }
      // event dedup: same title + same time + same participant set → treated as duplicate, not added
      const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i])
      const dup = this.events.find((ev) => {
        if (ev.title !== event.title || (ev.time ?? '') !== (event.time ?? '')) return false
        const evPs = (ev.participants ?? []).slice().sort()
        const newPs = (event.participants ?? []).slice().sort()
        return sameSet(evPs, newPs) && (ev.place ?? '') === (event.place ?? '')
      })
      if (dup) return { ok: true, event: dup, message: `Event '${title}' already recorded (deduplicated, ${dup.id}).` }
      if (this.limits.maxEvents > 0 && this.events.length >= this.limits.maxEvents) {
        return {
          ok: false,
          message: `Event quota reached (${this.events.length}/${this.limits.maxEvents}). Run ontology prune (expired events) or delete obsolete events, or raise ontology.max_events in config.yaml.`,
        }
      }
      const tooLarge = this.recordTooLarge(event, 'Event')
      if (tooLarge) return { ok: false, message: tooLarge }
      await this.appendRecord({ v: 1, op: 'event', action: 'add', ts: event.createdAt, event })
      this.events.push(event)
      return { ok: true, event, message: `Event '${title}' recorded (${event.id}).${this.quotaNote('events')}` }
    })
  }

  async removeEvent(idOrTitle: string): Promise<{ ok: boolean; message: string; removed: number }> {
    const q = String(idOrTitle ?? '').trim().toLowerCase()
    if (!q) return { ok: false, message: 'event id or title is required', removed: 0 }
    return this.withLock(async () => {
      const ids = this.events.filter((e) => e.id.toLowerCase() === q || e.title.toLowerCase() === q || e.title.toLowerCase().includes(q)).map((e) => e.id)
      if (!ids.length) return { ok: false, removed: 0, message: 'No matching event.' }
      await this.appendRecord({ v: 1, op: 'event', action: 'remove', ts: this.now(), ids })
      const set = new Set(ids)
      this.events = this.events.filter((e) => !set.has(e.id))
      return { ok: true, removed: ids.length, message: `Removed ${ids.length} event(s).` }
    })
  }

  queryEvents(q: { entity?: string; place?: string; from?: string; to?: string; keyword?: string; tag?: string } = {}): OntEvent[] {
    const ent = q.entity ? this.resolveEntity(q.entity) : undefined
    const placeEnt = q.place ? this.resolveEntity(q.place) : undefined
    const kw = q.keyword?.toLowerCase()
    return this.events
      .filter((ev) => {
        if (ent && !(ev.participants ?? []).includes(ent.id)) return false
        if (q.place && ev.place !== (placeEnt?.id ?? q.place)) return false
        if (q.from && ev.time && ev.time < q.from) return false
        if (q.to && ev.time && ev.time > q.to) return false
        if (q.tag && !(ev.tags ?? []).includes(q.tag)) return false
        if (kw && !(`${ev.title} ${ev.summary ?? ''} ${(ev.tags ?? []).join(' ')}`.toLowerCase().includes(kw))) return false
        return true
      })
      .sort((a, b) => String(a.time ?? '').localeCompare(String(b.time ?? '')) || a.createdAt - b.createdAt)
  }

  // ── inference (not persisted, computed on demand) ────────────────────────

  /** Inferred edges: inverse/symmetric reversal + transitive closure + colleague rule + event derivation. */
  inferRelations(): OntRelation[] {
    const out: OntRelation[] = []
    const seen = new Set<string>()
    const maxEdges = Math.max(0, Math.min(100_000, Math.floor(this.limits.maxInferredEdges)))
    const forwardSteps = Math.max(0, Math.min(32, Math.floor(this.limits.inferForwardSteps)))
    const key = (f: string, p: string, t: string) => `${f}\u0000${p}\u0000${t}`
    const declared = new Set(this.relations.map((r) => key(r.from, r.predicate, r.to)))
    const push = (f: string, p: string, t: string, via: string) => {
      if (f === t) return
      if (maxEdges > 0 && out.length >= maxEdges) return
      const k = key(f, p, t)
      if (seen.has(k) || declared.has(k)) return
      seen.add(k)
      out.push({ id: `inf_${out.length}`, from: f, predicate: p, to: t, inferred: true, via, createdAt: this.now() })
    }
    // 1) inverse / symmetric
    for (const r of this.relations) {
      const spec = RELATION_SPECS[r.predicate]
      if (spec?.inverse) push(r.to, spec.inverse, r.from, `inverse(${r.predicate})`)
      if (spec?.symmetric) push(r.to, r.predicate, r.from, `symmetric(${r.predicate})`)
    }
    // 2) transitive closure (iterate until nothing new; step cap from config ontology.inference.forward_steps, 0 disables)
    for (const p of (forwardSteps > 0 ? Object.keys(RELATION_SPECS).filter(TRANSITIVE_SPEC) : [])) {
      // collect the edges of this predicate (declared + already inferred)
      let changed = true
      let guard = 0
      while (changed && guard++ < forwardSteps) {
        changed = false
        const edges = [...this.relations.filter((r) => r.predicate === p), ...out.filter((r) => r.predicate === p)]
        const byFrom = new Map<string, string[]>()
        for (const e of edges) {
          const list = byFrom.get(e.from) ?? []
          if (!list.includes(e.to)) list.push(e.to)
          byFrom.set(e.from, list)
        }
        for (const e of edges) {
          const nexts = byFrom.get(e.to) ?? []
          for (const n of nexts) {
            if (n === e.from) continue
            const k = key(e.from, p, n)
            if (seen.has(k) || declared.has(k)) continue
            push(e.from, p, n, `transitive(${p})`)
            changed = true
          }
        }
      }
    }
    // 2.5) predicate composition rule: X part_of Y and Y located_in Z → X located_in Z
    {
      const partOf = [...this.relations, ...out].filter((r) => r.predicate === 'part_of')
      const locatedIn = [...this.relations, ...out].filter((r) => r.predicate === 'located_in')
      for (const p of partOf) {
        for (const l of locatedIn) {
          if (l.from === p.to) push(p.from, 'located_in', l.to, 'composition(part_of+located_in)')
        }
      }
    }
    // 3) colleague rule: a and b both works_at the same entity
    const employerMap = new Map<string, string[]>()
    for (const r of this.relations.filter((r) => r.predicate === 'works_at')) {
      const list = employerMap.get(r.to) ?? []
      list.push(r.from)
      employerMap.set(r.to, list)
    }
    for (const list of employerMap.values()) {
      for (const a of list) for (const b of list) if (a !== b) push(a, 'colleague_of', b, 'rule:shared_employer')
    }
    // 4) event derivation: participants of the same event are co_participants of each other; participants are located at the event place
    for (const ev of this.events) {
      const ps = ev.participants ?? []
      for (const a of ps) for (const b of ps) if (a !== b) push(a, 'co_participant', b, `event:${ev.id}`)
      if (ev.place) {
        for (const a of ps) push(a, 'participated_at', ev.place, `event:${ev.id}`)
      }
    }
    return out
  }

  /** All relations of an entity in the current graph (including inferred), filterable by predicate. */
  relationsOf(entity: string, opts: { predicate?: string; includeInferred?: boolean; both?: boolean } = {}): OntRelation[] {
    const e = this.resolveEntity(entity)
    if (!e) return []
    const both = opts.both !== false
    const all = opts.includeInferred === false ? this.listRelations() : [...this.listRelations(), ...this.inferRelations()]
    const pred = opts.predicate?.toLowerCase()
    return all.filter((r) => (both ? r.from === e.id || r.to === e.id : r.from === e.id) && (!pred || r.predicate === pred))
  }

  /** Type/attribute inheritance: A is_a B (closure) → inherits B's attrs. Returns [{attr, value, from}]. */
  inheritedAttrs(entity: string): Array<{ attr: string; value: string; from: string }> {
    const start = this.resolveEntity(entity)
    if (!start) return []
    const all = [...this.listRelations(), ...this.inferRelations()]
    const out: Array<{ attr: string; value: string; from: string }> = []
    const seen = new Set<string>()
    for (const r of all) {
      if (r.from !== start.id || r.predicate !== 'is_a') continue
      const parent = this.entities.get(r.to)
      if (!parent) continue
      for (const [attr, value] of Object.entries(parent.attrs ?? {})) {
        if (seen.has(attr)) continue
        seen.add(attr)
        out.push({ attr, value, from: parent.name })
      }
    }
    return out
  }

  // ── graph search ────────────────────────────────────────────────────────

  neighbors(entity: string, depth = 1): { center: OntEntity; nodes: OntEntity[]; edges: OntRelation[] } | null {
    const start = this.resolveEntity(entity)
    if (!start) return null
    const all = [...this.listRelations(), ...this.inferRelations()]
    const visited = new Set<string>([start.id])
    const edges: OntRelation[] = []
    let frontier = new Set<string>([start.id])
    const maxBackSteps = Math.max(1, Math.min(32, Math.floor(this.limits.inferBackwardSteps)))
    for (let d = 0; d < Math.max(1, Math.min(depth, maxBackSteps)); d++) {
      const next = new Set<string>()
      for (const r of all) {
        if (frontier.has(r.from) && !visited.has(r.to)) {
          visited.add(r.to)
          next.add(r.to)
          edges.push(r)
        } else if (frontier.has(r.to) && !visited.has(r.from)) {
          visited.add(r.from)
          next.add(r.from)
          edges.push(r)
        } else if (visited.has(r.from) && visited.has(r.to)) {
          edges.push(r)
        }
      }
      frontier = next
      if (!frontier.size) break
    }
    const uniqEdges = edges.filter((e, i) => edges.findIndex((x) => x.id === e.id) === i)
    const nodes = [...visited].map((id) => this.entities.get(id)).filter((x): x is OntEntity => Boolean(x))
    return { center: start, nodes, edges: uniqEdges }
  }

  /** BFS shortest path (undirected, including inferred edges), returns the step list. */
  shortestPath(from: string, to: string, maxDepth = this.limits.inferBackwardSteps): { path: OntEntity[]; steps: OntRelation[] } | null {
    const a = this.resolveEntity(from)
    const b = this.resolveEntity(to)
    if (!a || !b) return null
    if (a.id === b.id) return { path: [a], steps: [] }
    const all = [...this.listRelations(), ...this.inferRelations()]
    const adj = new Map<string, Array<{ to: string; rel: OntRelation }>>()
    for (const r of all) {
      ;(adj.get(r.from) ?? adj.set(r.from, []).get(r.from)!).push({ to: r.to, rel: r })
      ;(adj.get(r.to) ?? adj.set(r.to, []).get(r.to)!).push({ to: r.from, rel: r })
    }
    const prev = new Map<string, { node: string; rel: OntRelation }>()
    let frontier: string[] = [a.id]
    const visited = new Set<string>([a.id])
    const maxBackSteps = Math.max(1, Math.min(32, Math.floor(this.limits.inferBackwardSteps)))
    const limitDepth = Math.max(1, Math.min(Math.floor(maxDepth), maxBackSteps))
    for (let d = 0; d < limitDepth && frontier.length; d++) {
      const next: string[] = []
      for (const cur of frontier) {
        for (const { to: nxt, rel } of adj.get(cur) ?? []) {
          if (visited.has(nxt)) continue
          visited.add(nxt)
          prev.set(nxt, { node: cur, rel })
          if (nxt === b.id) {
            const steps: OntRelation[] = []
            const nodes: OntEntity[] = []
            let x = b.id
            nodes.unshift(b)
            while (prev.has(x)) {
              const p = prev.get(x)!
              steps.unshift(p.rel)
              nodes.unshift(this.entities.get(p.node)!)
              x = p.node
            }
            return { path: nodes.filter(Boolean), steps }
          }
          next.push(nxt)
        }
      }
      frontier = next
    }
    return null
  }

  /** Graph query: filter relations by entity/predicate/type (includes inferred by default). */
  queryRelations(q: { entity?: string; predicate?: string; type?: string; includeInferred?: boolean } = {}): OntRelation[] {
    const includeInferred = q.includeInferred !== false
    let all = includeInferred ? [...this.listRelations(), ...this.inferRelations()] : this.listRelations()
    if (q.predicate) {
      const p = q.predicate.toLowerCase()
      all = all.filter((r) => r.predicate === p)
    }
    if (q.entity) {
      const e = this.resolveEntity(q.entity)
      if (!e) return []
      all = all.filter((r) => r.from === e.id || r.to === e.id)
    }
    if (q.type) {
      const t = q.type.toLowerCase()
      const ids = new Set([...this.entities.values()].filter((e) => e.type.toLowerCase() === t).map((e) => e.id))
      all = all.filter((r) => ids.has(r.from) || ids.has(r.to))
    }
    return all
  }

  /** Fuzzy search of entities by name/alias/type/attribute value. */
  searchEntities(query: string): OntEntity[] {
    const q = String(query ?? '').trim().toLowerCase()
    if (!q) return this.listEntities()
    const toks = q.split(/\s+/).filter(Boolean)
    const score = (e: OntEntity): number => {
      const hay = `${e.name} ${(e.aliases ?? []).join(' ')} ${e.type} ${Object.values(e.attrs ?? {}).join(' ')}`.toLowerCase()
      if (e.name.toLowerCase() === q) return 100
      if (toks.every((t) => hay.includes(t))) return toks.reduce((s, t) => s + (e.name.toLowerCase().includes(t) ? 5 : 1), 10)
      return 0
    }
    return this.listEntities()
      .map((e) => ({ e, s: score(e) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .map((x) => x.e)
  }

  /** Event-entity inference: an entity's related event timeline + co-occurring entity statistics. */
  eventInsights(entity?: string): { timeline: OntEvent[]; coParticipants: Array<{ entity: string; count: number }>; places: Array<{ entity: string; count: number }> } {
    const ent = entity ? this.resolveEntity(entity) : undefined
    const timeline = ent ? this.queryEvents({ entity: ent.id }) : this.listEvents()
    const co = new Map<string, number>()
    const places = new Map<string, number>()
    for (const ev of timeline) {
      for (const p of ev.participants ?? []) {
        if (ent && p === ent.id) continue
        co.set(p, (co.get(p) ?? 0) + 1)
      }
      if (ev.place) places.set(ev.place, (places.get(ev.place) ?? 0) + 1)
    }
    const nameOf = (id: string) => this.entities.get(id)?.name ?? id
    return {
      timeline,
      coParticipants: [...co.entries()].map(([id, count]) => ({ entity: nameOf(id), count })).sort((a, b) => b.count - a.count),
      places: [...places.entries()].map(([id, count]) => ({ entity: nameOf(id), count })).sort((a, b) => b.count - a.count),
    }
  }
}
