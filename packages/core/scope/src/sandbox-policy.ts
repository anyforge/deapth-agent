/**
 * Unified sandbox policy (adapted from similar implementations' `sandbox/sandbox-policy` + `fs/fs-sandbox` semantics, combined with Hermes's local experience):
 * - each session has an immutable workspaceRoot (default = the launch dir projectDir) and a current sandbox mode;
 * - modes: read-only (deny all writes) | workspace-write (only workspace + additionalWritableRoots + platform temp dirs) |
 *   danger-full-access (unrestricted); reads are unrestricted by default (only restrictReads=true limits them to the readable roots);
 * - file tools and shell/execute_code share this policy's resolution, roots always from the current session, never the gateway launch dir;
 * - session-mode switches are persisted via session events (type='sandbox/mode'), restored after replay/recovery;
 * - same-round escalation goes through the approval gate at the tool layer; once approved, only that call runs as danger-full-access, without changing the session default.
 */
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { Context, Service } from '@deapth/cordis'

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
export const SANDBOX_MODES: readonly SandboxMode[] = ['read-only', 'workspace-write', 'danger-full-access']

export interface SandboxRunnerConfig {
  /** true (default) = enable the platform-level shell sandbox; false explicitly disables (not recommended). */
  enabled?: boolean
  /** auto (default) | seatbelt (macOS) | bwrap (Linux) | none (explicitly off) */
  backend?: string
  /** Default true: commands are refused (SANDBOX_UNAVAILABLE) when no runner is available, never silently run bare. */
  failClosed?: boolean
  /** Only effective when failClosed=false: allow running bare without a runner and report enforcement=none. */
  allowUnsandboxedIfUnavailable?: boolean
  /** Network policy: inherit (default) | deny (Seatbelt deny network* / bwrap --unshare-net). */
  network?: string
  /** Same-round escalation-approval switch (default true). */
  escalationEnabled?: boolean
}

export interface SandboxPolicyConfig {
  /** Session default mode (default workspace-write). */
  defaultMode?: string
  /** Fallback workspace root without a session cwd (default process.cwd()). */
  workspaceRoot?: string
  /** Additional writable roots (physical absolute dirs; must not be a symlink/file/nonexistent). */
  additionalWritableRoots?: string[]
  /** Default false: reads unrestricted; true allows reads only within workspace/artifact/additional. */
  restrictReads?: boolean
  sandbox?: SandboxRunnerConfig
}

/** Policy resolution context (passed in from ToolExecutionContext / session header). */
export interface SandboxPolicyContext {
  sessionId?: string
  /** The current session's workspace root (immutable); defaults to `cwd` / config.workspaceRoot. */
  workspaceRoot?: string
  /** Tool cwd (usually = workspaceRoot). */
  cwd?: string
  /** Session artifact dir (workspaceDir/artifacts, always writable under workspace-write). */
  artifactDir?: string
  /** Owning workspace root (<profileHome>/workspace/<id>; still writable when projectDir differs). */
  workspaceDir?: string
  /** Approved escalation for this call (danger-full-access, one-shot). */
  escalated?: boolean
}

export interface ResolvedSandboxPolicy {
  mode: SandboxMode
  sessionMode: SandboxMode
  escalated: boolean
  workspaceRoot: string
  artifactDir?: string
  /** workspace root (differs from workspaceRoot when projectDir is bound). */
  workspaceDir?: string
  /** Roots writable under workspace-write (realpath-normalized). */
  writableRoots: string[]
  /** Platform temp dirs (always writable under workspace-write; not writable under read-only). */
  tempRoots: string[]
  restrictReads: boolean
  escalationEnabled: boolean
  /** Session-level extra roots (ACP additionalDirectories; writable under workspace-write, readable under restrictReads). */
  sessionRoots?: string[]
  sandbox: {
    enabled: boolean
    backend: string
    failClosed: boolean
    allowUnsandboxedIfUnavailable: boolean
    network: 'inherit' | 'deny'
  }
}

const UNSAFE_PATH_CHARS = /[\x00-\x1f\x7f\x85\u2028\u2029]/

export class SandboxDeniedError extends Error {
  readonly code = 'FS_SANDBOX_DENIED'
  constructor(
    message: string,
    readonly mode: SandboxMode,
    readonly path?: string,
    readonly workspaceRoot?: string,
  ) {
    super(message)
    this.name = 'SandboxDeniedError'
  }
}

export class SandboxUnavailableError extends Error {
  readonly code = 'SANDBOX_UNAVAILABLE'
  constructor(message: string) {
    super(message)
    this.name = 'SandboxUnavailableError'
  }
}

function isWithin(root: string, p: string): boolean {
  if (p === root) return true
  const prefix = root.endsWith(sep) ? root : root + sep
  return p.startsWith(prefix)
}

function realpathExisting(p: string): string {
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

function canonicalRoot(p: string): string {
  return realpathExisting(resolve(p))
}

function validateWritableRoot(raw: string): string {
  if (!raw || !isAbsolute(raw) || raw.startsWith('~')) {
    throw new Error(`sandbox: additionalWritableRoots entries must be absolute paths (got "${raw}")`)
  }
  if (!existsSync(raw)) throw new Error(`sandbox: additional writable root does not exist: ${raw}`)
  let st
  try { st = lstatSync(raw) } catch { throw new Error(`sandbox: cannot stat additional writable root: ${raw}`) }
  if (st.isSymbolicLink()) throw new Error(`sandbox: additional writable root must not be a symlink: ${raw}`)
  if (!st.isDirectory()) throw new Error(`sandbox: additional writable root must be a directory: ${raw}`)
  return canonicalRoot(raw)
}

export function normalizeSandboxMode(raw: unknown): SandboxMode | null {
  if (typeof raw !== 'string') return null
  const v = raw.trim().toLowerCase()
  if (v === 'read-only' || v === 'readonly' || v === 'read_only') return 'read-only'
  if (v === 'workspace-write' || v === 'workspace' || v === 'workspace_write') return 'workspace-write'
  if (v === 'danger-full-access' || v === 'danger' || v === 'full' || v === 'full-access') return 'danger-full-access'
  return null
}

export class SandboxPolicyService extends Service {
  private readonly config: Required<Pick<SandboxPolicyConfig, 'restrictReads'>> & SandboxPolicyConfig
  private readonly defaultMode: SandboxMode
  private readonly fallbackRoot: string
  private readonly additionalRoots: string[]
  private readonly sessionModes = new Map<string, SandboxMode>()
  /** Per-session extra readable/writable roots (e.g. ACP `additionalDirectories`); merged into writable/readable roots on resolve. */
  private readonly sessionAdditionalRoots = new Map<string, string[]>()

  constructor(ctx: Context, config: SandboxPolicyConfig = {}) {
    super(ctx, 'sandboxPolicy')
    const mode = config.defaultMode === undefined ? 'workspace-write' : normalizeSandboxMode(config.defaultMode)
    if (!mode) throw new Error(`sandbox.default_mode invalid: "${String(config.defaultMode)}" (expected read-only | workspace-write | danger-full-access)`)
    this.defaultMode = mode
    this.fallbackRoot = canonicalRoot(config.workspaceRoot ?? process.cwd())
    this.additionalRoots = (config.additionalWritableRoots ?? []).map(validateWritableRoot)
    this.config = { ...config, restrictReads: config.restrictReads === true }
  }

  get defaultSessionMode(): SandboxMode {
    return this.defaultMode
  }

  get additionalWritableRoots(): string[] {
    return [...this.additionalRoots]
  }

  /** Set/clear session-level extra root dirs (only absolute enterable dirs accepted; null/empty clears). */
  setSessionAdditionalRoots(sessionId: string, roots: string[] | null): void {
    if (!sessionId) throw new Error('setSessionAdditionalRoots requires sessionId')
    if (!roots || roots.length === 0) { this.sessionAdditionalRoots.delete(sessionId); return }
    const normalized = [...new Set(roots.map((r) => validateWritableRoot(r)))]
    this.sessionAdditionalRoots.set(sessionId, normalized)
  }

  getSessionAdditionalRoots(sessionId: string | undefined): string[] {
    return sessionId ? [...(this.sessionAdditionalRoots.get(sessionId) ?? [])] : []
  }

  /** Switch/reset the session mode (null back to default); returns the effective mode. */
  setSessionMode(sessionId: string, mode: string | null): SandboxMode {
    if (!sessionId) throw new Error('setSessionMode requires sessionId')
    if (mode === null) {
      this.sessionModes.delete(sessionId)
      return this.defaultMode
    }
    const normalized = normalizeSandboxMode(mode)
    if (!normalized) throw new Error(`invalid sandbox mode "${mode}" (expected read-only | workspace-write | danger-full-access)`)
    this.sessionModes.set(sessionId, normalized)
    return normalized
  }

  getSessionMode(sessionId: string | undefined): SandboxMode {
    return (sessionId && this.sessionModes.get(sessionId)) || this.defaultMode
  }

  /** Restore the last sandbox/mode switch from session events (called after replay/recovery). */
  syncFromEvents(sessionId: string, events: readonly { type?: string; data?: unknown }[]): SandboxMode {
    let mode: SandboxMode | null = null
    for (const ev of events) {
      if (ev?.type !== 'sandbox/mode') continue
      const m = normalizeSandboxMode((ev.data as Record<string, unknown> | undefined)?.mode)
      if (m) mode = m
    }
    if (mode) this.sessionModes.set(sessionId, mode)
    return mode ?? this.defaultMode
  }

  resolve(ctx: SandboxPolicyContext = {}): ResolvedSandboxPolicy {
    const rawRoot = ctx.workspaceRoot ?? ctx.cwd ?? this.config.workspaceRoot ?? this.fallbackRoot
    let workspaceRoot = canonicalRoot(rawRoot)
    if (!existsSync(workspaceRoot)) {
      // workspace root doesn't exist yet (e.g. an --isolated work dir): keep the resolved path
      workspaceRoot = resolve(rawRoot)
    }
    const artifactDir = ctx.artifactDir ? resolve(ctx.artifactDir) : undefined
    // workspaceDir: explicit input wins, otherwise take artifactDir's parent (artifactDir = workspaceDir/artifacts)
    const workspaceDir = ctx.workspaceDir ? canonicalRoot(ctx.workspaceDir) : (artifactDir ? canonicalRoot(dirname(artifactDir)) : undefined)
    const sessionMode = this.getSessionMode(ctx.sessionId)
    const escalated = ctx.escalated === true
    const mode: SandboxMode = escalated ? 'danger-full-access' : sessionMode
    const tempRoots = [...new Set([canonicalRoot(process.env.TMPDIR || '/tmp'), '/tmp', '/private/tmp', resolve(process.env.TMPDIR || '/tmp')].filter(Boolean))]
    const sessionRoots = this.getSessionAdditionalRoots(ctx.sessionId)
    const writableRoots = mode === 'workspace-write'
      ? [...new Set([workspaceRoot, ...(workspaceDir ? [workspaceDir] : []), ...(artifactDir ? [artifactDir] : []), ...this.additionalRoots, ...sessionRoots])]
      : []
    const sc = this.config.sandbox ?? {}
    const backend = String(sc.backend ?? 'auto').trim().toLowerCase() || 'auto'
    const enabled = sc.enabled !== false && backend !== 'none'
    return {
      mode,
      sessionMode,
      escalated,
      workspaceRoot,
      artifactDir,
      ...(workspaceDir ? { workspaceDir } : {}),
      writableRoots,
      tempRoots,
      restrictReads: this.config.restrictReads === true,
      escalationEnabled: sc.escalationEnabled !== false,
      ...(sessionRoots.length ? { sessionRoots } : {}),
      sandbox: {
        enabled,
        backend,
        failClosed: sc.failClosed !== false,
        allowUnsandboxedIfUnavailable: sc.allowUnsandboxedIfUnavailable === true,
        network: String(sc.network ?? 'inherit').toLowerCase() === 'deny' ? 'deny' : 'inherit',
      },
    }
  }

  /** Normalize a raw path to an absolute physical path (~ expanded; relative paths relative to workspaceRoot). */
  canonicalPath(raw: string, policy: ResolvedSandboxPolicy): string {
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw new SandboxDeniedError('path must be a non-empty string', policy.mode, undefined, policy.workspaceRoot)
    }
    if (UNSAFE_PATH_CHARS.test(raw)) {
      throw new SandboxDeniedError('path contains control characters or line separators', policy.mode, raw, policy.workspaceRoot)
    }
    let p = raw
    if (p === '~' || p.startsWith('~/')) p = join(homedir(), p.slice(1))
    const abs = isAbsolute(p) ? resolve(p) : resolve(policy.workspaceRoot, p)
    return realpathExisting(abs)
  }

  /** Read path: unrestricted by default (safety checks only); restricted to workspace/artifact/additional when restrictReads=true. */
  readPath(raw: string, ctxOrPolicy: SandboxPolicyContext | ResolvedSandboxPolicy = {}): string {
    const policy = 'mode' in ctxOrPolicy && 'workspaceRoot' in ctxOrPolicy && 'writableRoots' in ctxOrPolicy
      ? (ctxOrPolicy as ResolvedSandboxPolicy)
      : this.resolve(ctxOrPolicy as SandboxPolicyContext)
    const abs = this.canonicalPath(raw, policy)
    if (!policy.restrictReads || policy.mode === 'danger-full-access') return abs
    const roots = [...new Set([policy.workspaceRoot, ...(policy.workspaceDir ? [policy.workspaceDir] : []), ...(policy.artifactDir ? [policy.artifactDir] : []), ...policy.writableRoots, ...this.additionalRoots, ...(policy.sessionRoots ?? [])])]
    if (!roots.some((r) => isWithin(r, abs))) {
      throw new SandboxDeniedError(
        `[sandbox: read denied under restricted-reads mode] ${abs} is outside workspace ${policy.workspaceRoot}`,
        policy.mode,
        abs,
        policy.workspaceRoot,
      )
    }
    return abs
  }

  /** Write/edit/delete path check: adjudicated by the current mode + one-shot escalation; throws SandboxDeniedError on deny. */
  checkWrite(raw: string, ctxOrPolicy: SandboxPolicyContext | ResolvedSandboxPolicy = {}): string {
    const policy = 'mode' in ctxOrPolicy && 'workspaceRoot' in ctxOrPolicy && 'writableRoots' in ctxOrPolicy
      ? (ctxOrPolicy as ResolvedSandboxPolicy)
      : this.resolve(ctxOrPolicy as SandboxPolicyContext)
    const abs = this.canonicalPath(raw, policy)
    if (policy.mode === 'danger-full-access') return abs
    if (policy.mode === 'read-only') {
      throw new SandboxDeniedError(
        `[sandbox: file access denied under read-only mode] ${abs}`,
        policy.mode,
        abs,
        policy.workspaceRoot,
      )
    }
    const roots = [...policy.writableRoots, ...policy.tempRoots]
    if (!roots.some((r) => isWithin(r, abs))) {
      throw new SandboxDeniedError(
        `[sandbox: file access denied under workspace-write mode] ${abs} is outside workspace ${policy.workspaceRoot}` +
          (this.additionalRoots.length ? ` (+ additional writable roots)` : ''),
        policy.mode,
        abs,
        policy.workspaceRoot,
      )
    }
    return abs
  }

  /** Current policy-status description (for `/sandbox`, `deapth sandbox status`, the system prompt). */
  status(ctx: SandboxPolicyContext = {}): Record<string, unknown> {
    const p = this.resolve(ctx)
    return {
      mode: p.mode,
      session_mode: p.sessionMode,
      workspace_root: p.workspaceRoot,
      workspace_dir: p.workspaceDir ?? null,
      artifact_dir: p.artifactDir ?? null,
      writable_roots: p.writableRoots,
      additional_writable_roots: this.additionalRoots,
      restrict_reads: p.restrictReads,
      escalation_enabled: p.escalationEnabled,
      sandbox: p.sandbox,
    }
  }
}

export default SandboxPolicyService

declare module '@deapth/cordis' {
  interface Context {
    sandboxPolicy: SandboxPolicyService
  }
}
