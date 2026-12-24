/**
 * @deapth/completions — the unified "completion result" queue (CompletionQueue).
 *
 * Adapted from Hermes `process_registry.completion_queue` / `delegation` durable outbox:
 * results of background processes (notify_on_complete), background subagents, and side tasks don't enter the parent session context; they persist to a queue first,
 * drained by the gateway into events / a new turn when the session is idle; supports dedup, bounded retry, expiry-drop, and suppression (ack).
 *
 * Storage: `<home>/states/completions.json` (atomic write + temp hidden file; a corrupt file is backed up to .corrupt-<ts> then rebuilt as an empty queue).
 * This is a runtime queue with small volume, using a single JSON snapshot (atomic rename) for crash consistency; a sqlite index can replace it later.
 */
import { Service } from '@deapth/cordis'
import type { Context } from '@deapth/cordis'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'

declare module '@deapth/cordis' {
  interface Context {
    completions: CompletionQueueService
  }
}

export type CompletionKind = 'process' | 'subagent' | 'side' | 'workflow' | 'generic'
export type CompletionStatus = 'queued' | 'claimed' | 'delivered' | 'failed' | 'dropped'

export interface CompletionInput {
  kind: CompletionKind | string
  /** Receiving session (default = no deliverable target, kept in the queue awaiting explicit handling). */
  ownerSessionId?: string
  /** Idempotency key: a re-entry with the same kind+sourceId returns the existing record. */
  sourceId: string
  title?: string
  text: string
  payload?: Record<string, unknown>
  /** Expiry time (ms, default replayAgeMs=48h). */
  ttlMs?: number
}

export interface CompletionEntry {
  id: string
  kind: string
  ownerSessionId?: string
  sourceId: string
  title?: string
  text: string
  payload?: Record<string, unknown>
  status: CompletionStatus
  attempts: number
  createdAt: number
  updatedAt: number
  expiresAt: number
  deliveredAt?: number
  leaseUntil?: number
  error?: string
}

export interface CompletionQueueConfig {
  home?: string
  maxAttempts?: number
  replayAgeMs?: number
  maxEntries?: number
}

interface QueueFile {
  version: 1
  entries: CompletionEntry[]
}

const DEFAULT_MAX_ATTEMPTS = 3
const DEFAULT_REPLAY_AGE_MS = 48 * 3600 * 1000
const DEFAULT_MAX_ENTRIES = 500

function now(): number { return Date.now() }
function newId(): string { return `cmp_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}` }

export class CompletionQueueService extends Service {
  static inject = [] as const
  private readonly file: string
  private readonly maxAttempts: number
  private readonly replayAgeMs: number
  private readonly maxEntries: number
  private entries: CompletionEntry[] = []
  private readonly listeners = new Set<() => void>()
  private lastCorruptError: string | null = null

  constructor(ctx: Context, config: CompletionQueueConfig = {}) {
    super(ctx, 'completions')
    const home = resolve(config.home ?? process.env.DEAPTH_HOME?.trim() ?? join(homedir(), '.deapth'))
    this.file = join(home, 'states', 'completions.json')
    this.maxAttempts = Math.max(1, config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)
    this.replayAgeMs = Math.max(60_000, config.replayAgeMs ?? DEFAULT_REPLAY_AGE_MS)
    this.maxEntries = Math.max(10, config.maxEntries ?? DEFAULT_MAX_ENTRIES)
    this.load()
    this.prune()
  }

  private load(): void {
    try {
      if (!existsSync(this.file)) { this.entries = []; return }
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<QueueFile>
      if (!raw || raw.version !== 1 || !Array.isArray(raw.entries)) throw new Error('invalid queue file')
      this.entries = raw.entries.filter((e): e is CompletionEntry => Boolean(e && typeof e === 'object' && typeof e.id === 'string' && typeof e.status === 'string'))
    } catch (e) {
      this.entries = []
      this.lastCorruptError = (e as Error)?.message ?? String(e)
      try {
        if (existsSync(this.file)) renameSync(this.file, `${this.file}.corrupt-${now()}`)
      } catch { /* ignore */ }
    }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
      const tmp = join(dirname(this.file), '.completions.json.tmp')
      const doc: QueueFile = { version: 1, entries: this.entries }
      writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, this.file)
    } catch { /* best-effort persistence; in-memory queue continues */ }
  }

  private notify(): void {
    for (const fn of [...this.listeners]) {
      try { fn() } catch { /* listener never breaks queue */ }
    }
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Enqueue (idempotent: same kind+sourceId with a non-terminal record returns the existing entry). */
  enqueue(input: CompletionInput): CompletionEntry {
    const kind = String(input.kind || 'generic')
    const sourceId = String(input.sourceId ?? '')
    const existing = this.entries.find((e) => e.kind === kind && e.sourceId === sourceId && (e.status === 'queued' || e.status === 'claimed'))
    if (existing) return existing
    const created = now()
    const entry: CompletionEntry = {
      id: newId(),
      kind,
      ...(input.ownerSessionId ? { ownerSessionId: input.ownerSessionId } : {}),
      sourceId,
      ...(input.title ? { title: input.title } : {}),
      text: String(input.text ?? ''),
      ...(input.payload ? { payload: input.payload } : {}),
      status: 'queued',
      attempts: 0,
      createdAt: created,
      updatedAt: created,
      expiresAt: created + Math.max(1000, input.ttlMs ?? this.replayAgeMs),
    }
    this.entries.push(entry)
    this.trim()
    this.save()
    this.notify()
    return entry
  }

  /** Pending queue (ascending by createdAt; auto-drops expired items). */
  pending(ownerSessionId?: string): CompletionEntry[] {
    this.prune()
    return this.entries
      .filter((e) => e.status === 'queued' && (!ownerSessionId || e.ownerSessionId === ownerSessionId))
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  list(ownerSessionId?: string): CompletionEntry[] {
    return this.entries.filter((e) => !ownerSessionId || e.ownerSessionId === ownerSessionId)
  }

  get(id: string): CompletionEntry | undefined {
    return this.entries.find((e) => e.id === id)
  }

  findBySource(kind: string, sourceId: string): CompletionEntry | undefined {
    return this.entries.find((e) => e.kind === kind && e.sourceId === sourceId)
  }

  /** Claim one deliverable item (lease prevents double-delivery; undefined when queued/missing). */
  claim(id: string, leaseMs = 30_000): CompletionEntry | undefined {
    const entry = this.entries.find((e) => e.id === id)
    if (!entry || entry.status !== 'queued') return undefined
    entry.status = 'claimed'
    entry.attempts += 1
    entry.leaseUntil = now() + Math.max(1000, leaseMs)
    entry.updatedAt = now()
    this.save()
    return entry
  }

  markDelivered(id: string): boolean {
    const entry = this.entries.find((e) => e.id === id)
    if (!entry) return false
    entry.status = 'delivered'
    entry.deliveredAt = now()
    entry.updatedAt = now()
    delete entry.leaseUntil
    this.save()
    this.notify()
    return true
  }

  /** Delivery failure: back to queued for retry when under maxAttempts, else dropped. */
  markFailed(id: string, error: string): boolean {
    const entry = this.entries.find((e) => e.id === id)
    if (!entry) return false
    entry.error = String(error ?? '').slice(0, 1000)
    entry.updatedAt = now()
    if (entry.attempts >= this.maxAttempts) {
      entry.status = 'dropped'
    } else {
      entry.status = 'queued'
    }
    delete entry.leaseUntil
    this.save()
    this.notify()
    return entry.status !== 'dropped'
  }

  /** Suppress (poll acknowledge / parent-session close / user cancel): no further delivery. */
  suppress(id: string, reason?: string): boolean {
    const entry = this.entries.find((e) => e.id === id)
    if (!entry) return false
    if (entry.status === 'delivered' || entry.status === 'dropped') return false
    entry.status = 'dropped'
    if (reason) entry.error = reason
    entry.updatedAt = now()
    delete entry.leaseUntil
    this.save()
    this.notify()
    return true
  }

  /** Drop expired / over-retry-limit items; maintain bounded capacity. */
  prune(): number {
    const t = now()
    let changed = 0
    for (const entry of this.entries) {
      if (entry.status === 'dropped' || entry.status === 'delivered') continue
      if (entry.expiresAt <= t) {
        entry.status = 'dropped'
        entry.error = 'expired'
        entry.updatedAt = t
        changed++
        continue
      }
      if (entry.status === 'claimed' && entry.leaseUntil && entry.leaseUntil <= t) {
        if (entry.attempts >= this.maxAttempts) {
          entry.status = 'dropped'
          entry.error = 'lease expired (max attempts)'
        } else {
          entry.status = 'queued'
          delete entry.leaseUntil
        }
        entry.updatedAt = t
        changed++
      }
    }
    changed += this.trim()
    if (changed) this.save()
    return changed
  }

  private trim(): number {
    let changed = 0
    if (this.entries.length > this.maxEntries) {
      const terminal = this.entries.filter((e) => e.status === 'delivered' || e.status === 'dropped' || e.status === 'failed')
      const excess = this.entries.length - this.maxEntries
      const dropIds = new Set(terminal.sort((a, b) => a.updatedAt - b.updatedAt).slice(0, excess).map((e) => e.id))
      if (dropIds.size) {
        this.entries = this.entries.filter((e) => !dropIds.has(e.id))
        changed += dropIds.size
      }
    }
    // retention window: clear terminal records older than 7 days
    const cutoff = now() - 7 * 24 * 3600 * 1000
    const before = this.entries.length
    this.entries = this.entries.filter((e) => !((e.status === 'delivered' || e.status === 'dropped') && e.updatedAt < cutoff))
    changed += before - this.entries.length
    return changed
  }

  stats(): { total: number; queued: number; claimed: number; delivered: number; dropped: number; corruptError: string | null } {
    return {
      total: this.entries.length,
      queued: this.entries.filter((e) => e.status === 'queued').length,
      claimed: this.entries.filter((e) => e.status === 'claimed').length,
      delivered: this.entries.filter((e) => e.status === 'delivered').length,
      dropped: this.entries.filter((e) => e.status === 'dropped').length,
      corruptError: this.lastCorruptError,
    }
  }

  /** Test-only: clear the queue. */
  clear(): void {
    this.entries = []
    try { if (existsSync(this.file)) rmSync(this.file, { force: true }) } catch { /* ignore */ }
    this.notify()
  }
}

export default CompletionQueueService
