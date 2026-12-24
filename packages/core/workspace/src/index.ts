/** Workspace registry (work-context entities within one profile): default / www / project-bound workspaces.
 * Data persisted at <profileHome>/workspace/workspaces.json (atomic write + lock); workspaceDir is fixed at <profileHome>/workspace/<id>;
 * non-destructive delete: removing the registry record leaves dirs/files/sessions intact. */
import { Context, Service } from '@deapth/cordis'
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

declare module '@deapth/cordis' { interface Context { workspaceRegistry: WorkspaceRegistryService } }

export interface WorkspaceApprovalPolicy {
  mode: 'ask' | 'workspace-auto'
  autoApproveTools?: string[]
  commandAllowlist?: string[]
  commandDenylist?: string[]
  autoApproveEscalations?: boolean
}
export interface WorkspaceRecord {
  id: string
  title: string
  workspaceDir: string
  projectDir: string
  artifactsDir: string
  sessionIds: string[]
  approval: WorkspaceApprovalPolicy
  createdAt: number
  updatedAt: number
  missing?: boolean
}
export interface WorkspaceRegistryFile {
  version: 1
  defaultWorkspaceId: string
  lastActiveWorkspaceId: string
  order: string[]
  workspaces: Record<string, WorkspaceRecord>
}
export interface WorkspaceRegistryConfig { home: string; profileId?: string }

export class WorkspaceError extends Error {
  constructor(public readonly code: string, message?: string) { super(message ? `${code}: ${message}` : code); this.name = 'WorkspaceError' }
}

/** Registry path: `<home>/workspace/workspaces.json` (not in the profile root, to avoid scattering state files there). */
export function workspaceRegistryPath(home: string): string { return join(resolve(home), 'workspace', 'workspaces.json') }
/** Registry lock: `<home>/workspace/.workspaces.lock` (hidden file). */
export function workspaceRegistryLockPath(home: string): string { return join(resolve(home), 'workspace', '.workspaces.lock') }

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const RESERVED = new Set(['local'])
const DEFAULT_APPROVAL: WorkspaceApprovalPolicy = { mode: 'ask', autoApproveTools: [], commandAllowlist: [], commandDenylist: [], autoApproveEscalations: false }

function now(): number { return Date.now() }
function sleepSync(ms: number): void { const sab = new SharedArrayBuffer(4); Atomics.wait(new Int32Array(sab), 0, 0, ms) }
function canonicalDir(p: string): string { try { return realpathSync(p) } catch { return resolve(p) } }
function validateProjectDir(raw: string): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new WorkspaceError('PROJECT_DIR_INVALID', 'project directory is required')
  const p = raw.trim()
  if (p.includes('\0') || /[\x00-\x1f\x7f]/.test(p)) throw new WorkspaceError('PROJECT_DIR_INVALID', 'project directory contains control characters')
  if (!isAbsolute(p)) throw new WorkspaceError('PROJECT_DIR_INVALID', 'project directory must be an absolute path')
  if (!existsSync(p)) throw new WorkspaceError('PROJECT_DIR_INVALID', `project directory does not exist: ${p}`)
  let st; try { st = lstatSync(p) } catch { throw new WorkspaceError('PROJECT_DIR_INVALID', `cannot stat project directory: ${p}`) }
  if (!st.isDirectory()) throw new WorkspaceError('PROJECT_DIR_INVALID', `project path is not a directory: ${p}`)
  return canonicalDir(p)
}

export class WorkspaceRegistryService extends Service {
  private readonly home: string
  readonly profileId: string
  private registry: WorkspaceRegistryFile | null = null
  private readonly listeners = new Set<() => void>()

  constructor(ctx: Context, config: WorkspaceRegistryConfig) {
    super(ctx, 'workspaceRegistry')
    if (!config?.home) throw new Error('WorkspaceRegistryService requires config.home')
    this.home = resolve(config.home)
    this.profileId = config.profileId ?? 'default'
    this.ensureDefault()
  }

  private filePath(): string { return workspaceRegistryPath(this.home) }
  private lockPath(): string { return workspaceRegistryLockPath(this.home) }
  private workspaceRoot(): string { return join(this.home, 'workspace') }

  private withLock<T>(fn: () => T): T {
    try { mkdirSync(this.workspaceRoot(), { recursive: true }) } catch { /* ignore */ }
    let fd: number | null = null
    for (let i = 0; i < 100; i++) {
      try { fd = openSync(this.lockPath(), 'wx', 0o600); break } catch {
        try { if (existsSync(this.lockPath()) && now() - statSync(this.lockPath()).mtimeMs > 10_000) unlinkSync(this.lockPath()) } catch { /* ignore */ }
        sleepSync(20)
      }
    }
    if (fd === null) throw new WorkspaceError('WORKSPACE_BUSY', 'workspace registry is busy (lock timeout)')
    try { return fn() } finally { try { closeSync(fd) } catch { /* ignore */ } ; try { unlinkSync(this.lockPath()) } catch { /* ignore */ } }
  }

  private freshRegistry(): WorkspaceRegistryFile {
    const id = 'default'; const workspaceDir = join(this.workspaceRoot(), id)
    const created = now()
    return {
      version: 1, defaultWorkspaceId: id, lastActiveWorkspaceId: id, order: [id],
      workspaces: { [id]: this.makeRecord(id, '默认工作区', workspaceDir, workspaceDir, created) },
    }
  }
  private makeRecord(id: string, title: string, workspaceDir: string, projectDir: string, ts = now()): WorkspaceRecord {
    return { id, title, workspaceDir, projectDir, artifactsDir: join(workspaceDir, 'artifacts'), sessionIds: [], approval: { ...DEFAULT_APPROVAL }, createdAt: ts, updatedAt: ts }
  }
  private normalize(loaded: unknown): WorkspaceRegistryFile {
    if (!loaded || typeof loaded !== 'object') throw new Error('invalid workspace registry')
    const raw = loaded as Partial<WorkspaceRegistryFile>
    if (raw.version !== 1) throw new Error(`unsupported workspace registry version: ${String(raw.version)}`)
    if (!raw.workspaces || typeof raw.workspaces !== 'object' || !raw.workspaces.default) throw new Error('workspace registry missing default workspace')
    const workspaces: Record<string, WorkspaceRecord> = {}
    for (const [id, w] of Object.entries(raw.workspaces)) {
      if (!ID_RE.test(id)) throw new Error(`invalid workspace id in registry: ${id}`)
      const r = w as Partial<WorkspaceRecord>
      const workspaceDir = resolve(String(r.workspaceDir ?? join(this.workspaceRoot(), id)))
      const projectDir = resolve(String(r.projectDir ?? workspaceDir))
      workspaces[id] = {
        id, title: String(r.title ?? id), workspaceDir, projectDir, artifactsDir: join(workspaceDir, 'artifacts'),
        sessionIds: Array.isArray(r.sessionIds) ? r.sessionIds.filter((x): x is string => typeof x === 'string') : [],
        approval: { ...DEFAULT_APPROVAL, ...(r.approval && typeof r.approval === 'object' ? r.approval : {}), mode: (r.approval as WorkspaceApprovalPolicy | undefined)?.mode === 'workspace-auto' ? 'workspace-auto' : 'ask' },
        createdAt: Number(r.createdAt ?? now()), updatedAt: Number(r.updatedAt ?? now()),
        ...(r.missing === true ? { missing: true } : {}),
      }
    }
    // sessionIds is a cached index: filter out nonexistent session ids on load (orphan ids don't break startup; the truth is in session header.workspaceId)
    const sessionsRoot = join(this.home, 'sessions')
    if (existsSync(sessionsRoot)) {
      for (const w of Object.values(workspaces)) {
        w.sessionIds = w.sessionIds.filter((sid) => {
          try {
            if (typeof sid !== 'string' || !sid || sid === '.' || sid === '..' || sid.includes('/') || sid.includes('\\')) return false
            return existsSync(join(sessionsRoot, sid))
          } catch { return false }
        })
      }
    }
    const order = (Array.isArray(raw.order) ? raw.order.filter((x): x is string => typeof x === 'string' && Boolean(workspaces[x])) : Object.keys(workspaces))
    for (const id of Object.keys(workspaces)) if (!order.includes(id)) order.push(id)
    const def = workspaces[raw.defaultWorkspaceId ?? 'default'] ? String(raw.defaultWorkspaceId ?? 'default') : 'default'
    const last = workspaces[raw.lastActiveWorkspaceId ?? ''] ? String(raw.lastActiveWorkspaceId) : def
    return { version: 1, defaultWorkspaceId: def, lastActiveWorkspaceId: last, order, workspaces }
  }

  private loadFromDisk(): WorkspaceRegistryFile {
    const file = this.filePath()
    if (!existsSync(file)) return this.freshRegistry()
    try {
      return this.normalize(JSON.parse(readFileSync(file, 'utf8')))
    } catch (e) {
      // corrupt: back up and rebuild a minimal default registry (never delete dirs/files)
      try { renameSync(file, `${file}.corrupt-${now()}`) } catch { /* ignore */ }
      try { this.ctx.logger?.warn?.('workspace registry corrupt, rebuilt default: %s', (e as Error)?.message ?? e) } catch { /* ignore */ }
      return this.freshRegistry()
    }
  }
  private writeAtomic(reg: WorkspaceRegistryFile): void {
    try { mkdirSync(this.workspaceRoot(), { recursive: true }) } catch { /* ignore */ }
    for (const w of Object.values(reg.workspaces)) {
      try {
        if (!existsSync(w.workspaceDir)) { w.missing = true } else { mkdirSync(w.artifactsDir, { recursive: true }); delete w.missing }
      } catch { w.missing = true }
    }
    const tmp = `${this.filePath()}.${process.pid}.${now()}.tmp`
    writeFileSync(tmp, JSON.stringify(reg, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, this.filePath())
  }
  private persist(): void { this.writeAtomic(this.registry!) }

  /** Append an audit log entry (workspace policy/binding changes; <home>/logs/workspace-audit.log). Failure never affects the main flow. */
  private audit(action: string, detail: Record<string, unknown>): void {
    try {
      const dir = join(this.home, 'logs')
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      appendFileSync(join(dir, 'workspace-audit.log'), JSON.stringify({ ts: new Date().toISOString(), profileId: this.profileId, action, ...detail }) + '\n', { encoding: 'utf8', mode: 0o600 })
    } catch { /* audit failure never blocks workspace ops */ }
  }

  /** Initialize/load the registry and ensure the default workspace exists. Idempotent; never writes a half-built result on failure. */
  ensureDefault(): WorkspaceRegistryFile {
    this.withLock(() => {
      const reg = this.loadFromDisk()
      if (!reg.workspaces.default) reg.workspaces.default = this.makeRecord('default', '默认工作区', join(this.workspaceRoot(), 'default'), join(this.workspaceRoot(), 'default'))
      try {
        mkdirSync(reg.workspaces.default!.workspaceDir, { recursive: true })
        mkdirSync(reg.workspaces.default!.artifactsDir, { recursive: true })
        const agentsFile = join(reg.workspaces.default!.workspaceDir, 'AGENTS.md')
        if (!existsSync(agentsFile)) writeFileSync(agentsFile, `# ${reg.workspaces.default!.title} Workspace\n\nWorkspace-shared instructions for all sessions in this workspace.\n`, { encoding: 'utf8', flag: 'wx' })
      } catch (e) { throw new WorkspaceError('WORKSPACE_IO_ERROR', `failed to initialize default workspace: ${(e as Error)?.message ?? e}`) }
      this.registry = reg
      this.writeAtomic(reg)
    })
    return this.registry!
  }
  private current(): WorkspaceRegistryFile {
    if (!this.registry) { this.withLock(() => { this.registry = this.loadFromDisk() }); if (!this.registry) throw new WorkspaceError('WORKSPACE_IO_ERROR', 'workspace registry not loaded') }
    return this.registry
  }
  private refresh(): void { this.withLock(() => { this.registry = this.loadFromDisk() }) }
  private notify(): void { for (const l of [...this.listeners]) { try { l() } catch { /* ignore */ } } }
  onChanged(fn: () => void): () => void { this.listeners.add(fn); return () => { this.listeners.delete(fn) } }

  list(): WorkspaceRecord[] {
    return this.current().order.map((id) => this.current().workspaces[id]).filter((w): w is WorkspaceRecord => Boolean(w))
  }
  get(id: string): WorkspaceRecord | undefined { return this.current().workspaces[String(id ?? '').trim()] }
  get defaultWorkspaceId(): string { return this.current().defaultWorkspaceId }
  get lastActiveWorkspaceId(): string { return this.current().lastActiveWorkspaceId }
  get defaultWorkspace(): WorkspaceRecord { const w = this.get(this.defaultWorkspaceId); if (!w) throw new WorkspaceError('WORKSPACE_NOT_FOUND', 'default workspace missing'); return w }
  setLastActive(id: string): void {
    this.withLock(() => {
      const reg = this.loadFromDisk(); if (!reg.workspaces[id]) throw new WorkspaceError('WORKSPACE_NOT_FOUND', `workspace '${id}' not found`)
      reg.lastActiveWorkspaceId = id; this.registry = reg; this.writeAtomic(reg)
    }); this.notify()
  }

  create(input: { id: string; title?: string; projectDir?: string }): WorkspaceRecord {
    const id = String(input?.id ?? '').trim()
    if (!ID_RE.test(id) || id.startsWith('local-') || RESERVED.has(id)) throw new WorkspaceError('WORKSPACE_INVALID_NAME', `invalid workspace id '${id}' (lowercase letters/digits/._-, cannot start with local-)`)
    const projectDirInput = input?.projectDir?.trim()
    const projectDir = projectDirInput ? validateProjectDir(projectDirInput) : undefined
    let rec!: WorkspaceRecord
    this.withLock(() => {
      const reg = this.loadFromDisk()
      if (reg.workspaces[id]) throw new WorkspaceError('WORKSPACE_EXISTS', `workspace '${id}' already exists`)
      const workspaceDir = join(this.workspaceRoot(), id)
      if (existsSync(workspaceDir)) {
        // dir already exists: allow only an empty dir or one containing just this service's layout (AGENTS.md + artifacts); anything else is refused, to avoid clobbering a hand-made dir
        try {
          const entries = readdirSync(workspaceDir).filter((x) => x !== 'artifacts' && x !== 'AGENTS.md')
          if (entries.length > 0) throw new WorkspaceError('WORKSPACE_EXISTS', `workspace directory already exists and is not empty: ${workspaceDir}`)
        } catch (e) { if (e instanceof WorkspaceError) throw e }
      }
      const createdDir = !existsSync(workspaceDir)
      try {
        mkdirSync(join(workspaceDir, 'artifacts'), { recursive: true })
        if (!existsSync(join(workspaceDir, 'AGENTS.md'))) writeFileSync(join(workspaceDir, 'AGENTS.md'), `# ${input.title ?? id} Workspace\n\nWorkspace-shared instructions for all sessions in this workspace.\n`, { encoding: 'utf8', flag: 'wx' })
      } catch (e) {
        if (createdDir) { try { /* best-effort cleanup */ } catch { /* ignore */ } }
        throw new WorkspaceError('WORKSPACE_IO_ERROR', `failed to create workspace directory: ${(e as Error)?.message ?? e}`)
      }
      rec = this.makeRecord(id, input.title?.trim() || id, workspaceDir, projectDir ?? workspaceDir)
      reg.workspaces[id] = rec; reg.order.push(id)
      this.registry = reg; this.writeAtomic(reg)
    })
    this.notify()
    return rec
  }

  rename(id: string, title: string): WorkspaceRecord {
    const t = String(title ?? '').trim(); if (!t) throw new WorkspaceError('WORKSPACE_INVALID_NAME', 'title is required')
    let rec!: WorkspaceRecord
    this.withLock(() => {
      const reg = this.loadFromDisk(); const w = reg.workspaces[id]; if (!w) throw new WorkspaceError('WORKSPACE_NOT_FOUND', `workspace '${id}' not found`)
      w.title = t; w.updatedAt = now(); rec = w; this.registry = reg; this.writeAtomic(reg)
    }); this.notify(); return rec
  }

  bindProject(id: string, projectDir: string): WorkspaceRecord {
    const canonical = validateProjectDir(projectDir)
    let rec!: WorkspaceRecord
    this.withLock(() => {
      const reg = this.loadFromDisk(); const w = reg.workspaces[id]; if (!w) throw new WorkspaceError('WORKSPACE_NOT_FOUND', `workspace '${id}' not found`)
      w.projectDir = canonical; w.updatedAt = now(); delete w.missing; rec = w; this.registry = reg; this.writeAtomic(reg)
    }); this.notify(); return rec
  }

  private handleApprovalUpdate(id: string, w: WorkspaceRecord): void {
    const rec = w as WorkspaceRecord
    rec.updatedAt = now()
    void id
  }

  updateApproval(id: string, patch: Partial<WorkspaceApprovalPolicy>): WorkspaceRecord {
    let rec!: WorkspaceRecord
    let prev: WorkspaceApprovalPolicy | undefined
    this.withLock(() => {
      const reg = this.loadFromDisk(); const w = reg.workspaces[id]; if (!w) throw new WorkspaceError('WORKSPACE_NOT_FOUND', `workspace '${id}' not found`)
      prev = w.approval
      const next: WorkspaceApprovalPolicy = { ...w.approval, ...patch, ...(patch.mode && patch.mode !== 'workspace-auto' ? { mode: 'ask' as const } : {}) }
      next.mode = next.mode === 'workspace-auto' ? 'workspace-auto' : 'ask'
      for (const k of ['autoApproveTools', 'commandAllowlist', 'commandDenylist'] as const) if (patch[k] !== undefined) next[k] = Array.isArray(patch[k]) ? patch[k]!.map(String) : []
      if (patch.autoApproveEscalations !== undefined) next.autoApproveEscalations = patch.autoApproveEscalations === true
      w.approval = next
      this.handleApprovalUpdate(id, w)
      rec = w; this.registry = reg; this.writeAtomic(reg)
      this.audit('approval.update', { workspaceId: id, before: prev, after: next })
    }); this.notify(); return rec
  }

  /** Non-destructive removal: only deletes the registry record / ordering, never dirs/files/session logs. The default workspace can't be removed. */
  remove(id: string): { removed: string; ungroupedSessions: string[] } {
    let ungrouped: string[] = []
    this.withLock(() => {
      const reg = this.loadFromDisk()
      if (id === reg.defaultWorkspaceId) throw new WorkspaceError('WORKSPACE_PROTECTED', 'default workspace cannot be removed')
      const w = reg.workspaces[id]; if (!w) throw new WorkspaceError('WORKSPACE_NOT_FOUND', `workspace '${id}' not found`)
      ungrouped = [...w.sessionIds]
      delete reg.workspaces[id]
      reg.order = reg.order.filter((x) => x !== id)
      if (reg.lastActiveWorkspaceId === id) reg.lastActiveWorkspaceId = reg.defaultWorkspaceId
      this.registry = reg; this.writeAtomic(reg)
    }); this.notify(); return { removed: id, ungroupedSessions: ungrouped }
  }

  associateSession(workspaceId: string, sessionId: string): void {
    if (!workspaceId || !sessionId) return
    this.withLock(() => {
      const reg = this.loadFromDisk(); const w = reg.workspaces[workspaceId]; if (!w) return
      for (const other of Object.values(reg.workspaces)) if (other.id !== workspaceId && other.sessionIds.includes(sessionId)) other.sessionIds = other.sessionIds.filter((x) => x !== sessionId)
      if (!w.sessionIds.includes(sessionId)) w.sessionIds.push(sessionId)
      w.updatedAt = now(); this.registry = reg; this.writeAtomic(reg)
    }); this.notify()
  }
  detachSession(sessionId: string): void {
    if (!sessionId) return
    let changed = false
    this.withLock(() => {
      const reg = this.loadFromDisk()
      for (const w of Object.values(reg.workspaces)) { const n = w.sessionIds.length; w.sessionIds = w.sessionIds.filter((x) => x !== sessionId); if (w.sessionIds.length !== n) changed = true }
      this.registry = reg; if (changed) this.writeAtomic(reg)
    }); if (changed) this.notify()
  }
  /** Health check: return workspaces with missing/unwritable/invalid projectDir; never auto-deletes data. */
  health(): Array<{ id: string; problems: string[] }> {
    const out: Array<{ id: string; problems: string[] }> = []
    for (const w of this.list()) {
      const problems: string[] = []
      if (!existsSync(w.workspaceDir)) problems.push('workspaceDir missing')
      else { try { const st = statSync(w.workspaceDir); if (!st.isDirectory()) problems.push('workspaceDir is not a directory') } catch { problems.push('workspaceDir unreadable') } }
      if (!existsSync(w.artifactsDir)) problems.push('artifactsDir missing')
      if (!existsSync(w.projectDir)) problems.push('projectDir missing')
      else { try { if (!statSync(w.projectDir).isDirectory()) problems.push('projectDir is not a directory') } catch { problems.push('projectDir unreadable') } }
      if (problems.length) out.push({ id: w.id, problems })
    }
    return out
  }
}

export default WorkspaceRegistryService
