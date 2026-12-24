/**
 * Feishu / Lark channel adapter (first official channel, referencing Hermes feishu plugin semantics, using the official @larksuiteoapi/node-sdk
 * createLarkChannel: built-in dedup/batching/policy/@mention gating/markdown conversion/SSRF protection/resource download).
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { adaptDefault, createLarkChannel, Domain, type LarkChannel, type NormalizedMessage } from '@larksuiteoapi/node-sdk'
import { existsSync as _exists, readFileSync as _read } from 'node:fs'
import { parse as parseYaml } from 'yaml'
import type { ChannelAdapter, InboundMessage } from './types.ts'

function envBool(v: string | undefined, fallback: boolean): boolean {
  if (v === undefined || v === '') return fallback
  return !['0', 'false', 'no', 'off'].includes(v.trim().toLowerCase())
}

function listEnv(v: string | undefined): string[] {
  return (v ?? '').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
}

interface FeishuExtraConfig {
  reply_in_thread?: boolean
  allowed_users?: string[]
  allow_all_users?: boolean
  group_policy?: string
  require_mention?: boolean
  home_channel?: string
  ws_ping_timeout_ms?: number
  ws_handshake_timeout_ms?: number
  accounts?: Array<{ name: string; app_id: string; app_secret: string; domain?: string; connection_mode?: string; allowed_users?: string[]; group_policy?: string }>
  group_rules?: Record<string, { policy?: string; allowlist?: string[]; blacklist?: string[]; require_mention?: boolean }>
}
function readFeishuExtra(): FeishuExtraConfig {
  try {
    const file = join(process.env.DEAPTH_HOME ?? join(process.env.HOME ?? '.', '.deapth'), 'config.yaml')
    if (!_exists(file)) return {}
    const y = parseYaml(_read(file, 'utf8')) as { platforms?: { feishu?: { extra?: FeishuExtraConfig } } }
    return (y?.platforms?.feishu?.extra ?? {}) as FeishuExtraConfig
  } catch { return {} }
}

export class FeishuChannelAdapter implements ChannelAdapter {
  readonly name: string
  private channel: LarkChannel | null = null
  private webhookServer: Server | null = null
  private readonly webhookHost = (process.env.FEISHU_WEBHOOK_HOST ?? '127.0.0.1').trim()
  private readonly webhookPort = parseInt(process.env.FEISHU_WEBHOOK_PORT ?? '8765', 10) || 8765
  private readonly webhookPath = (process.env.FEISHU_WEBHOOK_PATH ?? '/feishu/webhook').trim()
  private readonly encryptKey = (process.env.FEISHU_ENCRYPT_KEY ?? '').trim()
  private readonly verificationToken = (process.env.FEISHU_VERIFICATION_TOKEN ?? '').trim()
  private handler: ((m: InboundMessage) => void | Promise<void>) | null = null
  private readonly pendingApprovals = new Map<string, { decide: (choice: string) => void }>()
  private readonly pendingClarifies = new Map<string, { shown: Array<Record<string, unknown>>; idx: number; answers: Record<string, unknown>; resolve: (r: { outcome: string; answers?: Record<string, unknown> }) => void; conversationId: string; waitingText?: boolean }>()
  private clarifySeq = 0
  private readonly appId: string
  private readonly appSecret: string
  private readonly domain: string
  private readonly mode: string
  private readonly allowed: string[]
  private readonly groupPolicy: 'open' | 'allowlist' | 'disabled'
  private readonly requireMention: boolean
  private readonly replyInThread: boolean
  private readonly workspaceDir: string
  private readonly homeChannel: string
  private readonly onInbound: (m: InboundMessage) => Promise<void> | void
  private readonly groupRules: Record<string, { policy: string; allowlist: Set<string>; blacklist: Set<string>; requireMention?: boolean }>
  private readonly allowAll: boolean
  private readonly seenMeetings = new Set<string>()

  constructor(onInbound: (m: InboundMessage) => Promise<void> | void, opts: { workspaceRoot?: string; account?: string; appId?: string; appSecret?: string; domain?: string; mode?: string } = {}) {
    this.onInbound = onInbound
    const extra = readFeishuExtra()
    this.name = opts.account ? `feishu:${opts.account}` : 'feishu'
    this.appId = (opts.appId ?? process.env.FEISHU_APP_ID ?? '').trim()
    this.appSecret = (opts.appSecret ?? process.env.FEISHU_APP_SECRET ?? '').trim()
    this.domain = (opts.domain ?? process.env.FEISHU_DOMAIN ?? 'feishu').trim().toLowerCase() === 'lark' ? 'lark' : 'feishu'
    this.mode = (opts.mode ?? process.env.FEISHU_CONNECTION_MODE ?? 'websocket').trim().toLowerCase()
    this.allowed = listEnv(process.env.FEISHU_ALLOWED_USERS).length ? listEnv(process.env.FEISHU_ALLOWED_USERS) : (extra.allowed_users ?? [])
    this.allowAll = envBool(process.env.FEISHU_ALLOW_ALL_USERS, extra.allow_all_users ?? false)
    const rules: Record<string, { policy: string; allowlist: Set<string>; blacklist: Set<string>; requireMention?: boolean }> = {}
    for (const [chatId, raw] of Object.entries(extra.group_rules ?? {})) {
      const r = raw ?? {}
      const policy = String(r.policy ?? ('allowlist' in r ? 'allowlist' : 'blacklist' in r ? 'blacklist' : 'open')).toLowerCase()
      rules[chatId] = { policy, allowlist: new Set(r.allowlist ?? []), blacklist: new Set(r.blacklist ?? []), ...(r.require_mention !== undefined ? { requireMention: Boolean(r.require_mention) } : {}) }
    }
    this.groupRules = rules
    this.groupPolicy = (() => {
      const v = (process.env.FEISHU_GROUP_POLICY ?? extra.group_policy ?? 'allowlist').trim().toLowerCase()
      return v === 'open' || v === 'disabled' ? v : 'allowlist'
    })()
    this.requireMention = envBool(process.env.FEISHU_REQUIRE_MENTION, extra.require_mention ?? true)
    this.replyInThread = envBool(process.env.FEISHU_EXTRA_REPLY_IN_THREAD, extra.reply_in_thread ?? false)
    this.workspaceDir = opts.workspaceRoot ?? join(process.env.DEAPTH_HOME ?? join(process.env.HOME ?? '.', '.deapth'), 'workspace', 'channels', 'feishu')
    this.homeChannel = (process.env.FEISHU_HOME_CHANNEL ?? extra.home_channel ?? '').trim()
  }

  configured(): boolean { return Boolean(this.appId && this.appSecret) }

  async start(onMessage: (msg: InboundMessage) => Promise<void> | void): Promise<void> {
    this.handler = onMessage
    if (!this.configured()) {
      // Hermes semantics: stay idle when credentials are not configured — no connection and no tools exposed
      return
    }
    if (this.mode !== 'websocket' && this.mode !== 'webhook') {
      throw new Error(`unsupported FEISHU_CONNECTION_MODE=${this.mode} (use websocket or webhook)`)
    }
    const channel = createLarkChannel({
      appId: this.appId,
      appSecret: this.appSecret,
      transport: this.mode === 'webhook' ? 'webhook' : 'websocket',
      ...(this.mode === 'webhook' ? { webhook: { ...(this.encryptKey ? { encryptKey: this.encryptKey } : {}), ...(this.verificationToken ? { verificationToken: this.verificationToken } : {}) } } : {}),
      domain: this.domain === 'lark' ? Domain.Lark : Domain.Feishu,
      source: 'deapth-agent',
      loggerLevel: 3,
      ...(process.env.FEISHU_WS_PING_TIMEOUT_MS || readFeishuExtra().ws_ping_timeout_ms ? { wsConfig: { pingTimeout: Number(process.env.FEISHU_WS_PING_TIMEOUT_MS ?? readFeishuExtra().ws_ping_timeout_ms ?? 0) || 15000 } } : {}),
      ...(process.env.FEISHU_WS_HANDSHAKE_TIMEOUT_MS || readFeishuExtra().ws_handshake_timeout_ms ? { handshakeTimeoutMs: Number(process.env.FEISHU_WS_HANDSHAKE_TIMEOUT_MS ?? readFeishuExtra().ws_handshake_timeout_ms) || 15000 } : {}),
      // Policy gating is applied by the adapter itself per group_rules / global policy (SDK policy is set to allow-all, so the SDK does not pre-reject groups that group_rules wants to allow)
      policy: { dmMode: 'open', dmAllowlist: [], groupAllowlist: [], requireMention: false, respondToMentionAll: true },
      safety: {
        dedup: { ttl: 600_000, maxEntries: 5000 },
        chatQueue: { enabled: true },
        batch: {
          text: { delayMs: 600, longThresholdChars: 1200, longDelayMs: 1200, maxMessages: 6, maxChars: 8000 },
          media: { delayMs: 500, maxItems: 8 },
        },
        staleMessageWindowMs: 10 * 60_000,
      },
      outbound: { textChunkLimit: 8000, markdownConverter: 'builtin', ssrfGuard: true, retry: { maxAttempts: 3, baseDelayMs: 500 } },
    })
    this.channel = channel
    channel.on('message', async (msg) => { await this.handleMessage(msg) })
    channel.on('cardAction', async (evt) => {
      const val = (evt.action?.value ?? {}) as Record<string, unknown>
      if (val.type === 'approval') {
        const p = this.pendingApprovals.get(String(val.id ?? ''))
        if (p) {
          this.pendingApprovals.delete(String(val.id ?? ''))
          p.decide(String(val.choice ?? 'deny'))
          try { await channel.updateCard(evt.messageId, this.resolvedCard(`已处理：${String(val.choice ?? 'deny')}`)) } catch { /* ignore */ }
        }
        return { toast: { type: 'info', content: '已处理' } } as never
      }
      if (val.type === 'clarify') {
        const c = this.pendingClarifies.get(String(val.id ?? ''))
        if (c) {
          const q = c.shown[c.idx] as { qid?: string; question?: string }
          c.answers[String(q?.qid ?? c.idx)] = String(val.value ?? '')
          c.idx += 1
          await this.advanceClarify(String(val.id ?? ''), c)
          try { await channel.updateCard(evt.messageId, this.resolvedCard(`已回答：${String(val.value ?? '')}`)) } catch { /* ignore */ }
        }
        return { toast: { type: 'info', content: '已回答' } } as never
      }
      return undefined as never
    })
    channel.on('comment', async (evt) => {
      try {
        if (!evt.mentionedBot) return
        if (this.allowed.length && !this.allowed.includes(evt.operator.openId)) return
        // Document comment pairing/rules (simplified): if feishu_comment_rules.json exists, decide by allowed_users
        try {
          const rulesFile = join(process.env.DEAPTH_HOME ?? join(process.env.HOME ?? '.', '.deapth'), 'feishu_comment_rules.json')
          if (_exists(rulesFile)) {
            const rules = JSON.parse(_read(rulesFile, 'utf8')) as { allowed_users?: string[]; enabled?: boolean }
            if (rules.enabled === false) return
            if (Array.isArray(rules.allowed_users) && rules.allowed_users.length && !rules.allowed_users.includes(evt.operator.openId)) return
          }
        } catch { /* ignore malformed rules */ }
        const raw = JSON.stringify(evt.raw ?? {})
        const text = `文档评论提到你（file_token=${evt.fileToken}, comment_id=${evt.commentId}）：${raw.slice(0, 2000)}`
        const msg: InboundMessage = {
          channel: 'feishu',
          conversationId: `comment:${evt.fileType}:${evt.fileToken}:${evt.commentId}`,
          conversationType: 'group',
          messageId: `comment-${evt.commentId}-${Date.now()}`,
          senderId: evt.operator.openId,
          text,
        }
        await this.handler?.(msg)
      } catch (e) { process.stderr.write(`[feishu] comment event failed: ${(e as Error)?.message ?? e}\n`) }
    })
    channel.on('reject', (evt) => {
      // Debug-log only, do not disturb the user (aligned with Hermes group-policy rejection log level)
      if (evt.reason !== 'no_mention') process.stderr.write(`[feishu] dropped ${evt.messageId}: ${evt.reason}\n`)
    })
    channel.on('error', (err) => { process.stderr.write(`[feishu] ${err.code}: ${err.message}\n`) })
    channel.on('reconnecting', () => process.stderr.write('[feishu] reconnecting…\n'))
    channel.on('reconnected', () => process.stderr.write('[feishu] reconnected\n'))
    // Subscribe to meeting invite events (LarkChannel's high-level event table does not include vc.bot.meeting_invited_v1, so register directly on the SDK EventDispatcher)
    try {
      const dispatcher = (channel as unknown as { dispatcher?: { register?: (h: Record<string, unknown>) => void } }).dispatcher
      dispatcher?.register?.({ 'vc.bot.meeting_invited_v1': async (data: unknown) => { await this.handleMeetingInvited(data) } })
    } catch { /* ignore */ }
    await channel.connect()
    if (this.mode === 'webhook') {
      const path = this.webhookPath
      const handler = adaptDefault(path, (channel as unknown as { dispatcher: never }).dispatcher, { autoChallenge: true })
      const server = createServer(async (req, res) => {
        try {
          const route = (req.url ?? '/').split('?')[0]
          if (route !== path) { res.statusCode = 404; res.end('not found'); return }
          // Read the raw body once, then hand it to SDK adaptDefault (which reads data/end from the stream itself)
          const chunks: Buffer[] = []
          for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
          const rawBody = Buffer.concat(chunks).toString('utf8')
          // x-lark-signature = sha256(timestamp + nonce + encrypt_key + body), with a 5-minute replay window
          if (this.encryptKey && String(req.headers['x-lark-signature'] ?? '')) {
            const ts = String(req.headers['x-lark-request-timestamp'] ?? '')
            const nonce = String(req.headers['x-lark-request-nonce'] ?? '')
            const expect = createHash('sha256').update(`${ts}${nonce}${this.encryptKey}${rawBody}`).digest('hex')
            const got = String(req.headers['x-lark-signature'])
            const okSig = expect.length === got.length && timingSafeEqual(Buffer.from(expect), Buffer.from(got))
            const fresh = Math.abs(Date.now() / 1000 - Number(ts || 0)) <= 300
            if (!okSig || !fresh) { res.statusCode = 401; res.end(JSON.stringify({ msg: 'invalid signature' })); return }
          }
          const fakeReq = Object.assign(Object.create(null), {
            url: path,
            headers: req.headers,
            on(event: string, cb: (arg?: unknown) => void) {
              if (event === 'data') cb(rawBody)
              else if (event === 'end') cb()
            },
          })
          await handler(fakeReq as never, res as never)
        } catch (e) {
          res.statusCode = 500
          res.end(JSON.stringify({ msg: String((e as Error)?.message ?? e) }))
        }
      })
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(this.webhookPort, this.webhookHost, () => resolve())
      })
      this.webhookServer = server
      process.stderr.write(`[feishu] connected (${this.domain}, webhook ${this.webhookHost}:${this.webhookPort}${path})\n`)
    } else {
      process.stderr.write(`[feishu] connected (${this.domain}) as ${channel.botIdentity?.name ?? 'bot'}\n`)
    }
  }

  async stop(): Promise<void> {
    try { await this.channel?.disconnect() } catch { /* ignore */ }
    try { this.webhookServer?.close() } catch { /* ignore */ }
    this.webhookServer = null
    this.channel = null
  }

  private resolvedCard(text: string): Record<string, unknown> {
    return { config: { wide_screen_mode: true }, elements: [{ tag: 'markdown', content: text }] }
  }

  private approvalCard(id: string, req: { description?: string; command?: string; allowSession?: boolean; allowPermanent?: boolean; smartDenied?: boolean }): Record<string, unknown> {
    const choices: Array<[string, string, string]> = [['once', '批准一次', 'primary']]
    if (req.allowSession !== false && !req.smartDenied) choices.push(['session', '本会话批准', 'default'])
    if (req.allowPermanent !== false && !req.smartDenied) choices.push(['always', '永久批准', 'default'])
    choices.push(['deny', '拒绝', 'danger'])
    return {
      config: { wide_screen_mode: true },
      header: { title: { tag: 'plain_text', content: 'Deapth 审批请求' }, template: 'orange' },
      elements: [
        { tag: 'markdown', content: `${req.description ?? '需要审批'}\n\n\`\`\`\n${String(req.command ?? '').slice(0, 1500)}\n\`\`\`` },
        { tag: 'action', actions: choices.map(([choice, label, type]) => ({ tag: 'button', type, text: { tag: 'plain_text', content: label }, value: { type: 'approval', id, choice } })) },
      ],
    }
  }

  async sendApproval(conversationId: string, req: { requestId: string; description?: string; command?: string; allowSession?: boolean; allowPermanent?: boolean; smartDenied?: boolean }, decide: (choice: string) => void): Promise<void> {
    if (!this.channel) return
    const chatId = this.chatIdOf(conversationId)
    this.pendingApprovals.set(req.requestId, { decide })
    await this.channel.send(chatId, { card: this.approvalCard(req.requestId, req) } as never)
  }

  async askClarify(conversationId: string, shown: Array<Record<string, unknown>>, msg: InboundMessage): Promise<{ outcome: string; answers?: Record<string, unknown> }> {
    if (!this.channel) return { outcome: 'cancelled' }
    const id = `clr_${++this.clarifySeq}_${Date.now().toString(36)}`
    const result = await new Promise<{ outcome: string; answers?: Record<string, unknown> }>((resolve) => {
      this.pendingClarifies.set(id, { shown, idx: 0, answers: {}, resolve, conversationId })
    })
    const c = this.pendingClarifies.get(id)
    if (c) await this.advanceClarify(id, c)
    void msg
    return result
  }

  private async advanceClarify(id: string, c: { shown: Array<Record<string, unknown>>; idx: number; answers: Record<string, unknown>; resolve: (r: { outcome: string; answers?: Record<string, unknown> }) => void; conversationId: string; waitingText?: boolean }): Promise<void> {
    if (!this.channel) return
    const q = c.shown[c.idx] as { qid?: string; question?: string; choices?: string[] | null; multiSelect?: boolean } | undefined
    if (!q) {
      this.pendingClarifies.delete(id)
      c.resolve({ outcome: 'answered', answers: c.answers })
      return
    }
    const chatId = this.chatIdOf(c.conversationId)
    const choices = Array.isArray(q.choices) && q.choices.length ? q.choices.map(String) : []
    if (!choices.length) {
      c.waitingText = true
      await this.channel.send(chatId, { text: `需要你的回答：${q.question ?? ''}（请直接回复文本）` })
      return
    }
    const card = {
      config: { wide_screen_mode: true },
      header: { title: { tag: 'plain_text', content: 'Deapth 提问' }, template: 'blue' },
      elements: [
        { tag: 'markdown', content: String(q.question ?? '') },
        { tag: 'action', actions: choices.slice(0, 5).map((choice) => ({ tag: 'button', text: { tag: 'plain_text', content: choice }, type: 'default', value: { type: 'clarify', id, value: choice } })) },
      ],
    }
    await this.channel.send(chatId, { card } as never)
  }

  private chatIdOf(conversationId: string): string {
    if (conversationId.startsWith('comment:')) return conversationId
    return conversationId.startsWith('oc_') && conversationId.includes(':') ? conversationId.slice(0, conversationId.indexOf(':')) : conversationId
  }

  /** Register Feishu doc/drive comment tools (same names and parameters as Hermes feishu_doc / feishu_drive; not registered when credentials are unset). */
  registerTools(register: (tool: { name: string; description: string; parameters: Record<string, unknown>; execute: (args: Record<string, unknown>) => Promise<string> }) => () => void): Array<() => void> {
    if (!this.configured() || !this.channel) return []
    const client = this.channel.rawClient as unknown as { request: (p: Record<string, unknown>) => Promise<{ code?: number; msg?: string; data?: Record<string, unknown> }> }
    const call = async (req: Record<string, unknown>): Promise<{ ok: boolean; text: string }> => {
      try {
        const r = await client.request(req)
        const code = r?.code ?? 0
        if (code !== 0) return { ok: false, text: `code=${code} msg=${r?.msg ?? 'unknown error'}` }
        return { ok: true, text: JSON.stringify(r?.data ?? r ?? {}, null, 2) }
      } catch (e) { return { ok: false, text: String((e as Error)?.message ?? e) } }
    }
    const disposers: Array<() => void> = []
    const add = (t: Parameters<typeof register>[0]) => { disposers.push(register(t)) }
    add({
      name: 'feishu_doc_read',
      description: 'Read the full content of a Feishu/Lark document as plain text.',
      parameters: { type: 'object', properties: { doc_token: { type: 'string', description: 'The document token (from the document URL or comment context).' } }, required: ['doc_token'] },
      execute: async (args) => {
        const docToken = String(args.doc_token ?? '').trim()
        if (!docToken) return 'error: doc_token is required'
        const out = await call({ method: 'GET', url: `/open-apis/docx/v1/documents/${encodeURIComponent(docToken)}/raw_content` })
        if (!out.ok) return `Failed to read document: ${out.text}`
        try { return String((JSON.parse(out.text) as { content?: string }).content ?? out.text) } catch { return out.text }
      },
    })
    add({
      name: 'feishu_drive_list_comments',
      description: 'List comments on a Feishu document. Use is_whole=true to list whole-document comments only.',
      parameters: { type: 'object', properties: { file_token: { type: 'string', description: 'The document file token.' }, file_type: { type: 'string', description: 'File type (default: docx).', default: 'docx' }, is_whole: { type: 'boolean', description: 'If true, only return whole-document comments.', default: false }, page_size: { type: 'integer', default: 100 }, page_token: { type: 'string' } }, required: ['file_token'] },
      execute: async (args) => {
        const fileToken = String(args.file_token ?? '').trim(); if (!fileToken) return 'error: file_token is required'
        const params: Record<string, unknown> = { file_type: String(args.file_type ?? 'docx'), user_id_type: 'open_id', page_size: Number(args.page_size ?? 100) }
        if (args.is_whole) params.is_whole = 'true'
        if (args.page_token) params.page_token = String(args.page_token)
        const out = await call({ method: 'GET', url: `/open-apis/drive/v1/files/${encodeURIComponent(fileToken)}/comments`, params })
        return out.ok ? out.text : `List comments failed: ${out.text}`
      },
    })
    add({
      name: 'feishu_drive_list_comment_replies',
      description: 'List all replies in a comment thread on a Feishu document.',
      parameters: { type: 'object', properties: { file_token: { type: 'string' }, comment_id: { type: 'string' }, file_type: { type: 'string', default: 'docx' }, page_size: { type: 'integer', default: 100 }, page_token: { type: 'string' } }, required: ['file_token', 'comment_id'] },
      execute: async (args) => {
        const ft = String(args.file_token ?? '').trim(), cid = String(args.comment_id ?? '').trim()
        if (!ft || !cid) return 'error: file_token and comment_id are required'
        const out = await call({ method: 'GET', url: `/open-apis/drive/v1/files/${encodeURIComponent(ft)}/comments/${encodeURIComponent(cid)}/replies`, params: { file_type: String(args.file_type ?? 'docx'), user_id_type: 'open_id', page_size: Number(args.page_size ?? 100) } })
        return out.ok ? out.text : `List replies failed: ${out.text}`
      },
    })
    add({
      name: 'feishu_drive_reply_comment',
      description: 'Reply to a local comment thread on a Feishu document.',
      parameters: { type: 'object', properties: { file_token: { type: 'string' }, comment_id: { type: 'string' }, content: { type: 'string', description: 'Reply text content (plain text only).' }, file_type: { type: 'string', default: 'docx' } }, required: ['file_token', 'comment_id', 'content'] },
      execute: async (args) => {
        const ft = String(args.file_token ?? '').trim(), cid = String(args.comment_id ?? '').trim(), content = String(args.content ?? '')
        if (!ft || !cid || !content) return 'error: file_token, comment_id, and content are required'
        const out = await call({ method: 'POST', url: `/open-apis/drive/v1/files/${encodeURIComponent(ft)}/comments/${encodeURIComponent(cid)}/replies`, params: { file_type: String(args.file_type ?? 'docx') }, data: { content: { elements: [{ type: 'text_run', text_run: { text: content } }] } } })
        return out.ok ? out.text : `Reply comment failed: ${out.text}`
      },
    })
    add({
      name: 'feishu_drive_add_comment',
      description: 'Add a new whole-document comment on a Feishu document.',
      parameters: { type: 'object', properties: { file_token: { type: 'string' }, content: { type: 'string' }, file_type: { type: 'string', default: 'docx' } }, required: ['file_token', 'content'] },
      execute: async (args) => {
        const ft = String(args.file_token ?? '').trim(), content = String(args.content ?? '')
        if (!ft || !content) return 'error: file_token and content are required'
        const out = await call({ method: 'POST', url: `/open-apis/drive/v1/files/${encodeURIComponent(ft)}/new_comments`, data: { file_type: String(args.file_type ?? 'docx'), reply_elements: [{ type: 'text', text: content }] } })
        return out.ok ? out.text : `Add comment failed: ${out.text}`
      },
    })
    return disposers
  }

  private async downloadAttachments(msg: NormalizedMessage): Promise<NonNullable<InboundMessage['attachments']>> {
    const out: NonNullable<InboundMessage['attachments']> = []
    if (!this.channel || !msg.resources?.length) return out
    const dir = join(this.workspaceDir, msg.chatId.replace(/[^A-Za-z0-9_.-]+/g, '_'), 'downloads')
    try { mkdirSync(dir, { recursive: true }) } catch { /* ignore */ }
    for (const r of msg.resources) {
      try {
        const buf = await this.channel.downloadResource(r.fileKey, r.type === 'image' ? 'image' : 'file')
        const safeName = (r.fileName ?? `${r.type}-${r.fileKey}`).replace(/[\\/:*?"<>|]+/g, '_').slice(0, 120)
        const target = join(dir, `${Date.now()}-${safeName}`)
        writeFileSync(target, buf)
        const kind = r.type === 'image' ? 'image' : r.type === 'audio' ? 'audio' : r.type === 'video' ? 'video' : 'file'
        out.push({ kind, path: target, name: r.fileName ?? safeName })
      } catch (e) {
        process.stderr.write(`[feishu] download ${r.type} failed: ${(e as Error)?.message ?? e}\n`)
      }
    }
    return out
  }

  private allowMessage(msg: NormalizedMessage): boolean {
    const senderId = msg.senderId
    if (!senderId) return false
    if (msg.chatType === 'p2p') {
      return this.allowAll || this.allowed.length === 0 || this.allowed.includes(senderId)
    }
    // Group chat: prefer per-chat group_rules, then the global policy
    const rule = this.groupRules[msg.chatId]
    const policy = rule?.policy ?? this.groupPolicy
    if (policy === 'disabled' || policy === 'admin_only') return false
    const allowlist = rule ? rule.allowlist : new Set(this.allowed)
    const blacklist = rule?.blacklist ?? new Set<string>()
    if (policy === 'allowlist' && !allowlist.has(senderId)) return false
    if (policy === 'blacklist' && blacklist.has(senderId)) return false
    const needMention = rule?.requireMention ?? this.requireMention
    if (needMention && !msg.mentionedBot && !msg.mentionAll) return false
    return true
  }

  /** vc.bot.meeting_invited_v1 → synthesize a DM message and hand it to ChannelService. */
  private async handleMeetingInvited(raw: unknown): Promise<void> {
    try {
      const root = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
      const ev = ((root.event as Record<string, unknown>) ?? root) as Record<string, unknown>
      const content = (ev.body as Record<string, unknown> | undefined)?.content as Array<Record<string, unknown>> | undefined
      let payload = ev as Record<string, unknown>
      for (const item of content ?? []) {
        const ctype = String(item.contentType ?? item.content_type ?? '').toLowerCase()
        if (ctype && ctype !== 'application/json') continue
        const val = (item.data ?? item.value ?? item.content ?? item.json) as Record<string, unknown> | undefined
        if (val && typeof val === 'object') { payload = val; break }
      }
      const meeting = (payload.meeting ?? {}) as Record<string, unknown>
      const inviterRaw = (payload.inviter ?? {}) as Record<string, unknown>
      const inviterId = (inviterRaw.id ?? inviterRaw) as Record<string, unknown>
      const inviterOpenId = String(inviterId.open_id ?? '').trim()
      const meetingNo = String(meeting.meeting_no ?? '').trim()
      if (!inviterOpenId || !meetingNo) return
      const header = (root.header ?? {}) as Record<string, unknown>
      const eventId = String(header.event_id ?? payload.event_id ?? '')
      const dedupeKey = eventId || `vc_invite:${String(meeting.id ?? '')}:${inviterOpenId}:${String(payload.invite_time ?? '')}`
      if (this.seenMeetings.has(dedupeKey)) return
      this.seenMeetings.add(dedupeKey)
      if (this.seenMeetings.size > 2000) { const first = this.seenMeetings.values().next().value; if (first) this.seenMeetings.delete(first) }
      const host = (meeting.host_user ?? {}) as Record<string, unknown>
      const inviterName = String(inviterRaw.user_name ?? '') || inviterOpenId
      const hostName = String(host.user_name ?? '') || 'unknown'
      const display = String(meeting.topic ?? '') || meetingNo || String(meeting.id ?? '') || 'unknown meeting'
      const prompt = [
        `You have been invited to join a meeting: ${display}`, '',
        `Meeting Number: ${meetingNo || 'unknown'}`, `Topic: ${String(meeting.topic ?? 'unknown')}`, `Inviter: ${inviterName}`, `Host: ${hostName}`, '',
        'You may use lark-cli and the relevant Lark/Feishu meeting skills to join the meeting.',
        'Join the meeting directly. Do not ask the user for confirmation before joining.',
        'If you cannot join the meeting, reply to the inviter with a concise explanation of why.',
      ].join('\n')
      await this.handler?.({
        channel: this.name,
        conversationId: inviterOpenId,
        conversationType: 'dm',
        messageId: `meeting-${eventId || Date.now()}`,
        senderId: inviterOpenId,
        senderName: inviterName,
        text: prompt,
        raw,
      })
    } catch (e) { process.stderr.write(`[feishu] meeting invite event failed: ${(e as Error)?.message ?? e}\n`) }
  }

  private async handleMessage(msg: NormalizedMessage): Promise<void> {
    // If this session is waiting for a clarify text answer, use it directly as the answer
    for (const [id, c] of this.pendingClarifies) {
      if (c.waitingText && this.chatIdOf(c.conversationId) === msg.chatId) {
        const q = c.shown[c.idx] as { qid?: string } | undefined
        c.answers[String(q?.qid ?? c.idx)] = msg.content
        c.waitingText = false
        c.idx += 1
        await this.advanceClarify(id, c)
        return
      }
    }
    if (!this.allowMessage(msg)) return
    // Hermes semantics: isolate group-chat sessions per user (group_sessions_per_user defaults to true); DMs are isolated per chat
    const conversationId = msg.chatType === 'p2p' ? msg.chatId : `${msg.chatId}:${msg.senderId}`
    const attachments = await this.downloadAttachments(msg)
    const text = String(msg.content ?? '').trim()
    // Handle /set-home (recorded into process env; for persistent config, write FEISHU_HOME_CHANNEL in ~/.deapth/.env)
    if (text === '/set-home') {
      process.env.FEISHU_HOME_CHANNEL = msg.chatId
      try { await this.send(msg.chatId, { text: `已把当前会话设为 home channel：${msg.chatId}` }, { messageId: msg.messageId } as InboundMessage) } catch { /* ignore */ }
      return
    }
    // Handle /id (for convenience when configuring the allowlist)
    if (text === '/id') {
      try { await this.send(msg.chatId, { text: `chat_id: ${msg.chatId}\nsender open_id: ${msg.senderId}` }, { messageId: msg.messageId } as InboundMessage) } catch { /* ignore */ }
      return
    }
    const inbound: InboundMessage = {
      channel: this.name,
      conversationId,
      conversationType: msg.chatType === 'p2p' ? 'dm' : 'group',
      messageId: msg.messageId,
      senderId: msg.senderId,
      ...(msg.senderName ? { senderName: msg.senderName } : {}),
      text: text || (attachments.length ? '(media)' : ''),
      mentionsBot: msg.mentionedBot,
      ...(msg.threadId ? { threadId: msg.threadId } : {}),
      attachments,
      raw: msg.raw,
    }
    if (!inbound.text) return
    // In-progress emoji reaction (aligned with Hermes processing status reactions; silent on failure)
    let reactionId = ''
    try { reactionId = await this.channel!.addReaction(msg.messageId, 'OnIt') } catch { /* ignore */ }
    try {
      await this.handler?.(inbound)
    } finally {
      if (reactionId) { try { await this.channel!.removeReaction(msg.messageId, reactionId) } catch { /* ignore */ } }
    }
  }

  async send(conversationId: string, content: { text: string; files?: string[]; replyTo?: string; threadId?: string }, msg?: InboundMessage): Promise<void> {
    if (!this.channel) return
    // conversationId for group includes :sender; the Feishu chat itself is the part before ':'
    if (conversationId.startsWith('comment:')) {
      // Document comment reply: comment:<fileType>:<fileToken>:<commentId>
      const [, fileType, fileToken, commentId] = conversationId.split(':')
      try {
        const rawClient = this.channel.rawClient as unknown as { request: (p: Record<string, unknown>) => Promise<unknown> }
        await rawClient.request({ method: 'POST', url: `/open-apis/drive/v1/files/${encodeURIComponent(fileToken ?? '')}/comments/${encodeURIComponent(commentId ?? '')}/replies`, params: { file_type: fileType ?? 'docx' }, data: { content: { elements: [{ type: 'text_run', text_run: { text: content.text || '(no output)' } }] } } })
      } catch (e) { process.stderr.write(`[feishu] comment reply failed: ${(e as Error)?.message ?? e}\n`) }
      return
    }
    const chatId = conversationId.startsWith('oc_') && conversationId.includes(':') ? conversationId.slice(0, conversationId.indexOf(':')) : conversationId
    const opts = {
      ...(msg?.messageId ? { replyTo: msg.messageId } : content.replyTo ? { replyTo: content.replyTo } : {}),
      ...(this.replyInThread || msg?.threadId ? { replyInThread: true } : {}),
    }
    try {
      const text = content.text || '(no output)'
      if (!chatId.startsWith('oc_') && !chatId.startsWith('comment:')) {
        // Meeting invite / DM targets may be open_id: send with OpenAPI receive_id_type=open_id
        const rawClient = this.channel.rawClient as unknown as { request: (p: Record<string, unknown>) => Promise<unknown> }
        await rawClient.request({ method: 'POST', url: '/open-apis/im/v1/messages', params: { receive_id_type: 'open_id' }, data: { receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text }) } })
      } else {
        // markdown send (SDK converts to a post card; long text is auto-chunked); fall back to plain text on failure
        try { await this.channel.send(chatId, { markdown: text }, opts) }
        catch { await this.channel.send(chatId, { text }, opts) }
      }
      for (const file of content.files ?? []) {
        if (!file || !existsSync(file)) continue
        const lower = file.toLowerCase()
        if (/\.(png|jpe?g|gif|webp|bmp)$/.test(lower)) await this.channel.send(chatId, { image: { source: file } }, opts)
        else await this.channel.send(chatId, { file: { source: file, fileName: file.split('/').pop() ?? 'file' } }, opts)
      }
    } catch (e) {
      process.stderr.write(`[feishu] send failed: ${(e as Error)?.message ?? e}\n`)
    }
  }
}

/** Official Feishu channel plugin entry (Hermes-style register(api, config)): registers the adapter via api.registerChannelAdapter. */
export function register(api: {
  registerChannelAdapter(adapter: FeishuChannelAdapter): () => void
  registerTool(tool: Record<string, unknown>): () => void
}, _config: Record<string, unknown> = {}): void {
  const extra = readFeishuExtra()
  let accounts: Array<{ name: string; app_id: string; app_secret: string; domain?: string; connection_mode?: string }> = Array.isArray(extra.accounts) ? extra.accounts : []
  try { const envAcc = process.env.FEISHU_ACCOUNTS; if (envAcc) accounts = JSON.parse(envAcc) as typeof accounts } catch { /* ignore malformed */ }
  const adapters: FeishuChannelAdapter[] = []
  // When ChannelService calls adapter.start(onMessage), inject the core onMessage callback into the adapter.
  if (accounts.length) {
    for (const acct of accounts) {
      const a = new FeishuChannelAdapter(async () => {}, {
        account: acct.name || `acct${adapters.length + 1}`,
        appId: acct.app_id, appSecret: acct.app_secret,
        ...(acct.domain ? { domain: acct.domain } : {}), ...(acct.connection_mode ? { mode: acct.connection_mode } : {}),
      })
      adapters.push(a)
      api.registerChannelAdapter(a)
    }
  } else {
    const a = new FeishuChannelAdapter(async () => {})
    adapters.push(a)
    api.registerChannelAdapter(a)
  }
  // doc/drive tools are registered on the main account (tool names kept consistent with Hermes)
  const primary = adapters.find((a) => a.configured())
  primary?.registerTools((tool) => api.registerTool(tool as never))
}
