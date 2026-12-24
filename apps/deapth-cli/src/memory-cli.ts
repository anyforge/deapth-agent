/**
 * memory / ontology / journey CLI: expose the kernel memory system (MEMORY.md / USER.md / project AGENTS.md chain,
 * FTS5 retrieval, consolidate, append-only ontology graph retrieval).
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { boot } from '@deapth/app-boot'
import type { Context } from '@deapth/cordis'
import '@deapth/memory'
import type { MemoryKind } from '@deapth/memory'
import { OntologyStore } from '@deapth/memory'
import { deapthHome } from './config.ts'
import { dim, green, red, yellow } from './term.ts'
import { printTable } from './table.ts'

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

function memoryKind(target: string | undefined): MemoryKind {
  const t = (target ?? '').trim().toLowerCase()
  if (t === 'memory' || t === 'user') return t
  throw new Error(`unknown memory target '${target ?? ''}' (use: memory | user)`)
}

export async function memoryCommand(args: string[]): Promise<number> {
  const sub = (args[0] ?? 'get').toLowerCase()
  const rest = args.slice(1)
  try {
    switch (sub) {
      case 'get': {
        const kind = memoryKind(rest[0])
        return await withKernel(async (ctx) => {
          const content = await ctx.memory.get(kind)
          write(content ? (content.endsWith('\n') ? content : `${content}\n`) : '')
          const u = await ctx.memory.usage(kind)
          process.stderr.write(dim(`— ${kind}: ${u.entries} entries, ${u.chars}/${u.limit} chars\n`))
          return 0
        })
      }
      case 'set': {
        const kind = memoryKind(rest[0])
        const content = rest.slice(1).join(' ')
        if (!content) { fail(new Error(`usage: deapth memory set ${kind} <content>`)); return 2 }
        return await withKernel(async (ctx) => {
          const r = await ctx.memory.set(kind, content)
          if (!r.success) throw new Error(r.message ?? 'memory write failed')
          write(`${green('✓')} ${kind} updated (${r.usage})\n`)
          return 0
        })
      }
      case 'status': {
        return await withKernel(async (ctx) => { write(JSON.stringify(await ctx.memory.memoryStatus(), null, 2) + '\n'); return 0 })
      }
      case 'audit': {
        return await withKernel(async (ctx) => { write(JSON.stringify(await ctx.memory.memoryAudit(), null, 2) + '\n'); return 0 })
      }
      case 'doctor': {
        return await withKernel(async (ctx) => { const r = await ctx.memory.memoryDoctor(); write(JSON.stringify(r, null, 2) + '\n'); return r.ok ? 0 : 1 })
      }
      case 'rebuild': {
        return await withKernel(async (ctx) => { const r = await ctx.memory.memoryRebuild(); write(JSON.stringify(r, null, 2) + '\n'); return 0 })
      }
      case 'mode': {
        if (!rest[0]) { fail(new Error('usage: deapth memory mode <simple|standard|advanced>')); return 2 }
        return await withKernel(async (ctx) => { const m = ctx.memory.memoryMode(rest[0]); write(`memory mode: ${m}\n`); return 0 })
      }
      case 'prune': {
        const days = rest[0] ? Number(rest[0]) : undefined
        return await withKernel(async (ctx) => { write(JSON.stringify(await ctx.memory.memoryPrune(days), null, 2) + '\n'); return 0 })
      }
      case 'compact': {
        return await withKernel(async (ctx) => { write(JSON.stringify(await ctx.memory.memoryCompact(), null, 2) + '\n'); return 0 })
      }
      case 'reflect': {
        return await withKernel(async (ctx) => { write(JSON.stringify(await ctx.memory.memoryReflect(), null, 2) + '\n'); return 0 })
      }
      case 'recall': {
        const q = rest.join(' ').trim()
        if (!q) { fail(new Error('usage: deapth memory recall <query>')); return 2 }
        return await withKernel(async (ctx) => { const r = await ctx.memory.memoryRecall(q); write(r.text + '\n'); return 0 })
      }
      case 'read': {
        const kind = memoryKind(rest[0])
        const json = rest.includes('--json')
        return await withKernel(async (ctx) => {
          const entries = await ctx.memory.entries(kind)
          const u = await ctx.memory.usage(kind)
          if (json) { write(JSON.stringify({ kind, usage: u, entries }, null, 2) + '\n'); return 0 }
          printTable([{ header: '#', align: 'right', weight: 0, maxWidth: 4 }, { header: 'Entry', weight: 1, maxWidth: 100 }], entries.map((e, i) => [String(i + 1), e.text]), { footer: `${kind}: ${u.entries} entries, ${u.chars}/${u.limit} chars` })
          return 0
        })
      }
      case 'add': {
        const kind = memoryKind(rest[0])
        const text = rest.slice(1).join(' ')
        if (!text) { fail(new Error(`usage: deapth memory add ${kind} <text>`)); return 2 }
        return await withKernel(async (ctx) => {
          const r = await ctx.memory.add(kind, text)
          if (!r.success) throw new Error(r.message ?? 'memory add failed')
          write(`${green('✓')} added to ${kind} (${r.usage})\n`)
          return 0
        })
      }
      case 'search': {
        const json = rest.includes('--json')
        const li = rest.indexOf('--limit')
        const limit = li >= 0 ? Number(rest[li + 1]) || 10 : 10
        const query = rest.filter((a, i) => !a.startsWith('-') && !(li >= 0 && i === li + 1)).join(' ').trim()
        if (!query) { fail(new Error('usage: deapth memory search <query> [--limit N] [--json]')); return 2 }
        return await withKernel(async (ctx) => {
          if (ctx.memory.memoryMode() !== 'simple') {
            const r = await ctx.memory.searchV2(query, { topK: limit })
            if (json) { write(JSON.stringify(r.hits, null, 2) + '\n'); return 0 }
            if (!r.hits.length) { write(dim('no matches\n')); return 0 }
            printTable([
              { header: '#', align: 'right', weight: 0, maxWidth: 4 },
              { header: 'Kind', weight: 0, maxWidth: 12 },
              { header: 'Score', align: 'right', weight: 0, maxWidth: 7 },
              { header: 'Description', weight: 1, maxWidth: 66 },
              { header: 'Identifier', weight: 0, maxWidth: 28 },
            ], r.hits.map((h, i) => [String(i + 1), String(h.kind ?? 'memory'), String(h.score ?? '-'), String(h.title ? `${h.title} — ` : '') + String(h.text ?? '').slice(0, 220), String(h.id ?? '')]), { footer: `${r.hits.length} hit(s) · mode ${ctx.memory.memoryMode()}` })
            return 0
          }
          const hits = await ctx.memory.search(query, { limit })
          if (json) { write(JSON.stringify(hits, null, 2) + '\n'); return 0 }
          if (!hits.length) { write(dim('no matches\n')); return 0 }
          printTable([
            { header: '#', align: 'right', weight: 0, maxWidth: 4 },
            { header: 'Kind', weight: 0, maxWidth: 12 },
            { header: 'Score', align: 'right', weight: 0, maxWidth: 7 },
            { header: 'Text', weight: 1, maxWidth: 80 },
          ], hits.map((h, i) => { const row = h as unknown as { kind?: string; text?: string; snippet?: string; score?: number }; return [String(i + 1), String(row.kind ?? 'memory'), String(row.score ?? '-'), String(row.text ?? row.snippet ?? '').slice(0, 260)] }), { footer: `${hits.length} hit(s)` })
          return 0
        })
      }
      case 'consolidate': {
        if (rest.includes('--v2')) {
          const dry = rest.includes('--dry-run')
          return await withKernel(async (ctx) => { write(JSON.stringify(await ctx.memory.memoryConsolidate({ dryRun: dry }), null, 2) + '\n'); return 0 })
        }
        const kind = memoryKind(rest[0])
        return await withKernel(async (ctx) => {
          const r = await ctx.memory.consolidate(kind)
          write(`${green('✓')} consolidated ${kind}: ${r.before} → ${r.after} chars (removed ${r.removed})\n`)
          return 0
        })
      }
      case 'project-read': {
        const dir = rest[0] ?? process.cwd()
        return await withKernel(async (ctx) => {
          const res = await ctx.memory.projectRead(dir)
          const out = res as unknown as { ok?: boolean; content?: string; files?: string[]; message?: string }
          if (out.content) write(out.content.endsWith('\n') ? out.content : out.content + '\n')
          else write(dim(out.message ?? 'no project memory files found (AGENTS.md / CLAUDE.md)\n'))
          return 0
        })
      }
      case 'project-add': {
        const dirIdx = rest.indexOf('--dir')
        const dir = dirIdx >= 0 ? rest[dirIdx + 1] ?? process.cwd() : process.cwd()
        const text = rest.filter((a, i) => !(dirIdx >= 0 && (i === dirIdx || i === dirIdx + 1))).join(' ').trim()
        if (!text) { fail(new Error('usage: deapth memory project-add <text> [--dir DIR]')); return 2 }
        return await withKernel(async (ctx) => {
          const res = await ctx.memory.projectAdd(dir, text)
          const out = res as unknown as { ok?: boolean; path?: string; message?: string }
          if (out.ok === false) throw new Error(out.message ?? 'project memory add failed')
          write(`${green('✓')} added project memory${out.path ? ` → ${out.path}` : ''}\n`)
          return 0
        })
      }
      default:
        process.stderr.write(`deapth memory: unknown subcommand '${sub}' (try: deapth memory --help)\n`)
        return 2
    }
  } catch (e) {
    fail(e)
    return 1
  }
}

// ── ontology ────────────────────────────────────────────────────────────────

function ontologyStore(): OntologyStore {
  return new OntologyStore(join(deapthHome(), 'memories'))
}

export async function ontologyCommand(args: string[]): Promise<number> {
  const sub = (args[0] ?? 'stats').toLowerCase()
  const rest = args.slice(1)
  try {
    const json = rest.includes('--json')
    const store = ontologyStore()
    await store.load()
    if (sub === 'stats') {
      const stats = store.stats() as unknown as Record<string, unknown>
      if (json) { write(JSON.stringify(stats, null, 2) + '\n'); return 0 }
      write(`${green('ontology')} @ ${join(deapthHome(), 'memories', 'ontology', 'ontology.jsonl')} (archive: ontology/archive/)\n`)
      printTable([{ header: 'Metric', weight: 0, maxWidth: 18 }, { header: 'Value', weight: 1, maxWidth: 90 }], Object.entries(stats).map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v) : String(v)]))
      return 0
    }
    if (sub === 'entities') {
      const type = rest.includes('--type') ? rest[rest.indexOf('--type') + 1] : undefined
      let rows = store.listEntities()
      if (type) rows = rows.filter((e) => (e as unknown as { type?: string }).type === type)
      if (json) { write(JSON.stringify(rows, null, 2) + '\n'); return 0 }
      if (!rows.length) { write(dim('no entities\n')); return 0 }
      printTable([
        { header: '#', align: 'right', weight: 0, maxWidth: 4 },
        { header: 'Name', weight: 0, maxWidth: 24 },
        { header: 'Type', weight: 0, maxWidth: 14 },
        { header: 'Aliases', weight: 1, maxWidth: 36 },
        { header: 'Attributes', weight: 1, maxWidth: 36 },
      ], rows.map((e, i) => { const r = e as unknown as { name?: string; type?: string; aliases?: string[]; attrs?: Record<string, string> }; return [String(i + 1), String(r.name ?? ''), String(r.type ?? ''), (r.aliases ?? []).join(', ') || '—', Object.entries(r.attrs ?? {}).map(([k, v]) => `${k}=${v}`).join(' ') || '—'] }), { footer: `${rows.length} entities` })
      return 0
    }
    if (sub === 'relations') {
      const rows = store.listRelations()
      if (json) { write(JSON.stringify(rows, null, 2) + '\n'); return 0 }
      if (!rows.length) { write(dim('no relations\n')); return 0 }
      printTable([
        { header: '#', align: 'right', weight: 0, maxWidth: 4 },
        { header: 'From', weight: 0, maxWidth: 24 },
        { header: 'Predicate', weight: 0, maxWidth: 18 },
        { header: 'To', weight: 0, maxWidth: 24 },
        { header: 'Origin', weight: 1, maxWidth: 16 },
      ], rows.map((r, i) => { const x = r as unknown as { from?: string; predicate?: string; to?: string; inferred?: boolean }; return [String(i + 1), String(x.from ?? ''), String(x.predicate ?? ''), String(x.to ?? ''), x.inferred ? 'inferred' : 'asserted'] }), { footer: `${rows.length} relations` })
      return 0
    }
    if (sub === 'events') {
      const li = rest.indexOf('--limit')
      const limit = li >= 0 ? Number(rest[li + 1]) || 20 : 20
      const rows = store.listEvents().slice(-limit)
      if (json) { write(JSON.stringify(rows, null, 2) + '\n'); return 0 }
      if (!rows.length) { write(dim('no events\n')); return 0 }
      printTable([
        { header: '#', align: 'right', weight: 0, maxWidth: 4 },
        { header: 'Time', weight: 0, maxWidth: 20 },
        { header: 'Title', weight: 0, maxWidth: 26 },
        { header: 'Place', weight: 0, maxWidth: 16 },
        { header: 'Participants', weight: 1, maxWidth: 32 },
      ], rows.map((ev, i) => { const x = ev as unknown as { title?: string; time?: string; participants?: string[]; place?: string }; return [String(i + 1), String(x.time ?? '—'), String(x.title ?? ''), String(x.place ?? '—'), (x.participants ?? []).join(', ') || '—'] }), { footer: `${rows.length} events` })
      return 0
    }
    if (sub === 'neighbors') {
      const name = rest[0]
      if (!name) { fail(new Error('usage: deapth ontology neighbors <entity>')); return 2 }
      const nb = store.neighbors(name, 1)
      if (!nb) { fail(new Error(`entity '${name}' not found`)); return 1 }
      if (json) { write(JSON.stringify(nb, null, 2) + '\n'); return 0 }
      write(`${green(String((nb.center as unknown as { name?: string }).name ?? name))}\n`)
      printTable([{ header: '#', align: 'right', weight: 0, maxWidth: 4 }, { header: 'Neighbor', weight: 0, maxWidth: 28 }, { header: 'Type', weight: 1, maxWidth: 24 }], (nb.nodes as unknown as Array<{ name?: string; type?: string }>).map((n, i) => [String(i + 1), String(n.name ?? ''), String(n.type ?? '—')]))
      if ((nb.edges as unknown[]).length) printTable([{ header: '#', align: 'right', weight: 0, maxWidth: 4 }, { header: 'From', weight: 0, maxWidth: 22 }, { header: 'Predicate', weight: 0, maxWidth: 18 }, { header: 'To', weight: 1, maxWidth: 22 }], (nb.edges as unknown as Array<{ from?: string; predicate?: string; to?: string }>).map((e, i) => [String(i + 1), String(e.from ?? ''), String(e.predicate ?? ''), String(e.to ?? '')]))
      return 0
    }
    if (sub === 'query') {
      const q = rest.filter((a) => !a.startsWith('-')).join(' ').trim()
      if (!q) { fail(new Error('usage: deapth ontology query <text>')); return 2 }
      const ents = store.searchEntities(q)
      const rels = store.queryRelations({ entity: q, includeInferred: true })
      if (json) { write(JSON.stringify({ entities: ents, relations: rels }, null, 2) + '\n'); return 0 }
      printTable([{ header: '#', align: 'right', weight: 0, maxWidth: 4 }, { header: 'Entity', weight: 1, maxWidth: 60 }], ents.map((e, i) => [String(i + 1), String((e as unknown as { name?: string }).name ?? '')]), { footer: `${ents.length} entities` })
      if (rels.length) printTable([{ header: '#', align: 'right', weight: 0, maxWidth: 4 }, { header: 'From', weight: 0, maxWidth: 22 }, { header: 'Predicate', weight: 0, maxWidth: 18 }, { header: 'To', weight: 1, maxWidth: 22 }], rels.map((r, i) => { const x = r as unknown as { from?: string; predicate?: string; to?: string }; return [String(i + 1), String(x.from ?? ''), String(x.predicate ?? ''), String(x.to ?? '')] }), { footer: `${rels.length} relations` })
      return 0
    }
    process.stderr.write(`deapth ontology: unknown subcommand '${sub}' (try: deapth ontology --help)\n`)
    return 2
  } catch (e) {
    fail(e)
    return 1
  }
}

export async function journeyCommand(args: string[]): Promise<number> {
  const di = args.indexOf('--days')
  const days = di >= 0 ? Number(args[di + 1]) || 30 : 30
  try {
    const store = ontologyStore()
    await store.load()
    const cutoff = Date.now() - days * 86400_000
    let events = store.listEvents() as unknown as Array<{ title?: string; time?: string; createdAt?: number }>
    events = events.filter((ev) => {
      const t = Date.parse(String(ev.time ?? '')) || Number(ev.createdAt ?? 0)
      return !t || t >= cutoff
    })
    if (!events.length && !existsSync(join(deapthHome(), 'memories', 'ontology', 'ontology.jsonl'))) {
      write(dim('  no learning/memory timeline yet\n'))
      return 0
    }
    printTable([{ header: '#', align: 'right', weight: 0, maxWidth: 4 }, { header: 'Time', weight: 0, maxWidth: 20 }, { header: 'Event', weight: 1, maxWidth: 70 }], events.slice(-50).map((ev, i) => [String(i + 1), String(ev.time ?? '—'), String(ev.title ?? '')]), { footer: `journey · last ${days} days` })
    return 0
  } catch (e) { fail(e); return 1 }
}
