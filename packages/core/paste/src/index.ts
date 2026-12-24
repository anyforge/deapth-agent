/**
 * Paste/artifact file service (`ctx.paste`): long-text pastes and attachments land in the workspace-shared artifact area
 * `<workspaceDir>/artifacts/{pastes,uploads,screenshots,...}` (readable across sessions of the same workspace).
 *
 * Collision-safe naming: filenames carry a session tag `<sessionTag>-<original>` (sessionTag = last 8 chars of the session id),
 * and on conflict append `-2`, `-3`… with `wx` exclusive creation (concurrent writes / cross-session shared workspaces never overwrite each other).
 * Write paths are unique, reads are shared; session deletion never deletes the artifact area (artifacts belong to the workspace).
 */

import { createHash } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { Context, Service } from '@deapth/cordis'

/** Standard subdirectories of each workspace's artifact area (archived by type). */
export const WORKSPACE_SUBDIRS = [
  'pastes',
  'uploads',
  'screenshots',
  'videos',
  'audio',
  'files',
  'browser',
  'cua-screenshots',
] as const

export type WorkspaceSubdir = (typeof WORKSPACE_SUBDIRS)[number]

export interface PasteServiceConfig {
  /** workspace root (`<home>/workspace`). */
  workspaceDir: string
  /** Pastes longer than this many chars go to a paste file (default 2000). */
  maxInlineChars?: number
}

export interface PasteRecord {
  /** In-session paste number (1-based). */
  index: number
  /** Absolute on-disk path. */
  path: string
  /** Reference chip shown in the input box (`[Pasted #N]`). */
  placeholder: string
  /** Line count. */
  lines: number
  /** Character count. */
  chars: number
}

/** Validate the session id before splicing it into a dir: reject empty/`.`/`..`/path separators/NUL (prevents traversal). */
export function assertSafeSessionId(id: string): void {
  if (id.length === 0 || id === '.' || id === '..') throw new Error('invalid session id')
  if (id.includes('/') || id.includes('\\') || id.includes('\0')) {
    throw new Error('invalid session id (path separators not allowed)')
  }
}

/** Session short tag: the last 8 alphanumerics of the session id after stripping the prefix (`local-<hex>` → hex's last 8; `chan-…` → last 8). */
export function sessionTag(sessionId: string): string {
  const raw = String(sessionId ?? '').trim()
  const cleaned = raw.replace(/^(?:local|chan)-/i, '').replace(/[^A-Za-z0-9]/g, '')
  const tag = cleaned.slice(-8)
  if (tag.length >= 4) return tag
  return createHash('sha1').update(raw || 'default').digest('hex').slice(0, 8)
}

/** Paste chip text (Hermes-style `[Pasted #N]`). */
export function pastePlaceholder(index: number): string {
  return `[Pasted #${index}]`
}

/** Sanitize a filename (strip path separators / control chars / reserved names); falls back when empty. */
export function sanitizeArtifactName(name: string, fallback = 'artifact'): string {
  let n = String(name ?? '').trim().replace(/\\/g, '/')
  n = n.split('/').filter(Boolean).pop() ?? ''
  n = n.replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_').replace(/^\.+/, '').trim()
  if (!n || n === '.' || n === '..') n = fallback
  if (n.length > 120) {
    const ext = n.includes('.') ? n.slice(n.lastIndexOf('.')) : ''
    n = n.slice(0, 120 - ext.length) + ext
  }
  return n
}

/** Allocate a session-tagged path for an artifact (`<artifactDir>/<kind>/<sessionTag>-<name>`). */
export function allocateArtifactPath(artifactDir: string, kind: WorkspaceSubdir | string, sessionId: string, fileName: string): string {
  const dir = join(resolve(artifactDir), String(kind))
  const safe = sanitizeArtifactName(fileName)
  const tag = sessionTag(sessionId)
  const prefixed = safe.startsWith(`${tag}-`) || safe.startsWith(`${tag}_`) ? safe : `${tag}-${safe}`
  return join(dir, prefixed)
}

export class PasteService extends Service {
  readonly workspaceRoot: string
  readonly maxInlineChars: number

  constructor(ctx: Context, config: PasteServiceConfig) {
    super(ctx, 'paste')
    this.workspaceRoot = resolve(config.workspaceDir)
    const limit = config.maxInlineChars
    this.maxInlineChars = typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? Math.round(limit) : 2000
  }

  /** Default artifact area (fallback when no workspace artifactDir is provided): `<workspace>/default/artifacts`. */
  defaultArtifactsDir(): string {
    return join(this.workspaceRoot, 'default', 'artifacts')
  }

  /** A session's artifact dir: prefers session header.artifactDir (= workspaceDir/artifacts). */
  artifactsDir(artifactDir?: string): string {
    const raw = String(artifactDir ?? '').trim()
    if (!raw) return this.defaultArtifactsDir()
    return isAbsolute(raw) ? resolve(raw) : resolve(this.workspaceRoot, raw)
  }

  /** Artifact subdirectory (e.g. `<artifacts>/pastes`). */
  subdirFor(artifactDir: string | undefined, kind: WorkspaceSubdir): string {
    return join(this.artifactsDir(artifactDir), kind)
  }

  // (the old per-session artifact-dir API is removed: new artifacts land in workspaceDir/artifacts, with session-tagged names to prevent overwrite)

  /** List a session's paste files under artifacts/pastes/ (sorted by number). */
  listPastes(sessionId: string, artifactDir?: string): PasteRecord[] {
    const dir = join(this.artifactsDir(artifactDir), 'pastes')
    const tag = sessionTag(sessionId)
    let names: string[] = []
    try {
      names = readdirSync(dir)
    } catch {
      return []
    }
    const re = new RegExp(`^${tag}-paste-(\\d+)\\.txt$`)
    const records: PasteRecord[] = []
    for (const name of names) {
      const match = re.exec(name)
      if (!match) continue
      const index = Number.parseInt(match[1]!, 10)
      if (!Number.isFinite(index)) continue
      records.push({
        index,
        path: join(dir, name),
        placeholder: pastePlaceholder(index),
        lines: 0,
        chars: 0,
      })
    }
    return records.sort((a, b) => a.index - b.index)
  }

  /**
   * Persist a long-text paste as `<artifacts>/pastes/<sessionTag>-paste-N.txt`, returning the reference info.
   * The number increments over the session's existing files, created exclusively with `wx` (concurrent pastes / cross-session shared workspaces never overwrite each other).
   */
  async savePaste(sessionId: string, text: string, artifactDir?: string): Promise<PasteRecord> {
    const dir = join(this.artifactsDir(artifactDir), 'pastes')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const tag = sessionTag(sessionId)
    const existing = await readdirNames(dir)
    const re = new RegExp(`^${tag}-paste-(\\d+)\\.txt$`)
    let next = 1
    for (const name of existing) {
      const match = re.exec(name)
      if (match) next = Math.max(next, Number.parseInt(match[1]!, 10) + 1)
    }
    for (let attempt = 0; attempt < 100; attempt += 1, next += 1) {
      const path = join(dir, `${tag}-paste-${next}.txt`)
      try {
        await writeFile(path, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
        return {
          index: next,
          path,
          placeholder: pastePlaceholder(next),
          lines: text.split('\n').length,
          chars: text.length,
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
    throw new Error('failed to allocate paste file name')
  }

  /** Save an arbitrary artifact file into the artifact area (collision-safe naming; throws on failure, never fakes success). */
  async saveArtifact(sessionId: string, kind: WorkspaceSubdir, fileName: string, data: string | Buffer, artifactDir?: string): Promise<string> {
    const root = this.artifactsDir(artifactDir)
    const dir = join(root, kind)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const base = allocateArtifactPath(root, kind, sessionId, fileName)
    const name = base.slice(dir.length + 1)
    const dot = name.lastIndexOf('.')
    const stem = dot > 0 ? name.slice(0, dot) : name
    const ext = dot > 0 ? name.slice(dot) : ''
    for (let i = 1; i <= 100; i += 1) {
      const candidate = join(dir, i === 1 ? name : `${stem}-${i}${ext}`)
      try {
        await writeFile(candidate, data, { flag: 'wx', mode: 0o600 })
        return candidate
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
    throw new Error('failed to allocate artifact file name')
  }

  /** Read a paste file (restricted to within the workspace data root, preventing out-of-bounds reads). */
  async readPaste(filePath: string): Promise<string> {
    const abs = resolve(filePath)
    const root = this.workspaceRoot
    if (abs !== root && !abs.startsWith(root + sep)) {
      throw new Error('paste path is outside workspace')
    }
    return readFile(abs, 'utf8')
  }

  /** Session deletion no longer deletes the artifact area (workspace-shared artifacts are kept with the workspace); old per-session dirs are cleaned by cleanup --legacy. */
}

async function readdirNames(dir: string): Promise<string[]> {
  const { readdir } = await import('node:fs/promises')
  try {
    return await readdir(dir)
  } catch {
    return []
  }
}

export default PasteService

declare module '@deapth/cordis' {
  interface Context {
    paste: PasteService
  }
}
