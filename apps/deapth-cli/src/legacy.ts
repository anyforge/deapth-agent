/** Legacy data detection/cleanup (unpublished → no migration, just cleanup; dry-run by default, no auto-delete). */
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { workspaceRegistryFile } from './config.ts'

export interface LegacyItem {
  kind: 'workspace-dir' | 'session' | 'runtime-cache'
  path: string
  reason: string
  bytes: number
}

function dirSize(path: string): number {
  let total = 0
  try {
    const st = statSync(path)
    if (!st.isDirectory()) return st.size
    for (const name of readdirSync(path)) {
      const p = join(path, name)
      try {
        const s = statSync(p)
        total += s.isDirectory() ? dirSize(p) : s.size
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return total
}

function registeredWorkspaceIds(home: string): Set<string> {
  const ids = new Set<string>(['default'])
  try {
    const raw = JSON.parse(readFileSync(workspaceRegistryFile(home), 'utf8')) as { workspaces?: Record<string, unknown> }
    for (const id of Object.keys(raw.workspaces ?? {})) ids.add(id)
  } catch { /* missing/corrupt registry: only default is protected */ }
  return ids
}

/** Scan the current profile's legacy data: unregistered workspace directories (old per-session workspace/<sid>, workspace/local-*) and old-format sessions (no workspaceId/profileId). */
export function scanLegacy(home: string): LegacyItem[] {
  const items: LegacyItem[] = []
  const wsRoot = join(home, 'workspace')
  const registered = registeredWorkspaceIds(home)
  try {
    for (const entry of readdirSync(wsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const name = entry.name
      if (name === 'channels' || registered.has(name) || name.startsWith('.')) continue
      const p = join(wsRoot, name)
      const legacySid = name.startsWith('local-') || name.startsWith('session-') || /^[0-9a-f]{24,}$/.test(name)
      items.push({
        kind: 'workspace-dir',
        path: p,
        reason: legacySid ? 'legacy per-session workspace dir' : 'unregistered/legacy workspace dir',
        bytes: dirSize(p),
      })
    }
  } catch { /* no workspace dir */ }

  const sessionsRoot = join(home, 'sessions')
  try {
    for (const entry of readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const dir = join(sessionsRoot, entry.name)
      let legacy = false
      let reason = ''
      try {
        const raw = readFileSync(join(dir, 'header.json'), 'utf8')
        const header = JSON.parse(raw) as { workspaceId?: string; profileId?: string }
        if (!header.workspaceId) { legacy = true; reason = 'session header missing workspaceId' }
        else if (!header.profileId) { legacy = true; reason = 'session header missing profileId' }
      } catch {
        legacy = true
        reason = 'session header missing/unreadable'
      }
      if (!legacy && entry.name.startsWith('session-')) { legacy = true; reason = 'legacy session-* id' }
      if (legacy) items.push({ kind: 'session', path: dir, reason, bytes: dirSize(dir) })
    }
  } catch { /* no sessions dir */ }
  return items
}

export interface CleanupResult { removed: string[]; failed: Array<{ path: string; error: string }>; freedBytes: number }

/** Scan for expired runtime caches/artifacts (>7 days): process-output, delegation/live, delegation/worktrees, subagent-summary spill. */
export function scanRuntimeCaches(home: string, maxAgeMs = 7 * 24 * 3600 * 1000): LegacyItem[] {
  const items: LegacyItem[] = []
  const cutoff = Date.now() - maxAgeMs
  const consider = (path: string, reason: string) => {
    try {
      const st = statSync(path)
      if (st.mtimeMs < cutoff) items.push({ kind: 'runtime-cache', path, reason, bytes: st.isDirectory() ? dirSize(path) : st.size })
    } catch { /* ignore */ }
  }
  const walkFiles = (dir: string, reason: string) => {
    try {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (!e.isDirectory()) continue
        const p = join(dir, e.name)
        try {
          const st = statSync(p)
          if (st.mtimeMs < cutoff) items.push({ kind: 'runtime-cache', path: p, reason, bytes: dirSize(p) })
        } catch { /* ignore */ }
      }
    } catch { /* missing */ }
  }
  try {
    for (const e of readdirSync(join(home, 'states', 'cache', 'process-output'), { withFileTypes: true })) consider(join(home, 'states', 'cache', 'process-output', e.name), 'stale process output spill (>7d)')
  } catch { /* none */ }
  walkFiles(join(home, 'states', 'cache', 'delegation', 'live'), 'stale subagent live log (>7d)')
  walkFiles(join(home, 'states', 'cache', 'delegation', 'worktrees'), 'stale subagent worktree dir (>7d)')
  try {
    for (const e of readdirSync(join(home, 'states', 'cache', 'delegation'), { withFileTypes: true })) {
      if (!e.isFile()) continue
      if (!/^subagent-summary-.*\.txt$/.test(e.name)) continue
      consider(join(home, 'states', 'cache', 'delegation', e.name), 'stale subagent summary spill (>7d)')
    }
  } catch { /* none */ }
  return items
}

export function cleanupRuntimeCaches(home: string): CleanupResult {
  const items = scanRuntimeCaches(home)
  const result: CleanupResult = { removed: [], failed: [], freedBytes: 0 }
  for (const item of items) {
    try {
      if (!existsSync(item.path)) continue
      rmSync(item.path, { recursive: true, force: true })
      result.removed.push(item.path)
      result.freedBytes += item.bytes
    } catch (e) { result.failed.push({ path: item.path, error: (e as Error)?.message ?? String(e) }) }
  }
  return result
}

/** Delete the scanned legacy data (caller must have confirmed --yes). Only removes items returned by scanLegacy, never touching registered workspaces / the current session. */
export function cleanupLegacy(home: string): CleanupResult {
  const items = scanLegacy(home)
  const result: CleanupResult = { removed: [], failed: [], freedBytes: 0 }
  for (const item of items) {
    try {
      if (!existsSync(item.path)) continue
      rmSync(item.path, { recursive: true, force: true })
      result.removed.push(item.path)
      result.freedBytes += item.bytes
    } catch (e) {
      result.failed.push({ path: item.path, error: (e as Error)?.message ?? String(e) })
    }
  }
  return result
}
