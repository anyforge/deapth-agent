/**
 * @deapth/scope — path safety (workspace scope)
 *
 * Adapted from Hermes `tools/path_security.py` (now `utils/path_safety.py`):
 *   - reject control chars / Unicode line separators (`_UNSAFE_PATH_CHARS`);
 *   - expand `~`, resolve to an absolute path (`..` / `.` normalized along the way);
 *   - follow symlinks via `realpath`, and confine the result to the allowed roots;
 *   - out-of-bounds / traversal → throw `PathScopeError`.
 *
 * Semantics: file tools like `read_file` / `write_file` are denied anything outside "workspace + explicit allow dirs".
 */

import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { Context, Service } from '@deapth/cordis'

export interface PathScopeConfig {
  /** Workspace root (default process.cwd()). */
  workspace?: string
  /** Additional allowed absolute dirs (both read and write permitted). */
  allow?: string[]
}

/** Thrown on out-of-bounds / path traversal. */
export class PathScopeError extends Error {
  constructor(
    message: string,
    readonly path?: string,
  ) {
    super(message)
    this.name = 'PathScopeError'
  }
}

// control chars + Unicode line separators (NEL, LS, PS): would break line protocols / forge log lines.
const UNSAFE_PATH_CHARS = /[\x00-\x1f\x7f\x85\u2028\u2029]/

function isWithin(root: string, p: string): boolean {
  if (p === root) return true
  const prefix = root.endsWith(sep) ? root : root + sep
  return p.startsWith(prefix)
}

export class PathScopeService extends Service {
  private readonly roots: string[]
  private readonly workspace: string

  constructor(ctx: Context, config: PathScopeConfig = {}) {
    super(ctx, 'scope')
    const ws = resolve(config.workspace ?? process.cwd())
    this.workspace = ws
    const rawRoots = [ws, ...(config.allow ?? [])]
    this.roots = [...new Set(rawRoots.map((r) => this.realpathExisting(resolve(r))))]
  }

  /** Allowed roots (realpath-normalized). */
  get allowedRoots(): string[] {
    return [...this.roots]
  }

  /** Workspace root (the base for resolving relative paths). */
  get workspaceRoot(): string {
    return this.workspace
  }

  /**
   * Confine `raw` within the allowed dirs and return the symlink-resolved absolute path.
   * Relative paths resolve against the workspace root; out-of-bounds / illegal paths throw `PathScopeError`.
   */
  resolveInScope(raw: string, _opts: { write?: boolean } = {}): string {
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw new PathScopeError('path must be a non-empty string')
    }
    if (UNSAFE_PATH_CHARS.test(raw)) {
      throw new PathScopeError('path contains control characters or line separators')
    }
    let p = raw
    if (p === '~' || p.startsWith('~/')) p = join(homedir(), p.slice(1))
    const abs = isAbsolute(p) ? resolve(p) : resolve(this.workspace, p)
    const real = this.realpathExisting(abs)
    const within = this.roots.some((root) => isWithin(root, real))
    if (!within) {
      throw new PathScopeError(`path escapes allowed directories: ${abs}`, abs)
    }
    return real
  }

  /** Read a file: same as `resolveInScope`. */
  checkRead(path: string): string {
    return this.resolveInScope(path)
  }

  /** Write a file: same as `resolveInScope`. */
  checkWrite(path: string): string {
    return this.resolveInScope(path, { write: true })
  }

  /**
   * Follow symlinks (when the target doesn't exist yet, resolve to the nearest existing ancestor and re-append the remaining segments),
   * preventing escape from the workspace via symbolic links.
   */
  private realpathExisting(p: string): string {
    let cur = p
    const suffix: string[] = []
    for (;;) {
      try {
        return join(realpathSync(cur), ...suffix.reverse())
      } catch {
        const parent = dirname(cur)
        if (parent === cur) return p
        suffix.push(basename(cur))
        cur = parent
      }
    }
  }
}

export default PathScopeService

declare module '@deapth/cordis' {
  interface Context {
    scope: PathScopeService
  }
}

export * from './sandbox-policy.ts'
export * from './sandbox-runner.ts'
