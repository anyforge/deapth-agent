/**
 * Checkpoint service (`ctx.checkpoint`):
 *  1) pre-compaction messages snapshot (`<dir>/<sessionId>.json`, used by CompactionService; keeps the old contract)
 *  2) file-level workspace checkpoints (adapted from Hermes CheckpointManager): snapshots the session cwd
 *     file tree (`<dir>/files/<cwdKey>/<cpId>/meta.json + blobs/`) before the first mutating tool of each turn,
 *     supporting list / diff / restore (restore defaults to safe: skips files the user edited after the checkpoint; all=true rolls back everything)
 * Only snapshots small files (≤2MB, ≤400 files), skipping .git/node_modules/dist/lib etc.; failure never blocks the main flow.
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { dirname, join, relative, resolve } from 'node:path'
import { withFileLockSync } from '@deapth/shared/file-lock'
import { Context, Service } from '@deapth/cordis'
import type { Message } from '@deapth/llm'

export interface CheckpointConfig {
  /** Checkpoint storage directory (default `~/.deapth/checkpoints`, injected by boot). */
  dir: string
}

/** Keep only safe characters in the session id, avoiding path traversal / illegal filenames. */
function sanitizeSessionId(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9._-]/g, '_')
}

const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', 'lib', 'build', 'coverage', '.next', '.nuxt', '.cache', 'venv', '.venv', '__pycache__', '.idea', '.vscode', '.deapth'])
const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_FILES = 400
const MAX_CHECKPOINTS_PER_CWD = 30

interface FileEntry {
  path: string
  size: number
  hash: string
}

export interface FileCheckpointMeta {
  id: string
  sessionId: string
  cwd: string
  createdAt: number
  treeHash: string
  files: FileEntry[]
  skippedOversize?: string[]
}

export interface FileCheckpointDiff {
  hash: string
  savedAt: number
  added: string[]
  deleted: string[]
  modified: string[]
  stat: string
  diff: string
}

export interface FileRestoreResult {
  success: boolean
  restored_to?: string | null
  reason?: string | null
  directory?: string
  file?: string | null
  restored_files: string[]
  skipped_user_edits: string[]
  failed_deletes: string[]
  error?: string
}

function sha1(text: string | Buffer): string {
  return createHash('sha1').update(text).digest('hex')
}

function cwdKey(cwd: string): string {
  return createHash('sha1').update(resolve(cwd)).digest('hex').slice(0, 16)
}

/** Recursively collect workspace files (skipping ignored dirs/hidden items/symlinks/oversized files). */
function collectFiles(root: string): { files: Map<string, FileEntry>; skippedOversize: string[]; skippedCount: number } {
  const files = new Map<string, FileEntry>()
  const skippedOversize: string[] = []
  let skippedCount = 0
  const walk = (dir: string): void => {
    if (files.size >= MAX_FILES) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (files.size >= MAX_FILES) return
      if (e.name.startsWith('.') && e.name !== '.env.example') continue
      const abs = join(dir, e.name)
      const rel = relative(root, abs).replace(/\\/g, '/')
      if (e.isDirectory()) {
        if (IGNORED_DIRS.has(e.name)) continue
        walk(abs)
      } else if (e.isFile()) {
        try {
          const st = statSync(abs)
          if (st.size > MAX_FILE_BYTES) {
            skippedOversize.push(rel)
            skippedCount++
            continue
          }
          const buf = readFileSync(abs)
          files.set(rel, { path: rel, size: st.size, hash: sha1(buf) })
        } catch {
          skippedCount++
        }
      }
    }
  }
  walk(root)
  return { files, skippedOversize, skippedCount }
}

function treeHashOf(files: Map<string, FileEntry>): string {
  const lines = [...files.values()].sort((a, b) => a.path.localeCompare(b.path)).map((f) => `${f.path}:${f.hash}`)
  return sha1(lines.join('\n'))
}

/** Simple line-level diff (common prefix/suffix trimming + middle segment -/+ listing; text small files only). */
function simpleLineDiff(oldText: string, newText: string, oldHeader: string, newHeader: string): string {
  const a = oldText.split('\n')
  const b = newText.split('\n')
  if (a.length > 4000 || b.length > 4000) return `--- ${oldHeader}\n+++ ${newHeader}\n(文件过大，跳过逐行 diff)`
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++
  let suf = 0
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++
  const out = [`--- ${oldHeader}`, `+++ ${newHeader}`, `@@ -${pre + 1},${a.length - pre - suf} +${pre + 1},${b.length - pre - suf} @@`]
  for (const line of a.slice(pre, a.length - suf)) out.push(`-${line}`)
  for (const line of b.slice(pre, b.length - suf)) out.push(`+${line}`)
  return out.join('\n')
}

const TEXT_EXT = /\.(md|txt|json|jsonl|ya?ml|toml|js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|kt|swift|rb|php|cs|c|h|cpp|hpp|css|scss|html|vue|svelte|sh|zsh|bash|sql|xml|csv|env|ini|cfg|conf|log)$/i

export class CheckpointService extends Service {
  private readonly dir: string

  constructor(ctx: Context, config: CheckpointConfig) {
    super(ctx, 'checkpoint')
    this.dir = config.dir
  }

  /** Persist the message list before compaction; returns the file path, undefined on failure (never throws, never blocks compaction). */
  save(sessionId: string, messages: readonly Message[]): string | undefined {
    try {
      mkdirSync(this.dir, { recursive: true })
      const path = join(this.dir, `${sanitizeSessionId(sessionId)}.json`)
      writeFileSync(path, JSON.stringify({ sessionId, savedAt: Date.now(), messages }, null, 2), 'utf8')
      return path
    } catch {
      return undefined
    }
  }

  // ── file-level checkpoints (adapted from Hermes CheckpointManager) ──────────────────────

  private cwdDir(cwd: string): string {
    return join(this.dir, 'files', cwdKey(cwd))
  }

  private metaPath(cwd: string, id: string): string {
    return join(this.cwdDir(cwd), id, 'meta.json')
  }

  private blobDir(cwd: string, id: string): string {
    return join(this.cwdDir(cwd), id, 'blobs')
  }

  /** Snapshot the session cwd file tree (deduped: returns the latest when content is unchanged; returns undefined on failure, never throws). */
  snapshotFiles(sessionId: string, cwd: string | undefined | null): { id: string; files: number; deduped: boolean } | undefined {
    try {
      if (!cwd) return undefined
      const root = resolve(cwd)
      if (!existsSync(root)) return undefined
      const st = statSync(root)
      if (!st.isDirectory()) return undefined
      return withFileLockSync(join(this.dir, 'files', cwdKey(root), '.lock'), () => {
      const { files, skippedOversize } = collectFiles(root)
      const treeHash = treeHashOf(files)
      const existing = this.listFileCheckpoints(root)
      const latest = existing[0]
      if (latest && latest.treeHash === treeHash) return { id: latest.id, files: latest.files.length, deduped: true }
      const id = `cp_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`
      const cdir = this.cwdDir(root)
      const blobs = this.blobDir(root, id)
      mkdirSync(blobs, { recursive: true })
      for (const f of files.values()) {
        const src = join(root, f.path)
        const dst = join(blobs, f.path)
        mkdirSync(dirname(dst), { recursive: true })
        try {
          copyFileSync(src, dst)
        } catch {
          files.delete(f.path)
        }
      }
      if (!files.size) {
        rmSync(join(cdir, id), { recursive: true, force: true })
        return undefined
      }
      const recalculated = treeHashOf(files)
      const meta: FileCheckpointMeta = {
        id,
        sessionId,
        cwd: root,
        createdAt: Date.now(),
        treeHash: recalculated,
        files: [...files.values()],
        ...(skippedOversize.length ? { skippedOversize } : {}),
      }
      mkdirSync(join(cdir, id), { recursive: true })
      writeFileSync(this.metaPath(root, id), JSON.stringify(meta, null, 2), 'utf8')
      // keep only the latest N per cwd
      const all = this.listFileCheckpoints(root)
      for (const old of all.slice(MAX_CHECKPOINTS_PER_CWD)) {
        rmSync(join(cdir, old.id), { recursive: true, force: true })
      }
      return { id, files: files.size, deduped: false }
      })
    } catch {
      return undefined
    }
  }

  /** List file checkpoints of a cwd (newest → oldest). */
  listFileCheckpoints(cwd: string): FileCheckpointMeta[] {
    if (!cwd) return []
    const cdir = this.cwdDir(resolve(cwd))
    if (!existsSync(cdir)) return []
    const out: FileCheckpointMeta[] = []
    try {
      for (const name of readdirSync(cdir)) {
        try {
          const meta = JSON.parse(readFileSync(join(cdir, name, 'meta.json'), 'utf8')) as FileCheckpointMeta
          if (meta && meta.id) out.push(meta)
        } catch {
          /* skip corrupt */
        }
      }
    } catch {
      return []
    }
    return out.sort((a, b) => b.createdAt - a.createdAt)
  }

  private findMeta(cwd: string, hash: string): FileCheckpointMeta | undefined {
    const all = this.listFileCheckpoints(cwd)
    if (!hash) return all[0]
    const exact = all.find((m) => m.id === hash)
    if (exact) return exact
    const m = /^\d+$/.exec(hash)
    if (m) {
      const idx = Number(hash) - 1
      if (idx >= 0 && idx < all.length) return all[idx]
    }
    const pref = all.filter((x) => x.id.startsWith(hash) || x.id.endsWith(hash))
    return pref.length === 1 ? pref[0] : undefined
  }

  /** Diff a checkpoint against the current workspace (added/deleted/modified + stat + text line-level diff). */
  diffFileCheckpoint(cwd: string, hash: string): FileCheckpointDiff | null {
    const root = resolve(cwd)
    const meta = this.findMeta(root, hash)
    if (!meta) return null
    const saved = new Map(meta.files.map((f) => [f.path, f]))
    const { files: now } = collectFiles(root)
    const added: string[] = []
    const deleted: string[] = []
    const modified: string[] = []
    for (const [p, cur] of now) {
      const old = saved.get(p)
      if (!old) added.push(p)
      else if (old.hash !== cur.hash) modified.push(p)
    }
    for (const p of saved.keys()) if (!now.has(p)) deleted.push(p)
    added.sort()
    deleted.sort()
    modified.sort()
    const stat = `${modified.length} modified, ${added.length} added, ${deleted.length} deleted`
    const parts: string[] = [`checkpoint ${meta.id} (${new Date(meta.createdAt).toISOString()}) vs working tree — ${stat}`]
    const blobs = this.blobDir(root, meta.id)
    for (const p of modified) {
      const oldAbs = join(blobs, p)
      const newAbs = join(root, p)
      const ext = p.slice(p.lastIndexOf('.'))
      if (TEXT_EXT.test(ext) || TEXT_EXT.test(p)) {
        try {
          parts.push(simpleLineDiff(readFileSync(oldAbs, 'utf8'), readFileSync(newAbs, 'utf8'), `a/${p} (checkpoint)`, `b/${p} (working tree)`))
        } catch {
          parts.push(`modified (binary): ${p}`)
        }
      } else {
        parts.push(`modified (binary): ${p}`)
      }
    }
    for (const p of deleted) parts.push(`deleted: ${p}`)
    for (const p of added) parts.push(`added: ${p}`)
    return { hash: meta.id, savedAt: meta.createdAt, added, deleted, modified, stat, diff: parts.join('\n') }
  }

  /**
   * Restore a checkpoint to the workspace. Defaults to safe: skips current files modified after the checkpoint (keeps manual edits);
   * all=true rolls back everything (including deleting files added after the checkpoint). file_path restores a single file.
   */
  restoreFileCheckpoint(cwd: string, hash: string, opts: { file_path?: string | null; all?: boolean } = {}): FileRestoreResult {
    const root = resolve(cwd)
    try {
      return withFileLockSync(join(this.dir, 'files', cwdKey(root), '.lock'), () => this.restoreFileCheckpointUnlocked(root, hash, opts))
    } catch (e) {
      return { success: false, restored_files: [], skipped_user_edits: [], failed_deletes: [], error: `lock error: ${String((e as Error)?.message ?? e)}` }
    }
  }

  private restoreFileCheckpointUnlocked(root: string, hash: string, opts: { file_path?: string | null; all?: boolean } = {}): FileRestoreResult {
    const meta = this.findMeta(root, hash)
    const empty: FileRestoreResult = { success: false, restored_files: [], skipped_user_edits: [], failed_deletes: [] }
    if (!meta) return { ...empty, error: `checkpoint '${hash}' not found for ${root}`, reason: 'not_found' }
    const blobs = this.blobDir(root, meta.id)
    const restored: string[] = []
    const skipped: string[] = []
    const failedDeletes: string[] = []
    const all = opts.all === true
    const only = opts.file_path?.trim().replace(/\\/g, '/') || null
    const { files: now } = collectFiles(root)
    let targetFiles = meta.files
    if (only) {
      if (!meta.files.some((f) => f.path === only)) {
        return { ...empty, error: `file '${only}' is not in checkpoint ${meta.id}`, reason: 'file_not_in_checkpoint' }
      }
      targetFiles = meta.files.filter((f) => f.path === only)
    }
    for (const f of targetFiles) {
      const dst = join(root, f.path)
      const src = join(blobs, f.path)
      const cur = now.get(f.path)
      if (cur && cur.hash === f.hash) continue
      if (cur && !all) {
        // safe: the current file was edited after the checkpoint → keep the user's manual edits
        try {
          if (statSync(dst).mtimeMs > meta.createdAt) {
            skipped.push(f.path)
            continue
          }
        } catch {
          /* ignore */
        }
      }
      try {
        mkdirSync(dirname(dst), { recursive: true })
        copyFileSync(src, dst)
        restored.push(f.path)
      } catch {
        failedDeletes.push(f.path)
      }
    }
    if (!only) {
      const savedPaths = new Set(meta.files.map((f) => f.path))
      for (const p of now.keys()) {
        if (savedPaths.has(p)) continue
        const abs = join(root, p)
        if (!all) {
          try {
            if (statSync(abs).mtimeMs > meta.createdAt) {
              skipped.push(p)
              continue
            }
          } catch {
            continue
          }
        }
        try {
          unlinkSync(abs)
        } catch {
          failedDeletes.push(p)
        }
      }
    }
    return {
      success: true,
      restored_to: meta.id,
      directory: root,
      file: only,
      restored_files: restored,
      skipped_user_edits: skipped,
      failed_deletes: failedDeletes,
    }
  }
}

export default CheckpointService

declare module '@deapth/cordis' {
  interface Context {
    checkpoint: CheckpointService
  }
}
