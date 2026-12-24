/**
 * LessonStore — file-backed structured lesson store + learning graph.
 * Adapted from Hermes `agent/learning_graph.py` (lessons organized as a graph: node=lesson, edge=association) +
 * the sediment goal of `agent/background_review.py` (structured lessons.md entries) +
 * the curation semantics of `agent/curator.py` (fingerprint dedup / over-limit eviction / categorization, no LLM merge).
 *
 * Semantics:
 * - each lesson is a high-signal entry of "a reusable rule + one sentence of why (mechanism)" (a graph node);
 * - edges = declared associations (`related`) + lexically-overlapping derived associations (restrained: only top-K neighbors per node);
 * - on-disk format: `## <id> · <category>` heading + body + trailing `key: value` metadata footnotes, entries separated by `§`;
 * - dedup by content fingerprint `sha256(text)[:12]` — the same lesson learned twice is still one entry (same as Hermes `memory_fingerprint`).
 */

import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withFileLock } from '@deapth/shared/file-lock'

/** Entry delimiter: a lone `§` line, kept consistent with Hermes. */
export const LESSON_DELIMITER = '\n§\n'

/** Lesson source: `agent` = extracted by background review; `user` = user's explicit `record`. */
export type LessonSource = 'agent' | 'user'

/** A parsed lesson (learning-graph node). */
export interface Lesson {
  /** Content fingerprint: `sha256(text)[:12]`, a stable content-based identity (unique per lesson). */
  id: string
  /** Lesson body: an imperative rule + one sentence of "why" (mechanism). */
  text: string
  /** Class-level topic (lowercase-hyphenated), default `general`. */
  category: string
  /** Declared related lesson ids. */
  related: string[]
  source: LessonSource
  /** epoch ms. */
  createdAt: number
  useCount: number
}

export interface AddLessonResult {
  added: boolean
  reason: 'added' | 'duplicate' | 'empty'
  id?: string
  lesson?: Lesson
}

export interface LearningGraphNode {
  id: string
  label: string
  category: string
  source: LessonSource
  createdAt: number
  useCount: number
}

export interface LearningGraphEdge {
  source: string
  target: string
  /** `declared` (explicit related) or `lexical` (lexically derived). */
  kind: 'declared' | 'lexical'
}

export interface LearningGraphStats {
  nodes: number
  declaredEdges: number
  lexicalEdges: number
  edgesPerNode: number
  linkedNodes: number
  isolatedPct: number
  categories: number
  agentCreated: number
  used: number
}

export interface LearningGraph {
  nodes: LearningGraphNode[]
  edges: LearningGraphEdge[]
  stats: LearningGraphStats
}

export interface LessonStoreOptions {
  /** Total lesson cap, evicts the oldest past it (default 200). */
  maxLessons?: number
  /** Neighbors kept per node for lexical associations (default 3). */
  lexicalNeighbors?: number
  now?: () => number
}

/** Lesson content fingerprint (same as Hermes `memory_fingerprint`: identity by "what it says", not "where it was stored"). */
export function lessonId(text: string): string {
  return createHash('sha256').update(text.trim()).digest('hex').slice(0, 12)
}

/** Tokenize (lowercase + alphanumeric split, length >= 3). */
export function tokenize(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((t) => t.length >= 3))
}

/** Match form after quote/hyphen/whitespace folding (same as memory store's `normalizeForMatch`). */
export function normalizeForMatch(text: string): string {
  return text
    .replace(/["`\u2018\u2019\u201a\u201b\u201c\u201d\u201e\u201f]/g, "'")
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212-]/g, '-')
    .replace(/\\n/g, ' ')
    .split(/\s+/)
    .join(' ')
}

const META_KEYS = new Set(['related', 'source', 'created', 'use'])

/** Parse one serialized chunk into a Lesson (heading line + body + trailing metadata footnotes). */
export function parseLessonChunk(chunk: string): Lesson | null {
  const lines = chunk.split('\n')
  if (!lines.length) return null
  const title = (lines[0] ?? '').trim()
  const tm = /^##\s+([^\s·]+)\s*·\s*(.+)$/.exec(title)
  if (!tm) return null
  const id = tm[1]
  const category = (tm[2] ?? '').trim() || 'general'
  // trailing consecutive metadata footnotes (`key: value`), body sits above them.
  let end = lines.length - 1
  const meta: Record<string, string> = {}
  while (end >= 1) {
    const line = lines[end] ?? ''
    if (line.trim() === '') {
      end--
      continue
    }
    const mm = /^([a-z]+):\s*(.*)$/.exec(line.trim())
    if (mm && META_KEYS.has(mm[1])) {
      meta[mm[1]] = (mm[2] ?? '').trim()
      end--
    } else {
      break
    }
  }
  const text = lines.slice(1, end + 1).map((l) => (l ?? '').trim()).filter(Boolean).join('\n').trim()
  if (!text) return null
  const related = (meta.related ?? '').split(/[,\s]+/).filter(Boolean)
  const source: LessonSource = meta.source === 'user' ? 'user' : 'agent'
  const createdAt = Number(meta.created) || 0
  const useCount = Number(meta.use) || 0
  return { id, text, category, related, source, createdAt, useCount }
}

/** Parse a whole lessons.md into a Lesson list (drop empties, dedupe keeping the first). */
export function parseLessons(raw: string): Lesson[] {
  const out: Lesson[] = []
  for (const chunk of raw.split(LESSON_DELIMITER)) {
    const lesson = parseLessonChunk(chunk)
    if (lesson) out.push(lesson)
  }
  const seen = new Set<string>()
  return out.filter((l) => (seen.has(l.id) ? false : (seen.add(l.id), true)))
}

/** Serialize one Lesson. */
export function serializeLesson(lesson: Lesson): string {
  const meta = [
    `related: ${lesson.related.join(', ')}`,
    `source: ${lesson.source}`,
    `created: ${lesson.createdAt}`,
    `use: ${lesson.useCount}`,
  ]
  return `## ${lesson.id} · ${lesson.category}\n${lesson.text}\n\n${meta.join('\n')}`
}

/** Lesson dir name (like a skill dir): `<category>-<first 6 id chars>`, sanitized to lowercase-hyphen. */
export function lessonDirName(lesson: Pick<Lesson, 'id' | 'category'>): string {
  const slug = String(lesson.category || 'general')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'general'
  return `${slug}-${lesson.id.slice(0, 6)}`
}

/** Write a lesson as a SKILL.md (frontmatter + body), isomorphic to skills so the skills service can discover it. */
export function serializeLessonSkill(lesson: Lesson, name: string): string {
  const description = lesson.text.replace(/\s+/g, ' ').trim().slice(0, 180)
  const meta = [
    `name: ${name}`,
    `description: ${description}`,
    `lesson_id: ${lesson.id}`,
    `category: ${lesson.category}`,
    `source: ${lesson.source}`,
    `created: ${lesson.createdAt}`,
    `use: ${lesson.useCount}`,
    `related: ${lesson.related.join(', ')}`,
  ]
  return `---\n${meta.join('\n')}\n---\n\n${lesson.text}\n`
}

/** Parse a self-improve skill dir's SKILL.md → Lesson (frontmatter key: value). */
export function parseLessonSkill(raw: string, fallbackCategory = 'general'): Lesson | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw)
  const meta: Record<string, string> = {}
  let body = raw
  if (m) {
    for (const line of m[1]!.split('\n')) {
      const i = line.indexOf(':')
      if (i <= 0) continue
      let v = line.slice(i + 1).trim()
      if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
        v = v.slice(1, -1)
      }
      meta[line.slice(0, i).trim()] = v
    }
    body = raw.slice(m[0].length)
  }
  const text = body.trim()
  if (!text) return null
  const id = meta.lesson_id || lessonId(text)
  const related = (meta.related ?? '').split(/[,\s]+/).filter(Boolean)
  const source: LessonSource = meta.source === 'user' ? 'user' : 'agent'
  return {
    id,
    text,
    category: (meta.category || fallbackCategory || 'general').trim() || 'general',
    related,
    source,
    createdAt: Number(meta.created) || 0,
    useCount: Number(meta.use) || 0,
  }
}

/** Edge dedup (undirected, first-seen; `min`/`max` ordering normalizes (a,b) and (b,a) to the same pair). */
function dedupeEdges(edges: LearningGraphEdge[]): LearningGraphEdge[] {
  const seen = new Set<string>()
  const out: LearningGraphEdge[] = []
  for (const e of edges) {
    const [x, y] = e.source < e.target ? [e.source, e.target] : [e.target, e.source]
    const key = `${x}\u0000${y}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ source: x, target: y, kind: e.kind })
  }
  return out
}

export class LessonStore {
  private lessons: Lesson[] = []
  readonly maxLessons: number
  private readonly lexicalNeighbors: number
  private readonly now: () => number
  private writeChain: Promise<unknown> = Promise.resolve()

  constructor(private readonly dir: string, options: LessonStoreOptions = {}) {
    this.maxLessons = options.maxLessons ?? 200
    this.lexicalNeighbors = options.lexicalNeighbors ?? 3
    this.now = options.now ?? Date.now
  }

  async loadFromDisk(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const loaded: Lesson[] = []
    let entries: Array<{ name: string; isDirectory: () => boolean }> = []
    try {
      entries = await readdir(this.dir, { withFileTypes: true })
    } catch {
      entries = []
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue
      try {
        const raw = await readFile(join(this.dir, e.name, 'SKILL.md'), 'utf8')
        const lesson = parseLessonSkill(raw)
        if (lesson) loaded.push(lesson)
      } catch {
        /* no SKILL.md in the dir: ignore */
      }
    }
    // legacy-format migration: old lessons.md (this dir or the parent skills/ dir) → migrate into self-improve/<slug>/SKILL.md
    let migrated = false
    for (const legacy of [join(this.dir, 'lessons.md'), join(this.dir, '..', 'lessons.md')]) {
      try {
        const raw = await readFile(legacy, 'utf8')
        for (const l of parseLessons(raw)) {
          if (!loaded.some((x) => x.id === l.id)) loaded.push(l)
        }
        await rename(legacy, `${legacy}.migrated`).catch(() => undefined)
        migrated = true
      } catch {
        /* no legacy file */
      }
    }
    const seen = new Set<string>()
    this.lessons = loaded.filter((l) => (seen.has(l.id) ? false : (seen.add(l.id), true)))
    if (migrated) await this.persist(this.lessons)
  }

  private async persist(entries: Lesson[]): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const wanted = new Map<string, Lesson>()
    for (const l of entries) wanted.set(lessonDirName(l), l)
    // clean up old dirs no longer in the list (over-limit eviction / migration leftovers)
    let existing: Array<{ name: string; isDirectory: () => boolean }> = []
    try {
      existing = await readdir(this.dir, { withFileTypes: true })
    } catch {
      existing = []
    }
    for (const e of existing) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue
      if (!wanted.has(e.name)) await rm(join(this.dir, e.name), { recursive: true, force: true }).catch(() => undefined)
    }
    for (const [name, lesson] of wanted) {
      const lessonDir = join(this.dir, name)
      await mkdir(lessonDir, { recursive: true, mode: 0o700 })
      const tmp = join(lessonDir, `.SKILL.${process.pid}.${randomBytes(4).toString('hex')}.tmp`)
      await writeFile(tmp, serializeLessonSkill(lesson, name), 'utf8')
      await rename(tmp, join(lessonDir, 'SKILL.md'))
    }
  }

  /** Current lesson snapshot (copy). */
  all(): Lesson[] {
    return this.lessons.map((l) => ({ ...l, related: [...l.related] }))
  }

  /** Serialize the whole set (lessons.md source). */
  serialize(): string {
    return this.lessons.length
      ? this.lessons.map(serializeLesson).join(LESSON_DELIMITER) + LESSON_DELIMITER
      : ''
  }

  /** Re-read the lesson dir from disk inside the lock (cross-process consistency). */
  private async reloadEntries(): Promise<void> {
    const loaded: Lesson[] = []
    try {
      for (const e of await readdir(this.dir, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue
        try {
          const lesson = parseLessonSkill(await readFile(join(this.dir, e.name, 'SKILL.md'), 'utf8'))
          if (lesson) loaded.push(lesson)
        } catch { /* ignore */ }
      }
    } catch { /* dir not exists */ }
    const seen = new Set<string>()
    this.lessons = loaded.filter((l) => (seen.has(l.id) ? false : (seen.add(l.id), true)))
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(
      () => withFileLock(join(this.dir, '.locks', 'lessons.lock'), async () => { await this.reloadEntries(); return fn() }),
      () => withFileLock(join(this.dir, '.locks', 'lessons.lock'), async () => { await this.reloadEntries(); return fn() }),
    )
    this.writeChain = run.catch(() => {})
    return run
  }

  /** Delete one lesson (id or unique prefix). */
  async remove(idOrPrefix: string): Promise<{ removed: boolean; id?: string }> {
    const q = String(idOrPrefix ?? '').trim().toLowerCase()
    if (!q) return { removed: false }
    return this.withLock(async () => {
      const hit = this.lessons.find((l) => l.id.toLowerCase() === q || l.id.toLowerCase().startsWith(q))
      if (!hit) return { removed: false }
      this.lessons = this.lessons.filter((l) => l.id !== hit.id)
      await this.persist(this.lessons)
      return { removed: true, id: hit.id }
    })
  }

  /** Update one lesson (text / category; id and createdAt unchanged). */
  async update(idOrPrefix: string, patch: { text?: string; category?: string }): Promise<{ updated: boolean; id?: string; lesson?: Lesson }> {
    const q = String(idOrPrefix ?? '').trim().toLowerCase()
    if (!q) return { updated: false }
    return this.withLock(async () => {
      const idx = this.lessons.findIndex((l) => l.id.toLowerCase() === q || l.id.toLowerCase().startsWith(q))
      if (idx < 0) return { updated: false }
      const prev = this.lessons[idx]!
      const text = patch.text !== undefined ? patch.text.trim() : prev.text
      if (!text) return { updated: false }
      const next: Lesson = { ...prev, text, ...(patch.category ? { category: patch.category } : {}) }
      this.lessons[idx] = next
      await this.persist(this.lessons)
      return { updated: true, id: prev.id, lesson: next }
    })
  }

  /** Add one lesson (restrained: empty/duplicate not persisted; evicts the oldest past the cap). */
  async add(
    text: string,
    opts: { category?: string; source?: LessonSource; related?: string[] } = {},
  ): Promise<AddLessonResult> {
    const trimmed = text.trim()
    if (!trimmed) return { added: false, reason: 'empty' }
    const id = lessonId(trimmed)
    return this.withLock(async () => {
      if (this.lessons.some((l) => l.id === id || l.text === trimmed)) {
        return { added: false, reason: 'duplicate', id }
      }
      // normalized dedup: if the new lesson's normalized text is a (long-enough) substring of an existing one → treat as redundant.
      const norm = normalizeForMatch(trimmed)
      for (const l of this.lessons) {
        const existing = normalizeForMatch(l.text)
        if (existing === norm || (existing.length >= 24 && existing.includes(norm))) {
          return { added: false, reason: 'duplicate', id }
        }
      }
      const lesson: Lesson = {
        id,
        text: trimmed,
        category: opts.category ?? 'general',
        related: opts.related ?? [],
        source: opts.source ?? 'user',
        createdAt: this.now(),
        useCount: 0,
      }
      let next = [...this.lessons, lesson]
      if (next.length > this.maxLessons) {
        next = [...next].sort((a, b) => a.createdAt - b.createdAt).slice(next.length - this.maxLessons)
      }
      this.lessons = next
      await this.persist(this.lessons)
      return { added: true, id, lesson, reason: 'added' }
    })
  }

  /** Learning graph: nodes = lessons, edges = declared associations + lexically-derived associations. */
  buildGraph(): LearningGraph {
    const nodes: LearningGraphNode[] = this.lessons.map((l) => ({
      id: l.id,
      label: l.text.length > 80 ? l.text.slice(0, 80) + '…' : l.text,
      category: l.category,
      source: l.source,
      createdAt: l.createdAt,
      useCount: l.useCount,
    }))
    const declared = dedupeEdges(this.buildDeclaredEdges())
    const lexical = dedupeEdges(this.buildLexicalEdges())
    return { nodes, edges: dedupeEdges([...declared, ...lexical]), stats: this.buildStats(declared, lexical) }
  }

  private buildDeclaredEdges(): LearningGraphEdge[] {
    const ids = new Set(this.lessons.map((l) => l.id))
    const edges: LearningGraphEdge[] = []
    for (const l of this.lessons) {
      for (const target of l.related) {
        if (target !== l.id && ids.has(target)) edges.push({ source: l.id, target, kind: 'declared' })
      }
    }
    return edges
  }

  private buildLexicalEdges(): LearningGraphEdge[] {
    const edges: LearningGraphEdge[] = []
    for (const a of this.lessons) {
      const aTokens = tokenize(a.text)
      const scored = this.lessons
        .filter((b) => b.id !== a.id)
        .map((b) => ({
          id: b.id,
          score: (b.category === a.category ? 3 : 0) + [...tokenize(b.text)].filter((t) => aTokens.has(t)).length,
        }))
        .filter((s) => s.score > 0)
        .sort((x, y) => y.score - x.score)
        .slice(0, this.lexicalNeighbors)
      for (const s of scored) edges.push({ source: a.id, target: s.id, kind: 'lexical' })
    }
    return edges
  }

  private buildStats(declared: LearningGraphEdge[], lexical: LearningGraphEdge[]): LearningGraphStats {
    const all = dedupeEdges([...declared, ...lexical])
    const linked = new Set<string>()
    for (const e of all) {
      linked.add(e.source)
      linked.add(e.target)
    }
    const categories = new Set(this.lessons.map((l) => l.category))
    const n = this.lessons.length
    return {
      nodes: n,
      declaredEdges: declared.length,
      lexicalEdges: lexical.length,
      edgesPerNode: n ? Number((all.length / n).toFixed(3)) : 0,
      linkedNodes: linked.size,
      isolatedPct: n ? Number((100 * (n - linked.size) / n).toFixed(1)) : 0,
      categories: categories.size,
      agentCreated: this.lessons.filter((l) => l.source === 'agent').length,
      used: this.lessons.filter((l) => l.useCount > 0).length,
    }
  }

  /** Render the system-prompt snippet (restrained: top-N by useCount + recency, truncated within the char budget). */
  renderContext(maxLessons = 20, maxChars = 6000): string {
    if (!this.lessons.length) return ''
    const sorted = [...this.lessons].sort((a, b) => (b.useCount - a.useCount) || (b.createdAt - a.createdAt))
    const lines: string[] = []
    let used = 0
    for (const l of sorted.slice(0, maxLessons)) {
      const line = `- ${l.text} (${l.category})`
      if (used + line.length > maxChars) break
      lines.push(line)
      used += line.length + 1
    }
    if (!lines.length) return ''
    const sep = '═'.repeat(46)
    return `${sep}\nLESSONS (reusable rules you've learned)\n${sep}\n${lines.join('\n')}`
  }

  /** Compact index of existing lessons (for review-prompt citation, avoiding duplicates + filling related). */
  renderIndex(maxLessons = 40): string {
    if (!this.lessons.length) return '(no existing lessons)'
    const sorted = [...this.lessons].sort((a, b) => b.createdAt - a.createdAt)
    return sorted
      .slice(0, maxLessons)
      .map((l) => `- [${l.id}] (${l.category}) ${l.text.slice(0, 80)}${l.text.length > 80 ? '…' : ''}`)
      .join('\n')
  }
}

export default LessonStore
