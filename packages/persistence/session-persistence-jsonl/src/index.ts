/**
 * JSONL session persistence backend (the truth layer).
 * Structure adapted from a similar implementation's `reference`: one dir per session (header.json + append-only session.jsonl),
 * write lease via a simple lockfile (O_EXCL exclusive creation) + PID staleness detection, guaranteeing a single writer.
 * Trimmed version: skips zstd compression, immutable generation files, format migration, and the Win32 branch.
 */

import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { mkdir, open, readFile, readdir, rename, rm, stat as fstat, unlink, writeFile } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import type { Context } from '@deapth/cordis'
import {
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionPersistence,
} from '@deapth/session-persistence'
import type {
  SessionAccess,
  SessionHandle,
  SessionInspection,
  SessionPersistenceSnapshot,
} from '@deapth/session-persistence'
import type { SessionEvent, SessionHeader, SessionId } from '@deapth/session'

const HEADER_FILE = 'header.json'
const LOG_FILE = 'session.jsonl'
const LOCK_FILE = 'session.lock'

/** Validate a session id is safe to splice into a path: reject empty/`.`/`..`/path-separator/NUL ids, preventing traversal. */
function assertSafeSessionId(id: SessionId): void {
  const s = String(id)
  if (s.length === 0 || s === '.' || s === '..') throw new Error('invalid session id')
  if (s.includes('/') || s.includes('\\') || s.includes('\0')) throw new Error('invalid session id (path separators not allowed)')
}

/** Read a session dir's header (throws ENOENT when missing). */
async function readHeaderFile(dir: string): Promise<SessionHeader> {
  const raw = await readFile(join(dir, HEADER_FILE), 'utf8')
  return JSON.parse(raw) as SessionHeader
}

/** Whether the lock file is stale (PID dead or unreadable). */
async function isStaleLock(lockPath: string): Promise<boolean> {
  try {
    const pid = Number.parseInt(await readFile(lockPath, 'utf8'), 10)
    if (!Number.isInteger(pid) || pid <= 0) return true
    try {
      process.kill(pid, 0)
      return false
    } catch {
      return true
    }
  } catch {
    return true
  }
}

/** Write lease: single-writer exclusive. The lock file lives in the session dir; release = close handle + unlink. */
class WriteLease {
  private released = false

  private constructor(
    private readonly lockPath: string,
    private readonly fh: FileHandle,
  ) {}

  static async acquire(dir: string, id: SessionId): Promise<WriteLease> {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const lockPath = join(dir, LOCK_FILE)
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const fh = await open(lockPath, 'wx')
        await fh.writeFile(String(process.pid))
        return new WriteLease(lockPath, fh)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        if (!(await isStaleLock(lockPath))) throw new SessionAlreadyOwnedError(id)
        await unlink(lockPath).catch(() => {})
      }
    }
    throw new SessionAlreadyOwnedError(id)
  }

  async release(): Promise<void> {
    if (this.released) return
    this.released = true
    await this.fh.close().catch(() => {})
    await unlink(this.lockPath).catch(() => {})
  }
}

export interface JsonlPersistenceConfig {
  /** Session root dir (e.g. `<home>/sessions`). */
  root: string
}

/** Append-only JSONL session persistence. */
export class JsonlSessionPersistence extends SessionPersistence {
  private readonly root: string
  private readonly writeHandles = new Set<JsonlHandle>()

  constructor(ctx: Context, config: JsonlPersistenceConfig) {
    super(ctx)
    this.root = config.root
  }

  async create(header: SessionHeader): Promise<SessionHandle> {
    assertSafeSessionId(header.id)
    const dir = this.dirOf(header.id)
    const lease = await WriteLease.acquire(dir, header.id)
    try {
      try {
        await writeFile(join(dir, HEADER_FILE), JSON.stringify(header, null, 2), { flag: 'wx' })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new SessionAlreadyExistsError(header.id)
        throw error
      }
      await writeFile(join(dir, LOG_FILE), '', { flag: 'wx' })
    } catch (error) {
      await lease.release()
      throw error
    }
    const handle = new JsonlHandle(this, header.id, 'write', dir, lease)
    this.writeHandles.add(handle)
    return handle
  }

  async open(id: SessionId, access: SessionAccess): Promise<SessionHandle> {
    assertSafeSessionId(id)
    const dir = this.dirOf(id)
    await readHeaderFile(dir) // ENOENT thrown when missing
    if (access === 'write') {
      const lease = await WriteLease.acquire(dir, id)
      const handle = new JsonlHandle(this, id, 'write', dir, lease)
      this.writeHandles.add(handle)
      return handle
    }
    return new JsonlHandle(this, id, 'read', dir, undefined)
  }

  async flush(): Promise<void> {
    await Promise.all([...this.writeHandles].map((h) => h.flush()))
  }

  async stat(id: SessionId): Promise<SessionPersistenceSnapshot | undefined> {
    assertSafeSessionId(id)
    const dir = this.dirOf(id)
    try {
      const header = await readHeaderFile(dir)
      const size = (await fstat(join(dir, LOG_FILE)).catch(() => undefined))?.size
      return { header, sizeBytes: size }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  async list(): Promise<readonly SessionPersistenceSnapshot[]> {
    const names = await readdir(this.root).catch(() => [] as string[])
    const out: SessionPersistenceSnapshot[] = []
    for (const name of names) {
      // skip hidden files / non-session dirs; names with illegal chars are rejected by stat's id validation, filtered early here.
      if (name.startsWith('.')) continue
      let snap: SessionPersistenceSnapshot | undefined
      try {
        snap = await this.stat(name as SessionId)
      } catch {
        continue
      }
      if (snap) out.push(snap)
    }
    return out
  }

  /** Atomically rewrite the event log (undo truncation): write a temp file then rename over session.jsonl, no dir deletion / header loss. */
  async rewriteEvents(id: SessionId, events: readonly SessionEvent[]): Promise<void> {
    assertSafeSessionId(id)
    const dir = this.dirOf(id)
    const tmp = join(dir, `.${LOG_FILE}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`)
    const body = events.length ? `${events.map((e) => JSON.stringify(e)).join('\n')}\n` : ''
    await writeFile(tmp, body, 'utf8')
    await rename(tmp, join(dir, LOG_FILE))
  }

  /** Delete one session dir (header.json + session.jsonl + lock); idempotent when missing. */
  async delete(id: SessionId): Promise<void> {
    assertSafeSessionId(id)
    const dir = this.dirOf(id)
    await rm(dir, { recursive: true, force: true })
  }

  private dirOf(id: SessionId): string {
    return join(this.root, String(id))
  }

  /** Callback on handle close, removing the write handle. */
  _releaseHandle(handle: JsonlHandle): void {
    this.writeHandles.delete(handle)
  }
}

class JsonlHandle implements SessionHandle {
  readonly id: SessionId
  readonly access: SessionAccess
  private closed = false

  constructor(
    private readonly backend: JsonlSessionPersistence,
    id: SessionId,
    access: SessionAccess,
    private readonly dir: string,
    private readonly lease?: WriteLease,
  ) {
    this.id = id
    this.access = access
  }

  async append(events: readonly SessionEvent[]): Promise<void> {
    if (this.access !== 'write') throw new Error('read handle cannot append')
    if (events.length === 0) return
    // `JSON.stringify(e)` serializes all own event fields — including the SessionEvent top-level
    // `startedAt`/`finishedAt`/`usage` (injected by Session.append). The truth layer drops no billing/timestamp fields.
    const lines = `${events.map((e) => JSON.stringify(e)).join('\n')}\n`
    await writeFile(join(this.dir, LOG_FILE), lines, { flag: 'a' })
  }

  async read(): Promise<SessionInspection> {
    const header = await readHeaderFile(this.dir)
    const raw = await readFile(join(this.dir, LOG_FILE), 'utf8')
    const events: SessionEvent[] = []
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        events.push(JSON.parse(trimmed) as SessionEvent)
      } catch {
        // corrupt line / crash-truncated trailing half-line: skip that line, keep the rest of the events —
        // the truth layer doesn't fail wholesale over one corrupt line (consistent with the "jsonl truth + disposable index" fault-tolerance stance).
      }
    }
    return { header, events }
  }

  async flush(): Promise<void> {
    // append writes immediately; flush is only a durability-barrier placeholder
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.flush()
    if (this.lease) {
      await this.lease.release()
      this.backend._releaseHandle(this)
    }
  }
}

export default JsonlSessionPersistence
