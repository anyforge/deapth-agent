/**
 * Cross-process file lock (adapted from Hermes's sidecar `.lock`-file semantics via fcntl.flock / msvcrt):
 * Node has no built-in flock, so mutual exclusion is done with a "mkdir lock dir" (atomic creation on both POSIX and Windows):
 *   - a sync in-process queue serializes same-process calls (avoid competing with yourself)
 *   - mkdir success = lock held; on EEXIST check whether mtime is stale (default 30s, auto-reclaimed if the holder crashed)
 *   - throws on timeout (default 15s); releases by recursively removing the lock dir
 * Provides async withFileLock and sync withFileLockSync (Atomics.wait short sleep; for sync APIs).
 * Usage: withFileLock(`${file}.lock`, async () => { read-modify-write })
 */

import { mkdirSync, rmSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

export interface FileLockOptions {
  /** Lock-wait timeout (ms, default 15000). */
  timeoutMs?: number
  /** A lock held longer than this is treated as stale and reclaimable (ms, default 30000). */
  staleMs?: number
}

const queues = new Map<string, Promise<unknown>>()

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function tryMkdirLock(lockPath: string, staleMs: number): boolean {
  mkdirSync(dirname(lockPath), { recursive: true })
  try {
    mkdirSync(lockPath)
    return true
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code
    if (code !== 'EEXIST') throw e
    try {
      const st = statSync(lockPath)
      if (Date.now() - st.mtimeMs > staleMs) {
        try { rmSync(lockPath, { recursive: true, force: true }) } catch { /* ignore */ }
        return false
      }
    } catch {
      /* just released/reclaimed: retry */
    }
    return false
  }
}

function release(lockPath: string): void {
  try { rmSync(lockPath, { recursive: true, force: true }) } catch { /* ignore */ }
}

/** Asynchronously acquire a cross-process file lock and run fn (same-process same-path auto-queued). */
export async function withFileLock<T>(lockPath: string, fn: () => T | Promise<T>, opts: FileLockOptions = {}): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 15_000
  const staleMs = opts.staleMs ?? 30_000
  const prev = queues.get(lockPath) ?? Promise.resolve()
  const run = prev.catch(() => undefined).then(async () => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (tryMkdirLock(lockPath, staleMs)) break
      if (Date.now() > deadline) throw new Error(`file lock timeout: ${lockPath}`)
      await sleep(25 + Math.floor(Math.random() * 25))
    }
    try {
      return await fn()
    } finally {
      release(lockPath)
    }
  })
  queues.set(lockPath, run.catch(() => undefined))
  return run
}

/** Sync cross-process file lock (for sync APIs: short Atomics.wait sleep; still queues same-process). */
export function withFileLockSync<T>(lockPath: string, fn: () => T, opts: FileLockOptions = {}): T {
  const timeoutMs = opts.timeoutMs ?? 15_000
  const staleMs = opts.staleMs ?? 30_000
  const deadline = Date.now() + timeoutMs
  const sleeper = new Int32Array(new SharedArrayBuffer(4))
  for (;;) {
    if (tryMkdirLock(lockPath, staleMs)) break
    if (Date.now() > deadline) throw new Error(`file lock timeout: ${lockPath}`)
    try { Atomics.wait(sleeper, 0, 0, 20) } catch { /* ignore */ }
  }
  try {
    return fn()
  } finally {
    release(lockPath)
  }
}
