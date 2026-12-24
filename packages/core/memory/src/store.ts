/**
 * MemoryStore — bounded, file-backed curated memory (MEMORY.md / USER.md).
 * Adapted from Hermes `tools/memory_tool_store.py` (MemoryStore):
 * - entries separated by `ENTRY_DELIMITER` (`\n§\n`) or `## ` headings; entry content whose lines start with `§` / `## ` / `[transient:` is escaped on write (`\§` / `\## ` / `\[transient:`) and unescaped on read, guaranteeing lossless round-trips;
 * - budget counted in characters (model-agnostic), batch writes validate the cap only against the final result;
 * - the system-prompt snippet is frozen at load (this project has no prefix-cache constraint; refreshed after a successful write).
 *
 * Tiering (stable vs transient):
 * - `stable`  = long-term profile / resident facts (default), serialized as plain text;
 * - `transient` = temporary memory, serialized with a `[transient:<epoch_ms>] <text>` prefix, decayed and dropped on load by
 *   `transientTtlDays`, never extracted at all when `transientEnabled=false`.
 * Restrained extraction: constrained by the injected snippet + tool description, only high-signal, cross-session-stable facts are recorded, never task process.
 */

import { randomBytes } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { withFileLock } from '@deapth/shared/file-lock'
import { join } from 'node:path'

/** Entry delimiter: a lone `§` line, kept consistent with Hermes. */
export const ENTRY_DELIMITER = '\n§\n'

/** Injected-snippet titles, consistent with Hermes `MEMORY_BLOCK_HEADERS`. */
export const MEMORY_BLOCK_HEADERS = {
  memory: 'MEMORY (your personal notes)',
  user: 'USER PROFILE (who the user is)',
} as const

export type MemoryKind = 'memory' | 'user'
export type MemoryLayer = 'stable' | 'transient'

/** A parsed memory entry. */
export interface MemoryEntry {
  /** User-visible text (marker stripped). */
  text: string
  layer: MemoryLayer
  /** epoch ms; only transient decays, stable ignores it. */
  at: number
}

export interface MemoryOperation {
  action: 'add' | 'patch' | 'remove'
  content?: string
  /** snake_case naming (adapted from the old_text of Hermes MEMORY_SCHEMA). */
  old_text?: string
  layer?: MemoryLayer
}

export interface MemoryWriteResult {
  success: boolean
  /** Terminal flag: the write result needs no model retry. */
  done: boolean
  target: MemoryKind
  message?: string
  /** e.g. `"42% — 950/2,200 chars"`. */
  usage: string
  entryCount: number
  /** On over-budget failure, pass back existing entries for the model to consolidate and retry. */
  currentEntries?: string[]
  /** Gate "staged pending approval" result. */
  staged?: boolean
  pendingId?: string
  [key: string]: unknown
}

/** Write-gate decision: allow / deny / stage pending approval. */
export type GateDecision =
  | { allow: true }
  | { allow: false; blocked: true; message: string }
  | { allow: false; blocked: false; message: string }

/**
 * Write-gate callback (a simplified injection adapted from `wa.evaluate_gate`). Returning allow writes to disk;
 * `blocked` denies; otherwise it's treated as "staged pending approval" — the write isn't persisted and returns `staged`.
 */
export type WriteGate = (summary: string, detail: string) => GateDecision | Promise<GateDecision>

export interface MemoryStoreOptions {
  memoryCharLimit?: number
  userCharLimit?: number
  memoryEnabled?: boolean
  userEnabled?: boolean
  transientEnabled?: boolean
  transientTtlDays?: number
  /** Max characters per entry (default 1000; 0 disables). */
  entryMaxChars?: number
  /** Archive curated/deleted/expired entries to memory-archive.jsonl (default true). */
  archiveEnabled?: boolean
  gate?: WriteGate
  now?: () => number
}

type Mutation =
  | { ok: true; entries: MemoryEntry[]; message: string; extra?: Record<string, unknown>; archive?: MemoryEntry[]; archiveReason?: string }
  | { ok: false; error: string; currentEntries?: boolean }

const TRANSIENT_RE = /^\[transient:(\d+)\](?:\s+(.*))?$/s

/** Parse one raw text into an entry (strips the transient marker). */
/**
 * Entry-content escaping (for write): prevents content from being mis-split / mis-tiered.
 * Trigger conditions (per line):
 *   - a line that is exactly `§` → `\§` (avoid being taken as the entry delimiter)
 *   - a line starting `## ` → `\## ` (avoid splitHeadings splitting it as a heading)
 *   - a line starting `[transient:` → `\[transient:` (avoid being taken as a transient marker)
 *   - a line already starting with a backslash + one of the above → prepend another backslash (guarantee a reversible round-trip)
 */
function escapeEntryText(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      if (line === '§') return '\\§'
      if (/^##\s/.test(line)) return `\\${line}`
      if (line.startsWith('[transient:')) return `\\${line}`
      if (/^\\+(§$|##\s|\[transient:)/.test(line)) return `\\${line}`
      return line
    })
    .join('\n')
}

/** Unescape on read (inverse of escapeEntryText, stripping one leading backslash). */
function unescapeEntryText(text: string): string {
  return text
    .split('\n')
    .map((line) => (/^\\+(§$|##\s|\[transient:)/.test(line) ? line.slice(1) : line))
    .join('\n')
}

function parseEntryText(raw: string): MemoryEntry {
  const trimmed = raw.trim()
  const m = TRANSIENT_RE.exec(trimmed)
  if (m) {
    const text = (m[2] ?? '').trim()
    return { text: text || trimmed, layer: 'transient', at: Number(m[1]) || 0 }
  }
  return { text: trimmed, layer: 'stable', at: 0 }
}

/** Further split by `## ` headings (the heading line becomes the entry's first line). */
function splitHeadings(chunk: string): string[] {
  const parts: string[] = []
  let current: string[] = []
  for (const line of chunk.split('\n')) {
    const m = /^##\s+(.*)$/.exec(line)
    if (m) {
      if (current.length) parts.push(current.join('\n'))
      current = [m[1]]
    } else {
      current.push(line)
    }
  }
  if (current.length) parts.push(current.join('\n'))
  return parts
}

/** Entry-wise parsing: split by `§` first, then by `## ` headings; drop empties, dedupe (keep the first). */
export function parseEntries(raw: string): MemoryEntry[] {
  const out: MemoryEntry[] = []
  // normalize newlines first (tolerate Windows CRLF / old Mac CR), avoiding `§` and transient-marker misdetection
  const normalized = raw.replace(/\r\n?/g, '\n')
  for (const chunk of normalized.split(ENTRY_DELIMITER)) {
    for (const part of splitHeadings(chunk)) {
      const entry = parseEntryText(part)
      // unescape after stripping the marker / splitting (escaped lines never hit the splitter, see escapeEntryText)
      entry.text = unescapeEntryText(entry.text)
      if (entry.text) out.push(entry)
    }
  }
  const seen = new Set<string>()
  return out.filter((e) => (seen.has(e.text) ? false : (seen.add(e.text), true)))
}

/** Serialize (on-disk format): transient with marker, stable as plain text. */
function serializeEntries(entries: MemoryEntry[]): string {
  return entries
    .map((e) => (e.layer === 'transient' ? `[transient:${e.at}] ${escapeEntryText(e.text)}` : escapeEntryText(e.text)))
    .join(ENTRY_DELIMITER)
}

/** Render (injection/display format): marker stripped. */
function renderEntries(entries: MemoryEntry[]): string {
  return entries.map((e) => e.text).join(ENTRY_DELIMITER)
}

/** Match form after quote/hyphen/whitespace folding, tolerating layout differences when the model retypes. */
/** Strong normalization for merge-dedupe: lowercase, strip type prefixes, strip whitespace & punctuation. */
function dedupeKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/^\[[a-z_]+\]\s*/i, '')
    .replace(/[\s\p{P}]+/gu, '')
}

function normalizeForMatch(text: string): string {
  return text
    .replace(/["`\u2018\u2019\u201a\u201b\u201c\u201d\u201e\u201f]/g, "'")
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212-]/g, '-')
    .replace(/\\n/g, ' ')
    .split(/\s+/)
    .join(' ')
}

/** Number of span occurrences (overlapping counted, same as Hermes `_span_occurrences`). */
function countSpan(text: string, span: string): number {
  if (!span) return 0
  let count = 0
  for (let i = 0; i + span.length <= text.length; i++) {
    if (text.startsWith(span, i)) count++
  }
  return count
}

function opLine(op: MemoryOperation): string {
  if (op.action === 'remove') return `- remove: ${op.old_text ?? ''}`
  if (op.action === 'patch') return `- patch '${op.old_text ?? ''}' -> '${op.content ?? ''}'`
  return `- add: ${op.content ?? ''}`
}

export class MemoryStore {
  private memoryEntries: MemoryEntry[] = []
  private userEntries: MemoryEntry[] = []

  readonly memoryCharLimit: number
  readonly userCharLimit: number
  readonly memoryEnabled: boolean
  readonly userEnabled: boolean
  transientEnabled: boolean
  transientTtlMs: number
  entryMaxChars: number
  archiveEnabled: boolean

  private gate?: WriteGate
  private readonly now: () => number
  private readonly snapshot: Record<MemoryKind, string> = { memory: '', user: '' }
  private writeChain: Promise<unknown> = Promise.resolve()

  constructor(private readonly dir: string, options: MemoryStoreOptions = {}) {
    this.memoryCharLimit = options.memoryCharLimit ?? 2200
    this.userCharLimit = options.userCharLimit ?? 1375
    this.memoryEnabled = options.memoryEnabled ?? true
    this.userEnabled = options.userEnabled ?? true
    this.transientEnabled = options.transientEnabled ?? true
    this.transientTtlMs = (options.transientTtlDays ?? 7) * 24 * 60 * 60 * 1000
    this.entryMaxChars = options.entryMaxChars ?? 1000
    this.archiveEnabled = options.archiveEnabled ?? true
    this.gate = options.gate
    this.now = options.now ?? Date.now
  }

  setGate(gate?: WriteGate): void {
    this.gate = gate
  }

  private pathFor(kind: MemoryKind): string {
    return join(this.dir, kind === 'user' ? 'USER.md' : 'MEMORY.md')
  }

  targetEnabled(kind: MemoryKind): boolean {
    return kind === 'user' ? this.userEnabled : this.memoryEnabled
  }

  private entriesFor(kind: MemoryKind): MemoryEntry[] {
    return kind === 'user' ? this.userEntries : this.memoryEntries
  }

  private setEntries(kind: MemoryKind, entries: MemoryEntry[]): void {
    if (kind === 'user') this.userEntries = entries
    else this.memoryEntries = entries
  }

  private charCount(kind: MemoryKind): number {
    return serializeEntries(this.entriesFor(kind)).length
  }

  private charLimit(kind: MemoryKind): number {
    return kind === 'user' ? this.userCharLimit : this.memoryCharLimit
  }

  private usage(kind: MemoryKind): string {
    return `${this.charCount(kind).toLocaleString('en-US')}/${this.charLimit(kind).toLocaleString('en-US')}`
  }

  private usagePct(kind: MemoryKind, current: number): string {
    const limit = this.charLimit(kind)
    const pct = limit > 0 ? Math.min(100, Math.floor((current / limit) * 100)) : 0
    return `${pct}% — ${current.toLocaleString('en-US')}/${limit.toLocaleString('en-US')} chars`
  }

  /** Load MEMORY.md / USER.md, freeze the system-prompt snapshot, decay expired transient entries. */
  async loadFromDisk(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    for (const kind of ['memory', 'user'] as const) {
      const parsed = parseEntries(await this.readRaw(kind))
      const now = this.now()
      const entries = parsed.filter((e) => {
        if (e.layer === 'stable') return true
        if (!this.transientEnabled) return false
        return now - e.at <= this.transientTtlMs
      })
      this.setEntries(kind, entries)
      this.snapshot[kind] = this.renderBlock(kind, entries)
    }
  }

  /** Filter expired transient (shared by loadFromDisk / in-lock re-read). */
  private filterExpired(entries: MemoryEntry[]): MemoryEntry[] {
    const now = this.now()
    return entries.filter((e) => {
      if (e.layer === 'stable') return true
      if (!this.transientEnabled) return false
      return now - e.at <= this.transientTtlMs
    })
  }

  /** Current entries (marker already stripped from text). */
  entries(kind: MemoryKind): MemoryEntry[] {
    return this.entriesFor(kind).map((e) => ({ ...e }))
  }

  /** Current rendered content (entries joined by `§`, marker stripped), `''` when empty. */
  get(kind: MemoryKind): string {
    return renderEntries(this.entriesFor(kind))
  }

  /** Frozen system-prompt block (`''` when empty). */
  formatForSystemPrompt(kind: MemoryKind): string {
    return this.snapshot[kind]
  }

  /** Join the two memory blocks into a system-prompt snippet (`''` when empty). */
  buildMemoryContext(): string {
    return [this.snapshot.memory, this.snapshot.user].filter(Boolean).join('\n\n')
  }

  private renderBlock(kind: MemoryKind, entries: MemoryEntry[]): string {
    if (!entries.length) return ''
    const sep = '═'.repeat(46)
    const title = MEMORY_BLOCK_HEADERS[kind]
    return `${sep}\n${title} [${this.usagePct(kind, serializeEntries(entries).length)}]\n${sep}\n${renderEntries(entries)}`
  }

  private refreshSnapshot(kind: MemoryKind): void {
    this.snapshot[kind] = this.renderBlock(kind, this.entriesFor(kind))
  }

  private async readRaw(kind: MemoryKind): Promise<string> {
    try {
      return await readFile(this.pathFor(kind), 'utf8')
    } catch {
      return ''
    }
  }

  private async persist(kind: MemoryKind, entries: MemoryEntry[]): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const path = this.pathFor(kind)
    const tmp = join(this.dir, `.${kind}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
    await writeFile(tmp, serializeEntries(entries), 'utf8')
    await rename(tmp, path)
  }

  private success(kind: MemoryKind, message?: string, extra: Record<string, unknown> = {}): MemoryWriteResult {
    return {
      success: true,
      done: true,
      target: kind,
      message,
      usage: this.usagePct(kind, this.charCount(kind)),
      entryCount: this.entriesFor(kind).length,
      ...extra,
    }
  }

  private failure(kind: MemoryKind, message: string, extra: Record<string, unknown> = {}): MemoryWriteResult {
    return {
      success: false,
      done: true,
      target: kind,
      message,
      usage: this.usage(kind),
      entryCount: this.entriesFor(kind).length,
      ...extra,
    }
  }

  /** Gate: allow returns null; deny/stage returns a result. No gate means allow (Hermes fail-open). */
  private async evaluateGate(kind: MemoryKind, summary: string, detail: string): Promise<MemoryWriteResult | null> {
    if (!this.gate) return null
    const decision = await this.gate(summary, detail)
    if (decision.allow) return null
    if (decision.blocked) {
      return this.failure(kind, decision.message)
    }
    return {
      success: true,
      done: true,
      target: kind,
      message: decision.message,
      usage: this.usage(kind),
      entryCount: this.entriesFor(kind).length,
      staged: true,
    }
  }

  /** In-process write serialization (avoids interleaved concurrent writes within a single agent process). */
  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(fn, fn)
    this.writeChain = run.catch(() => {})
    return run
  }

  private async mutate(kind: MemoryKind, summary: string, detail: string, fn: (entries: MemoryEntry[], limit: number) => Mutation): Promise<MemoryWriteResult> {
    if (!this.targetEnabled(kind)) {
      const label = kind === 'user' ? 'USER.md' : 'MEMORY.md'
      return this.failure(kind, `Built-in ${label} writes are disabled in memory config.`)
    }
    const gated = await this.evaluateGate(kind, summary, detail)
    if (gated) return gated
    return this.withLock(async () => {
      // cross-process file lock (adapted from Hermes `MEMORY.md.lock` / `USER.md.lock`): re-read disk inside the lock before mutating, avoiding multi-process overwrites
      return await withFileLock(`${this.pathFor(kind)}.lock`, async () => {
        const fresh = this.filterExpired(parseEntries(await this.readRaw(kind)))
        this.setEntries(kind, fresh)
        const res = fn(fresh, this.charLimit(kind))
        if (!res.ok) {
          return this.failure(kind, res.error, res.currentEntries ? { currentEntries: this.entriesFor(kind).map((e) => e.text) } : {})
        }
        this.setEntries(kind, res.entries)
        await this.persist(kind, res.entries)
        this.refreshSnapshot(kind)
        if (res.archive?.length && this.archiveEnabled) {
          await this.appendArchive(kind, res.archive, res.archiveReason ?? 'consolidate')
        }
        return this.success(kind, res.message, res.extra ?? {})
      })
    })
  }

  /** Archive curated/deleted/expired entries to memory-archive.jsonl (append-only, failure doesn't affect the main flow). */
  private async appendArchive(kind: MemoryKind, entries: MemoryEntry[], reason: string): Promise<void> {
    if (!entries.length) return
    try {
      const ts = this.now()
      const lines = entries.map((e) => JSON.stringify({ ts, target: kind, reason, layer: e.layer, text: e.text })).join('\n')
      await appendFile(join(this.dir, 'memory-archive.jsonl'), `${lines}\n`, 'utf8')
    } catch {
      /* ignore archive failures */
    }
  }

  /** Locate the index of the entry matching old_text; a string return is an error message. */
  private locate(entries: MemoryEntry[], oldText: string, verb: string): number | string {
    const exact = entries.findIndex((e) => e.text === oldText)
    if (exact >= 0) return exact
    const substr = entries.filter((e) => e.text.includes(oldText))
    if (substr.length) {
      if (substr.length > 1) return `Multiple entries matched '${oldText}'. Be more specific.`
      return entries.findIndex((e) => e.text.includes(oldText))
    }
    const needle = normalizeForMatch(oldText)
    if (!/[A-Za-z0-9]/.test(needle)) {
      return `No entry matched '${oldText}'. Retry the ${verb} with old_text copied verbatim from the intended entry.`
    }
    const folded = entries.filter((e) => normalizeForMatch(e.text).includes(needle))
    if (folded.length === 0) {
      return `No entry matched '${oldText}'. Retry the ${verb} with old_text copied verbatim from the intended entry.`
    }
    if (folded.length > 1) return `Multiple entries matched '${oldText}'. Be more specific.`
    return entries.findIndex((e) => normalizeForMatch(e.text).includes(needle))
  }

  /** Hot-apply memory.* config (called by gateway applyRuntimeConfig). */
  updateOptions(opts: { transientEnabled?: boolean; transientTtlDays?: number; entryMaxChars?: number; archiveEnabled?: boolean }): void {
    if (opts.transientEnabled !== undefined) this.transientEnabled = opts.transientEnabled === true
    if (opts.transientTtlDays !== undefined) this.transientTtlMs = Math.max(1, Number(opts.transientTtlDays)) * 24 * 60 * 60 * 1000
    if (opts.entryMaxChars !== undefined) this.entryMaxChars = Math.max(0, Math.trunc(Number(opts.entryMaxChars)))
    if (opts.archiveEnabled !== undefined) this.archiveEnabled = opts.archiveEnabled === true
  }

  async add(kind: MemoryKind, content: string, layer: MemoryLayer = 'stable'): Promise<MemoryWriteResult> {
    const text = content.trim()
    if (!text) return this.failure(kind, 'Content cannot be empty.')
    const resolvedLayer = layer === 'transient' && !this.transientEnabled ? 'stable' : layer
    return this.mutate(kind, `add to ${kind}`, text, (entries, limit) => {
      if (this.entryMaxChars > 0 && text.length > this.entryMaxChars) {
        return { ok: false, error: `Entry is ${text.length} chars (limit: ${this.entryMaxChars}). Shorten it or split into multiple entries.` }
      }
      if (entries.some((e) => e.text === text)) {
        return { ok: true, entries, message: 'Entry already exists (no duplicate added).' }
      }
      const entry: MemoryEntry = { text, layer: resolvedLayer, at: this.now() }
      const next = [...entries, entry]
      if (serializeEntries(next).length > limit) {
        // full-capacity handling: auto-consolidate first (drop expired transient entries / merge duplicates) before deciding
        const consolidated = this.consolidateList(next)
        const size = serializeEntries(consolidated.entries).length
        if (consolidated.dropped > 0 && size <= limit) {
          return {
            ok: true,
            entries: consolidated.entries,
            message: `Entry added (auto-consolidated ${consolidated.dropped} duplicate/expired entr${consolidated.dropped === 1 ? 'y' : 'ies'}).`,
            archive: consolidated.droppedEntries,
            archiveReason: 'consolidate',
          }
        }
        const over = size - limit
        return {
          ok: false,
          currentEntries: true,
          error: `Memory at ${this.charCount(kind).toLocaleString('en-US')}/${limit.toLocaleString('en-US')} chars; adding this entry would exceed the limit by ${over.toLocaleString('en-US')} chars. Remove or shorten stale entries first (see current_entries), run consolidate, then retry.`,
        }
      }
      return { ok: true, entries: next, message: 'Entry added.' }
    })
  }

  async patch(kind: MemoryKind, oldText: string, newText: string): Promise<MemoryWriteResult> {
    if (!oldText.trim()) return this.failure(kind, 'old_text cannot be empty.')
    if (!newText.trim()) return this.failure(kind, 'new_text cannot be empty (patch needs the replacement text).')
    return this.mutate(kind, `patch in ${kind}`, `entry matching: ${oldText}`, (entries, limit) => {
      const idx = this.locate(entries, oldText, 'patch')
      if (typeof idx !== 'number') return { ok: false, error: idx, currentEntries: true }
      const before = entries[idx].text
      const count = countSpan(before, oldText)
      if (count > 1) {
        return { ok: false, error: `'${oldText}' appears ${count} times in the matched entry; include more surrounding text so it occurs once.` }
      }
      const after = before.replace(oldText, newText)
      if (after === before) {
        return { ok: false, error: `Patch is a no-op: '${oldText}' -> '${newText}' leaves the entry unchanged.` }
      }
      const patched = [...entries]
      patched[idx] = { ...entries[idx], text: after }
      if (serializeEntries(patched).length > limit) {
        return { ok: false, currentEntries: true, error: `Patch would put memory at ${serializeEntries(patched).length.toLocaleString('en-US')}/${limit.toLocaleString('en-US')} chars. Shorten the new text.` }
      }
      return { ok: true, entries: patched, message: 'Entry patched.' }
    })
  }

  async remove(kind: MemoryKind, oldText: string): Promise<MemoryWriteResult> {
    if (!oldText.trim()) return this.failure(kind, 'old_text cannot be empty.')
    return this.mutate(kind, `remove from ${kind}`, oldText, (entries) => {
      const idx = this.locate(entries, oldText, 'remove')
      if (typeof idx !== 'number') return { ok: false, error: idx, currentEntries: true }
      const next = [...entries]
      const removed = next.splice(idx, 1)
      return { ok: true, entries: next, message: 'Entry removed.', archive: removed, archiveReason: 'remove' }
    })
  }

  /** Overwrite (parse content into entries, all stable). */
  async set(kind: MemoryKind, content: string): Promise<MemoryWriteResult> {
    return this.mutate(kind, `overwrite ${kind}`, content.slice(0, 120), (_entries, limit) => {
      const next = parseEntries(content)
      if (serializeEntries(next).length > limit) {
        return { ok: false, currentEntries: true, error: `New content exceeds the ${limit.toLocaleString('en-US')}-char limit for ${kind}.` }
      }
      return { ok: true, entries: next, message: 'Memory overwritten.' }
    })
  }

  async applyBatch(kind: MemoryKind, operations: MemoryOperation[]): Promise<MemoryWriteResult> {
    if (!operations.length) return this.failure(kind, 'operations list is empty.')
    const summary = `apply ${operations.length} op(s) to ${kind}`
    return this.mutate(kind, summary, operations.map(opLine).join('\n'), (entries, limit) => {
      const working = [...entries]
      for (let i = 0; i < operations.length; i++) {
        const op = operations[i]
        const pos = `Operation ${i + 1} (${op.action})`
        if (op.action === 'add') {
          const text = (op.content ?? '').trim()
          if (!text) return { ok: false, error: `${pos}: content is required.` }
          if (this.entryMaxChars > 0 && text.length > this.entryMaxChars) {
            return { ok: false, error: `${pos}: entry is ${text.length} chars (limit: ${this.entryMaxChars}). Shorten it or split into multiple entries.` }
          }
          if (!working.some((e) => e.text === text)) {
            const layer = op.layer === 'transient' && this.transientEnabled ? 'transient' : 'stable'
            working.push({ text, layer, at: this.now() })
          }
          continue
        }
        if (op.action !== 'patch' && op.action !== 'remove') {
          return { ok: false, error: `${pos}: unknown action. Use add, patch, or remove.` }
        }
        const oldText = op.old_text ?? ''
        if (!oldText.trim()) return { ok: false, error: `${pos}: old_text is required.` }
        const idx = this.locate(working, oldText, op.action)
        if (typeof idx !== 'number') return { ok: false, error: `${pos}: ${idx}` }
        if (op.action === 'remove') {
          working.splice(idx, 1)
        } else {
          const content = op.content ?? ''
          if (!content.trim()) return { ok: false, error: `${pos}: content is required for patch.` }
          const before = working[idx].text
          const count = countSpan(before, oldText)
          if (count > 1) return { ok: false, error: `${pos}: '${oldText}' appears ${count} times; include more context.` }
          const after = before.replace(oldText, content)
          if (after === before) return { ok: false, error: `${pos}: patch is a no-op.` }
          if (this.entryMaxChars > 0 && after.length > this.entryMaxChars) {
            return { ok: false, error: `${pos}: patched entry would be ${after.length} chars (limit: ${this.entryMaxChars}). Shorten the replacement.` }
          }
          working[idx] = { ...working[idx], text: after }
        }
      }
      // a batch may not empty a non-empty store (except a single remove, same as Hermes).
      if (entries.length > 0 && working.length === 0 && !(operations.length === 1 && operations[0].action === 'remove')) {
        return { ok: false, error: 'Refusing to empty the store: this batch removes every entry. Keep at least one entry.' }
      }
      const newTotal = serializeEntries(working).length
      // validate the budget against the final result whenever any potentially-growing operation exists (add or patch — patch can also lengthen text);
      // pure removes only shrink and aren't validated (otherwise a lowered budget would even block deletion, deadlocking the recovery path).
      const grows = operations.some((o) => o.action === 'add' || o.action === 'patch')
      if (grows && newTotal > limit) {
        // full-capacity handling: auto-consolidate first (drop expired transient entries + merge normalized duplicates) before deciding
        const consolidated = this.consolidateList(working)
        const size = serializeEntries(consolidated.entries).length
        if (consolidated.dropped > 0 && size <= limit) {
          return {
            ok: true,
            entries: consolidated.entries,
            message: `Applied ${operations.length} operation(s) (auto-consolidated ${consolidated.dropped} duplicate/expired entr${consolidated.dropped === 1 ? 'y' : 'ies'}).`,
            archive: consolidated.droppedEntries,
            archiveReason: 'consolidate',
          }
        }
        return { ok: false, currentEntries: true, error: `Applying all ${operations.length} operations would put memory at ${size.toLocaleString('en-US')}/${limit.toLocaleString('en-US')} chars. Add removes or shortenings to the same batch, or run consolidate.` }
      }
      return { ok: true, entries: working, message: `Applied ${operations.length} operation(s).` }
    })
  }

  /** Pure consolidation: drop expired transient entries + normalized duplicates (keep the longer of duplicates). */
  private consolidateList(entries: MemoryEntry[]): { entries: MemoryEntry[]; dropped: number; droppedEntries: MemoryEntry[] } {
    const now = this.now()
    const kept: MemoryEntry[] = []
    let dropped = 0
    const droppedEntries: MemoryEntry[] = []
    const seen = new Map<string, number>()
    for (const e of entries) {
      if (e.layer === 'transient' && (!this.transientEnabled || now - e.at > this.transientTtlMs)) {
        dropped++
        droppedEntries.push(e)
        continue
      }
      const key = dedupeKey(e.text) || normalizeForMatch(e.text)
      const at = seen.get(key)
      if (at !== undefined) {
        // duplicate: keep the longer one; the replaced/dropped old entry is archived
        if (e.text.length > kept[at]!.text.length) {
          droppedEntries.push(kept[at]!)
          kept[at] = e
        } else {
          droppedEntries.push(e)
        }
        dropped++
        continue
      }
      seen.set(key, kept.length)
      kept.push(e)
    }
    return { entries: kept, dropped, droppedEntries }
  }

  /** Full-capacity consolidation: drop expired transient entries and normalized duplicates, then persist. Returns {removed, before, after} (char counts). */
  async consolidate(kind: MemoryKind): Promise<{ removed: number; before: number; after: number }> {
    return this.withLock(async () => withFileLock(`${this.pathFor(kind)}.lock`, async () => {
      this.setEntries(kind, this.filterExpired(parseEntries(await this.readRaw(kind))))
      const before = serializeEntries(this.entriesFor(kind)).length
      const { entries, dropped, droppedEntries } = this.consolidateList(this.entriesFor(kind))
      const after = serializeEntries(entries).length
      if (dropped > 0) {
        this.setEntries(kind, entries)
        await this.persist(kind, entries)
        this.refreshSnapshot(kind)
        if (this.archiveEnabled) await this.appendArchive(kind, droppedEntries, 'consolidate')
      }
      return { removed: dropped, before, after }
    }))
  }

  /** Drop expired transient entries and persist (returns the dropped count). */
  async prune(kind: MemoryKind): Promise<number> {
    // share the same serial lock with writes: otherwise prune's snapshot could lag a concurrent add/patch,
    // overwriting just-written entries on persist (losing updates).
    return this.withLock(async () => withFileLock(`${this.pathFor(kind)}.lock`, async () => {
      const before = parseEntries(await this.readRaw(kind))
      const now = this.now()
      const kept = before.filter((e) => e.layer !== 'transient' || (this.transientEnabled && now - e.at <= this.transientTtlMs))
      const droppedEntries = before.filter((e) => !kept.includes(e))
      const dropped = droppedEntries.length
      this.setEntries(kind, kept)
      if (dropped > 0) {
        await this.persist(kind, kept)
        this.refreshSnapshot(kind)
        if (this.archiveEnabled) await this.appendArchive(kind, droppedEntries, 'expired')
      }
      return dropped
    }))
  }
}

export default MemoryStore
