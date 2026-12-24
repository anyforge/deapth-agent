/**
 * skills / bundles / curator CLI subcommand implementations.
 * - skills: local service (ctx.skills) + filesystem ops (create/install/uninstall/write-file/remove-file/...)
 * - bundles: ~/.deapth/bundles/<name>.json (skill bundle: name + skills[] + description)
 * - curator: ctx.curator (clusters/archived/prune/absorb/restore)
 */

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { boot } from '@deapth/app-boot'
import type { Context } from '@deapth/cordis'
import '@deapth/skills'
import '@deapth/curator'
import { deapthHome, configGet } from './config.ts'
import { dim, green, red, yellow } from './term.ts'
import { printTable } from './table.ts'
import { panel } from './ui.ts'

const write = (s: string) => process.stdout.write(s)
const fail = (e: unknown) => { process.stderr.write(`${red('✗')} ${e instanceof Error ? e.message : String(e)}\n`) }

async function withKernel<T>(fn: (ctx: Context) => Promise<T>): Promise<T> {
  let ctx: Context | undefined
  try {
    ctx = await boot()
    try { (ctx as unknown as { gateway?: { setSink?: (f: (l: string) => void) => void } }).gateway?.setSink?.(() => undefined) } catch { /* ignore */ }
    return await fn(ctx)
  } finally {
    try { ctx?.fiber.dispose() } catch { /* ignore */ }
  }
}

function flagValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

function skillsRoot(): string {
  return join(deapthHome(), 'skills')
}

function sanitizeSkillName(raw: string): string {
  const name = raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  if (!name) throw new Error(`invalid skill name '${raw}'`)
  return name
}

function assertSafeRelative(filePath: string): string {
  const norm = filePath.replace(/^[/\\]+/, '')
  if (filePath.includes('..') || norm.split(/[\\/]/).some((p) => p === '..')) throw new Error('invalid file path (must be relative inside the skill directory)')
  return norm
}

// ── skills ──────────────────────────────────────────────────────────────────

export async function skillsCommand(args: string[]): Promise<number> {
  const sub = (args[0] ?? 'list').toLowerCase()
  const rest = args.slice(1)
  try {
    switch (sub) {
      case 'list':
      case 'ls': return await skillsList(rest)
      case 'view':
      case 'inspect': return await skillsView(rest)
      case 'search': return await skillsSearch(rest)
      case 'categories': return await skillsCategories()
      case 'browse': return await skillsBrowse(rest)
      case 'create': return await skillsCreate(rest)
      case 'install': return await skillsInstall(rest)
      case 'update': return await skillsUpdate(rest)
      case 'info': return await skillsInfo(rest)
      case 'sources': return await skillsSources()
      case 'uninstall':
      case 'remove':
      case 'rm': return await skillsUninstall(rest)
      case 'list-files':
      case 'files': return await skillsListFiles(rest)
      case 'write-file': return await skillsWriteFile(rest)
      case 'remove-file': return await skillsRemoveFile(rest)
      case 'check': return await skillsCheck(rest)
      case 'audit': return await skillsAudit(rest)
      case 'trust': return await skillsTrust(rest, true)
      case 'untrust': return await skillsTrust(rest, false)
      case 'reset': return await skillsReset(rest)
      case 'manage':
        // Legacy entry compat: delegate to admin's JSON batch operation (index.ts already intercepts before calling; backstop here)
        return 2
      default:
        process.stderr.write(`deapth skills: unknown subcommand '${sub}' (try: deapth skills --help)\n`)
        return 2
    }
  } catch (e) {
    fail(e)
    return 1
  }
}

async function skillsList(args: string[]): Promise<number> {
  const json = args.includes('--json')
  const query = args.filter((a) => !a.startsWith('-')).join(' ').trim().toLowerCase()
  return await withKernel(async (ctx) => {
    let metas = await ctx.skills.listMeta()
    if (query) metas = metas.filter((m) => `${m.name} ${m.description}`.toLowerCase().includes(query))
    metas.sort((a, b) => a.name.localeCompare(b.name))
    if (json) {
      write(JSON.stringify(metas.map((m) => ({ name: m.name, id: m.id, category: m.category, description: m.description, dir: m.dir })), null, 2) + '\n')
      return 0
    }
    if (!metas.length) return 0
    const prov = await ctx.skills.readProvenance()
    const rows = metas.map((m, i) => {
      const meta = prov[m.name]
      return [String(i + 1), m.name, m.description || '(no description)', meta?.provider ?? 'local', meta ? (meta.version ? `v${meta.version}` : 'market') : '—', m.category ? `${m.category}/${m.id}` : m.id]
    })
    printTable([
      { header: '#', align: 'right', weight: 0, maxWidth: 4 },
      { header: 'Name', weight: 0, maxWidth: 30 },
      { header: 'Description', weight: 1, maxWidth: 72 },
      { header: 'Source', weight: 0, maxWidth: 12 },
      { header: 'Trust', weight: 0, maxWidth: 12 },
      { header: 'Identifier', weight: 0, maxWidth: 30 },
    ], rows, { footer: `${metas.length} skill(s)` })
    return 0
  })
}

async function skillsView(args: string[]): Promise<number> {
  const name = args[0]
  const filePath = args[1]
  if (!name) { fail(new Error('usage: deapth skills view <name> [file_path]')); return 2 }
  return await withKernel(async (ctx) => {
    const res = await ctx.skills.loadFile(name, filePath)
    if (!res.ok) { fail(new Error(res.message ?? `skill '${name}' not found`)); return 1 }
    write(res.content ?? '')
    if (!(res.content ?? '').endsWith('\n')) write('\n')
    if (res.path) process.stderr.write(dim(`— ${res.path}\n`))
    return 0
  })
}

async function skillsSearch(args: string[]): Promise<number> {
  const json = args.includes('--json')
  const sourceArg = flagValue(args, '--source')
  const limitArg = flagValue(args, '--limit')
  const valueFlags = new Set(['--source', '--limit'])
  const query = args.filter((a, i) => !a.startsWith('-') && !valueFlags.has(args[i - 1] ?? '')).join(' ').trim()
  if (!query) { fail(new Error('usage: deapth skills search <query> [--source skillhub,modelscope,clawhub | --source all] [--limit N] [--json]')); return 2 }
  return await withKernel(async (ctx) => {
    if (!sourceArg) {
      const hits = await ctx.skills.search(query, limitArg ? Number(limitArg) || 10 : 20)
      if (json) { write(JSON.stringify(hits, null, 2) + '\n'); return 0 }
      if (!hits.length) { write(dim('no matching local skills (use --source skillhub|modelscope|clawhub to search remote markets)\n')); return 0 }
      printTable([
        { header: '#', align: 'right', weight: 0, maxWidth: 4 },
        { header: 'Name', weight: 0, maxWidth: 26 },
        { header: 'Score', align: 'right', weight: 0, maxWidth: 7 },
        { header: 'Description', weight: 1, maxWidth: 70 },
        { header: 'Identifier', weight: 0, maxWidth: 24 },
      ], hits.map((h, i) => [String(i + 1), h.name, String(h.score), h.description || '(no description)', h.category ? `${h.category}/${h.id}` : h.id]), { footer: `${hits.length} local match(es)` })
      return 0
    }
    const known = ctx.skills.marketSources().filter((x) => x.enabled && x.capabilities?.search === true).map((x) => x.id)
    const requested = sourceArg === 'all' ? known : sourceArg.split(',').map((x) => x.trim()).filter(Boolean)
    const res = await ctx.skills.marketSearch(query, { sources: requested, ...(limitArg ? { limit: Number(limitArg) || 20 } : {}) })
    if (json) { write(JSON.stringify(res, null, 2) + '\n'); return 0 }
    for (const e of res.errors) write(`${yellow('!')} ${e.source}: ${e.error}\n`)
    if (!res.hits.length) { write(dim('no matching market skills\n')); return 0 }
    printTable([
      { header: '#', align: 'right', weight: 0, maxWidth: 4 },
      { header: 'Name', weight: 0, maxWidth: 24 },
      { header: 'Description', weight: 1, maxWidth: 68 },
      { header: 'Source', weight: 0, maxWidth: 12 },
      { header: 'Trust', weight: 0, maxWidth: 12 },
      { header: 'Identifier', weight: 0, maxWidth: 34 },
    ], res.hits.map((h, i) => [String(i + 1), h.name + (h.version ? ` (v${h.version})` : '') + (h.downloads !== undefined ? ` ↓${h.downloads}` : ''), h.description || '(no description)', h.source, h.verified ? '★ verified' : (h.installed ? '✓ installed' : '—'), `${h.source}:${h.id}`]), { footer: `Install: deapth skills install <source>:<id> [--version V] [--skill name|--all] [--force]` })
    return 0
  })
}

async function skillsInfo(args: string[]): Promise<number> {
  const json = args.includes('--json')
  const spec = args.find((a, i) => !a.startsWith('-') && args[i - 1] !== '--preview')
  if (!spec || !/^[a-z_]+:.+/.test(spec)) { fail(new Error('usage: deapth skills info <source>:<id> [--json]')); return 2 }
  const source = spec.slice(0, spec.indexOf(':'))
  const id = spec.slice(spec.indexOf(':') + 1)
  const preview = flagValue(args, '--preview')
  return await withKernel(async (ctx) => {
    const d = await ctx.skills.marketDetail(source, id)
    if (json) { write(JSON.stringify(d, null, 2) + '\n'); return 0 }
    const rows: Array<[string, string]> = [
      ['Name', d.name],
      ['Source', d.source],
      ['Identifier', d.id],
      ...(d.owner ? [['Owner', d.owner] as [string, string]] : []),
      ...(d.version ? [['Version', String(d.version)] as [string, string]] : []),
      ...(d.downloads !== undefined ? [['Downloads', String(d.downloads)] as [string, string]] : []),
      ...(d.category ? [['Category', d.category] as [string, string]] : []),
      ...(d.url ? [['URL', d.url] as [string, string]] : []),
      ...(d.files?.length ? [['Files', d.files.join(', ')] as [string, string]] : []),
      ['Description', d.description || '—'],
    ]
    printTable([{ header: 'Field', weight: 0, maxWidth: 12 }, { header: 'Value', weight: 1, maxWidth: 110 }], rows)
    if (d.skillMd) write(`\n${dim('--- SKILL.md ---')}\n${preview ? d.skillMd.slice(0, Number(preview) || 4000) : d.skillMd.slice(0, 2000)}\n`)
    return 0
  })
}

async function skillsSources(): Promise<number> {
  return await withKernel(async (ctx) => {
    const rows = ctx.skills.marketSources().map((s, i) => [String(i + 1), s.id, s.enabled ? 'enabled' : 'disabled', s.capabilities ? Object.entries(s.capabilities).filter(([, v]) => v).map(([k]) => k).join(' / ') : '—', s.baseUrl ?? '—'])
    printTable([
      { header: '#', align: 'right', weight: 0, maxWidth: 4 },
      { header: 'Source', weight: 0, maxWidth: 14 },
      { header: 'Status', weight: 0, maxWidth: 10 },
      { header: 'Capabilities', weight: 0, maxWidth: 24 },
      { header: 'Base URL', weight: 1, maxWidth: 50 },
    ], rows)
    const off = ctx.skills.marketSources().filter((x) => !x.enabled)
    if (off.length) write(`\n${panel(`Disabled sources: ${off.map((x) => x.id).join(', ')}\nEnable them under skills.market.providers in ~/.deapth/config.yaml (skills_sh needs VERCEL_OIDC_TOKEN).`, { tone: 'warn', title: 'skills market' })}\n`)
    return 0
  })
}

async function skillsCategories(): Promise<number> {
  return await withKernel(async (ctx) => {
    const cats = await ctx.skills.categories()
    printTable([{ header: '#', align: 'right', weight: 0, maxWidth: 4 }, { header: 'Category', weight: 1, maxWidth: 40 }], cats.map((c, i) => [String(i + 1), c || '(top-level)']))
    return 0
  })
}

async function skillsBrowse(args: string[]): Promise<number> {
  const cat = flagValue(args, '--category')
  return await withKernel(async (ctx) => {
    const metas = (await ctx.skills.listMeta()).filter((m) => !cat || m.category === cat).sort((a, b) => a.name.localeCompare(b.name))
    if (!metas.length) { write(dim('no skills installed\n')); return 0 }
    printTable([
      { header: '#', align: 'right', weight: 0, maxWidth: 4 },
      { header: 'Name', weight: 0, maxWidth: 28 },
      { header: 'Description', weight: 1, maxWidth: 80 },
      { header: 'Identifier', weight: 0, maxWidth: 28 },
    ], metas.map((m, i) => [String(i + 1), m.name, m.description || '(no description)', m.category ? `${m.category}/${m.id}` : m.id]), { footer: `${metas.length} skill(s). Install: deapth skills install <path|url|github:owner/repo|source:id>` })
    return 0
  })
}

async function skillsCreate(args: string[]): Promise<number> {
  const nameRaw = args.find((a) => !a.startsWith('-'))
  if (!nameRaw) { fail(new Error('usage: deapth skills create <name> [--description D] [--body TEXT]')); return 2 }
  const name = sanitizeSkillName(nameRaw)
  const description = flagValue(args, '--description') ?? `Skill ${name}`
  const bodyIndex = args.indexOf('--body')
  const body = bodyIndex >= 0 ? args.slice(bodyIndex + 1).join(' ') : `# ${name}\n\nDescribe how to use this skill.`
  return await withKernel(async (ctx) => {
    const existing = await ctx.skills.resolve(name)
    if (existing) { fail(new Error(`skill '${name}' already exists (${existing.dir})`)); return 1 }
    const dir = join(skillsRoot(), name)
    mkdirSync(dir, { recursive: true })
    const content = `---\nname: ${name}\ndescription: ${description.replace(/\n/g, ' ')}\n---\n\n${body.trim()}\n`
    writeFileSync(join(dir, 'SKILL.md'), content, 'utf8')
    write(`${green('✓')} created skill '${name}' at ${dir}\n`)
    return 0
  })
}

async function skillsInstall(args: string[]): Promise<number> {
  const valueFlags = new Set(['--version', '--skill', '--source'])
  const src = args.find((a, i) => !a.startsWith('-') && !valueFlags.has(args[i - 1] ?? ''))
  if (!src) { fail(new Error('usage: deapth skills install <path|git-url|source:id> [--version V] [--skill name|--all] [--force]')); return 2 }
  const version = flagValue(args, '--version')
  const skill = flagValue(args, '--skill')
  const sourceFlag = flagValue(args, '--source')
  const all = args.includes('--all')
  const force = args.includes('--force')
  const isMarket = Boolean(sourceFlag) || /^(skillhub|modelscope|clawhub|qwenpaw|skills_sh):/.test(src)
  const isRemoteGit = /^(https?:\/\/|git@|ssh:\/\/)/.test(src) || src.startsWith('github:') || src.endsWith('.git')
  if (isMarket) {
    return await withKernel(async (ctx) => {
      const r = await ctx.skills.marketInstall(src, { ...(sourceFlag ? { source: sourceFlag } : {}), ...(version ? { version } : {}), ...(skill ? { skill } : {}), all, force })
      for (const x of r.installed) write(`${green('✓')} installed skill '${x.name}' → ${x.path} ${dim(`(${x.source}${x.version ? ` v${x.version}` : ''}${x.id ? ` ${x.id}` : ''})`)}\n`)
      return 0
    })
  }
  let sourceDir = src
  let tempDir: string | undefined
  let gitUrl: string | undefined
  try {
    let subPath = ''
    if (isRemoteGit) {
      if (src.startsWith('github:')) {
        const parts = src.slice('github:'.length).split('/').filter(Boolean)
        if (parts.length < 2) throw new Error('usage: deapth skills install github:owner/repo[/subpath]')
        gitUrl = `https://github.com/${parts[0]}/${parts[1]}`
        subPath = parts.slice(2).join('/')
      } else { gitUrl = src }
      tempDir = join(tmpdir(), `deapth-skill-clone-${Date.now().toString(36)}`)
      const r = spawnSync('git', ['clone', '--depth', '1', gitUrl, tempDir], { encoding: 'utf8' })
      if (r.status !== 0) throw new Error(`git clone failed: ${r.stderr?.trim() || r.stdout?.trim()}`)
      sourceDir = subPath ? join(tempDir, subPath) : tempDir
    }
    if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) throw new Error(`not a directory: ${sourceDir}`)
    return await withKernel(async (ctx) => {
      const metas = await ctx.skills.installFromDirectory(sourceDir, gitUrl ? { provider: 'git', id: gitUrl, url: gitUrl } : { provider: 'local', id: resolve(sourceDir) }, { ...(skill ? { skill } : {}), all, force })
      for (const x of metas) write(`${green('✓')} installed skill '${x.name}' → ${x.path}\n`)
      return 0
    })
  } finally {
    if (tempDir) { try { rmSync(tempDir, { recursive: true, force: true }) } catch { /* ignore */ } }
  }
}

async function skillsUpdate(args: string[]): Promise<number> {
  const all = args.includes('--all')
  const force = args.includes('--force')
  const names = args.filter((a) => !a.startsWith('-'))
  if (!all && !names.length) { fail(new Error('usage: deapth skills update <name...> | --all [--force]')); return 2 }
  return await withKernel(async (ctx) => {
    const r = await ctx.skills.marketUpdate({ ...(all ? { all: true } : { names }), force })
    for (const x of r.updated) write(`${green('✓')} updated '${x.name}' → ${x.path}${x.version ? dim(` (v${x.version})`) : ''}\n`)
    for (const x of r.skipped) write(`${yellow('•')} skipped '${x.name}': ${x.reason}\n`)
    for (const x of r.failed) write(`${red('✗')} failed '${x.name}': ${x.error}\n`)
    return r.failed.length ? 1 : 0
  })
}

async function skillsUninstall(args: string[]): Promise<number> {
  const name = args[0]
  if (!name) { fail(new Error('usage: deapth skills uninstall <name>')); return 2 }
  return await withKernel(async (ctx) => {
    const meta = await ctx.skills.resolve(name)
    if (!meta) { fail(new Error(`skill '${name}' not found`)); return 1 }
    const root = resolve(ctx.skills.root)
    const dir = resolve(meta.dir)
    if (!dir.startsWith(root + '/') && dir !== root) throw new Error(`refusing to delete outside skills root: ${dir}`)
    rmSync(dir, { recursive: true, force: true })
    await ctx.skills.forgetProvenance(name).catch(() => undefined)
    write(`${green('✓')} removed skill '${name}' (${dir})\n`)
    return 0
  })
}

async function skillsListFiles(args: string[]): Promise<number> {
  const name = args[0]
  if (!name) { fail(new Error('usage: deapth skills list-files <name>')); return 2 }
  return await withKernel(async (ctx) => {
    const res = await ctx.skills.listFiles(name)
    if (!res.ok) { fail(new Error(res.message ?? `skill '${name}' not found`)); return 1 }
    for (const f of res.files) write(`${f}\n`)
    return 0
  })
}

async function skillsWriteFile(args: string[]): Promise<number> {
  const [name, filePath, ...contentParts] = args
  if (!name || !filePath) { fail(new Error('usage: deapth skills write-file <name> <file_path> <content>')); return 2 }
  const content = contentParts.join(' ')
  const rel = assertSafeRelative(filePath)
  return await withKernel(async (ctx) => {
    const meta = await ctx.skills.resolve(name)
    if (!meta) { fail(new Error(`skill '${name}' not found`)); return 1 }
    const target = join(meta.dir, rel)
    mkdirSync(join(target, '..'), { recursive: true })
    writeFileSync(target, content, 'utf8')
    write(`${green('✓')} wrote ${rel} in skill '${name}'\n`)
    return 0
  })
}

async function skillsRemoveFile(args: string[]): Promise<number> {
  const [name, filePath] = args
  if (!name || !filePath) { fail(new Error('usage: deapth skills remove-file <name> <file_path>')); return 2 }
  const rel = assertSafeRelative(filePath)
  if (rel === 'SKILL.md') { fail(new Error('refusing to remove SKILL.md (use `deapth skills uninstall` or edit it instead)')); return 1 }
  return await withKernel(async (ctx) => {
    const meta = await ctx.skills.resolve(name)
    if (!meta) { fail(new Error(`skill '${name}' not found`)); return 1 }
    const target = join(meta.dir, rel)
    if (!existsSync(target)) { fail(new Error(`file not found: ${rel}`)); return 1 }
    rmSync(target, { force: true })
    write(`${green('✓')} removed ${rel} from skill '${name}'\n`)
    return 0
  })
}

async function skillsCheck(args: string[]): Promise<number> {
  const json = args.includes('--json')
  return await withKernel(async (ctx) => {
    const metas = await ctx.skills.listMeta()
    const issues: Array<{ name: string; issue: string }> = []
    const seen = new Map<string, string>()
    for (const m of metas) {
      if (!m.description) issues.push({ name: m.name, issue: 'missing description in frontmatter' })
      if (!m.frontmatterName) issues.push({ name: m.name, issue: 'missing name in frontmatter' })
      if (seen.has(m.name)) issues.push({ name: m.name, issue: `duplicate skill name (also at ${seen.get(m.name)})` })
      seen.set(m.name, m.dir)
    }
    if (json) { write(JSON.stringify({ skills: metas.length, issues }, null, 2) + '\n'); return issues.length ? 1 : 0 }
    write(`${boldSafe('skills check')}: ${metas.length} skill(s), ${issues.length} issue(s)\n`)
    if (issues.length) printTable([{ header: '#', align: 'right', weight: 0, maxWidth: 4 }, { header: 'Name', weight: 0, maxWidth: 28 }, { header: 'Issue', weight: 1, maxWidth: 80 }], issues.map((x, i) => [String(i + 1), x.name, x.issue]))
    return issues.length ? 1 : 0
  })
}

function boldSafe(s: string): string { return s }

async function skillsAudit(args: string[]): Promise<number> {
  const json = args.includes('--json')
  return await withKernel(async (ctx) => {
    const metas = await ctx.skills.listMeta()
    const rows = metas.map((m) => ({
      name: m.name, category: m.category, dir: m.dir, description: m.description,
      bytes: (() => { try { return statSync(join(m.dir, 'SKILL.md')).size } catch { return 0 } })(),
    })).sort((a, b) => a.name.localeCompare(b.name))
    if (json) { write(JSON.stringify(rows, null, 2) + '\n'); return 0 }
    printTable([
      { header: '#', align: 'right', weight: 0, maxWidth: 4 },
      { header: 'Name', weight: 0, maxWidth: 28 },
      { header: 'Size', align: 'right', weight: 0, maxWidth: 9 },
      { header: 'Category', weight: 0, maxWidth: 14 },
      { header: 'Path', weight: 1, maxWidth: 60 },
    ], rows.map((r, i) => [String(i + 1), r.name, `${r.bytes} B`, r.category || '—', r.dir]), { footer: `${rows.length} skill(s)` })
    return 0
  })
}

function trustFile(): string { return join(deapthHome(), 'states', 'skills-trust.json') }
function readTrust(): Array<{ path: string; at: number }> {
  try { const d = JSON.parse(readFileSync(trustFile(), 'utf8')) as { trusted?: Array<{ path?: string; at?: number }> }; return (d.trusted ?? []).filter((x) => typeof x?.path === 'string').map((x) => ({ path: String(x.path), at: Number(x.at ?? 0) })) } catch { return [] }
}
function writeTrust(list: Array<{ path: string; at: number }>): void {
  mkdirSync(join(deapthHome(), 'states'), { recursive: true })
  writeFileSync(trustFile(), JSON.stringify({ version: 1, trusted: list }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
}

async function skillsTrust(args: string[], trust: boolean): Promise<number> {
  const p = args[0]
  if (!p) { fail(new Error(`usage: deapth skills ${trust ? 'trust' : 'untrust'} <path>`)); return 2 }
  let target = resolve(p)
  try {
    const st = statSync(target)
    if (st.isFile() && basename(target).toLowerCase() === 'skill.md') target = resolve(target, '..')
  } catch { fail(new Error(`path not found: ${p}`)); return 1 }
  let list = readTrust()
  if (trust) {
    if (!existsSync(target)) { fail(new Error(`path not found: ${p}`)); return 1 }
    if (!list.some((x) => x.path === target)) list.push({ path: target, at: Date.now() })
    writeTrust(list)
    write(`${green('✓')} trusted project skill root: ${target}\n`)
    write(dim('restart TUI/gateway (or next boot) to load skills from this root as native project skills\n'))
    return 0
  }
  const before = list.length
  list = list.filter((x) => x.path !== target)
  writeTrust(list)
  write(`${list.length !== before ? green('✓') + ' untrusted' : dim('not trusted:')} ${target}\n`)
  return 0
}

async function skillsReset(args: string[]): Promise<number> {
  const name = args[0]
  if (!name) { fail(new Error('usage: deapth skills reset <name>')); return 2 }
  // Find the same-named directory among the repo's built-in skills and restore it (overwriting the local copy); only report no baseline if not found
  const roots = [join(process.cwd(), 'skills'), join(resolve(import.meta.dirname, '../../../'), 'skills')]
  const findDir = (dir: string, depth = 0): string | null => {
    if (depth > 3 || !existsSync(dir)) return null
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue
      const full = join(dir, e.name)
      if (e.name === name && existsSync(join(full, 'SKILL.md'))) return full
      const hit = findDir(full, depth + 1)
      if (hit) return hit
    }
    return null
  }
  let bundled: string | null = null
  for (const r of roots) { bundled = findDir(r); if (bundled) break }
  if (!bundled) { fail(new Error(`skill '${name}' has no bundled baseline to reset`)); return 1 }
  const target = join(deapthHome(), 'skills', name)
  rmSync(target, { recursive: true, force: true })
  cpSync(bundled, target, { recursive: true })
  write(`${green('✓')} reset skill '${name}' from bundled baseline\n`)
  return 0
}

// ── bundles（~/.deapth/bundles/<name>.json） ───────────────────────────────────

interface BundleDoc { name: string; description?: string; skills: string[] }

function bundlesDir(): string { return join(deapthHome(), 'bundles') }

function loadBundles(): BundleDoc[] {
  const dir = bundlesDir()
  if (!existsSync(dir)) return []
  const out: BundleDoc[] = []
  for (const f of readdirSync(dir).sort()) {
    if (!f.endsWith('.json')) continue
    try {
      const doc = JSON.parse(readFileSync(join(dir, f), 'utf8')) as BundleDoc
      if (doc && typeof doc.name === 'string' && Array.isArray(doc.skills)) out.push(doc)
    } catch { /* skip bad file */ }
  }
  return out
}

export async function bundlesCommand(args: string[]): Promise<number> {
  const sub = args[0] ?? 'list'
  const rest = args.slice(1)
  try {
    if (sub === 'list' || sub === 'ls') {
      const rows = loadBundles()
      if (rest.includes('--json')) { write(JSON.stringify(rows, null, 2) + '\n'); return 0 }
      if (!rows.length) { write(dim(`no skill bundles (${bundlesDir()})\n`)); return 0 }
      printTable([
        { header: '#', align: 'right', weight: 0, maxWidth: 4 },
        { header: 'Name', weight: 0, maxWidth: 22 },
        { header: 'Skills', weight: 0, maxWidth: 40 },
        { header: 'Description', weight: 1, maxWidth: 50 },
      ], rows.map((b, i) => [String(i + 1), b.name, b.skills.join(', '), b.description || '—']), { footer: `${rows.length} bundle(s)` })
      return 0
    }
    if (sub === 'show') {
      const name = rest[0]
      if (!name) { fail(new Error('usage: deapth bundles show <name>')); return 2 }
      const b = loadBundles().find((x) => x.name === name)
      if (!b) { fail(new Error(`bundle '${name}' not found`)); return 1 }
      write(`${b.name}\n  skills: ${b.skills.join(', ')}\n  description: ${b.description ?? ''}\n`)
      return 0
    }
    if (sub === 'create') {
      const name = rest[0]
      const skills = rest.slice(1).filter((a) => !a.startsWith('--'))
      if (!name || !skills.length) { fail(new Error('usage: deapth bundles create <name> <skill...>')); return 2 }
      mkdirSync(bundlesDir(), { recursive: true })
      const doc: BundleDoc = { name, skills }
      writeFileSync(join(bundlesDir(), `${name}.json`), JSON.stringify(doc, null, 2) + '\n', 'utf8')
      write(`${green('✓')} created bundle '${name}' (${skills.length} skills)\n`)
      return 0
    }
    if (sub === 'delete' || sub === 'rm') {
      const name = rest[0]
      if (!name) { fail(new Error('usage: deapth bundles delete <name>')); return 2 }
      const file = join(bundlesDir(), `${name}.json`)
      if (!existsSync(file)) { fail(new Error(`bundle '${name}' not found`)); return 1 }
      rmSync(file, { force: true })
      write(`${green('✓')} deleted bundle '${name}'\n`)
      return 0
    }
    if (sub === 'reload') {
      write(`reloaded ${loadBundles().length} bundle(s) from ${bundlesDir()}\n`)
      return 0
    }
    process.stderr.write(`deapth bundles: unknown subcommand '${sub}' (try: deapth bundles --help)\n`)
    return 2
  } catch (e) {
    fail(e)
    return 1
  }
}

// ── curator ─────────────────────────────────────────────────────────────────

export async function curatorCommand(args: string[]): Promise<number> {
  const sub = args[0] ?? 'status'
  const rest = args.slice(1)
  try {
    switch (sub) {
      case 'status': return await curatorStatus()
      case 'clusters': return await curatorClusters()
      case 'archived': return await curatorArchived()
      case 'restore': {
        const name = rest[0]
        if (!name) { fail(new Error('usage: deapth curator restore <name>')); return 2 }
        return await withKernel(async (ctx) => {
          const r = await ctx.curator.restore(name)
          if (!r) { fail(new Error(`skill '${name}' is not archived`)); return 1 }
          write(`${green('✓')} restored '${name}'\n`)
          return 0
        })
      }
      case 'prune': {
        const name = rest[0]
        if (!name) { fail(new Error('usage: deapth curator prune <name> [reason]')); return 2 }
        return await withKernel(async (ctx) => {
          await ctx.curator.prune(name, rest.slice(1).join(' '))
          write(`${green('✓')} archived '${name}'\n`)
          return 0
        })
      }
      case 'absorb': {
        const [name, into] = rest
        if (!name || !into) { fail(new Error('usage: deapth curator absorb <name> <into> [reason]')); return 2 }
        return await withKernel(async (ctx) => {
          await ctx.curator.absorb(name, into, rest.slice(2).join(' '))
          write(`${green('✓')} absorbed '${name}' into '${into}'\n`)
          return 0
        })
      }
      default:
        process.stderr.write(`deapth curator: unknown subcommand '${sub}' (try: deapth curator --help)\n`)
        return 2
    }
  } catch (e) {
    fail(e)
    return 1
  }
}

async function curatorStatus(): Promise<number> {
  return await withKernel(async (ctx) => {
    const clusters = await ctx.curator.findClusters(2)
    const archived = await ctx.curator.listArchived()
    write(`curator: ${clusters.length} merge candidate cluster(s), ${archived.length} archived skill(s)\n`)
    for (const c of clusters) {
      const names = (c as unknown as { names?: string[]; members?: string[] }).names ?? (c as unknown as { members?: string[] }).members ?? []
      write(`  cluster: ${names.join(', ') || JSON.stringify(c).slice(0, 120)}\n`)
    }
    return 0
  })
}

async function curatorClusters(): Promise<number> {
  return await withKernel(async (ctx) => {
    const clusters = await ctx.curator.findClusters(2)
    if (!clusters.length) { write(dim('no merge candidates\n')); return 0 }
    for (const c of clusters) write(JSON.stringify(c) + '\n')
    return 0
  })
}

async function curatorArchived(): Promise<number> {
  return await withKernel(async (ctx) => {
    const rows = await ctx.curator.listArchived()
    if (!rows.length) { write(dim('no archived skills\n')); return 0 }
    for (const r of rows) write(JSON.stringify(r) + '\n')
    return 0
  })
}

// unused import guard
void configGet
