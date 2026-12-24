/** Official TUI plugin memory-wiki: local session history browsing/search + read-only MEMORY.md/USER.md audit. */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

interface TuiApi {
  registerCommand(cmd: { name: string; help?: string; run: (arg: string, ctx: { sid?: string; say: (text: string) => void }) => string | void | Promise<string | void> }): () => void
  registerStatusItem(item: { id: string; text: string | (() => string) }): () => void
  registerPanel(panel: { id: string; title?: string; render: () => string | string[] }): () => void
}
const home = () => process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth')
interface Ses { id: string; title: string; updatedAt: number; events: Array<Record<string, unknown>>; messages: Array<{ role: string; text: string }> }
function loadSessions(): Ses[] {
  const root = join(home(), 'sessions')
  if (!existsSync(root)) return []
  const out: Ses[] = []
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory()) continue
    const dir = join(root, e.name)
    const hf = join(dir, 'header.json')
    if (!existsSync(hf)) continue
    try {
      const h = JSON.parse(readFileSync(hf, 'utf8')) as Record<string, unknown>
      const events: Array<Record<string, unknown>> = []
      const sf = join(dir, 'session.jsonl')
      if (existsSync(sf)) for (const line of readFileSync(sf, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue
        try { events.push(JSON.parse(line) as Record<string, unknown>) } catch { /* skip corrupt */ }
      }
      const messages: Array<{ role: string; text: string }> = []
      for (const ev of events) {
        const d = (ev.data ?? {}) as Record<string, unknown>
        if (ev.type === 'user/message') messages.push({ role: 'user', text: String(d.content ?? '') })
        else if (ev.type === 'assistant/message' && String(d.content ?? '').trim()) messages.push({ role: 'assistant', text: String(d.content ?? '') })
      }
      out.push({ id: String(h.id ?? e.name), title: String(h.title ?? h.name ?? e.name), updatedAt: Number(h.updatedAt ?? h.createdAt ?? statSync(hf).mtimeMs) || 0, events, messages })
    } catch { /* skip corrupt */ }
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt)
}
function auditFile(path: string): { path: string; exists: boolean; chars?: number; lines?: number; sections?: string[] } {
  try {
    if (!existsSync(path)) return { path, exists: false }
    const text = readFileSync(path, 'utf8')
    return { path, exists: true, chars: text.length, lines: text.split(/\r?\n/).length, sections: text.split(/\r?\n/).filter((l) => /^#{1,3}\s/.test(l)).slice(0, 12).map((l) => l.trim()) }
  } catch { return { path, exists: false } }
}
function auditLines(): string[] {
  const mem = join(home(), 'memory', 'MEMORY.md')
  const user = join(home(), 'memory', 'USER.md')
  const a = auditFile(mem), b = auditFile(user)
  const fmt = (x: ReturnType<typeof auditFile>) => x.exists ? `${x.path}: ${x.chars} chars, ${x.lines} lines${x.sections?.length ? `, sections: ${x.sections.join(' | ')}` : ''}` : `${x.path}: (missing)`
  return [`[read-only audit]`, fmt(a), fmt(b)]
}
function dayKey(ts: number): string { try { return new Date(ts).toISOString().slice(0, 10) } catch { return 'unknown' } }
function overviewLines(): string[] {
  const sessions = loadSessions()
  const byDay = new Map<string, number>()
  for (const s of sessions) { const k = dayKey(s.updatedAt); byDay.set(k, (byDay.get(k) ?? 0) + 1) }
  const lines = [`Memory Wiki — ${sessions.length} session(s)`, `Days: ${[...byDay.entries()].sort().slice(-7).map(([d, n]) => `${d}(${n})`).join(' ') || '(none)'}`, '', 'Recent sessions:']
  for (const s of sessions.slice(0, 10)) lines.push(`  ${s.id.slice(0, 12)}  ${new Date(s.updatedAt).toLocaleString()}  ${s.title.slice(0, 60)}  (${s.messages.length} msgs)`)
  lines.push('', ...auditLines())
  lines.push('', 'Usage: /memory-wiki [recent|days|search <query>|audit]')
  return lines
}
function searchLines(q: string): string[] {
  const needle = q.toLowerCase(); if (!needle) return ['usage: /memory-wiki search <query>']
  const out: string[] = []
  for (const s of loadSessions()) {
    for (const m of s.messages) {
      const i = m.text.toLowerCase().indexOf(needle); if (i < 0) continue
      out.push(`[${s.id.slice(0, 10)} | ${m.role}] ${m.text.slice(Math.max(0, i - 80), i + 200).replace(/\s+/g, ' ')}`)
      if (out.length >= 15) return out.length ? out : ['(no matches)']
    }
  }
  return out.length ? out : ['(no matches)']
}
export function register(api: TuiApi): void {
  api.registerCommand({
    name: 'memory-wiki', help: 'Browse session wiki / audit memory: /memory-wiki [recent|days|search <q>|audit]',
    run: (arg, ctx) => {
      const [sub, ...rest] = String(arg ?? '').trim().split(/\s+/).filter(Boolean)
      const cmd = (sub ?? '').toLowerCase()
      if (cmd === 'audit') { for (const l of auditLines()) ctx.say(l); return }
      if (cmd === 'search') { const q = rest.join(' '); for (const l of searchLines(q)) ctx.say(l); return }
      if (cmd === 'days') { const m = new Map<string, number>(); for (const s of loadSessions()) { const k = dayKey(s.updatedAt); m.set(k, (m.get(k) ?? 0) + 1) }; for (const [d, n] of [...m.entries()].sort()) ctx.say(`${d}: ${n} session(s)`); return }
      if (cmd === 'recent' || cmd === '') { for (const l of overviewLines()) ctx.say(l); return }
      ctx.say('usage: /memory-wiki [recent|days|search <query>|audit]')
    },
  })
  api.registerStatusItem({ id: 'memory-wiki', text: () => { const n = loadSessions().length; return `wiki:${n}` } })
  api.registerPanel({ id: 'memory-wiki', title: 'Memory Wiki', render: () => overviewLines() as unknown as string[] })
}
