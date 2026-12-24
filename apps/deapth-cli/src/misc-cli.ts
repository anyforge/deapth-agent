/**
 * Remaining adapted subcommands: sessions delete/prune, approvals (file IPC, cross-process),
 * mcp extensions (get/test/enable/disable/login/logout), monitoring export, security audit --json.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline'
import { boot } from '@deapth/app-boot'
import type { Context } from '@deapth/cordis'
import '@deapth/session-persistence'
import '@deapth/approval'
import '@deapth/mcp'
import { deapthHome, configGet } from './config.ts'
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
function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

// ── sessions delete / prune ─────────────────────────────────────────────────

export async function sessionsDeleteCommand(id: string): Promise<number> {
  try {
    return await withKernel(async (ctx) => {
      const snaps = await ctx.sessionPersistence.list()
      const hit = snaps.find((s) => String(s.header.id) === id)
      if (!hit) { fail(new Error(`session '${id}' not found`)); return 1 }
      const gw = (ctx as unknown as { gateway?: { deleteSessionWithArtifacts?: (sid: string) => Promise<{ deleted: string[]; artifacts: string[] }> } }).gateway
      if (gw?.deleteSessionWithArtifacts) {
        const r = await gw.deleteSessionWithArtifacts(id)
        write(`${green('✓')} deleted session ${id}${r.deleted.length > 1 ? ` (+${r.deleted.length - 1} child)` : ''} · cleaned ${r.artifacts.length} artifact(s)\n`)
      } else {
        await ctx.sessionPersistence.delete(hit.header.id)
        write(`${green('✓')} deleted session ${id}\n`)
      }
      return 0
    })
  } catch (e) { fail(e); return 1 }
}

export async function sessionsPruneCommand(args: string[]): Promise<number> {
  const days = Number(flag(args, '--days') ?? '30') || 30
  const keep = flag(args, '--keep') !== undefined ? Number(flag(args, '--keep')) : undefined
  const json = args.includes('--json')
  try {
    return await withKernel(async (ctx) => {
      let snaps = (await ctx.sessionPersistence.list()).slice().sort((a, b) => b.header.createdAt - a.header.createdAt)
      if (keep !== undefined && Number.isFinite(keep) && keep >= 0) snaps = snaps.slice(Math.max(0, keep))
      else {
        const cutoff = Date.now() - days * 86400_000
        snaps = snaps.filter((s) => s.header.createdAt < cutoff)
      }
      const deleted: string[] = []
      let artifacts = 0
      const gw = (ctx as unknown as { gateway?: { deleteSessionWithArtifacts?: (sid: string) => Promise<{ deleted: string[]; artifacts: string[] }> } }).gateway
      for (const s of snaps) {
        try {
          if (gw?.deleteSessionWithArtifacts) {
            const r = await gw.deleteSessionWithArtifacts(String(s.header.id))
            deleted.push(...r.deleted); artifacts += r.artifacts.length
          } else {
            await ctx.sessionPersistence.delete(s.header.id); deleted.push(String(s.header.id))
          }
        } catch { /* skip */ }
      }
      if (json) { write(JSON.stringify({ deleted, count: deleted.length }, null, 2) + '\n'); return 0 }
      write(`${green('✓')} pruned ${deleted.length} session(s) · cleaned ${artifacts} artifact(s)${keep !== undefined ? ` (kept newest ${keep})` : ` (older than ${days} day(s))`}\n`)
      return 0
    })
  } catch (e) { fail(e); return 1 }
}

// ── approvals (file IPC: share the pending approval queue with the running gateway/TUI) ──────────────────

interface PendingIpcEntry {
  requestId: string
  sessionKey?: string
  noun?: string
  command?: string
  description?: string
  patternKey?: string
  allowSession?: boolean
  allowPermanent?: boolean
  createdAt?: number
}

function approvalsDir(): string { return join(deapthHome(), 'states', 'approvals') }

function readPendingIpc(): Array<PendingIpcEntry & { sessionKey: string }> {
  const file = join(approvalsDir(), 'pending.json')
  if (!existsSync(file)) return []
  try {
    const doc = JSON.parse(readFileSync(file, 'utf8')) as { sessions?: Record<string, PendingIpcEntry[]> }
    const out: Array<PendingIpcEntry & { sessionKey: string }> = []
    for (const [sessionKey, queue] of Object.entries(doc.sessions ?? {})) {
      for (const e of queue ?? []) out.push({ ...e, sessionKey })
    }
    return out
  } catch { return [] }
}

export async function approvalsCommand(args: string[]): Promise<number> {
  const sub = args[0] ?? 'pending'
  const rest = args.slice(1)
  try {
    if (sub === 'pending') {
      const list = readPendingIpc()
      if (rest.includes('--json')) { write(JSON.stringify(list, null, 2) + '\n'); return 0 }
      if (!list.length) { write('no pending approvals\n'); return 0 }
      for (const e of list) {
        write(`${e.requestId}  session=${e.sessionKey}  ${e.command ?? e.description ?? ''}\n`)
      }
      return 0
    }
    if (sub === 'approve' || sub === 'deny') {
      const id = rest[0]
      if (!id) { fail(new Error(`usage: deapth approvals ${sub} <id>`)); return 2 }
      if (!readPendingIpc().some((e) => e.requestId === id)) {
        fail(new Error(`pending approval '${id}' not found (run: deapth approvals pending)`))
        return 1
      }
      const choiceFlag = flag(rest, '--choice')
      const choice = sub === 'deny' ? 'deny' : (choiceFlag ?? 'once')
      const dir = join(approvalsDir(), 'responses')
      mkdirSync(dir, { recursive: true })
      const file = join(dir, `${id}-${randomBytes(3).toString('hex')}.json`)
      writeFileSync(file, JSON.stringify({ requestId: id, choice }), 'utf8')
      write(`${green('✓')} ${sub === 'deny' ? 'denied' : `approved (${choice})`} ${id} — response queued for the running gateway\n`)
      return 0
    }
    if (sub === 'test') {
      const command = rest.join(' ').trim()
      if (!command) { fail(new Error('usage: deapth approvals test <command...>')); return 2 }
      return await withKernel(async (ctx) => {
        const approval = ctx.approval as unknown as {
          checkCommand?: (cmd: string, opts: Record<string, unknown>) => { approved: boolean; status?: string; message?: string | null; description?: string; patternKey?: string }
        }
        const verdict = await approval.checkCommand?.(command, {
          sessionKey: '__cli_test__',
          interactive: true,
          approvalCallback: () => 'deny',
        }) ?? { approved: false, status: 'unknown', message: 'checkCommand unavailable' }
        write(`${boldSafe('verdict')}: ${verdict.approved ? green('approved') : red('requires approval / denied')}\n`)
        write(`  status: ${verdict.status ?? '-'}\n`)
        if (verdict.description) write(`  description: ${verdict.description}\n`)
        if (verdict.message) write(`  message: ${verdict.message}\n`)
        return verdict.approved ? 0 : 1
      })
    }
    process.stderr.write(`deapth approvals: unknown subcommand '${sub}' (try: deapth approvals --help)\n`)
    return 2
  } catch (e) { fail(e); return 1 }
}
function boldSafe(s: string): string { return s }

// ── mcp extensions ────────────────────────────────────────────────────────────────

export async function mcpCommandNew(args: string[]): Promise<number> {
  const sub = args[0] ?? 'list'
  const rest = args.slice(1)
  try {
    switch (sub) {
      case 'list':
      case 'ls': {
        return await withKernel(async (ctx) => {
          const servers = ctx.mcp.list() as Record<string, Record<string, unknown>>
          const names = Object.keys(servers).sort()
          if (!names.length) { write('no MCP servers configured\n'); return 0 }
          let statuses: Array<Record<string, unknown>> = []
          try { statuses = (await ctx.mcp.status()) as unknown as Array<Record<string, unknown>> } catch { /* ignore */ }
          const byName = new Map(statuses.map((s) => [String(s.name), s]))
          printTable([
            { header: '#', align: 'right', weight: 0, maxWidth: 4 },
            { header: 'On', weight: 0, maxWidth: 4 },
            { header: 'Name', weight: 0, maxWidth: 20 },
            { header: 'Target', weight: 1, maxWidth: 52 },
            { header: 'Status', weight: 0, maxWidth: 18 },
          ], names.map((n, i) => {
            const cfg = servers[n] ?? {}
            const st = byName.get(n)
            const enabled = cfg.enabled !== false && cfg.disabled !== true
            const target = cfg.url ? String(cfg.url) : [cfg.command, ...(Array.isArray(cfg.args) ? cfg.args.map(String) : [])].filter(Boolean).join(' ')
            const state = st ? `${String(st.state ?? '')}${st.tool_count !== undefined ? ` (${st.tool_count} tools)` : ''}` : '—'
            return [String(i + 1), enabled ? '●' : '○', n, target || '—', state]
          }), { footer: `${names.length} MCP server(s)` })
          return 0
        })
      }
      case 'get':
      case 'show': {
        const name = rest[0]
        if (!name) { fail(new Error('usage: deapth mcp get <name>')); return 2 }
        return await withKernel(async (ctx) => {
          const cfg = ctx.mcp.get(name)
          if (!cfg) { fail(new Error(`MCP server '${name}' not found`)); return 1 }
          const statuses = (await ctx.mcp.status({ names: [name] })) as unknown as Array<Record<string, unknown>>
          write(JSON.stringify({ config: cfg, status: statuses[0] ?? null }, null, 2) + '\n')
          return 0
        })
      }
      case 'test': {
        const name = rest[0]
        if (!name) { fail(new Error('usage: deapth mcp test <name>')); return 2 }
        return await withKernel(async (ctx) => {
          const cfg = ctx.mcp.get(name)
          if (!cfg) { fail(new Error(`MCP server '${name}' not found`)); return 1 }
          try {
            const tools = await (ctx.mcp as unknown as { probe: (n: string, c: unknown) => Promise<Array<{ name: string }>> }).probe(name, cfg)
            write(`${green('✓')} ${name}: connected — ${tools.length} tool(s)\n`)
            printTable([{ header: '#', align: 'right', weight: 0, maxWidth: 4 }, { header: 'Tool', weight: 1, maxWidth: 60 }], tools.map((t, i) => [String(i + 1), t.name]))
            return 0
          } catch (e) { fail(e); return 1 }
        })
      }
      case 'install':
      case 'add': {
        const name = rest[0]
        const target = rest[1]
        if (!name || !target) { fail(new Error('usage: deapth mcp install <name> <url|command> [args...]')); return 2 }
        return await withKernel(async (ctx) => {
          const isUrl = /^https?:\/\//i.test(target)
          // Args after the target are passed through verbatim to the MCP subprocess (keep -y/--flag etc.; only drop the optional '--' separator)
          const tailArgs = rest.slice(2)
          const restArgs = tailArgs[0] === '--' ? tailArgs.slice(1) : tailArgs
          const headers: Record<string, string> = {}
          if (isUrl) {
            for (let i = 0; i < restArgs.length; i++) {
              const a = restArgs[i]!
              if (a === '--header' || a === '--headers') {
                const v = restArgs[++i] ?? ''
                const eq = v.indexOf(':')
                if (eq > 0) headers[v.slice(0, eq).trim()] = v.slice(eq + 1).trim()
              } else if (a.startsWith('--header=')) {
                const v = a.slice('--header='.length)
                const eq = v.indexOf(':')
                if (eq > 0) headers[v.slice(0, eq).trim()] = v.slice(eq + 1).trim()
              } else if (a === '--bearer-env' || a.startsWith('--bearer-env=')) {
                const varName = a === '--bearer-env' ? (restArgs[++i] ?? '') : a.slice('--bearer-env='.length)
                const val = process.env[varName]
                if (!varName || !val) throw new Error(`--bearer-env: environment variable '${varName}' is not set (export it first, or put it in ~/.deapth/.env)`)
                headers.Authorization = `Bearer \${${varName}}`
                // Also write to ~/.deapth/.env so it survives the next restart (append rather than overwrite an existing same-named line)
                const envPath = join(deapthHome(), '.env')
                try {
                  const old = existsSync(envPath) ? readFileSync(envPath, 'utf8') : ''
                  const lines = old.split('\n').filter((l) => l.trim() !== '' && !l.startsWith(`${varName}=`))
                  lines.push(`${varName}=${val}`)
                  writeFileSync(envPath, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 })
                } catch { /* The current process env is still usable */ }
              }
            }
          }
          const r = await ctx.mcp.install(name, isUrl ? { name, url: target, auth: 'none', ...(Object.keys(headers).length ? { headers } : {}) } : { name, command: target, args: restArgs })
          write(`${green('✓')} installed MCP server '${name}' (${r.transport}) — ${r.toolCount} tool(s)${r.needsOAuth ? ', needs OAuth (deapth mcp login ' + name + ')' : ''}\n`)
          if (r.registrationError) throw new Error(`installed but failed to register tools: ${r.registrationError}`)
          return 0
        })
      }
      case 'remove':
      case 'rm': {
        const name = rest[0]
        if (!name) { fail(new Error('usage: deapth mcp remove <name>')); return 2 }
        return await withKernel(async (ctx) => {
          const r = ctx.mcp.remove(name)
          if (!r.removed) throw new Error(`MCP server '${name}' not found`)
          write(`${green('✓')} removed MCP server '${name}'\n`)
          return 0
        })
      }
      case 'enable':
      case 'disable': {
        const name = rest[0]
        if (!name) { fail(new Error(`usage: deapth mcp ${sub} <name>`)); return 2 }
        return await withKernel(async (ctx) => {
          const r = await ctx.mcp.setEnabled(name, sub === 'enable')
          write(`${green('✓')} ${r.name} ${r.enabled ? 'enabled' : 'disabled'}\n`)
          return 0
        })
      }
      case 'login':
      case 'authorize':
      case 'reauth': {
        const name = rest[0]
        if (!name) { fail(new Error('usage: deapth mcp login <name>')); return 2 }
        return await mcpLogin(name)
      }
      case 'logout': {
        const name = rest[0]
        if (!name) { fail(new Error('usage: deapth mcp logout <name>')); return 2 }
        return await mcpLogout(name)
      }
      default:
        process.stderr.write(`deapth mcp: unknown subcommand '${sub}' (try: deapth mcp --help)\n`)
        return 2
    }
  } catch (e) { fail(e); return 1 }
}

async function mcpLogin(name: string): Promise<number> {
  return await withKernel(async (ctx) => {
    const svc = ctx.mcp as unknown as {
      oauthStart: (name: string, opts?: Record<string, unknown>) => Promise<{ ok: boolean; flow_id?: string; status: string; auth_url?: string; redirect_uri?: string; error?: string; note?: string }>
      oauthCallback: (input: { flowId?: string; code?: string; state?: string }) => { ok: boolean; flow_id?: string; status: string; error?: string }
      oauthPoll: (flowId: string) => Promise<{ ok: boolean; status: string; flow_id?: string; auth_url?: string; tools?: string[]; error?: string }>
    }
    const start = await svc.oauthStart(name)
    if (!start.ok) { fail(new Error(start.error ?? 'OAuth start failed')); return 1 }
    write(`Open this URL in a browser and authorize:\n  ${start.auth_url ?? ''}\n`)
    if (start.redirect_uri) write(dim(`Redirect URI: ${start.redirect_uri}\n`))
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
      const ask = (q: string) => new Promise<string>((res) => rl.question(q, res))
      const pasted = (await ask('Paste the redirected URL (or authorization code): ')).trim()
      if (!pasted) { fail(new Error('cancelled')); return 1 }
      let code = pasted
      let state: string | undefined
      if (/^https?:\/\//i.test(pasted)) {
        try {
          const u = new URL(pasted)
          code = u.searchParams.get('code') ?? ''
          state = u.searchParams.get('state') ?? undefined
        } catch { /* use raw */ }
      }
      const cb = svc.oauthCallback({ flowId: start.flow_id, ...(code ? { code } : {}), ...(state ? { state } : {}) })
      if (!cb.ok) { fail(new Error(cb.error ?? 'OAuth callback failed')); return 1 }
      const deadline = Date.now() + 120_000
      while (Date.now() < deadline) {
        const poll = await svc.oauthPoll(start.flow_id ?? name)
        if (poll.status === 'approved') {
          write(`${green('✓')} ${name} authorized${poll.tools?.length ? ` — ${poll.tools.length} tool(s)` : ''}\n`)
          return 0
        }
        if (poll.status === 'error' || !poll.ok) { fail(new Error(poll.error ?? 'OAuth failed')); return 1 }
        await new Promise((r) => setTimeout(r, 1000))
      }
      fail(new Error('OAuth timed out'))
      return 1
    } finally {
      rl.close()
    }
  })
}

async function mcpLogout(name: string): Promise<number> {
  return await withKernel(async (ctx) => {
    const cfg = ctx.mcp.get(name)
    if (!cfg) { fail(new Error(`MCP server '${name}' not found`)); return 1 }
    const svc = ctx.mcp as unknown as { tokensFile?: string; readTokens?: () => Record<string, unknown>; writeTokens?: (all: Record<string, unknown>) => void }
    if (svc.readTokens && svc.writeTokens) {
      const all = svc.readTokens()
      if (all && typeof all === 'object' && name in all) {
        delete (all as Record<string, unknown>)[name]
        svc.writeTokens(all)
        write(`${green('✓')} cleared OAuth tokens for '${name}' (config kept)\n`)
        return 0
      }
    }
    write(dim(`no stored OAuth tokens for '${name}'\n`))
    return 0
  })
}

// ── monitoring / security ───────────────────────────────────────────────────

export async function monitoringCommandNew(args: string[]): Promise<number> {
  const sub = args[0] ?? 'status'
  if (sub === 'status' || sub === 'list') {
    if (!existsSync(join(deapthHome(), 'config.yaml'))) { write(dim('no config.yaml — monitoring is unconfigured\n')); return 0 }
    try {
      const { parse } = await import('yaml') as unknown as { parse: (s: string) => unknown }
      const doc = parse(readFileSync(join(deapthHome(), 'config.yaml'), 'utf8')) as { monitoring?: { enabled?: boolean; endpoint?: string; redact?: boolean } } | null
      const m = doc?.monitoring
      const out = { enabled: m?.enabled === true, endpoint: m?.endpoint ?? null, redact: m?.redact !== false }
      if (args.includes('--json')) { write(JSON.stringify(out, null, 2) + '\n'); return 0 }
      write('monitoring\n')
      write(`  enabled:  ${out.enabled ? 'true' : 'false'}\n`)
      write(`  endpoint: ${out.endpoint ?? '(none)'}\n`)
      write('  redaction: on (no prompts/messages/tool args are exported by construction)\n')
      return 0
    } catch (e) { fail(e); return 1 }
  }
  if (sub === 'export') {
    const out = {
      generated_at: new Date().toISOString(),
      home: deapthHome(),
      node: process.version,
      platform: process.platform,
      config_redacted: existsSync(join(deapthHome(), 'config.yaml'))
        ? readFileSync(join(deapthHome(), 'config.yaml'), 'utf8').replace(/^(\s*(?:api_key|password|token|secret)\s*:\s*).*$/gim, '$1"[REDACTED]"')
        : '',
    }
    const file = flag(args, '--output') ?? join(deapthHome(), 'logs', 'monitoring-export.json')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(out, null, 2), 'utf8')
    write(`${green('✓')} diagnostics exported → ${file}\n`)
    return 0
  }
  process.stderr.write(`deapth monitoring: unknown subcommand '${sub}' (try: deapth monitoring --help)\n`)
  return 2
}

export async function securityCommandNew(args: string[]): Promise<number> {
  const sub = args[0] ?? 'audit'
  if (sub !== 'audit') {
    process.stderr.write(`deapth security: unknown subcommand '${sub}' (try: deapth security --help)\n`)
    return 2
  }
  const json = args.includes('--json')
  const online = args.includes('--online') || args.includes('--osv')
  const dir = join(deapthHome(), 'plugins')
  const pluginDirs = existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name) : []
  const redactVal = await configGet('security.redact_secrets')
  const redactOn = redactVal === '' || redactVal === 'true'
  let mcpNames: string[] = []
  try {
    const raw = JSON.parse(readFileSync(join(deapthHome(), 'mcp', 'servers.json'), 'utf8')) as Record<string, unknown>
    mcpNames = Object.keys(raw ?? {})
  } catch { mcpNames = [] }
  // Collect npm deps from plugin package.json files, for optional OSV.dev batch queries
  const npmDeps: Array<{ name: string; version?: string; source: string }> = []
  for (const n of pluginDirs) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, n, 'package.json'), 'utf8')) as { name?: string; version?: string; dependencies?: Record<string, string> }
      if (pkg.name) npmDeps.push({ name: pkg.name, ...(pkg.version ? { version: pkg.version } : {}), source: `plugin:${n}` })
      for (const [dn, dv] of Object.entries(pkg.dependencies ?? {})) {
        const ver = String(dv).replace(/^[~^=v]/, '').split(/\s|[<>=*|]/)[0]
        npmDeps.push({ name: dn, ...(ver && /^\d/.test(ver) ? { version: ver } : {}), source: `plugin:${n}` })
      }
    } catch { /* ignore malformed plugin manifest */ }
  }
  let osv: Record<string, unknown> = { status: 'offline', hint: 'pass --online to query api.osv.dev' }
  if (online) {
    try {
      const queries = npmDeps.map((d) => ({ package: { ecosystem: 'npm', name: d.name, ...(d.version ? { version: d.version } : {}) } }))
      if (!queries.length) {
        osv = { status: 'ok', queried: 0, vulnerable: 0 }
      } else {
        const resp = await fetch('https://api.osv.dev/v1/querybatch', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ queries }), signal: AbortSignal.timeout(10_000),
        })
        if (!resp.ok) throw new Error(`OSV API HTTP ${resp.status}`)
        const body = await resp.json() as { results?: Array<{ vulns?: Array<{ id?: string; summary?: string }> }> }
        const results = (body.results ?? []).map((r, i) => ({ package: npmDeps[i]?.name ?? '?', version: npmDeps[i]?.version ?? null, source: npmDeps[i]?.source ?? '', vulns: r.vulns ?? [] }))
        const vulnerable = results.filter((r) => r.vulns.length > 0)
        osv = { status: 'ok', queried: queries.length, vulnerable: vulnerable.length, results: vulnerable }
      }
    } catch (e) {
      osv = { status: 'error', error: String((e as Error)?.message ?? e), hint: 'network failure — rerun offline or check connectivity' }
    }
  }
  const result = {
    plugins: pluginDirs,
    mcp_servers: mcpNames,
    redaction: redactOn,
    osv_scan: osv,
  }
  if (json) { write(JSON.stringify(result, null, 2) + '\n'); return 0 }
  write(`supply-chain audit (${online ? 'online' : 'offline'})\n`)
  write(`  plugins scanned: ${pluginDirs.length}\n`)
  for (const n of pluginDirs) write(`    • ${n}\n`)
  write(`  mcp servers: ${mcpNames.length}${mcpNames.length ? ` (${mcpNames.join(', ')})` : ''}\n`)
  write(`  redaction: ${redactOn ? 'on' : 'off'}\n`)
  if (osv.status === 'offline') write(dim('  OSV.dev scan: offline — pass --online to query api.osv.dev\n'))
  else if (osv.status === 'error') write(`${yellow('OSV.dev scan failed:')} ${String(osv.error)}\n`)
  else write(`  OSV.dev scan: ${String(osv.vulnerable ?? 0)} vulnerable package(s) across ${String(osv.queried ?? 0)} queried\n`)
  return osv.status === 'error' ? 1 : 0
}

void configGet
void yellow
