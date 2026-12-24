/**
 * Launch argument parsing (`--profile` / `--workspace`) and validation: shared by CLI / TUI / chat.
 * Rules (docs/workspace-profiles-plan.md §5.1):
 * - Priority: explicit flag > environment variable > sticky active_profile / default;
 * - a named profile must already exist (not auto-created), errors give the available list + a `deapth profile new` hint;
 * - a nonexistent workspace errors explicitly (no silent fallback to default);
 * - `--workspace .` = find/create a workspace bound to the current directory (confirmation prompt shows the target path).
 */

import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { activeProfile, workspaceRegistryFile } from './config.ts'

export interface LaunchFlags {
  profile?: string
  workspace?: string
  /** Strip the args after --profile / --workspace. */
  rest: string[]
}

/** Extract `--profile` / `--workspace` from argv (supports `--k v` and `--k=v`). */
export function extractLaunchFlags(argv: string[]): LaunchFlags {
  const out: LaunchFlags = { rest: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    let key = a
    let inline: string | undefined
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      if (eq > 0) { key = a.slice(0, eq); inline = a.slice(eq + 1) }
    }
    if (key === '--profile' || key === '--workspace') {
      const value = inline ?? argv[++i]
      if (value === undefined || value === '') {
        throw new Error(`option ${key} requires a value`)
      }
      if (key === '--profile') out.profile = String(value)
      else out.workspace = String(value)
      continue
    }
    out.rest.push(a)
  }
  return out
}

function deapthBase(): string {
  const override = process.env.DEAPTH_HOME?.trim()
  return override ? resolve(override) : join(homedir(), '.deapth')
}

function profilesRootDir(): string {
  return join(deapthBase(), 'profiles')
}

const PROFILE_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/
const RESERVED_PROFILES = new Set(['default', 'local', 'profiles'])

/** Validate and apply the profile choice (sets DEAPTH_PROFILE); throw a clear error when absent/invalid. */
export function applyProfileSelection(name: string | undefined): void {
  const wanted = (name ?? '').trim()
  if (!wanted || wanted === 'default') {
    if (wanted === 'default') delete process.env.DEAPTH_PROFILE
    return
  }
  if (!PROFILE_RE.test(wanted) || RESERVED_PROFILES.has(wanted)) {
    throw new Error(`PROFILE_INVALID_NAME: invalid profile name '${wanted}' (lowercase letters/digits/._-, must not be a reserved name)`)
  }
  const recordDir = join(profilesRootDir(), wanted)
  let names: string[] = []
  try {
    const root = profilesRootDir()
    if (existsSync(root)) names = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort()
  } catch { /* ignore */ }
  const available = names.length ? ` (available: ${['default', ...names].join(', ')})` : ''
  if (!existsSync(recordDir)) {
    throw new Error(`PROFILE_NOT_FOUND: profile '${wanted}' not found${available}; create it with: deapth profile new ${wanted}`)
  }
  let home: string
  try {
    const recPath = join(recordDir, 'profile.json')
    if (existsSync(recPath)) {
      const rec = JSON.parse(readFileSync(recPath, 'utf8')) as { version?: number; homeDir?: string }
      if (!rec || rec.version !== 1 || (rec.homeDir !== undefined && (typeof rec.homeDir !== 'string' || !rec.homeDir.startsWith('/')))) throw new Error('invalid profile record')
      home = rec.homeDir ? resolve(rec.homeDir) : recordDir
    } else home = recordDir
  } catch (e) {
    throw new Error(`PROFILE_RECORD_INVALID: cannot read profile record for '${wanted}': ${(e as Error)?.message ?? e}`)
  }
  if (!existsSync(home)) throw new Error(`PROFILE_HOME_MISSING: profile '${wanted}' data root not found: ${home}`)
  process.env.DEAPTH_PROFILE = wanted
}

export interface WorkspaceRow {
  id: string
  title: string
  workspaceDir: string
  projectDir: string
  artifactsDir: string
  projectDirRaw?: string
}

export interface WorkspacesSnapshot {
  defaultWorkspaceId: string
  lastActiveWorkspaceId: string
  workspaces: WorkspaceRow[]
  fromDisk: boolean
}

/** Read the current profile's workspaces.json (synthesize a default workspace when absent). */
export function readWorkspacesSnapshot(home = currentProfileHome()): WorkspacesSnapshot {
  const defaultDir = join(home, 'workspace', 'default')
  const fallback: WorkspacesSnapshot = {
    defaultWorkspaceId: 'default',
    lastActiveWorkspaceId: 'default',
    workspaces: [{ id: 'default', title: 'Default workspace', workspaceDir: defaultDir, projectDir: defaultDir, artifactsDir: join(defaultDir, 'artifacts') }],
    fromDisk: false,
  }
  const file = workspaceRegistryFile(home)
  if (!existsSync(file)) return fallback
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as {
      defaultWorkspaceId?: string
      lastActiveWorkspaceId?: string
      order?: string[]
      workspaces?: Record<string, Partial<WorkspaceRow>>
    }
    if (!raw?.workspaces || typeof raw.workspaces !== 'object') return fallback
    const order = Array.isArray(raw.order) ? raw.order.filter((id) => id && raw.workspaces![id]) : Object.keys(raw.workspaces)
    for (const id of Object.keys(raw.workspaces)) if (!order.includes(id)) order.push(id)
    const workspaces: WorkspaceRow[] = order.map((id) => {
      const w = raw.workspaces![id] ?? {}
      const workspaceDir = resolve(String(w.workspaceDir ?? join(home, 'workspace', id)))
      return {
        id,
        title: String(w.title ?? id),
        workspaceDir,
        projectDir: resolve(String(w.projectDir ?? workspaceDir)),
        artifactsDir: join(workspaceDir, 'artifacts'),
        ...(w.projectDir ? { projectDirRaw: String(w.projectDir) } : {}),
      }
    })
    const def = workspaces.some((w) => w.id === raw.defaultWorkspaceId) ? String(raw.defaultWorkspaceId) : 'default'
    const last = workspaces.some((w) => w.id === raw.lastActiveWorkspaceId) ? String(raw.lastActiveWorkspaceId) : def
    return { defaultWorkspaceId: def, lastActiveWorkspaceId: last, workspaces, fromDisk: true }
  } catch {
    return fallback
  }
}

/** The current profile's home (same rules as app-boot resolveDeapthHome; supports isolated-profile records). */
export function currentProfileHome(): string {
  const base = deapthBase()
  const envProfile = process.env.DEAPTH_PROFILE?.trim()
  const resolveNamed = (name: string): string => {
    const recordDir = join(base, 'profiles', name)
    try {
      const recPath = join(recordDir, 'profile.json')
      if (existsSync(recPath)) {
        const rec = JSON.parse(readFileSync(recPath, 'utf8')) as { homeDir?: string }
        if (typeof rec?.homeDir === 'string' && rec.homeDir) return resolve(rec.homeDir)
      }
    } catch { /* fallback record dir */ }
    return recordDir
  }
  if (envProfile && envProfile !== 'default') return resolveNamed(envProfile)
  const active = activeProfile()
  if (active && active !== 'default') return resolveNamed(active)
  return base
}

function realOrResolve(p: string): string {
  try { return realpathSync(p) } catch { return resolve(p) }
}

function slugFromPath(dir: string): string {
  const raw = basename(dir).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
  if (!raw || !/^[a-z0-9]/.test(raw) || raw.startsWith('local-')) return 'project'
  return raw
}

function promptConfirm(question: string): Promise<boolean> {
  return new Promise((resolveP) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    rl.question(question, (answer) => {
      rl.close()
      resolveP(/^(y|yes)$/i.test(answer.trim()))
    })
  })
}

/** Validate the workspace choice (explicit error when absent; `.` = find/create bound to the current directory). Returns the workspace id. */
export async function resolveWorkspaceSelection(name: string, opts: { assumeYes?: boolean; interactive?: boolean } = {}): Promise<string> {
  const wanted = String(name ?? '').trim()
  if (!wanted) throw new Error('WORKSPACE_NOT_FOUND: workspace name is required')
  const home = currentProfileHome()
  const snap = readWorkspacesSnapshot(home)

  if (wanted === '.' || wanted === './') {
    const cwd = realOrResolve(process.cwd())
    const hit = snap.workspaces.find((w) => realOrResolve(w.projectDir) === cwd || realOrResolve(w.workspaceDir) === cwd)
    if (hit) return hit.id
    const base = slugFromPath(cwd)
    let id = base
    for (let n = 2; n < 100 && snap.workspaces.some((w) => w.id === id); n++) id = `${base}-${n}`
    const target = join(home, 'workspace', id)
    const interactive = opts.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY)
    if (!opts.assumeYes) {
      if (!interactive) {
        throw new Error(`WORKSPACE_NOT_FOUND: no workspace is bound to '${cwd}'; create one with: deapth workspace new ${id} --project '${cwd}'`)
      }
      const ok = await promptConfirm(`Create workspace '${id}' bound to current directory?\n  projectDir:   ${cwd}\n  workspaceDir: ${target}\nCreate? [y/N] `)
      if (!ok) throw new Error('aborted: no workspace selected')
    }
    // Create via the booted WorkspaceRegistryService (fully consistent with the CLI `workspace new` rules)
    const { boot } = await import('@deapth/app-boot')
    let ctx: Record<string, any> | undefined
    const origOut = process.stdout.write.bind(process.stdout)
    try {
      try { (process.stdout as any).write = () => true; ctx = (await boot()) as Record<string, any> } finally { (process.stdout as any).write = origOut }
      const reg = ctx.workspaceRegistry
      if (!reg) throw new Error('workspaceRegistry service is not available')
      const rec = reg.create({ id, projectDir: cwd })
      try { reg.setLastActive(rec.id) } catch { /* ignore */ }
      return String(rec.id)
    } finally { try { ctx?.fiber?.dispose?.() } catch { /* ignore */ } }
  }

  const hit = snap.workspaces.find((w) => w.id === wanted)
  if (!hit) {
    const avail = snap.workspaces.map((w) => w.id).join(', ')
    throw new Error(`WORKSPACE_NOT_FOUND: workspace '${wanted}' not found in profile${avail ? ` (available: ${avail})` : ''}; create it with: deapth workspace new ${wanted}`)
  }
  return hit.id
}

/** Apply the workspace choice (write DEAPTH_WORKSPACE after validation). */
export async function applyWorkspaceSelection(name: string | undefined, opts: { assumeYes?: boolean; interactive?: boolean } = {}): Promise<string | undefined> {
  const wanted = (name ?? '').trim()
  if (!wanted) return undefined
  const id = await resolveWorkspaceSelection(wanted, opts)
  process.env.DEAPTH_WORKSPACE = id
  return id
}
