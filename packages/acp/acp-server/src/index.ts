/**
 * @deapth/acp-server — expose Deapth as an ACP agent (driven by an IDE / external host over NDJSON JSON-RPC stdio).
 *
 * Combines Hermes's interactive ACP adaptation (streaming text / tool calls / permissions / plan / session-resume branches and model switching) with
 * the reference implementation automation server's strict lifecycle (single prompt slot, cancel/quiesce race-safety, stdout for protocol frames only).
 */
import { accessSync, constants, readFileSync, statSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { Context, Service } from '@deapth/cordis'
import '@deapth/agent-loop'
import '@deapth/approval'
import '@deapth/session-store'
import '@deapth/session-persistence'
import '@deapth/paste'
import '@deapth/mcp'
import '@deapth/scope'
import { Session } from '@deapth/session-store'
import { SessionId, SESSION_FORMAT_VERSION } from '@deapth/session'
import type { SessionEvent, SessionHeader, SessionUsage } from '@deapth/session'
import {
  AcpConnection,
  ACP_PROTOCOL_VERSION,
  RPC_INTERNAL_ERROR,
  RPC_INVALID_PARAMS,
  RpcError,
  type AcpContentBlock,
  type AcpPromptParams,
  type AcpPromptResult,
  type AcpStopReason,
} from '@deapth/acp'

export interface AcpServerConfig {
  agentName?: string
  agentVersion?: string
  /** Timeout (ms) for an approval/authorization request waiting on a client response (default 300000). */
  approvalTimeoutMs?: number
  /** Character cap on tool output in tool_call_update rawOutput (default 5000). */
  maxToolOutputChars?: number
  /** Cap on tool-event title/preview. */
  maxToolPreviewChars?: number
  /** Whether to accept inline image prompts (default true; false means initialize doesn't advertise it and requests are refused). */
  supportsImages?: boolean
}

export interface AcpAttachedConnection {
  readonly connection: AcpConnection
  readonly closed: Promise<void>
  close(reason?: string): Promise<void>
}

interface InflightPrompt {
  controller: AbortController
  cancelled: boolean
  done: Promise<void>
  resolveDone: () => void
}

interface SessionRecord {
  session: Session
  cwd: string
  leave: () => void
  inflight?: InflightPrompt
  route: { model?: string; provider?: string }
  title?: string
  /** MCP server names installed for this session via ACP mcpServers (removed on close). */
  installedMcp: string[]
  /** Session tool allowlist (narrowed only when per-session MCP is installed, avoiding exposure of other ACP sessions' tools). */
  allowedTools?: string[]
  additionalDirectories: string[]
}

const TOOL_KIND_MAP: Record<string, string> = {
  read_file: 'read', skill_view: 'read', skills_list: 'read', vision_analyze: 'read',
  write_file: 'edit', patch: 'edit', skill_manage: 'edit',
  search_files: 'search',
  terminal: 'execute', process_manage: 'execute', execute_code: 'execute', delegate_task: 'execute',
  web_search: 'fetch', web_fetch: 'fetch', browser_exec: 'fetch',
  todo_list: 'other',
}

function isAccessibleDir(p: string): boolean {
  try {
    if (!statSync(p).isDirectory()) return false
    accessSync(p, constants.X_OK)
    return true
  } catch { return false }
}

function flattenText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((c) => flattenText(c)).join('')
  if (content && typeof content === 'object') {
    const c = content as { type?: string; text?: string }
    if (typeof c.text === 'string') return c.text
  }
  return ''
}

function buildPermissionOptions(req: { allowSession?: boolean; allowPermanent?: boolean; smartDenied?: boolean }): Array<{ optionId: string; name: string; kind: string }> {
  const onceOnly = req.smartDenied === true || req.allowSession === false
  const opts = [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }]
  if (!onceOnly) {
    opts.push({ optionId: 'allow_session', name: 'Allow for session', kind: 'allow_always' })
    if (req.allowPermanent) opts.push({ optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' })
  }
  opts.push({ optionId: 'deny', name: 'Deny', kind: 'reject_once' })
  if (!onceOnly) opts.push({ optionId: 'deny_always', name: 'Deny always', kind: 'reject_always' })
  return opts
}

function mapPermissionOutcome(optionId: string | undefined, allowed: Set<string>): string {
  if (!optionId || !allowed.has(optionId)) return 'deny'
  switch (optionId) {
    case 'allow_once': return 'once'
    case 'allow_session': return 'session'
    case 'allow_always': return 'always'
    case 'deny': return 'deny'
    case 'deny_always': return 'deny'
    default: return 'deny'
  }
}

function mapTodoPlan(resultText: string | undefined): Array<{ content: string; priority: string; status: string }> | null {
  if (!resultText || !resultText.trim()) return null
  let data: unknown
  try { data = JSON.parse(resultText) } catch { return null }
  if (!data || typeof data !== 'object') return null
  const todos = (data as { todos?: unknown }).todos
  if (!Array.isArray(todos)) return null
  const entries: Array<{ content: string; priority: string; status: string }> = []
  for (const item of todos) {
    if (!item || typeof item !== 'object') continue
    const it = item as Record<string, unknown>
    let content = String(it.content ?? it.id ?? '').trim()
    if (!content) continue
    let statusRaw = String(it.status ?? 'pending').trim()
    if (statusRaw === 'cancelled') { content = `[cancelled] ${content}`; statusRaw = 'completed' }
    const status = statusRaw === 'in_progress' ? 'in_progress' : statusRaw === 'completed' ? 'completed' : 'pending'
    entries.push({ content, priority: 'medium', status })
  }
  return entries.length ? entries : null
}

export class AcpServerConnectionImpl implements AcpAttachedConnection {
  readonly connection: AcpConnection
  readonly closed: Promise<void>
  private resolveClosed!: () => void
  private readonly sessions = new Map<string, SessionRecord>()
  private closedFlag = false
  private closing?: Promise<void>
  private readonly timers = new Set<ReturnType<typeof setInterval>>()
  private nextPermId = 1
  private imagePromptEnabled = false

  constructor(
    private readonly ctx: Context,
    input: Readable,
    output: Writable,
    private readonly config: AcpServerConfig,
  ) {
    this.closed = new Promise<void>((r) => { this.resolveClosed = r })
    this.connection = new AcpConnection(input, output, {
      onProtocolError: (msg) => { try { this.ctx.logger?.warn?.('acp-server protocol error: %s', msg) } catch { /* ignore */ } },
    })
    this.registerHandlers()
    this.connection.onClose(() => { void this.close('connection closed') })
    this.connection.start()
  }

  private registerHandlers(): void {
    const conn = this.connection
    conn.onRequest('initialize', async (params) => {
      const p = (params ?? {}) as { protocolVersion?: number }
      const paste = (this.ctx as unknown as { get?: (n: string) => unknown }).get?.('paste')
      this.imagePromptEnabled = this.config.supportsImages !== false && Boolean(paste)
      return {
        protocolVersion: ACP_PROTOCOL_VERSION,
        agentInfo: { name: this.config.agentName ?? 'deapth-agent', version: this.config.agentVersion ?? '1.0.1' },
        agentCapabilities: {
          promptCapabilities: { image: this.imagePromptEnabled, audio: false, embeddedContext: false },
          loadSession: true,
          sessionCapabilities: { fork: true, list: true, resume: true },
        },
        authMethods: [],
        ...(p.protocolVersion !== undefined ? {} : {}),
      }
    })
    conn.onRequest('authenticate', async () => null)

    conn.onRequest('session/new', async (params) => {
      if (this.closedFlag) throw new RpcError(RPC_INTERNAL_ERROR, 'ACP server is closing')
      const p = (params ?? {}) as { cwd?: unknown; mcpServers?: unknown; additionalDirectories?: unknown }
      if (typeof p.cwd !== 'string' || !isAbsolute(p.cwd)) throw new RpcError(RPC_INVALID_PARAMS, 'session/new requires an absolute cwd')
      const cwd = resolve(p.cwd)
      if (!isAccessibleDir(cwd)) throw new RpcError(RPC_INVALID_PARAMS, `session/new cwd is not an accessible directory: ${cwd}`)
      const extraDirs: string[] = []
      if (p.additionalDirectories !== undefined) {
        if (!Array.isArray(p.additionalDirectories)) throw new RpcError(RPC_INVALID_PARAMS, 'additionalDirectories must be an array')
        for (const d of p.additionalDirectories) {
          if (typeof d !== 'string' || !isAbsolute(d)) throw new RpcError(RPC_INVALID_PARAMS, `additionalDirectories entry must be an absolute path: ${String(d)}`)
          const abs = resolve(d)
          if (!isAccessibleDir(abs)) throw new RpcError(RPC_INVALID_PARAMS, `additionalDirectories entry is not an accessible directory: ${abs}`)
          if (!extraDirs.includes(abs)) extraDirs.push(abs)
        }
      }
      const id = SessionId(`acp-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`)
      const suffix = String(id).split('-').pop() ?? 'x'
      const installedMcp: string[] = []
      let ownMcpTools: string[] = []
      if (p.mcpServers !== undefined) {
        if (!Array.isArray(p.mcpServers)) throw new RpcError(RPC_INVALID_PARAMS, 'mcpServers must be an array')
        const mcp = (this.ctx as unknown as { get?: (n: string) => unknown }).get?.('mcp') as { install?: (name: string, target: Record<string, unknown>) => Promise<{ registered?: boolean; registrationError?: string }>; remove?: (name: string) => unknown } | undefined
        if (!mcp?.install) {
          if (p.mcpServers.length) throw new RpcError(RPC_INVALID_PARAMS, 'mcpServers requested but MCP service is unavailable')
        } else {
          try {
            for (let i = 0; i < p.mcpServers.length; i++) {
              const raw = p.mcpServers[i]
              if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new RpcError(RPC_INVALID_PARAMS, `mcpServers[${i}] must be an object`)
              const entry = raw as Record<string, unknown>
              const rawName = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : `server${i}`
              const installName = `acp_${suffix}_${rawName.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 48)}`
              const target: Record<string, unknown> = { name: installName }
              if (typeof entry.command === 'string' && entry.command.trim()) {
                target.command = entry.command.trim()
                if (Array.isArray(entry.args)) target.args = entry.args.map(String)
                if (entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env)) {
                  const env: Record<string, string> = {}
                  for (const [k, v] of Object.entries(entry.env as Record<string, unknown>)) if (typeof v === 'string') env[k] = v
                  target.env = env
                }
                if (typeof entry.cwd === 'string' && entry.cwd.trim()) {
                  if (!isAbsolute(entry.cwd)) throw new RpcError(RPC_INVALID_PARAMS, `mcpServers[${i}].cwd must be absolute`)
                  target.cwd = entry.cwd
                }
              } else if (typeof entry.url === 'string' && entry.url.trim()) {
                target.url = entry.url.trim()
                if (entry.headers && typeof entry.headers === 'object' && !Array.isArray(entry.headers)) {
                  const headers: Record<string, string> = {}
                  for (const [k, v] of Object.entries(entry.headers as Record<string, unknown>)) if (typeof v === 'string') headers[k] = v
                  target.headers = headers
                }
              } else {
                throw new RpcError(RPC_INVALID_PARAMS, `mcpServers[${i}] requires a stdio command or http url`)
              }
              const outcome = await mcp.install(installName, target)
              installedMcp.push(installName)
              if (outcome && outcome.registered === false && outcome.registrationError) {
                throw new RpcError(RPC_INVALID_PARAMS, `MCP server '${rawName}' failed to connect: ${outcome.registrationError}`)
              }
            }
            const prefixBase = `mcp_acp_${suffix}_`
            const allNames = this.ctx.tools.list().map((t) => t.name)
            const baseTools = allNames.filter((n) => !n.startsWith('mcp_acp_'))
            for (const name of installedMcp) {
              const prefix = `mcp_${name.replace(/[^A-Za-z0-9_]/g, '_')}_`
              ownMcpTools.push(...allNames.filter((n) => n.startsWith(prefix)))
            }
            ownMcpTools = [...new Set(ownMcpTools)]
            void prefixBase
          } catch (e) {
            for (const name of installedMcp) { try { mcp.remove?.(name) } catch { /* ignore */ } }
            if (e instanceof RpcError) throw e
            throw new RpcError(RPC_INVALID_PARAMS, `mcpServers setup failed: ${String((e as Error)?.message ?? e)}`)
          }
        }
      }
      const header: SessionHeader = {
        version: SESSION_FORMAT_VERSION,
        id,
        createdAt: Date.now(),
        isSeeded: false,
        origin: 'acp',
        cwd,
        projectDir: cwd,
        profileId: (process.env.DEAPTH_PROFILE?.trim() || 'default'),
      }
      const session = new Session(id, header)
      const leave = this.ctx.sessions.enter(session)
      this.ctx.sessions.announce(session)
      try { this.ctx.logger?.info?.('acp.session_new id=%s cwd=%s', String(id), cwd) } catch { /* ignore */ }
      try { if (extraDirs.length) this.ctx.sandboxPolicy.setSessionAdditionalRoots(String(id), extraDirs) } catch { /* sandbox root best-effort */ }
      const allowedTools = installedMcp.length > 0
        ? [...new Set([...this.ctx.tools.list().map((t) => t.name).filter((n) => !n.startsWith('mcp_acp_')), ...ownMcpTools])]
        : undefined
      this.sessions.set(String(id), { session, cwd, leave, route: {}, installedMcp, ...(allowedTools ? { allowedTools } : {}), additionalDirectories: extraDirs })
      return { sessionId: String(id) }
    })

    conn.onRequest('session/prompt', async (params) => this.handlePrompt(params))
    conn.onRequest('session/cancel', async (params) => {
      const sid = params && typeof params === 'object' ? String((params as { sessionId?: unknown }).sessionId ?? '') : ''
      if (sid) this.cancelSessionPrompt(sid)
      return null
    })
    conn.onNotification((method, params) => {
      if (method === 'session/cancel') {
        const sid = params && typeof params === 'object' ? String((params as { sessionId?: unknown }).sessionId ?? '') : ''
        if (sid) this.cancelSessionPrompt(sid)
      }
    })

    conn.onRequest('session/set_config_option', async (params) => {
      const p = (params ?? {}) as { sessionId?: string; configId?: string; optionId?: string; value?: unknown; category?: string }
      const rec = this.requireRecord(String(p.sessionId ?? ''))
      const key = String(p.configId ?? p.optionId ?? p.category ?? '')
      if (!/model/i.test(key)) throw new RpcError(RPC_INVALID_PARAMS, `unsupported config option: ${key || '(missing)'}`)
      if (typeof p.value !== 'string' || !p.value.trim()) throw new RpcError(RPC_INVALID_PARAMS, 'model value must be a non-empty string')
      rec.route.model = p.value.trim()
      return { configOptions: [{ id: 'model', category: 'model', currentValue: rec.route.model }] }
    })
    conn.onRequest('session/set_model', async (params) => {
      const p = (params ?? {}) as { sessionId?: string; modelId?: string }
      const rec = this.requireRecord(String(p.sessionId ?? ''))
      if (typeof p.modelId !== 'string' || !p.modelId.trim()) throw new RpcError(RPC_INVALID_PARAMS, 'modelId must be a non-empty string')
      rec.route.model = p.modelId.trim()
      return null
    })

    conn.onRequest('session/load', async (params) => this.handleLoad(params, true))
    conn.onRequest('session/resume', async (params) => this.handleLoad(params, true))
    conn.onRequest('session/fork', async (params) => {
      const p = (params ?? {}) as { sessionId?: string; cwd?: string }
      const src = this.sessions.get(String(p.sessionId ?? ''))
      if (!src) throw new RpcError(RPC_INVALID_PARAMS, `unknown session: ${p.sessionId ?? ''}`)
      const newId = SessionId(`acp-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`)
      const header: SessionHeader = { ...src.session.header, id: newId, createdAt: Date.now(), origin: 'acp', parentSession: src.session.id }
      const events = src.session.events().map((ev, idx) => ({ ...ev, seq: idx })) as SessionEvent[]
      const session = new Session(newId, header, events)
      const leave = this.ctx.sessions.enter(session)
      this.ctx.sessions.announce(session)
      const cwd = typeof p.cwd === 'string' && p.cwd ? p.cwd : src.cwd
      this.sessions.set(String(newId), { session, cwd, leave, route: { ...src.route }, installedMcp: [], additionalDirectories: [] })
      return { sessionId: String(newId) }
    })
    conn.onRequest('session/list', async () => ({
      sessions: [...this.sessions.values()].map((r) => ({
        sessionId: String(r.session.id),
        cwd: r.cwd,
        title: r.title ?? '',
      })),
    }))
    const closeOne = async (params: unknown): Promise<Record<string, unknown>> => {
      const sid = String((params && typeof params === 'object' ? (params as { sessionId?: unknown }).sessionId : '') ?? '')
      const rec = this.sessions.get(sid)
      if (!rec) throw new RpcError(RPC_INVALID_PARAMS, `unknown session: ${sid}`)
      if (rec.inflight) {
        rec.inflight.cancelled = true
        try { rec.inflight.controller.abort() } catch { /* ignore */ }
      }
      this.sessions.delete(sid)
      try { await this.ctx.sessions.flush(rec.session) } catch { /* ignore */ }
      try { rec.leave() } catch { /* ignore */ }
      try { if (rec.additionalDirectories.length) this.ctx.sandboxPolicy.setSessionAdditionalRoots(sid, null) } catch { /* ignore */ }
      for (const name of rec.installedMcp) {
        try { (this.ctx as unknown as { mcp?: { remove?: (n: string) => unknown } }).mcp?.remove?.(name) } catch { /* ignore */ }
      }
      return { sessionId: sid, closed: true }
    }
    conn.onRequest('session/close', async (params) => closeOne(params))
    conn.onRequest('session/delete', async (params) => closeOne(params))
  }

  private requireRecord(sessionId: string): SessionRecord {
    const rec = this.sessions.get(sessionId)
    if (!rec) throw new RpcError(RPC_INVALID_PARAMS, `unknown session: ${sessionId}`)
    return rec
  }

  private async handleLoad(params: unknown, replay: boolean): Promise<Record<string, unknown>> {
    const p = (params ?? {}) as { sessionId?: string; cwd?: string }
    const sid = String(p.sessionId ?? '')
    if (!sid) throw new RpcError(RPC_INVALID_PARAMS, 'sessionId is required')
    const existing = this.sessions.get(sid)
    if (existing) {
      if (replay) this.replayHistory(sid, existing.session.events())
      return { sessionId: sid }
    }
    let inspection: { header: SessionHeader; events: SessionEvent[] }
    try {
      const handle = await this.ctx.sessionPersistence.open(SessionId(sid), 'read')
      try {
        const ins = await handle.read()
        inspection = { header: ins.header as SessionHeader, events: ((ins.events ?? []) as unknown) as SessionEvent[] }
      } finally { await handle.close().catch(() => {}) }
    } catch {
      throw new RpcError(RPC_INVALID_PARAMS, `session not found: ${sid}`)
    }
    const header: SessionHeader = { ...inspection.header, id: SessionId(sid) }
    const session = new Session(SessionId(sid), header, inspection.events)
    const leave = this.ctx.sessions.enter(session)
    this.ctx.sessions.announce(session)
    const cwd = header.cwd || (typeof p.cwd === 'string' ? p.cwd : process.cwd())
    this.sessions.set(sid, { session, cwd, leave, route: {}, installedMcp: [], additionalDirectories: [] })
    if (replay) this.replayHistory(sid, inspection.events)
    return { sessionId: sid }
  }

  private replayHistory(sessionId: string, events: readonly SessionEvent[]): void {
    for (const ev of events) {
      const type = (ev as { type?: string }).type ?? ''
      const data = ((ev as { data?: Record<string, unknown> }).data ?? {}) as Record<string, unknown>
      if (type === 'user/message') {
        const text = flattenText(data.content ?? data.text)
        if (text) this.connection.notify('session/update', { sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text } } })
        const imgs = Array.isArray(data.images) ? data.images.filter((x): x is string => typeof x === 'string') : []
        for (const imgPath of imgs) {
          try {
            const ext = imgPath.toLowerCase().split('.').pop() ?? ''
            const mime = ext === 'png' ? 'image/png' : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : ''
            if (!mime) continue
            const dataB64 = readFileSync(imgPath).toString('base64')
            this.connection.notify('session/update', { sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'image', data: dataB64, mimeType: mime } } })
          } catch { /* missing/corrupt artifact: skip image replay */ }
        }
      } else if (type === 'assistant/message') {
        const text = flattenText(data.content ?? data.text)
        if (text) this.connection.notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } })
      }
    }
  }

  private cancelSessionPrompt(sessionId: string): void {
    const rec = this.sessions.get(sessionId)
    if (!rec) return
    const inflight = rec.inflight
    if (inflight) {
      inflight.cancelled = true
      try { inflight.controller.abort() } catch { /* ignore */ }
    }
    // unblock pending approvals (deny without recording the grant)
    try {
      for (const p of this.ctx.approval.pendingApprovals(sessionId)) {
        try { this.ctx.approval.resolveApproval(sessionId, 'deny', { requestId: p.requestId }) } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    if (!inflight) {
      // no in-flight prompt: cancel autonomous work
      try { this.ctx.agentLoop.interrupt(undefined, sessionId) } catch { /* ignore */ }
    }
  }

  private async handlePrompt(rawParams: unknown): Promise<AcpPromptResult> {
    try { this.ctx.logger?.info?.('acp.prompt_start session=%s', String(((rawParams ?? {}) as { sessionId?: unknown }).sessionId ?? '')) } catch { /* ignore */ }
    if (this.closedFlag) throw new RpcError(RPC_INTERNAL_ERROR, 'ACP server is closing')
    const p = (rawParams ?? {}) as Partial<AcpPromptParams>
    const sessionId = String(p.sessionId ?? '')
    const rec = this.requireRecord(sessionId)
    if (rec.inflight) throw new RpcError(RPC_INVALID_PARAMS, 'a prompt is already in flight for this session')
    const blocks = p.prompt
    if (!Array.isArray(blocks) || blocks.length === 0) throw new RpcError(RPC_INVALID_PARAMS, 'prompt must be a non-empty array of content blocks')
    let promptText = ''
    const images: string[] = []
    for (const b of blocks as AcpContentBlock[]) {
      if (!b || typeof b !== 'object') throw new RpcError(RPC_INVALID_PARAMS, 'invalid prompt content block')
      switch (b.type) {
        case 'text':
          if (typeof b.text !== 'string') throw new RpcError(RPC_INVALID_PARAMS, 'text block requires string text')
          promptText += b.text
          break
        case 'resource_link':
          if (typeof b.name !== 'string' || typeof b.uri !== 'string') throw new RpcError(RPC_INVALID_PARAMS, 'resource_link requires name and uri')
          promptText += `\n[resource_link name=${JSON.stringify(b.name)} uri=${JSON.stringify(b.uri)}]\n`
          break
        case 'image': {
          if (!this.imagePromptEnabled) throw new RpcError(RPC_INVALID_PARAMS, 'inline image prompts were not advertised by this connection')
          if (typeof b.data !== 'string' || typeof b.mimeType !== 'string') throw new RpcError(RPC_INVALID_PARAMS, 'image block requires base64 data and mimeType')
          const mimes: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }
          const ext = mimes[b.mimeType]
          if (!ext) throw new RpcError(RPC_INVALID_PARAMS, 'image mimeType must be image/png, image/jpeg, image/webp, or image/gif')
          if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(b.data) || !b.data) throw new RpcError(RPC_INVALID_PARAMS, 'image data must be canonical base64')
          const buf = Buffer.from(b.data, 'base64')
          if (buf.toString('base64') !== b.data) throw new RpcError(RPC_INVALID_PARAMS, 'image data must be canonical base64')
          try {
            const paste = (this.ctx as unknown as { get?: (n: string) => unknown }).get?.('paste') as { saveArtifact?: (sid: string, kind: string, name: string, data: Buffer, artifactDir?: string) => Promise<string> } | undefined
            if (!paste?.saveArtifact) throw new Error('paste service unavailable')
            const saved = await paste.saveArtifact(sessionId, 'uploads', `acp-image-${images.length + 1}.${ext}`, buf, rec.session.header.artifactDir)
            images.push(saved)
          } catch (e) {
            if (e instanceof RpcError) throw e
            throw new RpcError(RPC_INVALID_PARAMS, `image admission failed: ${String((e as Error)?.message ?? e)}`)
          }
          break
        }
        case 'audio':
          throw new RpcError(RPC_INVALID_PARAMS, 'audio prompt content is not supported')
        case 'resource':
          throw new RpcError(RPC_INVALID_PARAMS, 'embedded resource prompt content is not supported')
        default:
          throw new RpcError(RPC_INVALID_PARAMS, 'unsupported ACP prompt content block')
      }
    }
    if (!promptText.trim()) throw new RpcError(RPC_INVALID_PARAMS, 'prompt is empty')

    let resolveDone!: () => void
    const done = new Promise<void>((r) => { resolveDone = r })
    const inflight: InflightPrompt = { controller: new AbortController(), cancelled: false, done, resolveDone }
    rec.inflight = inflight

    const conn = this.connection
    const maxToolOutput = Math.max(200, this.config.maxToolOutputChars ?? 5000)
    const maxPreview = Math.max(40, this.config.maxToolPreviewChars ?? 200)
    const openTools = new Map<string, { name: string; title?: string }>()
    const seenApprovals = new Set<string>()
    const pendingPerms = new Map<string, { controller: AbortController; toolId: string }>()
    let streamedText = ''
    let planEntries: Array<{ content: string; priority: string; status: string }> | null = null

    const flushToolAbandoned = () => {
      for (const [id, meta] of [...openTools]) {
        conn.notify('session/update', {
          sessionId,
          update: { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'failed', rawOutput: `[interrupted before completion${meta.name ? `: ${meta.name}` : ''}]` },
        })
      }
      openTools.clear()
    }

    const approvalTimer = setInterval(() => {
      if (this.closedFlag || inflight.cancelled) return
      let pending: Array<{ requestId: string; command?: string; description?: string; patternKey?: string; allowSession?: boolean; allowPermanent?: boolean; smartDenied?: boolean }> = []
      try { pending = this.ctx.approval.pendingApprovals(sessionId) } catch { return }
      const currentIds = new Set(pending.map((p) => p.requestId))
      // a pending approval was answered/timed-out elsewhere → abort the hanging ACP permission request and close the bubble
      for (const [reqId, entry] of [...pendingPerms]) {
        if (currentIds.has(reqId)) continue
        pendingPerms.delete(reqId)
        try { entry.controller.abort() } catch { /* ignore */ }
      }
      for (const req of pending) {
        if (seenApprovals.has(req.requestId)) continue
        seenApprovals.add(req.requestId)
        const options = buildPermissionOptions(req)
        const allowed = new Set(options.map((o) => o.optionId))
        const permToolId = `perm-${this.nextPermId++}`
        const description = req.description ?? req.patternKey ?? 'approval required'
        const command = req.command ?? ''
        const controller = new AbortController()
        pendingPerms.set(req.requestId, { controller, toolId: permToolId })
        void (async () => {
          conn.notify('session/update', {
            sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: permToolId,
              title: command ? `${description}: ${command}` : description,
              kind: 'execute',
              status: 'pending',
              rawInput: { command, description },
            },
          })
          let choice = 'deny'
          try {
            const res = await conn.request<{ outcome?: { outcome?: string; optionId?: string } }>('session/request_permission', {
              sessionId,
              toolCall: { toolCallId: permToolId, title: description, kind: 'execute', status: 'pending', rawInput: { command, description } },
              options,
            }, { timeoutMs: this.config.approvalTimeoutMs ?? 300_000, signal: controller.signal })
            const outcome = res?.outcome
            if (outcome?.outcome === 'selected') choice = mapPermissionOutcome(outcome.optionId, allowed)
            else choice = 'deny'
          } catch {
            choice = 'deny'
          }
          pendingPerms.delete(req.requestId)
          try { this.ctx.approval.resolveApproval(sessionId, choice, { requestId: req.requestId }) } catch { /* ignore */ }
          if (!conn.isClosed) {
            conn.notify('session/update', {
              sessionId,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: permToolId,
                status: choice === 'deny' ? 'failed' : 'completed',
                rawOutput: choice === 'deny' ? 'denied' : `approved (${choice})`,
              },
            })
          }
        })()
      }
    }, 40)
    approvalTimer.unref?.()
    this.timers.add(approvalTimer)

    const stopApprovalTimer = () => { clearInterval(approvalTimer); this.timers.delete(approvalTimer) }

    const emitChunk = (text: string) => {
      if (!text) return
      streamedText += text
      conn.notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } })
    }

    const run = async (): Promise<AcpPromptResult> => {
      try {
        const finalText = await this.ctx.agentLoop.run(rec.session, promptText, {
          review: false,
          signal: inflight.controller.signal,
          ...(images.length ? { images } : {}),
          ...(rec.allowedTools ? { tools: rec.allowedTools } : {}),
          ...(rec.route.model ? { model: rec.route.model } : {}),
          ...(rec.route.provider ? { provider: rec.route.provider } : {}),
          onToken: (t: string) => { emitChunk(t) },
          onThinking: (t: string) => {
            if (t) conn.notify('session/update', { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: t } } })
          },
          onToolStart: (call) => {
            const kind = TOOL_KIND_MAP[call.name] ?? 'other'
            const preview = call.args ? JSON.stringify(call.args).slice(0, maxPreview) : ''
            const title = preview ? `${call.name} ${preview}` : call.name
            openTools.set(call.id, { name: call.name, title })
            conn.notify('session/update', {
              sessionId,
              update: { sessionUpdate: 'tool_call', toolCallId: call.id, title, kind, status: 'pending', ...(call.args ? { rawInput: call.args } : {}) },
            })
          },
          onToolEnd: (result) => {
            openTools.delete(result.id)
            const isError = Boolean(result.isError)
            const raw = typeof result.content === 'string' ? result.content : ''
            conn.notify('session/update', {
              sessionId,
              update: { sessionUpdate: 'tool_call_update', toolCallId: result.id, status: isError ? 'failed' : 'completed', ...(raw ? { rawOutput: raw.slice(0, maxToolOutput) } : {}) },
            })
            if (result.name === 'todo_list' || result.name === 'todo') {
              const entries = mapTodoPlan(raw)
              if (entries) {
                planEntries = entries
                conn.notify('session/update', { sessionId, update: { sessionUpdate: 'plan', entries } })
              }
            }
          },
          onUsage: (_u: SessionUsage) => { /* usage stays off the automation wire (Hermes optional; keep the protocol lean) */ },
        })
        if (inflight.cancelled || inflight.controller.signal.aborted) {
          flushToolAbandoned()
          return { stopReason: 'cancelled' }
        }
        if (finalText && !streamedText) emitChunk(finalText)
        return { stopReason: 'end_turn' }
      } catch (e) {
        if (inflight.cancelled || inflight.controller.signal.aborted) {
          flushToolAbandoned()
          return { stopReason: 'cancelled' }
        }
        flushToolAbandoned()
        throw new RpcError(RPC_INTERNAL_ERROR, `turn failed: ${String((e as Error)?.message ?? e)}`)
      } finally {
        stopApprovalTimer()
        for (const entry of pendingPerms.values()) { try { entry.controller.abort() } catch { /* ignore */ } }
        pendingPerms.clear()
        // clear unanswered approvals
        try {
          for (const req of this.ctx.approval.pendingApprovals(sessionId)) {
            try { this.ctx.approval.resolveApproval(sessionId, 'deny', { requestId: req.requestId }) } catch { /* ignore */ }
          }
        } catch { /* ignore */ }
        if (rec.inflight === inflight) rec.inflight = undefined
        inflight.resolveDone()
      }
    }
    return await run()
  }

  async close(reason?: string): Promise<void> {
    try { this.ctx.logger?.info?.('acp.close reason=%s', String(reason ?? 'closed')) } catch { /* ignore */ }
    if (this.closing) return this.closing
    this.closing = (async () => {
      if (this.closedFlag) return
      this.closedFlag = true
      for (const timer of [...this.timers]) { try { clearInterval(timer) } catch { /* ignore */ } }
      this.timers.clear()
      const records = [...this.sessions.values()]
      const inflights = records.map((r) => r.inflight).filter((x): x is InflightPrompt => Boolean(x))
      for (const r of records) {
        if (r.inflight) {
          r.inflight.cancelled = true
          try { r.inflight.controller.abort() } catch { /* ignore */ }
        }
        try {
          for (const req of this.ctx.approval.pendingApprovals(String(r.session.id))) {
            try { this.ctx.approval.resolveApproval(String(r.session.id), 'deny', { requestId: req.requestId }) } catch { /* ignore */ }
          }
        } catch { /* ignore */ }
      }
      await Promise.race([Promise.allSettled(inflights.map((i) => i.done)), new Promise((r) => setTimeout(r, 3000))])
      try { this.connection.close(reason ?? 'server closed') } catch { /* ignore */ }
      for (const r of records) {
        try { await this.ctx.sessions.flush(r.session) } catch { /* ignore */ }
        try { r.leave() } catch { /* ignore */ }
        try { if (r.additionalDirectories.length) this.ctx.sandboxPolicy.setSessionAdditionalRoots(String(r.session.id), null) } catch { /* ignore */ }
        for (const name of r.installedMcp) {
          try { (this.ctx as unknown as { mcp?: { remove?: (n: string) => unknown } }).mcp?.remove?.(name) } catch { /* ignore */ }
        }
      }
      this.sessions.clear()
      this.resolveClosed()
    })()
    return this.closing
  }
}

export class AcpServerService extends Service {
  static inject = ['sessions', 'agentLoop', 'approval', 'sessionPersistence', 'paste', 'mcp', 'sandboxPolicy', 'tools'] as const
  private readonly connections = new Set<AcpServerConnectionImpl>()

  constructor(ctx: Context, private readonly config: AcpServerConfig = {}) {
    super(ctx, 'acpServer')
    ctx.effect(() => () => { for (const c of [...this.connections]) { try { void c.close('service disposed') } catch { /* ignore */ } } })
  }

  /** Attach an ACP connection on the given streams (CLI uses process.stdin/stdout; tests can inject a PassThrough). */
  attach(streams: { input: Readable; output: Writable }, overrides: AcpServerConfig = {}): AcpAttachedConnection {
    const impl = new AcpServerConnectionImpl(this.ctx, streams.input, streams.output, { ...this.config, ...overrides })
    this.connections.add(impl)
    void impl.closed.then(() => { this.connections.delete(impl) })
    return impl
  }

  /** CLI `deapth acp`: stdio serve, blocking until the connection closes. */
  async serve(): Promise<void> {
    const attached = this.attach({ input: process.stdin, output: process.stdout })
    process.once('SIGTERM', () => { void attached.close('SIGTERM') })
    process.once('SIGINT', () => { void attached.close('SIGINT') })
    await attached.closed
  }
}

export default AcpServerService
