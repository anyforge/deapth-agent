/**
 * Two tools: session recall + skill management (adapted from Hermes).
 * - session_search: adapted from Hermes `tools/session_search_tool.py`, simplified underneath to call
 *   the existing `ctx.sessionQuery.search(query, limit)` (deapth's session-query package, FTS5).
 * - skill_manage: adapted from Hermes `tools/skill_manager_tool.py`, directly reads/writes the skill dir's
 *   SKILL.md via node:fs (frontmatter via minimal YAML extraction), batch operations atomic-rolled-back.
 */
import { Context, Service } from '@deapth/cordis'
import type { ToolDefinition } from '@deapth/tools'
// side-effect import: load the `ctx.sessionQuery` module augmentation
import '@deapth/session-query'
import '@deapth/approval'
import type { SessionSearchHit } from '@deapth/session-query'
import { access, mkdir, readFile, writeFile, rm, readdir, rmdir, rename } from 'node:fs/promises'
import { join, dirname, basename } from 'node:path'
import { withFileLock } from '@deapth/shared/file-lock'

// ---------------------------------------------------------------------------
// shared constants & validation (adapted from Hermes skill_manager_tool.py)
// ---------------------------------------------------------------------------

const MAX_NAME_LENGTH = 64
const MAX_DESCRIPTION_LENGTH = 1024
const MAX_SKILL_CONTENT_CHARS = 100_000
const MAX_SKILL_FILE_BYTES = 1_048_576 // 1 MiB per supporting file
const ALLOWED_SUBDIRS = new Set(['references', 'templates', 'scripts', 'assets'])
const VALID_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/ // filesystem-safe, URL-friendly

function clampInt(value: unknown, dflt: number, lo: number, hi: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  if (!Number.isFinite(n)) return dflt
  return Math.max(lo, Math.min(Math.trunc(n), hi))
}

async function exists(p: string): Promise<boolean> {
  try { await access(p); return true } catch { return false }
}

/** Minimal YAML frontmatter extraction: `---\n key: value ... \n---\n body`. */
function parseFrontmatter(content: string): { data: Record<string, string>; body: string } | null {
  const text = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n') // tolerate UTF-8 BOM
  if (!text.startsWith('---\n')) return null
  const end = text.indexOf('\n---\n', 3)
  if (end < 0) return null
  const fm = text.slice(4, end) // skip the leading `---\n`
  const body = text.slice(end + 5) // skip `\n---\n`
  const data: Record<string, string> = {}
  for (const line of fm.split('\n')) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim()
    let value = line.slice(idx + 1).trim()
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1)
    }
    data[key] = value
  }
  return { data, body }
}

// ---------------------------------------------------------------------------
// skill_manage validation & file operations
// ---------------------------------------------------------------------------

function validateName(name: string): string | null {
  if (!name) return 'Skill name is required.'
  if (name.length > MAX_NAME_LENGTH) return `Skill name exceeds ${MAX_NAME_LENGTH} characters.`
  return VALID_NAME_RE.test(name) ? null
    : `Invalid skill name '${name}'. Use lowercase letters, numbers, hyphens, dots, and underscores. Must start with a letter or digit.`
}

function validateCategory(category: unknown): string | null {
  if (category == null || (typeof category === 'string' && !category.trim())) return null
  if (typeof category !== 'string') return 'Category must be a string.'
  const c = category.trim()
  if (c.includes('/') || c.includes('\\')) return `Invalid category '${c}'. Categories must be a single directory name.`
  if (c.length > MAX_NAME_LENGTH) return `Category exceeds ${MAX_NAME_LENGTH} characters.`
  return VALID_NAME_RE.test(c) ? null : `Invalid category '${c}'. Use lowercase letters, numbers, hyphens, dots, and underscores.`
}

function validateFrontmatter(content: string): string | null {
  if (!content.trim()) return 'Content cannot be empty.'
  const text = content.replace(/^\uFEFF/, '')
  if (!text.startsWith('---')) return 'SKILL.md must start with YAML frontmatter (---).'
  const parsed = parseFrontmatter(text)
  if (!parsed) return "SKILL.md frontmatter is not closed. Ensure you have a closing '---' line."
  for (const field of ['name', 'description']) {
    if (!(field in parsed.data)) return `Frontmatter must include '${field}' field.`
  }
  const desc = parsed.data.description
  if (desc.length > MAX_DESCRIPTION_LENGTH) return `Description exceeds ${MAX_DESCRIPTION_LENGTH} characters.`
  if (!parsed.body.trim()) return 'SKILL.md must have content after the frontmatter (instructions, procedures, etc.).'
  return null
}

function validateContentSize(content: string, label = 'SKILL.md'): string | null {
  if (content.length > MAX_SKILL_CONTENT_CHARS) {
    return `${label} content is ${content.length} characters (limit: ${MAX_SKILL_CONTENT_CHARS}). Consider splitting into references/ or templates/.`
  }
  return null
}

function validateFilePath(filePath: string): string | null {
  if (!filePath) return 'file_path is required.'
  if (filePath.includes('..')) return "Path traversal ('..') is not allowed."
  const parts = filePath.split('/').filter(Boolean)
  if (parts[parts.length - 1] === 'SKILL.md' && parts.length <= 2) return null // root SKILL.md
  if (!parts[0] || !ALLOWED_SUBDIRS.has(parts[0])) {
    return `File must be under one of: ${[...ALLOWED_SUBDIRS].sort().join(', ')}. Got: '${filePath}'`
  }
  if (parts.length < 2) return `Provide a file path, not just a directory. Example: '${parts[0]}/myfile.md'`
  return null
}

async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  let entries
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...(await listFiles(p)))
    else out.push(p)
  }
  return out
}

/** Locate the skill dir by dir name or `category/name` (a simplified version adapted from Hermes `_find_skill`). */
async function findSkillDir(root: string, name: string): Promise<string | null> {
  if (name.includes('/') || name.includes('\\')) {
    const p = join(root, name)
    return (await exists(join(p, 'SKILL.md'))) ? p : null
  }
  const direct = join(root, name)
  if (await exists(join(direct, 'SKILL.md'))) return direct
  let entries
  try { entries = await readdir(root, { withFileTypes: true }) } catch { return null }
  for (const e of entries) {
    if (!e.isDirectory()) continue
    const nested = join(root, e.name, name)
    if (await exists(join(nested, 'SKILL.md'))) return nested
  }
  return null
}

/** Transaction snapshot: record each affected file's original content plus newly-created dirs, rolling back on failure. */
interface SnapshotEntry { abs: string; existed: boolean; content?: string }

async function captureFile(abs: string, snapshots: SnapshotEntry[]): Promise<void> {
  try {
    snapshots.push({ abs, existed: true, content: await readFile(abs, 'utf8') })
  } catch {
    snapshots.push({ abs, existed: false })
  }
}

async function captureDir(abs: string, snapshots: SnapshotEntry[]): Promise<void> {
  for (const f of await listFiles(abs)) {
    snapshots.push({ abs: f, existed: true, content: await readFile(f, 'utf8').catch(() => '') })
  }
}

/** Record only dirs newly created this time (rmdir empty dirs on rollback, leave existing content untouched). */
async function ensureDir(dir: string, createdDirs: string[]): Promise<void> {
  const missing: string[] = []
  let p = dir
  while (p && !(await exists(p))) {
    missing.push(p)
    const parent = dirname(p)
    if (parent === p) break
    p = parent
  }
  if (missing.length) await mkdir(dir, { recursive: true })
  createdDirs.push(...missing)
}

async function rollback(snapshots: SnapshotEntry[], createdDirs: string[]): Promise<void> {
  for (const s of snapshots.reverse()) {
    try {
      if (s.existed) {
        await mkdir(dirname(s.abs), { recursive: true })
        await writeFile(s.abs, s.content ?? '', 'utf8')
      } else {
        await rm(s.abs, { force: true })
      }
    } catch { /* best-effort rollback */ }
  }
  for (const d of createdDirs.reverse()) {
    try { await rmdir(d) } catch { /* keep if non-empty */ }
  }
}

interface SkillOp { name: string; action: string; [key: string]: unknown }

// ---------------------------------------------------------------------------
// toolset service: build and register session_search / skill_manage
// ---------------------------------------------------------------------------

export class RecallToolsService extends Service {
  static inject = ['tools', 'sessionQuery'] as const

  private readonly skillsDir: string
  private readonly writeApproval: boolean

  constructor(ctx: Context, config: { skillsDir: string; writeApproval?: boolean }) {
    super(ctx, 'recallTools')
    // skillsDir must match @deapth/skills SkillsService's `config.dir` (adapted from Hermes skills.create_dir)
    this.skillsDir = config.skillsDir
    this.writeApproval = config.writeApproval === true

    const sessionSearch: ToolDefinition = {
      name: 'session_search',
      description:
        'Search past conversations with full-text search (FTS5). ' +
        'Shapes: `query` = discovery (matching messages with session_id, matched_role, match_message_id, snippet, link); ' +
        '`query` + `session_id` = search inside that session. ' +
        'Browse/read/scroll shapes are not supported in this runtime and return an explicit unsupported error. ' +
        'Results are actual DB messages, no LLM. ' +
        'Searches conversation history ONLY — when the user gave a direct source (URL, file, contact, live system), ' +
        "inspect that first; never conclude 'not found' from history alone. Use for questions about past " +
        "conversations: 'what did we do about X', 'where did we leave Y'. When referring the user to a session, " +
        'write its `link` value verbatim inline (it renders as a titled link).',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description:
              'Search query (discovery shape). Keywords, phrases, or boolean expressions to find in past sessions. ' +
              "With session_id, searches inside that session. Omit to get an explicit unsupported error (browse shape is not supported).",
          },
          limit: {
            type: 'integer',
            description: 'Max results to return (default 3 discovery / 10 browse; capped at 10).',
            maximum: 10,
          },
          session_id: {
            type: 'string',
            description: 'Optional session id to restrict the search to one session.',
          },
          role_filter: {
            type: 'string',
            description:
              "Optional. Comma-separated roles to include. Defaults to 'user,assistant' (tool output is usually noise). " +
              "Pass 'user,assistant,tool' to include tool output or 'tool' to search tool output only.",
          },
        },
        required: [],
      },
      execute: async (rawArgs: unknown): Promise<Record<string, unknown>> => {
        const args = (rawArgs ?? {}) as Record<string, unknown>
        const query = typeof args.query === 'string' ? args.query.trim() : ''
        const hasQuery = query.length > 0
        const sessionId = typeof args.session_id === 'string' && args.session_id.trim() ? args.session_id.trim() : null
        const limit = clampInt(args.limit, hasQuery ? 3 : 10, 1, 10)
        const parseRoles = (raw: unknown): Set<string> | null => {
          if (typeof raw !== 'string' || !raw.trim()) return null
          const out = new Set<string>()
          for (const r of raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
            if (r === 'user' || r === 'assistant' || r === 'tool') out.add(r)
          }
          return out.size ? out : null
        }
        // by default only look at conversation messages (user/assistant); an explicit role_filter can include tool (or search tool only).
        const roles = parseRoles(args.role_filter) ?? new Set(['user', 'assistant'])
        const roleOf = (type: string): string => {
          const low = type.toLowerCase()
          if (low.startsWith('tool/') || low === 'tool' || low.startsWith('tool_')) return 'tool'
          if (low.startsWith('user/') || low === 'user') return 'user'
          if (low.startsWith('assistant/') || low === 'assistant') return 'assistant'
          return low
        }

        if (hasQuery) {
          const hits = this.ctx.sessionQuery.search(query, 300) // over-fetch for role/session filtering
          let filtered: SessionSearchHit[] = hits
          if (sessionId) filtered = filtered.filter((h) => h.sessionId === sessionId)
          filtered = filtered.filter((h) => roles.has(roleOf(h.type)))
          filtered = filtered.slice(0, limit)
          const results = filtered.map((h) => ({
            session_id: h.sessionId,
            matched_role: h.type,
            match_message_id: h.seq,
            snippet: h.text.slice(0, 300),
            link: `@session:${h.sessionId}`,
          }))
          return {
            success: true,
            mode: sessionId ? 'search_session' : 'discover',
            query,
            count: results.length,
            results,
            link_hint:
              'When referring the user to a session, write its `link` value verbatim inline mid-sentence ' +
              '— never as markdown or in backticks.',
          }
        }
        return {
          success: false,
          message:
            'session_search currently supports only query-based search (discovery, or query + session_id). ' +
            'Browse/read/scroll shapes are not supported in this runtime. Pass query= to search.',
        }
      },
    }

    const skillManage: ToolDefinition = {
      name: 'skill_manage',
      description:
        'Create, update, rename, list or delete skills: your procedural memory for recurring tasks. The operations apply ' +
        'atomically — any failure rolls every touched skill back. Ops: create (lands in the profile\'s skills ' +
        'directory or configured skills.create_dir; must precede that skill\'s other ops), patch (targeted ' +
        'old_string/new_string fix — preferred), write_file/remove_file (supporting files), delete (sole op only). ' +
        'Existing skills are modified wherever they live. Description: one short sentence, ' +
        "'Use when <trigger>. <behavior>.', never the category name (the index shows it). Write lessons, not logs: " +
        'imperative rule + why, no PR numbers/dates/incident narration, one rule per lesson, references/ named by ' +
        'topic (extend before adding). skill_view() shows format conventions.',
      parameters: {
        type: 'object',
        properties: {
          operations: {
            type: 'array',
            description:
              'Ordered ops (a single edit is a list of one); each names its target skill (lowercase, hyphens/underscores, ' +
              "max 64 chars). Each action is its own shape; another action's text slot is invalid.",
            items: {
              description: 'One skill operation object; the action field selects the allowed shape.',
              anyOf: [
                {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    name: { type: 'string', description: 'Skill id (lowercase letters, digits, hyphens/dots/underscores; max 64 chars)' },
                    action: { type: 'string', enum: ['create'], description: 'Skill operation kind: create' },
                    content: { type: 'string', description: 'Full SKILL.md text (YAML frontmatter + markdown body).' },
                    category: { type: 'string', description: "Optional category subdir (e.g. 'devops')." },
                  },
                  required: ['name', 'action', 'content'],
                },
                {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    name: { type: 'string', description: 'Skill id (lowercase letters, digits, hyphens/dots/underscores; max 64 chars)' },
                    action: { type: 'string', enum: ['patch'], description: 'Skill operation kind: patch' },
                    old_string: { type: 'string', description: 'Text to find (same matching semantics as the patch tool).' },
                    new_string: { type: 'string', description: 'Replacement; empty string deletes the match.' },
                    replace_all: { type: 'boolean', description: 'Replace all occurrences.', default: false },
                    file_path: { type: 'string', description: "Optional supporting file (write_file's shape); default SKILL.md." },
                  },
                  required: ['name', 'action', 'old_string', 'new_string'],
                },
                {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    name: { type: 'string', description: 'Skill id (lowercase letters, digits, hyphens/dots/underscores; max 64 chars)' },
                    action: { type: 'string', enum: ['patch'], description: 'Skill operation kind: patch' },
                    content: {
                      type: 'string',
                      description: 'Full SKILL.md rewrite (REPLACES the whole file; last resort — read it via skill_view() first).',
                    },
                  },
                  required: ['name', 'action', 'content'],
                },
                {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    name: { type: 'string', description: 'Skill id (lowercase letters, digits, hyphens/dots/underscores; max 64 chars)' },
                    action: { type: 'string', enum: ['write_file'], description: 'Skill operation kind: write_file' },
                    file_path: {
                      type: 'string',
                      description:
                        "Path RELATIVE to the skill's own directory, e.g. 'references/api.md' — no leading slash, never absolute; " +
                        'first segment references/, templates/, scripts/, or assets/.',
                    },
                    file_content: { type: 'string', description: 'Full text of the supporting file.' },
                  },
                  required: ['name', 'action', 'file_path', 'file_content'],
                },
                {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    name: { type: 'string', description: 'Skill id (lowercase letters, digits, hyphens/dots/underscores; max 64 chars)' },
                    action: { type: 'string', enum: ['remove_file'], description: 'Skill operation kind: remove_file' },
                    file_path: { type: 'string', description: "Supporting file (write_file's shape)." },
                  },
                  required: ['name', 'action', 'file_path'],
                },
                {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    name: { type: 'string', description: 'Skill id (lowercase letters, digits, hyphens/dots/underscores; max 64 chars)' },
                    action: { type: 'string', enum: ['delete'], description: 'Skill operation kind: delete' },
                    absorbed_into: {
                      type: 'string',
                      description: 'Curator consolidation only: umbrella skill that absorbed this one (must exist).',
                    },
                  },
                  required: ['name', 'action'],
                },
                {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    name: { type: 'string', description: 'Skill id (lowercase letters, digits, hyphens/dots/underscores; max 64 chars)' },
                    action: { type: 'string', enum: ['rename'], description: 'Skill operation kind: rename' },
                    new_name: { type: 'string', description: 'New skill id (lowercase letters, numbers, hyphens, dots, underscores).' },
                    category: { type: 'string', description: 'Optional new category subdir; omit to keep the current category.' },
                  },
                  required: ['name', 'action', 'new_name'],
                },
                {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    name: { type: 'string', description: 'Skill id (lowercase letters, digits, hyphens/dots/underscores; max 64 chars)' },
                    action: { type: 'string', enum: ['list_files'], description: 'Skill operation kind: list_files' },
                  },
                  required: ['name', 'action'],
                },
              ],
            },
          },
        },
        required: ['operations'],
      },
      execute: async (rawArgs: unknown, context: { sessionId?: string; unattended?: 'cron' | 'single_query' | 'platform' } = {}): Promise<Record<string, unknown>> => {
        const args = (rawArgs ?? {}) as { operations?: SkillOp[] }
        const ops = Array.isArray(args.operations) ? args.operations : []
        if (!ops.length) return { success: false, message: 'operations is required and must be a non-empty array.' }
        if (this.writeApproval) {
          const writes = ops.filter(op => String(op?.action ?? '') !== 'read' && String(op?.action ?? '') !== 'list_files')
          if (writes.length) {
            const approval = (this.ctx as unknown as { approval?: { requestToolApproval?: (tool: string, reason: string, opts: Record<string, unknown>) => Promise<{ approved: boolean; approvalPending?: boolean; requestId?: string; patternKey?: string; message?: string | null }>; waitForApproval?: (sessionKey: string, requestId: string, patternKey: string) => Promise<boolean> } }).approval
            if (approval?.requestToolApproval) {
              const sessionKey = context.sessionId ?? ''
              const verdict = await approval.requestToolApproval('skill_manage', `skills.write_approval: modify ${writes.map(x => `${String(x.action)} ${String(x.name ?? x.from ?? '')}`).join(', ').slice(0, 200)}`, { sessionKey, gateway: true, ...(context.unattended ? { unattended: true, unattendedKind: context.unattended } : {}) })
              if (verdict.approvalPending) {
                // Wait for the user's card verdict (previously the gate bailed and the card stayed orphaned).
                const ok = await approval.waitForApproval?.(sessionKey, verdict.requestId ?? '', verdict.patternKey ?? '')
                if (!ok) return { success: false, message: 'Blocked: skill write approval was denied or timed out.' }
              } else if (!verdict.approved) {
                return { success: false, message: verdict.message || 'Blocked by skills.write_approval approval gate.' }
              }
            }
          }
        }

        const snapshots: SnapshotEntry[] = []
        const createdDirs: string[] = []
        const applied: string[] = []
        // cross-process skill write lock (adapted from Hermes skills/.locks): exclusive during atomic batch-op execution
        return await withFileLock(join(this.skillsDir, '.locks', 'skill-manage.lock'), async () => {
        try {
          for (const op of ops) {
            const name = typeof op.name === 'string' ? op.name : ''
            const action = op.action
            // validate the name: create uses the full name, others allow `category/name` (adapted from Hermes: non-create validates basename only)
            const nameErr = validateName(action === 'create' ? name : basename(name))
            if (nameErr) throw new Error(nameErr)

            switch (action) {
              case 'create': {
                const content = typeof op.content === 'string' ? op.content : ''
                const catErr = validateCategory(op.category)
                if (catErr) throw new Error(catErr)
                const fmErr = validateFrontmatter(content) || validateContentSize(content)
                if (fmErr) throw new Error(fmErr)
                const dir = join(this.skillsDir, typeof op.category === 'string' && op.category.trim() ? op.category.trim() : '', name)
                if (await exists(join(dir, 'SKILL.md'))) throw new Error(`A skill named '${name}' already exists.`)
                await ensureDir(dir, createdDirs)
                const target = join(dir, 'SKILL.md')
                await captureFile(target, snapshots)
                await writeFile(target, content, 'utf8')
                applied.push(`create ${name}`)
                break
              }
              case 'patch': {
                const content = typeof op.content === 'string' ? op.content : ''
                const oldString = typeof op.old_string === 'string' ? op.old_string : ''
                const newString = typeof op.new_string === 'string' ? op.new_string : ''
                if (content && (oldString || newString !== '')) throw new Error('Use old_string/new_string OR content, not both.')
                const dir = await findSkillDir(this.skillsDir, name)
                if (!dir) throw new Error(`Skill '${name}' not found. Use skills_list() to see available skills.`)
                const filePath = typeof op.file_path === 'string' && op.file_path ? op.file_path : 'SKILL.md'
                const target = join(dir, filePath)
                if (filePath !== 'SKILL.md') {
                  const pErr = validateFilePath(filePath)
                  if (pErr) throw new Error(pErr)
                }
                if (!(await exists(target))) throw new Error(`File not found: ${filePath}`)
                await captureFile(target, snapshots)
                const before = await readFile(target, 'utf8')
                let after: string
                if (content) {
                  after = content
                } else {
                  if (!oldString) throw new Error('patch requires old_string.')
                  const occurrences = before.split(oldString).length - 1
                  if (occurrences === 0) throw new Error(`old_string not found in ${filePath}.`)
                  const replaceAll = op.replace_all === true
                  if (!replaceAll && occurrences > 1) {
                    throw new Error(`old_string is not unique (${occurrences} matches); pass replace_all=true or add context.`)
                  }
                  after = replaceAll ? before.split(oldString).join(newString) : before.replace(oldString, newString)
                }
                const sizeErr = validateContentSize(after, filePath)
                if (sizeErr) throw new Error(sizeErr)
                if (filePath === 'SKILL.md') {
                  const fmErr = validateFrontmatter(after)
                  if (fmErr) throw new Error(`Patch would break SKILL.md structure: ${fmErr}`)
                }
                await writeFile(target, after, 'utf8')
                applied.push(`patch ${name}/${filePath}`)
                break
              }
              case 'write_file': {
                const filePath = typeof op.file_path === 'string' ? op.file_path : ''
                const fileContent = typeof op.file_content === 'string' ? op.file_content : ''
                const pErr = validateFilePath(filePath)
                if (pErr) throw new Error(pErr)
                if (typeof op.file_content !== 'string') throw new Error('file_content is required.')
                if (Buffer.byteLength(fileContent, 'utf8') > MAX_SKILL_FILE_BYTES) {
                  throw new Error(`File content is ${Buffer.byteLength(fileContent, 'utf8')} bytes (limit: 1 MiB).`)
                }
                const sizeErr = validateContentSize(fileContent, filePath)
                if (sizeErr) throw new Error(sizeErr)
                const dir = await findSkillDir(this.skillsDir, name)
                if (!dir) throw new Error(`Skill '${name}' not found. Create it first with action='create'.`)
                const target = join(dir, filePath)
                await ensureDir(dirname(target), createdDirs)
                await captureFile(target, snapshots)
                await writeFile(target, fileContent, 'utf8')
                applied.push(`write_file ${name}/${filePath}`)
                break
              }
              case 'remove_file': {
                const filePath = typeof op.file_path === 'string' ? op.file_path : ''
                const pErr = validateFilePath(filePath)
                if (pErr) throw new Error(pErr)
                const dir = await findSkillDir(this.skillsDir, name)
                if (!dir) throw new Error(`Skill '${name}' not found.`)
                const target = join(dir, filePath)
                if (!(await exists(target))) throw new Error(`File '${filePath}' not found in skill '${name}'.`)
                await captureFile(target, snapshots)
                await rm(target, { force: true })
                applied.push(`remove_file ${name}/${filePath}`)
                break
              }
              case 'delete': {
                const absorbedInto = typeof op.absorbed_into === 'string' && op.absorbed_into.trim() ? op.absorbed_into.trim() : ''
                if (absorbedInto === name) throw new Error(`absorbed_into='${absorbedInto}' cannot equal the skill being deleted.`)
                if (absorbedInto && !(await findSkillDir(this.skillsDir, absorbedInto))) {
                  throw new Error(`absorbed_into='${absorbedInto}' does not exist. Create or patch the umbrella skill first.`)
                }
                const dir = await findSkillDir(this.skillsDir, name)
                if (!dir) throw new Error(`Skill '${name}' not found.`)
                await captureDir(dir, snapshots)
                await rm(dir, { recursive: true, force: true })
                applied.push(`delete ${name}`)
                break
              }
              case 'rename': {
                const newName = typeof op.new_name === 'string' ? op.new_name.trim() : ''
                const nErr = validateName(newName)
                if (nErr) throw new Error(`new_name: ${nErr}`)
                const catErr = validateCategory(op.category)
                if (catErr) throw new Error(catErr)
                const dir = await findSkillDir(this.skillsDir, name)
                if (!dir) throw new Error(`Skill '${name}' not found. Use skills_list() to see available skills.`)
                const rel = dir.slice(this.skillsDir.length + 1).replace(/\\/g, '/')
                const parts = rel.split('/')
                const oldCategory = parts.length > 1 ? parts[0]! : ''
                const newCategory = typeof op.category === 'string' ? op.category.trim() : oldCategory
                const newDir = join(this.skillsDir, newCategory || '', newName)
                if (newDir === dir) throw new Error('new_name/category are identical to the current location.')
                if (await exists(newDir)) throw new Error(`Target '${newCategory ? `${newCategory}/` : ''}${newName}' already exists.`)
                await captureDir(dir, snapshots)
                // register the new location as "originally absent", cleared on rollback
                for (const f of await listFiles(dir)) {
                  snapshots.push({ abs: join(newDir, f.slice(dir.length + 1)), existed: false })
                }
                await ensureDir(dirname(newDir), createdDirs)
                await rename(dir, newDir)
                applied.push(`rename ${name} → ${newCategory ? `${newCategory}/` : ''}${newName}`)
                break
              }
              case 'list_files': {
                // read-only: list files under the skill dir (relative paths, SKILL.md first)
                const dir = await findSkillDir(this.skillsDir, name)
                if (!dir) throw new Error(`Skill '${name}' not found. Use skills_list() to see available skills.`)
                const files = (await listFiles(dir))
                  .map((f) => f.slice(dir.length + 1).replace(/\\/g, '/'))
                  .sort((a, b) => (a === 'SKILL.md' ? -1 : b === 'SKILL.md' ? 1 : a.localeCompare(b)))
                return { success: true, skill: name, files }
              }
              default:
                throw new Error(`Unknown action '${action}'. Use: create, patch, write_file, remove_file, rename, list_files, delete.`)
            }
          }
        } catch (error) {
          await rollback(snapshots, createdDirs)
          return { success: false, message: `rolled back after: ${applied.join(', ') || 'first op'} — ${String(error)}` }
        }
        return { success: true, message: `Applied ${applied.length} op(s): ${applied.join('; ')}.` }
        })
      },
    }

    this.ctx.tools.register(sessionSearch)
    this.ctx.tools.register(skillManage)
  }
}

export default RecallToolsService

declare module '@deapth/cordis' {
  interface Context {
    recallTools: RecallToolsService
  }
}