/**
 * Management subcommands (admin surface): boot the kernel directly (no gateway) → call services → print.
 * chat / run go through the gateway subprocess (streaming chat); these subcommands don't stream, so going straight into the kernel is faster and simpler.
 * Covers: sessions(rename/export/optimize/repair) · skills(view/manage) · cron · memory ·
 * approvals · mcp · curator · doctor · logs · status · model · tools · usage.
 */

import {
  readFile,
  writeFile,
  readdir,
  rename as fsRename,
  stat as fsStat,
} from 'node:fs/promises'
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  renameSync,
} from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { boot } from '@deapth/app-boot'
import { activeSubprocess } from '@deapth/execution-subprocess'
import type { Context } from '@deapth/cordis'
import { SessionId } from '@deapth/session'
import type { SessionEvent } from '@deapth/session'
import type { CronJob } from '@deapth/cron'
import type { MemoryKind } from '@deapth/memory'
import { isServerEnabled } from '@deapth/mcp'
import { VERSION } from './index.ts'
import { scanLegacy, scanRuntimeCaches } from './legacy.ts'
// Side-effect import: load the ctx.* module augmentations (as stdio / gateway do).
import '@deapth/session-persistence'
import '@deapth/session-query'
import '@deapth/session-store'
import '@deapth/cron'
import '@deapth/memory'
import '@deapth/approval'
import '@deapth/mcp'
import '@deapth/curator'
import '@deapth/skills'
import '@deapth/tools'
import '@deapth/llm'
import '@deapth/agent-loop'
import '@deapth/slash'
import '@deapth/gateway'
import { deapthHome, activeProfile, configPath, configGet, profileDataHome, profilesRoot, configMigrate } from './config.ts'
import { dim, bold, green, red, yellow } from './term.ts'
import { printTable } from './table.ts'

const write = (s: string) => process.stdout.write(s)
const writeErr = (e: unknown) => process.stderr.write(`${red('✗')} ${e instanceof Error ? e.message : String(e)}\n`)

/** Session directory root (the jsonl truth layer; consistent with boot's `join(home, 'sessions')`). */
function sessionsRoot(): string {
  return join(deapthHome(), 'sessions')
}

/** cron storage (consistent with CronService's `join(home, 'cron')`). */
function cronDir(): string {
  return join(deapthHome(), 'cron')
}

// ---------------------------------------------------------------------------
// boot helper
// ---------------------------------------------------------------------------

/**
 * boot kernel → run fn → dispose fiber. Single entry: on boot failure or a thrown command error, print and return 1.
 * These commands don't stream chat, so booting the kernel directly is lighter than spawning a gateway subprocess.
 */
async function runAdmin(fn: (ctx: Context) => Promise<void>): Promise<number> {
  let ctx: Context | undefined
  try {
    ctx = await boot()
    // CLI management commands don't need gateway event frames: silence the output slot (otherwise the booted GatewayService would dump event JSON to stdout)
    try { (ctx as unknown as { gateway?: { setSink?: (fn: (line: string) => void) => void } }).gateway?.setSink?.(() => undefined) } catch { /* ignore */ }
    await fn(ctx)
    return 0
  } catch (error) {
    writeErr(error)
    return 1
  } finally {
    try {
      ctx?.fiber.dispose()
    } catch {
      // A failed dispose does not mask the command result
    }
  }
}

/** Session id → directory path (the id is already validated by the jsonl backend; here we just compose the directory name). */
function sessionDir(id: string): string {
  return join(sessionsRoot(), id)
}

// ---------------------------------------------------------------------------
// sessions (jsonl files based on session-persistence-jsonl)
// ---------------------------------------------------------------------------

interface SessionHeaderFile {
  version: number
  id: string
  createdAt: number
  title?: string
  [key: string]: unknown
}

/** Read header.json (returns undefined if it doesn't exist). */
async function readHeaderFile(id: string): Promise<SessionHeaderFile | undefined> {
  const p = join(sessionDir(id), 'header.json')
  try {
    return JSON.parse(await readFile(p, 'utf8')) as SessionHeaderFile
  } catch {
    return undefined
  }
}

/** `deapth sessions rename <id> <title...>`: write the display name into header.json's title field. */
export async function sessionsRenameCommand(id: string, title: string): Promise<number> {
  return runAdmin(async (ctx) => {
    const snap = await ctx.sessionPersistence.stat(SessionId(id))
    if (!snap) throw new Error(`session '${id}' not found`)
    const p = join(sessionDir(id), 'header.json')
    const header = (await readHeaderFile(id)) ?? ({} as SessionHeaderFile)
    header.title = title
    await writeFile(p, JSON.stringify(header, null, 2) + '\n', 'utf8')
    write(`Session '${id}' renamed to: ${title}\n`)
  })
}

/** `deapth sessions export <id> [output] [--format json|jsonl|md]`: export the session header + events. */
export async function sessionsExportCommand(id: string, output?: string, format?: string): Promise<number> {
  return runAdmin(async (ctx) => {
    const handle = await ctx.sessionPersistence.open(SessionId(id), 'read')
    try {
      const { header, events } = await handle.read()
      const inferred = format ?? (output?.toLowerCase().endsWith('.md') || output?.toLowerCase().endsWith('.markdown') ? 'md' : output?.toLowerCase().endsWith('.jsonl') ? 'jsonl' : 'json')
      let text: string
      if (inferred === 'jsonl') {
        text = events.map((e) => JSON.stringify(e)).join('\n') + '\n'
      } else if (inferred === 'md' || inferred === 'markdown') {
        const lines: string[] = [`# Session ${id}`, '']
        const h = header as unknown as Record<string, unknown>
        if (typeof h.createdAt === 'number') lines.push(`- created: ${new Date(h.createdAt).toISOString()}`)
        if (typeof h.title === 'string' && h.title) lines.push(`- title: ${h.title}`)
        lines.push(`- events: ${events.length}`, '')
        const evs = events as unknown as Array<{ type?: string; data?: Record<string, unknown> }>
        for (const ev of evs) {
          if (ev.type === 'user/message') lines.push('## User', '', String(ev.data?.content ?? ''), '')
          else if (ev.type === 'assistant/message' && String(ev.data?.content ?? '').trim()) lines.push('## Assistant', '', String(ev.data?.content ?? ''), '')
          else if (ev.type === 'tool/result') lines.push(`### Tool ${String(ev.data?.name ?? '')}${ev.data?.isError ? ' (error)' : ''}`, '', String(ev.data?.content ?? ''), '')
        }
        text = lines.join('\n')
      } else if (inferred === 'json') {
        text = JSON.stringify({ header, events }, null, 2) + '\n'
      } else {
        throw new Error(`unsupported export format '${inferred}' (use json|jsonl|md)`)
      }
      if (output && output !== '-') {
        await writeFile(output, text, 'utf8')
        write(`Exported session '${id}' (${events.length} events, ${inferred}) to ${output}\n`)
      } else {
        write(text)
      }
    } finally {
      await handle.close().catch(() => {})
    }
  })
}

/** `deapth sessions optimize`: rebuild the disposable sqlite index from the jsonl truth layer. */
export async function sessionsOptimizeCommand(): Promise<number> {
  return runAdmin(async (ctx) => {
    const snaps = await ctx.sessionPersistence.list()
    let indexed = 0
    for (const snap of snaps) {
      const handle = await ctx.sessionPersistence.open(snap.header.id, 'read')
      try {
        const { events } = await handle.read()
        ctx.sessionQuery.index(snap.header.id, snap.header, events)
        indexed++
      } catch {
        // A single failed session read does not block the whole run
      } finally {
        await handle.close().catch(() => {})
      }
    }
    write(`Optimized ${indexed} session(s): rebuilt FTS index from jsonl truth.\n`)
  })
}

/** `deapth sessions repair [--check-only]`: scan jsonl files for corrupt lines, fix/report. */
export async function sessionsRepairCommand(opts: { checkOnly: boolean; noBackup: boolean }): Promise<number> {
  return runAdmin(async (ctx) => {
    const root = sessionsRoot()
    const names = await readdir(root).catch(() => [] as string[])
    let repaired = 0
    let issues = 0
    for (const name of names) {
      if (name.startsWith('.')) continue
      const dir = join(root, name)
      const headerPath = join(dir, 'header.json')
      const logPath = join(dir, 'session.jsonl')
      if (!existsSync(headerPath)) {
        write(`${red('✗')} ${name}: missing header.json\n`)
        issues++
        continue
      }
      const log = await readFile(logPath, 'utf8').catch(() => null)
      if (log === null) {
        write(`${red('✗')} ${name}: missing session.jsonl\n`)
        issues++
        continue
      }
      const badLines: number[] = []
      const lines = log.split('\n')
      lines.forEach((line, i) => {
        const t = line.trim()
        if (!t) return
        try {
          JSON.parse(t)
        } catch {
          badLines.push(i)
        }
      })
      if (badLines.length === 0) continue
      issues++
      if (opts.checkOnly) {
        write(`${yellow('⚠')} ${name}: ${badLines.length} corrupt line(s)\n`)
        continue
      }
      if (!opts.noBackup) {
        await fsRename(logPath, `${logPath}.bak`).catch(() => {})
      }
      const kept = lines.filter((_, i) => !badLines.includes(i))
      await writeFile(logPath, kept.join('\n'), 'utf8')
      write(`${green('✓')} ${name}: dropped ${badLines.length} corrupt line(s)\n`)
      repaired++
    }
    // Rebuild the index from the truth layer after repair
    if (repaired > 0) {
      const snaps = await ctx.sessionPersistence.list()
      for (const snap of snaps) {
        const handle = await ctx.sessionPersistence.open(snap.header.id, 'read')
        try {
          ctx.sessionQuery.index(snap.header.id, snap.header, (await handle.read()).events)
        } catch {
          // ignore
        } finally {
          await handle.close().catch(() => {})
        }
      }
    }
    if (issues === 0) write('All sessions are clean; nothing to repair.\n')
    else if (opts.checkOnly) write(`${issues} session(s) need repair.\n`)
    else write(`Repaired ${repaired}/${issues} session(s).\n`)
  })
}

// ---------------------------------------------------------------------------
// skills
// ---------------------------------------------------------------------------

/** `deapth skills view <name>`: print the full SKILL.md text. */
export async function skillsViewCommand(name: string): Promise<number> {
  return runAdmin(async (ctx) => {
    const content = await ctx.skills.load(name)
    if (!content) throw new Error(`skill '${name}' not found`)
    write(content.endsWith('\n') ? content : content + '\n')
  })
}

/** `deapth skills manage '<json>'`: call the skill_manage tool directly. json is `{operations:[...]}` or a bare `[...]`. */
export async function skillsManageCommand(json: string): Promise<number> {
  return runAdmin(async (ctx) => {
    const tool = ctx.tools.get('skill_manage')
    if (!tool) throw new Error('skill_manage tool is not registered')
    let parsed: unknown
    try {
      parsed = JSON.parse(json)
    } catch {
      throw new Error('skills manage expects a JSON payload (see skill_manage tool schema)')
    }
    const payload = Array.isArray(parsed) ? { operations: parsed } : parsed
    const result = (await tool.execute(payload, {})) as { success?: boolean; message?: string }
    write(`${result?.success === false ? red('✗') : green('✓')} ${result?.message ?? JSON.stringify(result)}\n`)
  })
}

// ---------------------------------------------------------------------------
// cron
// ---------------------------------------------------------------------------

function loadCronJobs(): CronJob[] {
  const p = join(cronDir(), 'jobs.json')
  if (!existsSync(p)) return []
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8'))
    if (Array.isArray(raw)) return raw as CronJob[]
    if (raw && typeof raw === 'object' && Array.isArray((raw as { jobs?: unknown }).jobs)) {
      return (raw as { jobs: CronJob[] }).jobs
    }
    return []
  } catch {
    return []
  }
}

function saveCronJobs(jobs: CronJob[]): void {
  mkdirSync(cronDir(), { recursive: true })
  const p = join(cronDir(), 'jobs.json')
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(jobs, null, 2), 'utf8')
  renameSync(tmp, p)
}

const fmtTime = (ms: number | null): string => (ms ? new Date(ms).toISOString() : '-')
const stateLabel = (j: CronJob): string => {
  if (j.last_status === 'running') return yellow('running')
  if (!j.enabled) return dim('paused')
  if (j.last_status === 'error') return red('error')
  if (j.last_status === 'ok') return green('ok')
  return dim('scheduled')
}

/** `deapth cron list`: list all scheduled jobs. */
export async function cronListCommand(args: string[] = []): Promise<number> {
  return runAdmin(async (ctx) => {
    const jobs = ctx.cron.listJobs()
    if (args.includes('--json')) {
      write(JSON.stringify(jobs.map((j) => ({ id: j.id, name: j.name, enabled: j.enabled, schedule: j.schedule, last_status: j.last_status, last_error: j.last_error ?? null, next_run_at: j.next_run_at, last_run_at: j.last_run_at, current_stage: j.current_stage ?? null })), null, 2) + '\n')
      return
    }
    if (jobs.length === 0) {
      write('no cron jobs\n')
      return
    }
    printTable([
      { header: '#', align: 'right', weight: 0, maxWidth: 4 },
      { header: 'State', weight: 0, maxWidth: 10 },
      { header: 'ID', weight: 0, maxWidth: 22 },
      { header: 'Name', weight: 0, maxWidth: 24 },
      { header: 'Schedule', weight: 0, maxWidth: 22 },
      { header: 'Next run', weight: 1, maxWidth: 20 },
    ], jobs.map((j, i) => [String(i + 1), stateLabel(j), j.id, j.name, j.schedule_display || j.schedule, fmtTime(j.next_run_at)]), { footer: `${jobs.length} job(s)` })
  })
}

/** `deapth cron status`: aggregated job status. */
export async function cronStatusCommand(): Promise<number> {
  return runAdmin(async (ctx) => {
    try { await ctx.cron.recoverStale() } catch { /* ignore */ }
    const jobs = ctx.cron.listJobs()
    const enabled = jobs.filter((j) => j.enabled).length
    // Cross-process: running is based on last_status in jobs.json (isRunning only reflects this process's memory; the CLI can never see jobs running in another process)
    const running = jobs.filter((j) => j.last_status === 'running').length
    write(`cron jobs: ${jobs.length} total, ${enabled} enabled, ${running} running\n`)
    const rows = jobs.map((j, i) => {
      const elapsed = j.last_status === 'running' && j.last_run_at ? Math.max(0, Math.round((Date.now() - j.last_run_at) / 1000)) : undefined
      return [String(i + 1), stateLabel(j), j.id, j.name, String(j.last_status ?? '—'), j.last_status === 'running' ? `${j.current_stage ?? 'starting'}${elapsed !== undefined ? ` · ${elapsed}s` : ''}` : (j.last_error ?? '—')]
    })
    printTable([
      { header: '#', align: 'right', weight: 0, maxWidth: 4 },
      { header: 'State', weight: 0, maxWidth: 10 },
      { header: 'ID', weight: 0, maxWidth: 20 },
      { header: 'Name', weight: 0, maxWidth: 22 },
      { header: 'Last', weight: 0, maxWidth: 10 },
      { header: 'Stage / Error', weight: 1, maxWidth: 34 },
    ], rows)
  })
}

/** `deapth cron pause <job>`: pause (enabled=false + paused_reason). */
export async function cronPauseCommand(jobRef: string): Promise<number> {
  return runAdmin(async (ctx) => {
    const r = await ctx.cron.pause(jobRef)
    if (!r.ok) throw new Error(r.error ?? 'pause failed')
    write(`${r.message}\n`)
  })
}

/** `deapth cron resume <job>`: resume (enabled=true, recompute next_run_at if missing). */
export async function cronResumeCommand(jobRef: string): Promise<number> {
  return runAdmin(async (ctx) => {
    const r = await ctx.cron.resume(jobRef)
    if (!r.ok) throw new Error(r.error ?? 'resume failed')
    write(`${r.message}\n`)
  })
}

/** `deapth cron run <job>`: trigger immediately (mark due + ctx.cron.tick dispatch). */
export async function cronRunCommand(jobRef: string, opts: { background?: boolean } = {}): Promise<number> {
  if (opts.background) {
    // Background execution: detach a subprocess running the same command (without --background), logs to ~/.deapth/cron/logs/<job>.log
    return runAdmin(async (ctx) => {
      try { await ctx.cron.recoverStale() } catch { /* ignore */ }
      const job = ctx.cron.getJob(jobRef)
      if (!job) throw new Error(`cron job '${jobRef}' not found`)
      if (ctx.cron.history({ ref: job.id, limit: 1 }).some((e) => e.status === 'running')) {
        write(`⚠ job '${job.name}' (${job.id}) appears to be running already; see: deapth cron status\n`)
        return
      }
      const logDir = join(deapthHome(), 'cron', 'logs')
      mkdirSync(logDir, { recursive: true })
      const logPath = join(logDir, `${job.id}.log`)
      const cliBin = process.argv[1] ?? 'deapth'
      const sub = activeSubprocess()
      if (!sub) throw new Error('subprocess service unavailable')
      const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
      const shellCmd = process.platform === 'win32'
        ? `"${process.execPath}" "${cliBin}" cron run ${job.id} >> "${logPath}" 2>&1`
        : `${q(process.execPath)} ${q(cliBin)} cron run ${q(job.id)} >> ${q(logPath)} 2>&1`
      const handle = sub.spawn({
        command: shellCmd, shell: true,
        env: { DEAPTH_HOME: deapthHome() }, envMode: 'scrub',
        stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',
        detached: true, detachedDaemon: true, windowsHide: true,
        meta: { service: 'cron-background', jobId: job.id },
      })
      write(`⤴ running ${job.name} (${job.id}) in background (pid ${handle.pid ?? 0}) — log: ${logPath}\n`)
      write(`   watch: deapth cron status   |   stop: deapth cron cancel ${job.id}\n`)
    })
  }
  return runAdmin(async (ctx) => {
    try { await ctx.cron.recoverStale() } catch { /* ignore */ }
    const job = ctx.cron.getJob(jobRef)
    if (!job) throw new Error(`cron job '${jobRef}' not found`)
    write(`▶ running ${job.name} (${job.id}) … (Ctrl-C cancels cleanly; use --background to detach)\n`)
    const ac = new AbortController()
    const t0 = Date.now()
    let lastStage = ''
    const onSig = () => {
      write('\n■ cancelling…\n')
      ac.abort()
    }
    process.once('SIGINT', onSig)
    process.once('SIGTERM', onSig)
    // live phase: poll jobs.json's current_stage / progress_at every second
    const timer = setInterval(() => {
      try {
        const cur = ctx.cron.getJob(job.id)
        const stage = cur?.current_stage ?? (cur?.last_status === 'running' ? 'starting' : '')
        const elapsed = ((Date.now() - t0) / 1000).toFixed(0)
        if (stage && stage !== lastStage) {
          lastStage = stage
          write(`  [${elapsed}s] ${stage}\n`)
        } else if (stage && Number(elapsed) % 10 === 0) {
          write(`  [${elapsed}s] ${stage} …\n`)
        }
      } catch { /* ignore */ }
    }, 1000)
    let r: Awaited<ReturnType<typeof ctx.cron.runNow>>
    try {
      r = await ctx.cron.runNow(jobRef, { signal: ac.signal })
    } finally {
      clearInterval(timer)
      process.removeListener('SIGINT', onSig)
      process.removeListener('SIGTERM', onSig)
    }
    if (r.output) {
      const out = r.output.trim()
      write((out.length > 20000 ? out.slice(0, 20000) + '\n… (truncated)' : out) + '\n')
    }
    if (r.ok) {
      write(`✓ ${job.name} (${job.id}) ${r.status ?? 'ok'} (${((Date.now() - t0) / 1000).toFixed(1)}s)\n`)
    } else {
      throw new Error(`cron job failed: ${r.error ?? r.status ?? 'unknown'} (see: deapth cron history ${job.id})`)
    }
  })
}

/** `deapth cron cancel <job>`: cancel an in-flight run / clean up a zombie stuck in running state. */
export async function cronCancelCommand(jobRef: string): Promise<number> {
  return runAdmin(async (ctx) => {
    const r = await ctx.cron.cancel(jobRef)
    write(`${r.message}\n`)
    if (!r.ok) return
  })
}

// ---------------------------------------------------------------------------
// cron add / edit / remove / history
// ---------------------------------------------------------------------------

export async function cronAddCommand(
  schedule: string,
  prompt: string,
  opts: { name?: string; deliver?: string; timezone?: string; script?: string; noAgent?: boolean } = {},
): Promise<number> {
  return runAdmin(async (ctx) => {
    const r = await ctx.cron.create({
      schedule,
      prompt,
      ...(opts.noAgent ? { no_agent: true } : {}),
      ...(opts.script ? { script: opts.script } : {}),
      ...(opts.name ? { name: opts.name } : {}),
      ...(opts.deliver ? { deliver: opts.deliver } : {}),
      ...(opts.timezone ? { timezone: opts.timezone } : {}),
    })
    if (!r.ok || !r.job) throw new Error(r.error ?? 'failed to create cron job')
    const j = r.job
    write(`✓ created ${j.name} (${j.id})\n`)
    write(`  schedule: ${j.schedule}${j.next_run_at ? `  next: ${new Date(j.next_run_at).toISOString()}` : ''}\n`)
  })
}

export async function cronEditCommand(
  jobRef: string,
  patch: { schedule?: string; prompt?: string; name?: string; deliver?: string; timezone?: string },
): Promise<number> {
  return runAdmin(async (ctx) => {
    const r = await ctx.cron.update(jobRef, patch as never)
    if (!r.ok || !r.job) throw new Error(r.error ?? 'failed to update cron job')
    write(`✓ updated ${r.job.name} (${r.job.id})\n`)
  })
}

export async function cronRemoveCommand(jobRef: string): Promise<number> {
  return runAdmin(async (ctx) => {
    const r = await ctx.cron.remove(jobRef)
    if (!r.ok) throw new Error(r.error ?? `cron job '${jobRef}' not found`)
    write(`✓ removed ${r.job?.name ?? jobRef}${r.job ? ` (${r.job.id})` : ''}\n`)
  })
}

export async function cronHistoryCommand(jobRef?: string, limit = 20): Promise<number> {
  return runAdmin(async (ctx) => {
    const rows = ctx.cron.history({ ...(jobRef ? { ref: jobRef } : {}), limit })
    if (!rows.length) {
      write('no executions recorded\n')
      return
    }
    printTable([
      { header: '#', align: 'right', weight: 0, maxWidth: 4 },
      { header: 'Started', weight: 0, maxWidth: 20 },
      { header: 'Job', weight: 0, maxWidth: 26 },
      { header: 'Status', weight: 0, maxWidth: 9 },
      { header: 'Duration', align: 'right', weight: 0, maxWidth: 8 },
      { header: 'Trigger', weight: 0, maxWidth: 10 },
      { header: 'Error', weight: 1, maxWidth: 28 },
    ], rows.map((r, i) => {
      const dur = r.finishedAt && r.finishedAt > r.startedAt ? `${((r.finishedAt - r.startedAt) / 1000).toFixed(1)}s` : '0.0s'
      return [String(i + 1), new Date(r.startedAt).toISOString().replace('T', ' ').slice(0, 19), `${r.jobName} (${r.jobId})`, r.status, dur, r.trigger ?? '—', r.error ?? '—']
    }), { footer: `${rows.length} execution(s)` })
  })
}

// ---------------------------------------------------------------------------
// memory get / set (MEMORY.md / USER.md truth layer)
// ---------------------------------------------------------------------------

function parseMemoryKind(target: string): MemoryKind {
  const t = target.trim().toLowerCase()
  if (t === 'memory' || t === 'user') return t
  throw new Error(`unknown memory target '${target}' (use: memory | user)`)
}

export async function memoryGetCommand(target: string): Promise<number> {
  const kind = parseMemoryKind(target)
  return runAdmin(async (ctx) => {
    const content = await ctx.memory.get(kind)
    const usage = await ctx.memory.usage(kind)
    write(content ? (content.endsWith('\n') ? content : `${content}\n`) : '')
    process.stderr.write(`— ${kind}: ${usage.entries} entries, ${usage.chars}/${usage.limit} chars\n`)
  })
}

export async function memorySetCommand(target: string, content: string): Promise<number> {
  const kind = parseMemoryKind(target)
  return runAdmin(async (ctx) => {
    const r = await ctx.memory.set(kind, content)
    if (!r.success) throw new Error(r.message ?? 'memory write failed')
    write(`✓ ${kind} updated (${r.usage})\n`)
  })
}

// ---------------------------------------------------------------------------
// approvals pending / approve / deny (view and answer the pending approval queue across sessions)
// ---------------------------------------------------------------------------

interface PendingEntry {
  requestId?: string
  command?: string
  toolName?: string
  reason?: string
  createdAt?: number
}

function allPendingApprovals(ctx: Context): Array<{ sessionKey: string; entry: PendingEntry }> {
  const svc = ctx.approval as unknown as { pending?: Map<string, Map<string, unknown>> }
  const out: Array<{ sessionKey: string; entry: PendingEntry }> = []
  const pending = svc.pending
  if (!pending) return out
  for (const sessionKey of pending.keys()) {
    for (const p of ctx.approval.pendingApprovals(sessionKey) ?? []) out.push({ sessionKey, entry: p as PendingEntry })
  }
  return out
}

export async function approvalsPendingCommand(): Promise<number> {
  return runAdmin(async (ctx) => {
    const list = allPendingApprovals(ctx)
    if (!list.length) {
      write('no pending approvals\n')
      return
    }
    printTable([
      { header: '#', align: 'right', weight: 0, maxWidth: 4 },
      { header: 'Request ID', weight: 0, maxWidth: 22 },
      { header: 'Session', weight: 0, maxWidth: 26 },
      { header: 'Tool', weight: 0, maxWidth: 14 },
      { header: 'Command / Reason', weight: 1, maxWidth: 42 },
    ], list.map(({ sessionKey, entry }, i) => [String(i + 1), String(entry.requestId ?? '—'), sessionKey, String(entry.toolName ?? '—'), String(entry.command ?? entry.reason ?? '—')]), { footer: `${list.length} pending approval(s)` })
  })
}

export async function approvalsApproveCommand(id: string): Promise<number> {
  return runAdmin(async (ctx) => {
    const hit = allPendingApprovals(ctx).find((x) => x.entry.requestId === id)
    if (!hit) throw new Error(`pending approval '${id}' not found`)
    const n = ctx.approval.resolveApproval(hit.sessionKey, 'once', { requestId: id })
    write(n > 0 ? `✓ approved ${id} (session ${hit.sessionKey})\n` : `✗ could not approve ${id}\n`)
  })
}

export async function approvalsDenyCommand(id: string): Promise<number> {
  return runAdmin(async (ctx) => {
    const hit = allPendingApprovals(ctx).find((x) => x.entry.requestId === id)
    if (!hit) throw new Error(`pending approval '${id}' not found`)
    const n = ctx.approval.resolveApproval(hit.sessionKey, 'deny', { requestId: id })
    write(n > 0 ? `✓ denied ${id} (session ${hit.sessionKey})\n` : `✗ could not deny ${id}\n`)
  })
}

// ---------------------------------------------------------------------------
// mcp list / install / remove
// ---------------------------------------------------------------------------

export async function mcpListCommand(): Promise<number> {
  return runAdmin(async (ctx) => {
    const servers = ctx.mcp.list()
    const names = Object.keys(servers)
    if (!names.length) {
      write('no MCP servers configured\n')
      return
    }
    for (const name of names) {
      const cfg = servers[name]!
      const enabled = isServerEnabled(cfg as never)
      const target = cfg.url ? cfg.url : [cfg.command, ...(cfg.args ?? [])].filter(Boolean).join(' ')
      write(`${enabled ? '●' : '○'} ${name}  ${target}\n`)
    }
  })
}

export async function mcpInstallCommand(name: string, target: string): Promise<number> {
  return runAdmin(async (ctx) => {
    const isUrl = /^https?:\/\//i.test(target)
    const r = await ctx.mcp.install(name, isUrl ? { name, url: target, auth: 'none' } : { name, command: target })
    write(`✓ installed MCP server '${name}' (${r.transport}) — ${r.toolCount} tool(s)${r.needsOAuth ? ', needs OAuth (deapth mcp authorize)' : ''}\n`)
    if (r.registrationError) throw new Error(`installed but failed to register tools: ${r.registrationError}`)
  })
}

export async function mcpRemoveCommand(name: string): Promise<number> {
  return runAdmin(async (ctx) => {
    const r = ctx.mcp.remove(name)
    if (!r.removed) throw new Error(`MCP server '${name}' not found`)
    write(`✓ removed MCP server '${name}'\n`)
  })
}

// ---------------------------------------------------------------------------
// curator / doctor / logs / status / model / tools / usage
// ---------------------------------------------------------------------------

export async function curatorStatusCommand(): Promise<number> {
  return runAdmin(async (ctx) => {
    const clusters = await ctx.curator.findClusters(2)
    const archived = await ctx.curator.listArchived()
    write(`curator: ${clusters.length} merge candidate cluster(s), ${archived.length} archived skill(s)\n`)
    for (const c of clusters) {
      const names = (c as unknown as { names?: string[]; skills?: string[] }).names ?? (c as unknown as { skills?: string[] }).skills ?? []
      write(`  cluster: ${names.join(', ') || JSON.stringify(c).slice(0, 120)}\n`)
    }
  })
}

export async function doctorCommand(args: string[] = []): Promise<number> {
  return runAdmin(async (ctx) => {
    const json = args.includes('--json')
    const fix = args.includes('--fix')
    const checks: Array<[string, boolean, string]> = []
    const homeFix = deapthHome()
    if (fix) { for (const d of ['sessions', 'skills', 'memories', 'workspace', 'cron', 'logs']) { try { mkdirSync(join(homeFix, d), { recursive: true }) } catch { /* ignore */ } } }
    const cfgPath = configPath()
    if (fix && !existsSync(cfgPath)) {
      // Align with Hermes `doctor --fix`: seed the annotated template config when missing.
      try { await configMigrate() } catch { /* reported by config.yaml check below */ }
    }
    checks.push(['config.yaml', existsSync(cfgPath), cfgPath])
    const provider = await configGet('model.provider')
    const model = await configGet('model.model')
    checks.push(['model config', Boolean(provider && model), `${provider}/${model}`])
    checks.push(['llm adapter', Boolean(ctx.llm), 'llm service loaded'])
    const home = deapthHome()
    let writable = true
    try { mkdirSync(join(home, 'workspace'), { recursive: true }) } catch { writable = false }
    checks.push(['deapth home writable', writable, home])
    let cronOk = true
    try { ctx.cron.listJobs() } catch { cronOk = false }
    checks.push(['cron store', cronOk, join(home, 'cron')])
    let memOk = true
    try { await ctx.memory.get('memory') } catch { memOk = false }
    checks.push(['memory store', memOk, join(home, 'memories')])
    checks.push(['tools', ctx.tools.list().length > 0, `${ctx.tools.list().length} tool(s)`])
    try {
      const rg = spawnSync('rg', ['--version'], { encoding: 'utf8' })
      const rgLine = String(rg.stdout ?? '').split(/\r?\n/)[0] ?? ''
      checks.push(['ripgrep (rg)', true, rg.status === 0 ? rgLine || 'rg available' : 'not on PATH (search_files will use built-in JS fallback)'])
    } catch { checks.push(['ripgrep (rg)', true, 'not on PATH (search_files will use built-in JS fallback)']) }
    checks.push(['skills', Boolean(ctx.skills), 'skills service loaded'])
    checks.push(['gateway', Boolean(ctx.gateway), 'gateway service loaded'])
    const wr = (ctx as unknown as { workspaceRegistry?: { list: () => Array<{ id: string; title: string }>; health: () => Array<{ id: string; problems: string[] }>; defaultWorkspaceId: string } }).workspaceRegistry
    if (wr) {
      const list = wr.list()
      const health = wr.health()
      checks.push(['workspace registry', health.length === 0, `${list.length} workspace(s), default=${wr.defaultWorkspaceId}`])
      for (const h of health) checks.push([`workspace ${h.id}`, false, h.problems.join('; ')])
    } else {
      checks.push(['workspace registry', false, 'workspaceRegistry service not loaded'])
    }
    const legacy = scanLegacy(home)
    checks.push(['legacy data', legacy.length === 0, legacy.length ? `${legacy.length} legacy item(s) — run \`deapth cleanup --legacy\`` : 'none'])
    const staleCaches = scanRuntimeCaches(home)
    checks.push(['runtime artifacts', staleCaches.length === 0, staleCaches.length ? `${staleCaches.length} stale cache item(s) (>7d) — run \`deapth cleanup --yes\`` : 'none stale'])
    // Profile health: record is parseable, isolated data root exists
    const profileIssues: string[] = []
    let profileNames: string[] = []
    try {
      const root = profilesRoot()
      if (existsSync(root)) {
        profileNames = (await readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort()
        for (const name of profileNames) {
          try {
            const dataDir = profileDataHome(name)
            if (!existsSync(dataDir)) profileIssues.push(`${name}: data root missing (${dataDir})`)
          } catch (e) { profileIssues.push(`${name}: ${(e as Error)?.message ?? e}`) }
        }
      }
    } catch (e) { profileIssues.push((e as Error)?.message ?? String(e)) }
    checks.push(['profiles', profileIssues.length === 0, profileIssues.length ? profileIssues.slice(0, 3).join('; ') : `default=${activeProfile()}${profileNames.length ? `, named=${profileNames.join(',')}` : ''}`])
    if (args.includes('--live')) {
      const gwFile = join(home, 'gateway', 'runtime.json')
      let livePid: number | null = null
      let liveUrl: string | null = null
      let liveAlive = false
      try {
        const rt = existsSync(gwFile) ? JSON.parse(readFileSync(gwFile, 'utf8')) as { pid?: number; url?: string } : null
        if (rt && typeof rt.pid === 'number') { livePid = rt.pid; liveUrl = typeof rt.url === 'string' ? rt.url : null; try { process.kill(rt.pid, 0); liveAlive = true } catch { liveAlive = false } }
      } catch { /* malformed runtime */ }
      checks.push(['live gateway', liveAlive, liveAlive ? `pid=${livePid}${liveUrl ? ` url=${liveUrl}` : ''}` : 'not running (run `deapth serve` or start TUI)'])
      const paused = existsSync(join(home, 'states', 'paused.json'))
      checks.push(['live paused state', !paused, paused ? 'paused (emergency stop) — run `deapth resume`' : 'not paused'])
      let cronLive = true
      try { const jobs = ctx.cron.listJobs() as Array<{ enabled?: boolean }>; checks.push(['live cron jobs', true, `${jobs.length} job(s), ${jobs.filter((j) => j.enabled).length} enabled`]) } catch { cronLive = false; checks.push(['live cron jobs', false, 'cron list failed']) }
      void cronLive
    }
    let bad = 0
    for (const [name, ok] of checks) if (!ok) bad++
    if (json) {
      write(JSON.stringify({ ok: bad === 0, passed: checks.length - bad, total: checks.length, checks: checks.map(([name, ok, detail]) => ({ name, ok, detail })) }, null, 2) + '\n')
      if (bad) throw new Error(`${bad} check(s) failed`)
      return
    }
    printTable([
      { header: '#', align: 'right', weight: 0, maxWidth: 4 },
      { header: 'Check', weight: 0, maxWidth: 18 },
      { header: 'Status', weight: 0, maxWidth: 8 },
      { header: 'Detail', weight: 1, maxWidth: 56 },
    ], checks.map(([name, ok, detail], i) => [String(i + 1), name, ok ? '✓ pass' : '✗ fail', detail || '—']))
    write(`\n${checks.length - bad}/${checks.length} checks passed${fix ? ' (--fix applied directory fixes)' : ''}\n`)
    if (bad) throw new Error(`${bad} check(s) failed`)
  })
}

export async function logsCommand(): Promise<number> {
  return runAdmin(async () => {
    const dir = join(deapthHome(), 'logs')
    if (!existsSync(dir)) {
      write('no logs directory yet\n')
      return
    }
    const files = (await readdir(dir)).filter((f) => f.endsWith('.log')).sort()
    if (!files.length) {
      write('no log files yet\n')
      return
    }
    const latest = files[files.length - 1]!
    const text = await readFile(join(dir, latest), 'utf8')
    const lines = text.split('\n').filter(Boolean)
    write(`${dim(latest)}\n${lines.slice(-60).join('\n')}\n`)
  })
}

export async function statusCommand(args: string[] = []): Promise<number> {
  return runAdmin(async (ctx) => {
    const json = args.includes('--json')
    const provider = await configGet('model.provider')
    const model = await configGet('model.model')
    const jobs = ctx.cron.listJobs()
    const running = jobs.filter((j) => j.last_status === 'running').length
    const sessionsDir = sessionsRoot()
    let sessions = 0
    if (existsSync(sessionsDir)) {
      try {
        for (const d of await readdir(sessionsDir)) {
          try { if ((await fsStat(join(sessionsDir, d))).isDirectory()) sessions++ } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
    }
    const gwFile = join(deapthHome(), 'gateway', 'runtime.json')
    let gw: Record<string, unknown> | null = null
    try { gw = existsSync(gwFile) ? JSON.parse(readFileSync(gwFile, 'utf8')) as Record<string, unknown> : null } catch { gw = null }
    let gwAlive = false
    if (gw && typeof gw.pid === 'number') { try { process.kill(gw.pid, 0); gwAlive = true } catch { gwAlive = false } }
    const full = args.includes('--full')
    const toolNames = full ? ctx.tools.list().map((t) => String((t as { name?: string }).name ?? '')).filter(Boolean).sort() : undefined
    const wr = full ? (ctx as unknown as { workspaceRegistry?: { list: () => Array<{ id: string; title?: string }>; defaultWorkspaceId?: string } }).workspaceRegistry : undefined
    const workspaces = wr ? wr.list().map((w) => ({ id: w.id, title: w.title ?? w.id })) : undefined
    const out = {
      version: VERSION, home: deapthHome(), config: configPath(), config_exists: existsSync(configPath()),
      profile: activeProfile(),
      model: { provider: provider || null, model: model || null },
      tools: ctx.tools.list().length, sessions,
      cron: { total: jobs.length, enabled: jobs.filter((j) => j.enabled).length, running },
      gateway: gw ? { running: gwAlive, pid: gw.pid ?? null, url: gw.url ?? null } : { running: false },
      paused: existsSync(join(deapthHome(), 'states', 'paused.json')),
      ...(full ? { tool_names: toolNames, workspaces, workspace_default: wr?.defaultWorkspaceId ?? null } : {}),
    }
    if (json) { write(JSON.stringify(out, null, 2) + '\n'); return }
    write(`${bold('Deapth Agent')} status\n`)
    write(`  home:      ${out.home}\n`)
    write(`  config:    ${out.config}${out.config_exists ? '' : ' (missing)'}\n`)
    write(`  model:     ${provider || '-'} / ${model || '-'}\n`)
    write(`  tools:     ${out.tools}\n`)
    write(`  sessions:  ${sessions}\n`)
    write(`  cron:      ${jobs.length} job(s), ${out.cron.enabled} enabled, ${running} running\n`)
    write(`  gateway:   ${gw ? (gwAlive ? green('running') + ` pid=${gw.pid} url=${gw.url}` : yellow('stale runtime.json')) : dim('not running')}\n`)
    if (out.paused) write(`  ${yellow('paused')} (emergency stop active — run \`deapth resume\`)\n`)
    if (full) {
      if (workspaces?.length) write(`  workspaces: ${workspaces.map((w) => w.id).join(', ')} (default=${wr?.defaultWorkspaceId ?? '?'})\n`)
      if (toolNames?.length) write(`  tool names: ${toolNames.join(', ')}\n`)
      write(`  profile:   ${activeProfile()}\n`)
    }
  })
}

export async function modelCommand(): Promise<number> {
  return runAdmin(async () => {
    const keys = ['model.provider', 'model.model', 'model.base_url', 'model.reasoning_effort', 'model.temperature', 'model.top_p', 'model.max_tokens']
    for (const k of keys) {
      const v = await configGet(k)
      if (v !== undefined && v !== null && v !== '') write(`${k.replace('model.', '')}: ${String(v)}\n`)
    }
  })
}

export async function toolsCommand(): Promise<number> {
  return runAdmin(async (ctx) => {
    const tools = ctx.tools.list()
    write(`${tools.length} tool(s)\n`)
    for (const t of tools) {
      const name = (t as { name?: string }).name ?? '-'
      const desc = String((t as { description?: string }).description ?? '').split('\n')[0]!.slice(0, 100)
      write(`  ${name.padEnd(22)} ${desc}\n`)
    }
  })
}

export async function usageCommand(sessionId?: string, opts: { json?: boolean } = {}): Promise<number> {
  return runAdmin(async (ctx) => {
    const snaps = await ctx.sessionPersistence.list()
    const filtered = snaps.filter((s) => !sessionId || String(s.header.id) === sessionId || String(s.header.id).includes(sessionId))
    let input = 0, output = 0, reasoning = 0, cacheRead = 0, cacheWrite = 0, calls = 0, sessions = 0
    for (const snap of filtered) {
      try {
        const handle = await ctx.sessionPersistence.open(snap.header.id, 'read')
        try {
          const { events } = await handle.read()
          sessions += 1
          for (const e of events as SessionEvent[]) {
            const u = e.usage
            if (!u) continue
            calls += 1
            input += u.inputTokens ?? 0
            output += u.outputTokens ?? 0
            cacheRead += u.cacheReadTokens ?? 0
            cacheWrite += u.cacheWriteTokens ?? 0
            reasoning += u.reasoningTokens ?? 0
          }
        } finally {
          await handle.close().catch(() => {})
        }
      } catch { /* skip unreadable session */ }
    }
    const result = {
      sessions, llm_calls: calls,
      input_tokens: input, output_tokens: output,
      cache_read_tokens: cacheRead, cache_write_tokens: cacheWrite,
      reasoning_tokens: reasoning,
      total_tokens: input + output,
    }
    if (opts.json) {
      write(JSON.stringify(result, null, 2) + '\n')
      return
    }
    write(`sessions: ${sessions}\n`)
    write(`LLM calls: ${calls}\n`)
    write(`input tokens:     ${input}\n`)
    write(`output tokens:    ${output}\n`)
    write(`cache tokens:     ${cacheRead} read / ${cacheWrite} write\n`)
    write(`reasoning tokens: ${reasoning}\n`)
    write(`total tokens:     ${input + output}\n`)
  })
}
