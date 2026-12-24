import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'

/** Deapth home dir (DEAPTH_HOME override, else ~/.deapth). */
export function deapthHomeDir(): string {
  return process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth')
}

/**
 * Prepend the installer-bundled runtime (Node + private pnpm) to process.env.PATH
 * so everything the agent spawns — terminal, execute_code, `deapth update`'s pnpm —
 * resolves the pinned bundled toolchain first, mirroring Hermes putting its pm
 * toolchain on PATH via the launcher. The system PATH is kept as a fallback tail.
 *
 * Bin dirs come from the runtime manifest (node.path / pnpm.path — the same byte
 * authority install.sh / install.ps1 write) and fall back to the conventional
 * `runtime/node/bin` + `runtime/bin` layout when no manifest exists (dev checkout).
 *
 * Cross-platform: on Windows the bundled Node lives directly under `runtime/node`
 * (node.exe) and PATH uses `;` + case-insensitive entries; on macOS/Linux Node is
 * under `runtime/node/bin` and PATH uses `:`. Idempotent — never duplicates an
 * entry already on PATH.
 */
export function ensureRuntimePath(home = deapthHomeDir()): string[] {
  const runtime = join(home, 'runtime')
  const manifest = join(runtime, 'manifest.json')
  const candidates: string[] = []

  // 1) authoritative: manifest node.path / pnpm.path → their containing dir.
  if (existsSync(manifest)) {
    try {
      const m = JSON.parse(readFileSync(manifest, 'utf8')) as { node?: { path?: string }; pnpm?: { path?: string } }
      for (const p of [m.node?.path, m.pnpm?.path]) if (typeof p === 'string' && p) candidates.push(dirname(p))
    } catch { /* malformed manifest → convention fallback below */ }
  }
  // 2) convention fallback (matches install.sh / install.ps1 layout).
  if (candidates.length === 0) {
    candidates.push(
      process.platform === 'win32' ? join(runtime, 'node') : join(runtime, 'node', 'bin'),
      join(runtime, 'bin'),
    )
  }

  const dirs = candidates.filter((d) => existsSync(d))
  if (dirs.length === 0) return []

  const pathEnv = process.env.PATH ?? (process.platform === 'win32' ? process.env.Path : undefined) ?? ''
  const current = pathEnv.split(delimiter).filter(Boolean)
  // Windows PATH is case-insensitive; normalize before dedup so we don't duplicate.
  const norm = process.platform === 'win32' ? (s: string) => s.toLowerCase() : (s: string) => s
  const seen = new Set(current.map(norm))
  const fresh = dirs.filter((d) => !seen.has(norm(d)))
  if (fresh.length) process.env.PATH = [...fresh, ...current].join(delimiter)
  return fresh
}
