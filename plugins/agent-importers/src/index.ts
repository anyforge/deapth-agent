/** Official agent-importers plugin: deapth import-agent <openclaw|claude-code|codex|cursor> [--apply|--sync]. Preview-first; never import API keys. */
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { parse as parseYaml, parseDocument } from 'yaml'

const SOURCES = ['openclaw', 'claude-code', 'codex', 'cursor'] as const
type Source = (typeof SOURCES)[number]
const home = () => process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth')
const userHome = () => process.env.HOME || homedir()
const SECRET_RE = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)/i

interface ImportPlan {
  source: Source
  instructions: Array<{ label: string; path: string; text: string }>
  skills: Array<{ path: string; name: string }>
  mcp: Record<string, Record<string, unknown>>
  allow: string[]
  deny: string[]
  warnings: string[]
  skippedSecrets: string[]
  sourceHash: string
}

function readText(p: string): string | null {
  try { if (!existsSync(p) || !statSync(p).isFile()) return null; const t = readFileSync(p, 'utf8').trim(); return t || null } catch { return null }
}
function readJson(p: string): any {
  try { if (!existsSync(p)) return null; return JSON.parse(readFileSync(p, 'utf8')) } catch { return null }
}
function listSkills(dir: string): Array<{ path: string; name: string }> {
  if (!existsSync(dir)) return []
  const out: Array<{ path: string; name: string }> = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue
    const d = join(dir, e.name)
    if (existsSync(join(d, 'SKILL.md')) || existsSync(join(d, 'skill.md'))) out.push({ path: d, name: e.name })
  }
  return out
}
function sanitizeMcp(name: string, raw: any, warnings: string[], skipped: string[]): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null
  const cfg: Record<string, unknown> = {}
  const cmd = raw.command
  if (typeof cmd === 'string' && cmd.trim()) cfg.command = cmd.trim()
  if (Array.isArray(raw.args)) cfg.args = raw.args.filter((x: unknown) => typeof x === 'string') as string[]
  else if (typeof cmd === 'string' && cmd.trim().includes(' ') && !cfg.command) { const [c, ...a] = cmd.trim().split(/\s+/); cfg.command = c; cfg.args = a }
  else if (typeof cmd === 'string' && cmd.trim().includes(' ')) { const [c, ...a] = cmd.trim().split(/\s+/); cfg.command = c; cfg.args = a }
  if (typeof raw.url === 'string' && raw.url.trim()) cfg.url = raw.url.trim()
  if (typeof raw.cwd === 'string') cfg.cwd = raw.cwd
  if (raw.env && typeof raw.env === 'object') {
    const clean: Record<string, string> = {}; const keys: string[] = []
    for (const [k, v] of Object.entries(raw.env)) {
      if (SECRET_RE.test(k)) { keys.push(k); skipped.push(`${name}.env.${k}`); continue }
      if (typeof v === 'string') clean[k] = v
    }
    if (Object.keys(clean).length) cfg.env = clean
    if (keys.length) cfg.env_keys = keys
  }
  if (raw.headers && typeof raw.headers === 'object') {
    const clean: Record<string, string> = {}
    for (const [k, v] of Object.entries(raw.headers)) {
      if (SECRET_RE.test(k) || SECRET_RE.test(String(v))) { skipped.push(`${name}.headers.${k}`); continue }
      if (typeof v === 'string') clean[k] = v
    }
    if (Object.keys(clean).length) cfg.headers = clean
  }
  if (raw.auth === 'oauth') cfg.auth = 'oauth'
  if (!cfg.command && !cfg.url) { warnings.push(`MCP server '${name}' has neither command nor url; skipped`); return null }
  if (!cfg.command && !cfg.args) delete cfg.args
  return cfg
}
function parseCodexToml(text: string, warnings: string[]): Record<string, any> {
  const servers: Record<string, any> = {}
  let cur: string | null = null
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const sec = /^\[mcp_servers\.([A-Za-z0-9_-]+)\]$/.exec(line)
    if (sec) { cur = sec[1]!; servers[cur] = {}; continue }
    if (line.startsWith('[')) { cur = null; continue }
    if (!cur) continue
    const m = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line)
    if (!m) continue
    let val: unknown = m[2]!.trim()
    try { val = JSON.parse(String(val)) } catch { val = String(val).replace(/^["']|["']$/g, '') }
    servers[cur]![m[1]!] = val
  }
  if (!Object.keys(servers).length) warnings.push('parse: no [mcp_servers.<name>] sections found in config.toml')
  else {
    // Simplified support: command/args in TOML are usually an array of strings; kept
    for (const [n, s] of Object.entries(servers)) {
      if (Array.isArray(s.args)) s.args = s.args.map(String)
      if (typeof s.command === 'string' && !s.args && s.command.includes(' ')) { const parts = s.command.split(/\s+/); s.command = parts[0]; s.args = parts.slice(1) }
      void n
    }
  }
  return servers
}
function extractAllow(rules: unknown): string[] {
  const out: string[] = []
  if (!Array.isArray(rules)) return out
  for (const r of rules) {
    const s = String(r)
    const m = /^Bash\(([^:)]+)(?::\*)?\)$/.exec(s)
    if (m) out.push(m[1]!.trim())
  }
  return [...new Set(out)]
}
function loadSource(source: Source): ImportPlan {
  const u = userHome(); const plan: ImportPlan = { source, instructions: [], skills: [], mcp: {}, allow: [], deny: [], warnings: [], skippedSecrets: [], sourceHash: '' }
  const addInstr = (label: string, path: string) => { const t = readText(path); if (t) plan.instructions.push({ label, path, text: t }) }
  if (source === 'claude-code') {
    addInstr('CLAUDE.md', join(u, '.claude', 'CLAUDE.md'))
    const st = readJson(join(u, '.claude', 'settings.json'))
    plan.allow = extractAllow(st?.permissions?.allow); plan.deny = extractAllow(st?.permissions?.deny)
    const mj = readJson(join(u, '.claude.json'))
    for (const [n, s] of Object.entries(mj?.mcpServers ?? {})) { const c = sanitizeMcp(n, s, plan.warnings, plan.skippedSecrets); if (c) plan.mcp[n] = c }
    plan.skills = listSkills(join(u, '.claude', 'skills'))
  } else if (source === 'codex') {
    addInstr('AGENTS.md', join(u, '.codex', 'AGENTS.md'))
    const toml = readText(join(u, '.codex', 'config.toml'))
    if (toml) {
      const rawServers = parseCodexToml(toml, plan.warnings)
      for (const [n, s] of Object.entries(rawServers)) { const c = sanitizeMcp(n, s, plan.warnings, plan.skippedSecrets); if (c) plan.mcp[n] = c }
      const allowMatch = /\[permissions\][\s\S]*?allow\s*=\s*\[([\s\S]*?)\]/.exec(toml)
      if (allowMatch) plan.allow = extractAllow([...allowMatch[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]))
    }
    plan.skills = listSkills(join(u, '.codex', 'skills'))
  } else if (source === 'cursor') {
    addInstr('.cursorrules', join(u, '.cursorrules'))
    const rulesDir = join(u, '.cursor', 'rules')
    if (existsSync(rulesDir)) for (const f of readdirSync(rulesDir)) if (f.endsWith('.mdc') || f.endsWith('.md')) addInstr(`cursor rule ${f}`, join(rulesDir, f))
    const mj = readJson(join(u, '.cursor', 'mcp.json'))
    for (const [n, s] of Object.entries(mj?.mcpServers ?? {})) { const c = sanitizeMcp(n, s, plan.warnings, plan.skippedSecrets); if (c) plan.mcp[n] = c }
    plan.skills = listSkills(join(u, '.cursor', 'skills'))
  } else if (source === 'openclaw') {
    const dir = join(u, '.openclaw')
    addInstr('openclaw instructions', join(dir, 'CLAUDE.md')); addInstr('openclaw AGENTS.md', join(dir, 'AGENTS.md'))
    const cfg = readJson(join(dir, 'config.json')) ?? readJson(join(dir, 'openclaw.json'))
    for (const [n, s] of Object.entries(cfg?.mcpServers ?? cfg?.mcp?.servers ?? {})) { const c = sanitizeMcp(n, s, plan.warnings, plan.skippedSecrets); if (c) plan.mcp[n] = c }
    plan.allow = extractAllow(cfg?.permissions?.allow ?? cfg?.permissions?.bash?.allow); plan.deny = extractAllow(cfg?.permissions?.deny ?? cfg?.permissions?.bash?.deny)
    plan.skills = listSkills(join(dir, 'skills'))
  }
  plan.sourceHash = createHash('sha256').update(JSON.stringify({ i: plan.instructions, s: plan.skills, m: plan.mcp, a: plan.allow, d: plan.deny })).digest('hex').slice(0, 16)
  return plan
}
function loadState(): Record<string, string> { try { return JSON.parse(readFileSync(join(home(), 'imports', 'state.json'), 'utf8')) as Record<string, string> } catch { return {} } }
function saveState(st: Record<string, string>): void { const d = join(home(), 'imports'); mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'state.json'), JSON.stringify(st, null, 2) + '\n') }
function applyPlan(plan: ImportPlan): { changed: string[]; warnings: string[] } {
  const changed: string[] = []; const warnings = [...plan.warnings]
  const memDir = join(home(), 'memory'); mkdirSync(memDir, { recursive: true })
  if (plan.instructions.length) {
    const full = plan.instructions.map((i) => `# ${i.label}\n\n${i.text}`).join('\n\n---\n\n')
    mkdirSync(join(memDir, 'imported'), { recursive: true })
    writeFileSync(join(memDir, 'imported', `${plan.source}.md`), full + '\n')
    const marker = `<!-- deapth-import:${plan.source} -->`
    const memFile = join(memDir, 'MEMORY.md')
    let mem = existsSync(memFile) ? readFileSync(memFile, 'utf8') : ''
    if (!mem.includes(marker)) {
      const entry = `${marker}\n[import:${plan.source}] imported instructions/rules from ${plan.source} (full copy: memory/imported/${plan.source}.md) — consult for user conventions from that tool.\n`
      mem = (mem.trimEnd() + (mem.trim() ? '\n§\n' : '') + entry).trimStart()
      writeFileSync(memFile, mem)
      changed.push(`memory/MEMORY.md (+${marker})`)
    } else warnings.push(`${plan.source}: instruction memory entry already present (skipped duplicate)`)
  }
  if (plan.skills.length) {
    const targetRoot = join(home(), 'skills'); mkdirSync(targetRoot, { recursive: true })
    for (const s of plan.skills) {
      const dest = join(targetRoot, `imported-${plan.source}-${s.name}`)
      try { cpSync(s.path, dest, { recursive: true, force: true, errorOnExist: false }); changed.push(`skills/${basename(dest)}`) } catch (e) { warnings.push(`skill '${s.name}' copy failed: ${(e as Error)?.message ?? e}`) }
    }
  }
  if (Object.keys(plan.mcp).length) {
    const mcpDir = join(home(), 'mcp'); mkdirSync(mcpDir, { recursive: true })
    const file = join(mcpDir, 'servers.json')
    let existing: Record<string, unknown> = {}
    try { existing = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> } catch { existing = {} }
    let added = 0; let conflicts = 0
    for (const [n, cfg] of Object.entries(plan.mcp)) {
      if (n in existing) { warnings.push(`mcp server '${n}' already exists; kept existing (not overwritten)`); conflicts++; continue }
      existing[n] = cfg; added++
    }
    if (added) { writeFileSync(file, JSON.stringify(existing, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 }); changed.push(`mcp/servers.json (+${added} server${added > 1 ? 's' : ''}${conflicts ? `, ${conflicts} conflict kept` : ''})`) }
  }
  if (plan.allow.length) {
    const cfgFile = join(home(), 'config.yaml')
    try {
      const doc = existsSync(cfgFile) ? parseDocument(readFileSync(cfgFile, 'utf8')) : parseDocument('')
      const cur = doc.getIn(['approvals', 'command_allowlist'])
      const list: string[] = Array.isArray(cur) ? cur.map(String) : []
      const merged = [...new Set([...list, ...plan.allow])]
      const added = merged.filter((x) => !list.includes(x))
      if (added.length) {
        doc.setIn(['approvals', 'command_allowlist'], merged)
        writeFileSync(cfgFile, doc.toString())
        changed.push(`config.yaml approvals.command_allowlist (+${added.join(', ')})`)
      }
    } catch (e) { warnings.push(`permission rules not applied: ${(e as Error)?.message ?? e}`) }
  }
  if (plan.deny.length) warnings.push(`deny rules not imported (Deapth has no deny-command list): ${plan.deny.join(', ')}`)
  return { changed, warnings }
}
function runImporter(args: string[]): number {
  const flags = new Set(args.filter((a) => a.startsWith('--')))
  const sourceArg = args.find((a) => !a.startsWith('--'))
  const source = String(sourceArg ?? '').toLowerCase() as Source
  if (!sourceArg) { process.stderr.write(`usage: deapth import-agent <${SOURCES.join('|')}> [--apply|--sync]\n`); return 2 }
  if (!SOURCES.includes(source)) { process.stderr.write(`unknown source '${sourceArg}' (use: ${SOURCES.join(', ')})\n`); return 2 }
  if (flags.has('--migrate-secrets')) process.stderr.write('note: --migrate-secrets is not supported; API keys/tokens are never imported\n')
  const plan = loadSource(source)
  const state = loadState()
  const apply = flags.has('--apply') || flags.has('--sync')
  if (flags.has('--sync') && state[source] === plan.sourceHash) { process.stdout.write(`${source}: no changes since last import (${plan.sourceHash})\n`); return 0 }
  const summary = { source, instructions: plan.instructions.map((i) => `${i.label} (${i.path})`), skills: plan.skills.map((s) => s.name), mcpServers: Object.keys(plan.mcp), allowRules: plan.allow, denyRules: plan.deny, skippedSecrets: plan.skippedSecrets, warnings: plan.warnings }
  if (!apply) {
    process.stdout.write(`PREVIEW ${source} (${plan.sourceHash}) — re-run with --apply to write:\n${JSON.stringify(summary, null, 2)}\n`)
    return 0
  }
  const { changed, warnings } = applyPlan(plan)
  state[source] = plan.sourceHash; saveState(state)
  process.stdout.write(`APPLIED ${source} (${plan.sourceHash}):\n${changed.length ? changed.map((c) => `  + ${c}`).join('\n') : '  (nothing changed)'}\n`)
  for (const w of [...plan.warnings, ...warnings]) process.stderr.write(`  warning: ${w}\n`)
  if (plan.skippedSecrets.length) process.stderr.write(`  secrets skipped: ${plan.skippedSecrets.join(', ')}\n`)
  return 0
}
export function register(api: { registerCliCommand(cmd: { name: string; description?: string; usage?: string; run: (args: string[], ctx?: unknown) => number | void | Promise<number | void> }): () => void }): void {
  api.registerCliCommand({
    name: 'import-agent', description: 'Import OpenClaw/Claude Code/Codex CLI/Cursor setup into Deapth (preview by default; never imports API keys).', usage: 'deapth import-agent <openclaw|claude-code|codex|cursor> [--apply|--sync]',
    run: (args) => runImporter(args),
  })
}
