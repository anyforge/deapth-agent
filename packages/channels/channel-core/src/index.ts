/** Message channel core (`ctx.channels`): cross-platform commonality owned by the core, platform differences handed to ChannelAdapter.
 *
 * Routing (docs/workspace-profiles-plan.md §5.2 / Phase 6):
 * - channel account → profile: bound by the platform/account config's `profile` field; default default. The gateway only starts accounts of the current profile
 *   (one profile per gateway + a file lock); accounts bound to another/missing profile are clearly logged and disabled at startup, never silently swallowing messages.
 * - chat → workspace: group/chat explicit `chat_workspaces[chat_id]` → account/platform `default_workspace` →
 *   the existing session's header.workspaceId → profile `lastActiveWorkspaceId` / `default`; when the referenced workspace doesn't exist,
 *   log a warning + fall back to the default workspace, showing the warning in the session's first reply / approval card.
 * - channel session creation writes `profileId` / `workspaceId`; all channels/workspaces under one profile share that agent's sessions/memory/skills/MCP.
 */
import { Context, Service } from '@deapth/cordis'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { SESSION_FORMAT_VERSION, SessionId } from '@deapth/session'
import { Session as SessionImpl } from '@deapth/session-store'
import type { SessionHeader } from '@deapth/session'
import '@deapth/agent-loop'
import '@deapth/session-persistence'
import { setChannelClarifyCallback } from '@deapth/builtin-tools'

export interface InboundMessage {
  channel: string
  accountId?: string
  conversationId: string
  conversationType: 'dm' | 'group'
  messageId: string
  senderId: string
  senderName?: string
  text: string
  mentionsBot?: boolean
  threadId?: string
  attachments?: Array<{ kind: 'image' | 'file' | 'audio' | 'video'; path?: string; name?: string; mime?: string }>
  raw?: unknown
}

export interface OutboundContent {
  text: string
  files?: string[]
  replyTo?: string
  threadId?: string
}

export interface ChannelAdapter {
  name: string
  start(onMessage: (msg: InboundMessage) => Promise<void> | void): Promise<void> | void
  stop(): Promise<void> | void
  send(conversationId: string, content: OutboundContent, msg?: InboundMessage): Promise<void>
  /** Approval card/text (optional; degrades to text if unimplemented) */
  sendApproval?(conversationId: string, req: { requestId: string; description?: string; command?: string; allowSession?: boolean; allowPermanent?: boolean; smartDenied?: boolean; profile?: string; workspace?: string; workspaceTitle?: string; cwd?: string; context?: string }, decide: (choice: string) => void): Promise<void>
  /** clarify question (optional) */
  askClarify?(conversationId: string, shown: Array<Record<string, unknown>>, msg: InboundMessage): Promise<{ outcome: string; answers?: Record<string, unknown> }>
}

/** Channel routing config of one platform/account (from config.yaml `platforms.<name>.extra`). */
export interface ChannelAccountRouting {
  /** Bound profile (default default). */
  profile?: string
  /** Default workspace (defaults to the profile's lastActive/default). */
  defaultWorkspace?: string
  /** chat_id / conversationId → workspace id. */
  chatWorkspaces?: Record<string, string>
  /** Users allowed to run /workspace switches (including admins). */
  allowedUsers?: string[]
  admins?: string[]
}

export interface ChannelPlatformRouting {
  default?: ChannelAccountRouting
  /** account name → routing (adapter name `platform:account`). */
  accounts?: Record<string, ChannelAccountRouting>
}

export interface ChannelServiceConfig {
  /** Reserved field (compat); channel session files land in workspace artifacts, no longer dependent on this dir. */
  workspaceRoot?: string
  /** Current profile id; defaults to ctx.deapthProfileId / 'default'. */
  profileId?: string
  /** platform → account routing table. */
  routing?: Record<string, ChannelPlatformRouting>
}

interface ResolvedRouting extends ChannelAccountRouting {
  channel: string
  accountId?: string
}

export class ChannelService extends Service {
  static inject = ['agentLoop', 'sessions', 'sessionPersistence', 'approval'] as const
  private readonly active = new Map<string, { msg: InboundMessage; adapter: ChannelAdapter }>()
  private readonly adapters = new Map<string, ChannelAdapter>()
  /** Adapters disabled at startup (profile mismatch/missing/start failure) → reason. */
  private readonly disabledAdapters = new Map<string, string>()
  private readonly sessions = new Map<string, ReturnType<typeof SessionId>>()
  private readonly queues = new Map<string, Promise<void>>()
  private readonly configuredWorkspaceRoot: string
  private readonly configuredProfileId?: string
  private readonly routing: Record<string, ChannelPlatformRouting>
  private started = false

  constructor(ctx: Context, config: ChannelServiceConfig = {}) {
    super(ctx, 'channels')
    this.configuredWorkspaceRoot = config.workspaceRoot ?? join(process.env.DEAPTH_HOME ?? join(process.env.HOME ?? '.', '.deapth'), 'workspace', 'channels')
    this.configuredProfileId = config.profileId
    this.routing = config.routing ?? {}
  }

  private currentProfileId(): string {
    if (this.configuredProfileId) return this.configuredProfileId
    try {
      const v = (this.ctx as unknown as { get?: (n: string) => any }).get?.('deapthProfileId')
      if (v) return String(v)
    } catch { /* ignore */ }
    return 'default'
  }

  private deapthHome(): string {
    try {
      const v = (this.ctx as unknown as { get?: (n: string) => any }).get?.('deapthHomePath')
      if (v) return String(v)
    } catch { /* ignore */ }
    return process.env.DEAPTH_HOME?.trim() ?? join(process.env.HOME ?? '.', '.deapth')
  }

  private workspaceRegistry(): {
    get: (id: string) => any
    list: () => any[]
    defaultWorkspaceId: string
    lastActiveWorkspaceId: string
    defaultWorkspace: any
    profileId?: string
  } | undefined {
    try { return (this.ctx as unknown as { get?: (n: string) => any }).get?.('workspaceRegistry') as never } catch { return undefined }
  }

  private parseChannelName(channel: string): { base: string; accountId?: string } {
    const raw = String(channel ?? '')
    const idx = raw.indexOf(':')
    if (idx > 0) return { base: raw.slice(0, idx), accountId: raw.slice(idx + 1) || undefined }
    return { base: raw }
  }

  /** Resolve channel/account routing config (platform default + account override, chatWorkspaces merged). */
  private routingFor(channel: string, accountId?: string): ResolvedRouting {
    const { base, accountId: fromName } = this.parseChannelName(channel)
    const acct = accountId ?? fromName
    const platform = this.routing[base] ?? this.routing[channel] ?? {}
    const baseCfg = platform.default ?? {}
    const acctCfg = acct ? platform.accounts?.[acct] ?? {} : {}
    const merged: ResolvedRouting = {
      channel: base,
      ...(acct ? { accountId: acct } : {}),
      ...(acctCfg.profile ?? baseCfg.profile ? { profile: acctCfg.profile ?? baseCfg.profile } : {}),
      ...(acctCfg.defaultWorkspace ?? baseCfg.defaultWorkspace ? { defaultWorkspace: acctCfg.defaultWorkspace ?? baseCfg.defaultWorkspace } : {}),
      ...(acctCfg.chatWorkspaces || baseCfg.chatWorkspaces ? { chatWorkspaces: { ...(baseCfg.chatWorkspaces ?? {}), ...(acctCfg.chatWorkspaces ?? {}) } } : {}),
      ...(acctCfg.allowedUsers ?? baseCfg.allowedUsers ? { allowedUsers: acctCfg.allowedUsers ?? baseCfg.allowedUsers } : {}),
      ...(acctCfg.admins ?? baseCfg.admins ? { admins: acctCfg.admins ?? baseCfg.admins } : {}),
    }
    return merged
  }

  /** Account-bound profile check; returns null to allow startup, otherwise a disable reason. */
  private profileGate(adapterName: string): string | null {
    const current = this.currentProfileId()
    const rt = this.routingFor(adapterName)
    const target = (rt.profile ?? 'default').trim() || 'default'
    if (target === current) return null
    const home = this.deapthHome()
    const base = current === 'default' ? home : dirname(dirname(home))
    const targetExists = target === 'default' || existsSync(join(base, 'profiles', target))
    return targetExists
      ? `PROFILE_MISMATCH: channel adapter '${adapterName}' is bound to profile '${target}' but gateway runs profile '${current}'; not starting (one gateway per profile — run a gateway for '${target}')`
      : `PROFILE_NOT_FOUND: channel adapter '${adapterName}' is bound to missing profile '${target}'; not starting`
  }

  async [Service.init](): Promise<void> {
    setChannelClarifyCallback(async (shown, context) => {
      const active = this.active.get(String(context.sessionId ?? ''))
      if (!active?.adapter.askClarify) return { outcome: 'cancelled', notice: 'channel cannot answer clarify' }
      return await active.adapter.askClarify(active.msg.conversationId, shown as never, active.msg)
    })
    this.started = true
    for (const adapter of this.adapters.values()) await this.startAdapter(adapter)
  }

  registerAdapter(adapter: ChannelAdapter): () => void {
    const existing = this.adapters.get(adapter.name)
    if (existing && existing !== adapter) {
      // the channel name is a session-routing/persistence namespace, can't be silently overridden (e.g. a third party also registering 'feishu')
      throw new Error(`channel adapter '${adapter.name}' is already registered; use a unique channel name (e.g. '${adapter.name}-alt') or disable the existing adapter`)
    }
    this.adapters.set(adapter.name, adapter)
    if (this.started) void this.startAdapter(adapter)
    return () => {
      this.adapters.delete(adapter.name)
      void adapter.stop()
    }
  }

  private async startAdapter(adapter: ChannelAdapter): Promise<void> {
    const blocked = this.profileGate(adapter.name)
    if (blocked) {
      this.disabledAdapters.set(adapter.name, blocked)
      this.ctx.logger?.warn?.('[channels] %s', blocked)
      return
    }
    this.disabledAdapters.delete(adapter.name)
    try {
      await adapter.start(async (msg) => { await this.onMessage(msg) })
      this.ctx.logger?.info?.('[channels] adapter %s started (profile=%s)', adapter.name, this.currentProfileId())
    } catch (e) {
      const reason = `adapter '${adapter.name}' failed to start: ${(e as Error)?.message ?? e}`
      this.disabledAdapters.set(adapter.name, reason)
      this.ctx.logger?.warn?.('[channels] %s', reason)
    }
  }

  adaptersList(): string[] { return [...this.adapters.keys()] }
  /** Registered-but-disabled adapters (profile binding conflict / start failure) → reason. */
  disabledAdaptersList(): Array<{ name: string; reason: string }> {
    return [...this.disabledAdapters.entries()].map(([name, reason]) => ({ name, reason }))
  }

  /** Session id: channel + conversation (the account is also namespaced when the adapter name includes one). */
  private sessionIdFor(msg: InboundMessage): string {
    const key = `${msg.channel}:${msg.conversationId}`
    const h = createHash('sha256').update(key).digest('hex').slice(0, 24)
    const safeChannel = msg.channel.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 32)
    return `chan-${safeChannel}-${h}`
  }

  /** chat_id → workspace resolution (priority + invalid fallback to default + warning). */
  private resolveChatWorkspace(msg: InboundMessage, rt: ResolvedRouting, existingWsId?: string): { ws: any; wid: string; warning?: string } {
    const wr = this.workspaceRegistry()
    if (!wr) {
      return { ws: null, wid: 'default', warning: 'workspace registry unavailable' }
    }
    const explicit = rt.chatWorkspaces?.[msg.conversationId] ?? (msg.threadId ? rt.chatWorkspaces?.[msg.threadId] : undefined)
    const preferred = explicit
      ?? (existingWsId && wr.get(existingWsId) ? existingWsId : undefined)
      ?? rt.defaultWorkspace
      ?? wr.lastActiveWorkspaceId
      ?? wr.defaultWorkspaceId
    const found = preferred ? wr.get(String(preferred)) : undefined
    if (found) return { ws: found, wid: String(found.id) }
    const fallback = wr.get(wr.defaultWorkspaceId) ?? wr.defaultWorkspace
    const warning = `workspace '${preferred}' not found (chat ${msg.conversationId}); using default workspace '${fallback?.id ?? 'default'}'`
    try { this.ctx.logger?.warn?.('[channels] %s', warning) } catch { /* ignore */ }
    return { ws: fallback, wid: String(fallback?.id ?? 'default'), warning }
  }

  private persistChannelHeader(session: SessionImpl): void {
    try {
      const hp = join(this.deapthHome(), 'sessions', String(session.id), 'header.json')
      if (!existsSync(dirname(hp))) return
      const tmp = `${hp}.${process.pid}.${Date.now()}.tmp`
      writeFileSync(tmp, JSON.stringify(session.header, null, 2), 'utf8')
      renameSync(tmp, hp)
    } catch { /* a header persist failure doesn't affect the in-memory session */ }
  }

  private async ensureSession(msg: InboundMessage, rt: ResolvedRouting): Promise<{ session: SessionImpl; created: boolean; warning?: string; wsId: string }> {
    const sid = this.sessionIdFor(msg)
    const live = this.ctx.sessions.get(SessionId(sid))
    if (live) {
      const s = live as unknown as SessionImpl
      const existingWs = (s.header as { workspaceId?: string }).workspaceId
      const r = this.resolveChatWorkspace(msg, rt, existingWs)
      return { session: s, created: false, wsId: r.wid, ...(r.warning ? { warning: r.warning } : {}) }
    }
    const profileId = this.currentProfileId()
    // try to restore from disk
    try {
      const handle = await this.ctx.sessionPersistence.open(SessionId(sid), 'read')
      try {
        const insp = await handle.read()
        const events = (insp as unknown as { events?: unknown[] }).events ?? []
        const rawHeader = ((insp as unknown as { header?: SessionHeader }).header ?? {
          version: SESSION_FORMAT_VERSION, id: SessionId(sid), createdAt: Date.now(), isSeeded: false,
        }) as SessionHeader & { workspaceId?: string }
        const resolved = this.resolveChatWorkspace(msg, rt, rawHeader.workspaceId)
        const ws = resolved.ws
        let header: SessionHeader = {
          ...rawHeader,
          ...(ws
            ? {
                workspaceId: String(ws.id),
                profileId: rawHeader.profileId ?? profileId,
                cwd: rawHeader.cwd ?? String(ws.projectDir),
                projectDir: rawHeader.projectDir ?? String(ws.projectDir),
                artifactDir: rawHeader.artifactDir ?? String(ws.artifactsDir),
              }
            : { profileId: rawHeader.profileId ?? profileId }),
          ...(msg.channel ? { channel: msg.channel } : {}),
        } as SessionHeader
        // the original workspaceId is invalid (workspace removed): switch to the resolved fallback workspace
        if (ws && rawHeader.workspaceId && rawHeader.workspaceId !== ws.id) {
          header = { ...header, workspaceId: String(ws.id), cwd: String(ws.projectDir), projectDir: String(ws.projectDir), artifactDir: String(ws.artifactsDir) }
        }
        const session = new SessionImpl(SessionId(sid), header, events as never)
        if (header.workspaceId !== rawHeader.workspaceId) {
          try {
            session.append('workspace/switch' as never, {
              workspaceId: header.workspaceId, profileId,
              projectDir: header.projectDir, cwd: header.cwd, artifactsDir: header.artifactDir,
            } as never)
          } catch { /* ignore */ }
        }
        if (JSON.stringify(header) !== JSON.stringify(rawHeader)) this.persistChannelHeader(session)
        this.ctx.sessions.enter(session)
        this.ctx.sessions.announce(session)
        return { session, created: false, wsId: resolved.wid, ...(resolved.warning ? { warning: resolved.warning } : {}) }
      } finally { await handle.close().catch(() => {}) }
    } catch { /* not persisted yet / unreadable → new */ }
    const resolved = this.resolveChatWorkspace(msg, rt)
    const ws = resolved.ws
    const channelDir = join(this.configuredWorkspaceRoot, this.parseChannelName(msg.channel).base, msg.conversationId.replace(/[^A-Za-z0-9_.-]+/g, '_'))
    try { mkdirSync(channelDir, { recursive: true }) } catch { /* ignore */ }
    const header: SessionHeader = {
      version: SESSION_FORMAT_VERSION,
      id: SessionId(sid),
      createdAt: Date.now(),
      isSeeded: false,
      cwd: ws ? String(ws.projectDir) : channelDir,
      projectDir: ws ? String(ws.projectDir) : channelDir,
      artifactDir: ws ? String(ws.artifactsDir) : channelDir,
      origin: 'side',
      profileId,
      ...(ws ? { workspaceId: String(ws.id) } : {}),
      ...(msg.channel ? { channel: msg.channel } : {}),
    } as SessionHeader
    const session = new SessionImpl(SessionId(sid), header)
    this.ctx.sessions.enter(session)
    this.ctx.sessions.announce?.(session)
    this.sessions.set(`${msg.channel}:${msg.conversationId}`, session.id)
    return { session, created: true, wsId: resolved.wid, ...(resolved.warning ? { warning: resolved.warning } : {}) }
  }

  /** Rate/order: serialize processing per conversation, avoiding concurrent writes to the same session. */
  onMessage(msg: InboundMessage): Promise<void> {
    const key = `${msg.channel}:${msg.conversationId}`
    const prev = this.queues.get(key) ?? Promise.resolve()
    const run = prev.then(() => this.handleMessage(msg)).catch((e) => {
      this.ctx.logger?.warn('[channels] message handling failed: %s', (e as Error)?.message ?? e)
    })
    this.queues.set(key, run.finally(() => { if (this.queues.get(key) === run) this.queues.delete(key) }))
    return run
  }

  /** /workspace command permission: only allowed_users / admins; denied outright when neither is configured. */
  private canManageWorkspace(msg: InboundMessage, rt: ResolvedRouting): boolean {
    const allowed = new Set([...(rt.allowedUsers ?? []), ...(rt.admins ?? [])].map(String))
    if (!allowed.size) return false
    return allowed.has(String(msg.senderId))
  }

  /** The in-channel /workspace [list|show|use <id>] command. */
  private async handleWorkspaceCommand(msg: InboundMessage, rt: ResolvedRouting, adapter: ChannelAdapter): Promise<void> {
    const wr = this.workspaceRegistry()
    const reply = (text: string) => adapter.send(msg.conversationId, { text }, msg).catch(() => {})
    if (!wr) return reply('workspace registry is not available in this runtime.')
    if (!this.canManageWorkspace(msg, rt)) {
      return reply('Permission denied: /workspace requires an allowed user or admin (configure allowed_users/admins for this channel account).')
    }
    const { session } = await this.ensureSession(msg, rt)
    const arg = msg.text.trim().replace(/^\/workspace\b/i, '').trim()
    const parts = arg.split(/\s+/).filter(Boolean)
    const sub = (parts[0] ?? 'list').toLowerCase()
    const curId = (session.header as { workspaceId?: string }).workspaceId
    if (sub === 'help') {
      return reply('Usage: /workspace [list | show | use <workspace-id>]')
    }
    if (sub === 'list' || sub === 'ls') {
      const lines = wr.list().map((w: any) => `${w.id === curId ? '*' : ' '} ${w.id}  ${w.title}${w.id === wr.defaultWorkspaceId ? ' [default]' : ''}  →  ${w.projectDir}`)
      return reply(`Workspaces (profile: ${this.currentProfileId()}):\n${lines.join('\n')}`)
    }
    if (sub === 'show' || sub === 'status') {
      const w = curId ? wr.get(curId) : undefined
      if (!w) return reply(`Current session has no registered workspace (workspaceId=${curId ?? 'none'}).`)
      return reply(`Current workspace: ${w.id} (${w.title})\n  projectDir: ${w.projectDir}\n  artifacts:  ${w.artifactsDir}`)
    }
    if (sub === 'use' || sub === 'switch') {
      const id = parts[1]
      if (!id) return reply('Usage: /workspace use <workspace-id>')
      const w = wr.get(id)
      if (!w) return reply(`WORKSPACE_NOT_FOUND: workspace '${id}' not found (available: ${wr.list().map((x: any) => x.id).join(', ')})`)
      const nextHeader = {
        ...session.header,
        workspaceId: String(w.id),
        profileId: this.currentProfileId(),
        cwd: String(w.projectDir),
        projectDir: String(w.projectDir),
        artifactDir: String(w.artifactsDir),
      }
      try {
        ;(session as unknown as { header: unknown }).header = nextHeader
        session.append('workspace/switch' as never, { workspaceId: String(w.id), profileId: this.currentProfileId(), projectDir: String(w.projectDir), cwd: String(w.projectDir), artifactsDir: String(w.artifactsDir) } as never)
        this.persistChannelHeader(session)
        try { await (this.ctx.sessions as unknown as { flush?: (s: unknown) => Promise<void> }).flush?.(session) } catch { /* ignore */ }
        try { (this.ctx as unknown as { get?: (n: string) => any }).get?.('sandboxPolicy')?.syncFromEvents?.(String(session.id), session.events()) } catch { /* ignore */ }
      } catch (e) {
        return reply(`Failed to switch workspace: ${(e as Error)?.message ?? e}`)
      }
      return reply(`Switched this chat's session to workspace '${w.id}' (${w.title}).\n  cwd: ${w.projectDir}\n  artifacts: ${w.artifactsDir}`)
    }
    return reply(`Unknown /workspace subcommand '${sub}'. Usage: /workspace [list | show | use <id>]`)
  }

  private async handleMessage(msg: InboundMessage): Promise<void> {
    const adapter = this.adapters.get(msg.channel)
    if (!adapter) return
    const text = msg.text.trim()
    if (!text) return
    const rt = this.routingFor(msg.channel, msg.accountId)
    // channel-level control commands
    if (text === '/help') return void await adapter.send(msg.conversationId, { text: 'Deapth 命令：/new 新会话 /workspace [list|show|use <id>] 工作区 /help 帮助' }, msg)
    if (text === '/new') {
      const sid = this.sessionIdFor(msg)
      const live = this.ctx.sessions.get(SessionId(sid))
      if (live) { try { (live as unknown as { truncate?: (n: number) => void }).truncate?.(0) } catch { /* ignore */ } }
      this.sessions.delete(`${msg.channel}:${msg.conversationId}`)
      return void await adapter.send(msg.conversationId, { text: '已开启新会话。' }, msg)
    }
    if (/^\/workspace\b/i.test(text) || text === '/ws') {
      return await this.handleWorkspaceCommand(msg, rt, adapter)
    }
    const { session, warning } = await this.ensureSession(msg, rt)
    const sid = String(session.id)
    this.active.set(sid, { msg, adapter })
    // approval polling: pending approval → the adapter pops a card/text (with profile · workspace · cwd); decide writes back via approval.resolveApproval
    const seenApprovals = new Set<string>()
    const approvalTimer = setInterval(() => {
      try {
        for (const pending of this.ctx.approval.pendingApprovals(sid)) {
          if (seenApprovals.has(pending.requestId)) continue
          seenApprovals.add(pending.requestId)
          const decide = (choice: string) => {
            try {
              this.ctx.approval.resolveApproval(sid, choice, { requestId: pending.requestId, approver: msg.senderId })
            } catch { /* ignore */ }
          }
          const ctxLine = [pending.profile, pending.workspaceTitle ?? pending.workspace, pending.cwd].filter(Boolean).join(' · ')
          const enriched = {
            ...pending,
            ...(ctxLine ? { context: ctxLine, description: `[${ctxLine}] ${pending.description ?? ''}`.trim() } : {}),
          }
          if (adapter.sendApproval) void adapter.sendApproval(msg.conversationId, enriched as never, decide).catch(() => {})
          else void adapter.send(msg.conversationId, { text: `需要审批${ctxLine ? ` [${ctxLine}]` : ''}：${pending.description ?? pending.command ?? pending.requestId}\n请回复 /approve 或 /deny` }, msg)
        }
      } catch { /* ignore */ }
    }, 250)
    const attachmentNote = (msg.attachments ?? []).map((a) => `[${a.kind}: ${a.name ?? a.path ?? 'attachment'}]`).join('\n')
    const prompt = attachmentNote ? `${text}\n\n${attachmentNote}` : text
    let reply: unknown
    try {
      reply = await this.ctx.agentLoop.run(session as never, prompt, { review: false })
    } finally {
      clearInterval(approvalTimer)
      this.active.delete(sid)
    }
    const out = typeof reply === 'string' ? reply : String((reply as { text?: string })?.text ?? '')
    try { await (this.ctx.sessions as unknown as { flush?: (s: unknown) => Promise<void> }).flush?.(session) } catch { /* ignore */ }
    const warnedNote = warning ? `⚠️ ${warning}\n\n` : ''
    await adapter.send(msg.conversationId, { text: `${warnedNote}${out || '(no output)'}`, replyTo: msg.messageId, ...(msg.threadId ? { threadId: msg.threadId } : {}) }, msg)
  }
}

export default ChannelService

declare module '@deapth/cordis' {
  interface Context {
    channels: ChannelService
  }
}
