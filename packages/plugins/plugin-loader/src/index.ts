/**
 * User plugin-loading service (`ctx.pluginLoader`): the union of the Cordis plugin graph + Hermes's plugin capability surface.
 * Plugins have two entry styles: Hermes-style `register(api, config)`, or a Cordis namespace plugin
 * (`name/inject/apply`, no default export; enters the plugin graph via ctx.loader.create, and inside the plugin
 * `ctx.pluginLoader.api('<name>')` fetches a controlled PluginContext).
 */
import { Context, Service } from '@deapth/cordis'
import '@deapth/cordis-plugin-loader'
import type { EntryOptions } from '@deapth/cordis-plugin-loader'
import { pathToFileURL } from 'node:url'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { parse as parseYaml } from 'yaml'
import { discoverPlugins, type DiscoveredPlugin } from './discover.ts'
import type { ToolDefinition, WebSearchProviderDef, BrowserProviderDef } from '@deapth/tools'
import { registerLspProvider as registerLspSeam, setLspSubprocessGetter } from '@deapth/lsp'
import type { LspProvider } from '@deapth/lsp'
import type { ImageGenProviderDef, VideoGenProviderDef } from '@deapth/tools'
import { registerTerminalBackend as registerTerminalSeam } from '@deapth/execution-shell'
import { registerVaultProvider as registerVaultSeam, listVaultProviders } from '@deapth/browser-harness'
import '@deapth/tools'
import '@deapth/skills'
import '@deapth/memory'

export * from './discover.ts'

export interface PluginLoaderConfig {
  dir: string
  enabled?: string[]
  disabled?: string[]
  entries?: Record<string, unknown>
  memoryProvider?: string
  bundledDir?: string
}

interface PluginContributions {
  plugin: string
  disposers: Array<() => void>
  hooks: Map<string, PluginHook[]>
}

type PluginHook = (payload: Record<string, unknown>) => unknown | Promise<unknown>

export interface PluginPromptSection {
  id: string
  plugin: string
  content: string | ((session: Record<string, unknown>) => string)
  position?: string
  maxChars?: number
  /** Sort weight (smaller first, default 1000); ties follow plugin load order. */
  order?: number
  /** Conditional render: skip this section when it returns false. */
  condition?: (session: Record<string, unknown>) => boolean
  /** Section title (optional, rendered as `## <title>`). */
  title?: string
}

export interface DeapthMemoryProvider {
  name: string
  isAvailable?: () => boolean
  initialize?: (sessionId: string, context: Record<string, unknown>) => Promise<void> | void
  systemPromptBlock?: () => string
  prefetch?: (query: string, sessionId?: string) => Promise<string> | string
  syncTurn?: (messages: unknown[]) => Promise<void> | void
  onSessionEnd?: (messages: unknown[]) => Promise<void> | void
  getTools?: () => ToolDefinition[]
}

export interface PluginContext {
  plugin: string
  config: Record<string, unknown>
  registerTool(tool: ToolDefinition): () => void
  registerHook(name: string, callback: PluginHook): () => void
  registerSystemPromptSection(section: { id: string; content: string | ((session: Record<string, unknown>) => string); position?: string; maxChars?: number; order?: number; condition?: (session: Record<string, unknown>) => boolean; title?: string }): () => void
  registerSlashCommand(cmd: { name: string; help: string; run: (arg: string, ctx?: unknown) => string | Promise<string> }): () => void
  registerSkill(skill: { name: string; path: string }): () => void
  /** Skill-source provider (remote/market/database skills: list returns metadata, load returns SKILL.md). */
  registerSkillProvider(provider: { id: string; name?: string; available?: () => boolean; list: () => unknown[] | Promise<unknown[]>; load: (name: string) => string | Promise<string> }): () => void
  /** Replaceable session-store backend (create/open/flush/stat/list/delete/rewriteEvents; delegates to the original JSONL when methods are missing / no plugin). */
  registerSessionStore(backend: Record<string, unknown> & { id: string }): () => void
  /** Exclusive computer-use provider registration (adapted from similar implementations: only one provider at a time; returns a release function). */
  registerComputerUseProvider(provider: { id: string; tools?: readonly string[] }): () => void
  /** Register a one-shot cleanup callback run on plugin unload/reload (returns the same function). */
  onDispose(fn: () => void): () => void
  /** Web search backend plugin (adapted from Hermes register_web_search_provider). */
  registerWebSearchProvider(provider: WebSearchProviderDef): () => void
  /** Cloud browser backend plugin (adapted from Hermes register_browser_provider). */
  registerBrowserProvider(provider: BrowserProviderDef): () => void
  /** LSP provider plugin: register a semantic code-navigation backend. */
  registerLspProvider(provider: LspProvider): () => void
  /** Register a plugin CLI subcommand: deapth <name> [args...]. */
  registerCliCommand(cmd: { name: string; description?: string; usage?: string; run: (args: string[], ctx?: unknown) => number | void | Promise<number | void> }): () => void
  /** Register a hosted MCP server (writes the MCP config and probes/registers tools; removed on unload/disable). */
  registerMcpServer(def: { name: string; url?: string; command?: string; args?: string[]; cwd?: string; headers?: Record<string, string>; env?: Record<string, string>; env_keys?: string[]; auth?: string; enabled?: boolean }): Promise<() => Promise<void>>
  registerImageGenProvider(provider: ImageGenProviderDef): () => void
  registerVideoGenProvider(provider: VideoGenProviderDef): () => void
  /** Delegation policy provider (delegate_task subagent model/credential/policy). */
  registerDelegationProvider(provider: { id: string; name?: string; prepareTask?: (task: Record<string, unknown>, options: Record<string, unknown>, index: number) => unknown; resolveChildConfig?: (req: Record<string, unknown>) => unknown; runChild?: (req: Record<string, unknown>, next: () => Promise<string>) => Promise<string | undefined> | string | undefined; onChildComplete?: (info: Record<string, unknown>, options: Record<string, unknown>) => unknown }): () => void
  /** Model-provider adapter plugin (registered into ctx.llm by route name; explicitly throws on conflict with a core built-in adapter). */
  registerModelProvider(provider: { name: string; aliases?: string[]; adapter: { stream(options: unknown): AsyncIterable<unknown> }; meta?: Record<string, unknown> }): () => void
  /** Approval policy provider (consulted after the danger floor, before native danger detection; built-in approval without a plugin). */
  registerApprovalPolicy(provider: { id: string; name?: string; evaluate: (req: Record<string, unknown>) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined }): () => void
  /** Plan-mode policy provider (overrides guidance/approval hooks; the core built-in is the fallback without a plugin). */
  registerPlanProvider(provider: { id: string; name?: string; section?: string; onEnter?: (sessionId?: string) => void | Promise<void>; onExit?: (sessionId?: string, reason?: string) => void | Promise<void>; reviewPlan?: (plan: string, sessionId?: string) => string | void | Promise<string | void>; onApprove?: (plan: string, sessionId?: string) => void | Promise<void>; allowedTools?: readonly string[] | ((sessionId?: string) => readonly string[] | undefined); canUseTool?: (toolName: string, args: unknown, sessionId?: string) => boolean | { allow: boolean; reason?: string } | undefined | Promise<boolean | { allow: boolean; reason?: string } | undefined> }): () => void
  /** Cron scheduling provider (local scheduling vs remote-hosted triggers). */
  registerCronProvider(provider: { id: string; name?: string; externalTrigger?: boolean; mode?: 'local' | 'external' | 'hybrid'; schedule?: (job: Record<string, unknown>) => Promise<unknown> | unknown; cancel?: (id: string) => Promise<unknown> | unknown; arm?: (job: Record<string, unknown>) => unknown; disarm?: (id: string) => unknown; onFired?: (job: Record<string, unknown>) => unknown }): () => void
  /** Context-engine policy provider (compaction trigger / custom compaction; the core built-in is the fallback without a plugin). */
  registerContextEngine(provider: { id: string; name?: string; estimateTokens?: (messages: readonly unknown[]) => number | undefined; shouldCompact?: (info: Record<string, unknown>) => boolean | undefined | Promise<boolean | undefined>; compact?: (messages: unknown[], info: Record<string, unknown>, next: () => Promise<unknown[]>) => Promise<unknown[] | undefined> | unknown[] | undefined; compress?: (messages: unknown[], info: Record<string, unknown>, next: () => Promise<unknown[]>) => Promise<unknown[] | undefined> | unknown[] | undefined; trimTail?: (messages: unknown[], budgetTokens: number) => unknown[] | undefined | Promise<unknown[] | undefined>; assembleRequest?: (req: Record<string, unknown>, next: () => Record<string, unknown>) => Record<string, unknown> | undefined | Promise<Record<string, unknown> | undefined> }): () => void
  /** Observability hook (turn / llm / tool / subagent span reporting). */
  registerObservabilityHook(hook: { id: string; onEvent?: (event: string, payload: Record<string, unknown>) => void | Promise<void> }): () => void
  /** Observability sink provider (Langfuse/OTLP/local JSONL etc.): events already redacted, failure doesn't affect the core. */
  registerObservabilitySink(sink: { id: string; name?: string; write: (event: { type: string; sessionId?: string; timestamp: number; payload: Record<string, unknown> }) => void | Promise<void>; flush?: () => void | Promise<void> }): () => void
  /** Terminal/file/code-execution backend provider. */
  registerTerminalBackend(provider: { id: string; name?: string; handlesSandbox?: boolean; available?: () => boolean; execute: (req: Record<string, unknown>, signal?: AbortSignal) => Promise<{ stdout: string; stderr: string; exitCode?: number }> | { stdout: string; stderr: string; exitCode?: number } }): () => void
  /** Plugin OAuth / login flows (PKCE / device code / QR), driven through the CLI/host. */
  registerOAuthFlow(flow: { id: string; displayName?: string; authorize: (ctx?: unknown) => Promise<unknown> | unknown; poll?: (state: Record<string, unknown>) => Promise<unknown> | unknown }): () => void
  /** Secret provider (keychain/1password/enterprise secret services): resolveSecret queries by priority, falls back to env on miss. */
  registerSecretProvider(provider: { id: string; name?: string; available?: () => boolean; get: (key: string) => Promise<string | null | undefined> | string | null | undefined }): () => void
  /** External credential-store provider (delegates the browser vault's unlock/list). */
  registerVaultProvider(provider: { id: string; name?: string; available?: () => boolean; unlock?: () => Promise<unknown> | unknown; list?: () => Promise<Array<{ handle: string; kind: string; label?: string; origin?: string }>> | Array<{ handle: string; kind: string; label?: string; origin?: string }> }): () => void
  /** TUI extension widget / status-bar item (rendered by the TUI host). */
  registerTuiWidget(widget: { id: string; slot: 'status' | 'panel'; text?: string | (() => string); render?: () => unknown }): () => void
  registerMemoryProvider(provider: DeapthMemoryProvider): void
  /** Register a replaceable memory backend (store/entries/get/set/add/patch/remove/search; the core local store is the fallback without one). */
  registerMemoryBackend(backend: Record<string, unknown> & { id: string; get?: Function; entries?: Function; set?: Function; add?: Function; patch?: Function; remove?: Function; applyBatch?: Function; search?: Function; prune?: Function; consolidate?: Function }): () => void
  /** Register a message channel adapter (core ChannelService handles routing/sessions/serialization/approval/clarify). */
  registerChannelAdapter(adapter: {
    name: string
    start(onMessage: (msg: Record<string, unknown>) => Promise<void> | void): Promise<void> | void
    stop(): Promise<void> | void
    send(conversationId: string, content: Record<string, unknown>, msg?: Record<string, unknown>): Promise<void>
    sendApproval?: (conversationId: string, req: Record<string, unknown>, decide: (choice: string) => void) => Promise<void>
    askClarify?: (conversationId: string, shown: Array<Record<string, unknown>>, msg: Record<string, unknown>) => Promise<{ outcome: string; answers?: Record<string, unknown> }>
  }): () => void
  getService<T = unknown>(name: string): T | undefined
}

/** Minimal JSON-schema subset validation (required/type/enum/properties/additionalProperties). Returns an error list. */
function validatePluginConfig(schema: unknown, value: unknown, path = ''): string[] {
  const errs: string[] = []
  if (!schema || typeof schema !== 'object') return errs
  const s = schema as Record<string, unknown>
  if (s.enum && Array.isArray(s.enum) && !s.enum.includes(value)) { errs.push(`${path || 'config'} must be one of ${JSON.stringify(s.enum)}`); return errs }
  if (s.type === 'object') {
    if (value === undefined || value === null) return errs
    if (typeof value !== 'object' || Array.isArray(value)) { errs.push(`${path || 'config'} must be an object`); return errs }
    const obj = value as Record<string, unknown>
    if (Array.isArray(s.required)) for (const k of s.required) if (typeof k === 'string' && !(k in obj)) errs.push(`${path ? path + '.' : ''}${k} is required`)
    const props = (s.properties ?? {}) as Record<string, unknown>
    for (const [k, v] of Object.entries(obj)) {
      const sub = props[k]
      if (sub) errs.push(...validatePluginConfig(sub, v, path ? `${path}.${k}` : k))
      else if (s.additionalProperties === false) errs.push(`${path ? path + '.' : ''}${k} is not allowed`)
    }
    return errs
  }
  if (s.type === 'string' && value !== undefined && typeof value !== 'string') errs.push(`${path || 'config'} must be a string`)
  if (s.type === 'number' && value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) errs.push(`${path || 'config'} must be a number`)
  if (s.type === 'boolean' && value !== undefined && typeof value !== 'boolean') errs.push(`${path || 'config'} must be a boolean`)
  if (s.type === 'array' && value !== undefined && !Array.isArray(value)) errs.push(`${path || 'config'} must be an array`)
  return errs
}

const PLUGIN_PERMISSIONS = new Set(['*','tools','hooks','prompts','slash','skills','channels','web','browser','media','storage','lsp','llm','memory','plan','delegation','cron','observability','terminal','oauth','vault','secrets','approval','context','mcp','cli','ui','computer-use'])
const API_PERMISSION: Record<string, string> = { registerTool:'tools', registerHook:'hooks', registerSystemPromptSection:'prompts', registerSlashCommand:'slash', registerSkill:'skills', registerSkillProvider:'skills', registerChannelAdapter:'channels', registerWebSearchProvider:'web', registerBrowserProvider:'browser', registerImageGenProvider:'media', registerVideoGenProvider:'media', registerLspProvider:'lsp', registerModelProvider:'llm', registerMemoryProvider:'memory', registerMemoryBackend:'memory', registerPlanProvider:'plan', registerDelegationProvider:'delegation', registerCronProvider:'cron', registerObservabilityHook:'observability', registerObservabilitySink:'observability', registerTerminalBackend:'terminal', registerOAuthFlow:'oauth', registerVaultProvider:'vault', registerSecretProvider:'secrets', registerApprovalPolicy:'approval', registerContextEngine:'context', registerMcpServer:'mcp', registerCliCommand:'cli', registerTuiWidget:'ui', registerSessionStore:'storage', registerComputerUseProvider:'computer-use' }

export class PluginLoaderService extends Service {
  static inject = ['loader', 'tools', 'skills', 'memory'] as const

  private readonly config: PluginLoaderConfig
  readonly plugins: DiscoveredPlugin[] = []
  private readonly contribs = new Map<string, PluginContributions>()
  private readonly promptSections: PluginPromptSection[] = []
  private readonly slashCommands = new Map<string, { plugin: string; help: string; run: (arg: string, ctx?: unknown) => string | Promise<string> }>()
  private readonly pluginPermissions = new Map<string, { declared: string[] | null; denied: string[] }>()
  private readonly cliCommands = new Map<string, { name: string; description?: string; usage?: string; run: (args: string[], ctx?: unknown) => number | void | Promise<number | void> }>()
  private readonly pluginCapabilities = new Map<string, Map<string, Record<string, unknown>>>()
  private readonly oauthFlows = new Map<string, { id: string; displayName?: string; authorize: (ctx?: unknown) => Promise<unknown> | unknown; poll?: (state: Record<string, unknown>) => Promise<unknown> | unknown }>()
  private readonly secretProviders = new Map<string, { id: string; name?: string; available?: () => boolean; get: (key: string) => Promise<string | null | undefined> | string | null | undefined }>()
  private readonly observabilitySinks = new Map<string, { id: string; name?: string; write: (event: { type: string; sessionId?: string; timestamp: number; payload: Record<string, unknown> }) => void | Promise<void>; flush?: () => void | Promise<void> }>()
  registerSimplePluginCapability(kind: string, value: Record<string, unknown>): () => void {
    const id = String((value as { id?: unknown })?.id ?? '').trim()
    if (!id) throw new Error(`plugin ${kind} provider requires an id`)
    let bucket = this.pluginCapabilities.get(kind)
    if (!bucket) { bucket = new Map(); this.pluginCapabilities.set(kind, bucket) }
    if (bucket.has(id)) throw new Error(`plugin ${kind} '${id}' is already registered`)
    bucket.set(id, value)
    const dispose = () => { if (bucket!.get(id) === value) bucket!.delete(id) }
    return dispose
  }
  listPluginCapabilities(kind: string): Record<string, unknown>[] { return [...(this.pluginCapabilities.get(kind)?.values() ?? [])] }
  private redactObservabilityPayload(value: unknown, depth = 0): unknown {
    if (depth > 6) return '[truncated]'
    const redact = (this.ctx as unknown as { get?: (n: string) => unknown }).get?.('redact') as ((s: string) => string) | undefined
    if (typeof value === 'string') { try { const fn = typeof redact === 'function' ? redact : (redact as unknown as { redact?: (s: string) => string })?.redact; return fn ? fn(value) : value } catch { return value } }
    if (Array.isArray(value)) return value.slice(0, 100).map((v) => this.redactObservabilityPayload(v, depth + 1))
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 100)) {
        if (/(key|token|secret|password|authorization|cookie)/i.test(k)) { out[k] = '[REDACTED]'; continue }
        out[k] = this.redactObservabilityPayload(v, depth + 1)
      }
      return out
    }
    return value
  }

  async emitObservability(event: string, payload: Record<string, unknown>, sessionId?: string): Promise<void> {
    const safe = this.redactObservabilityPayload(payload) as Record<string, unknown>
    for (const hook of this.listPluginCapabilities('observability')) {
      try { await (hook.onEvent as ((e: string, p: Record<string, unknown>) => unknown) | undefined)?.(event, safe) } catch { /* hooks never break core */ }
    }
    if (this.observabilitySinks.size === 0) return
    const ev = { type: event, ...(sessionId ? { sessionId } : {}), timestamp: Date.now(), payload: safe }
    for (const sink of [...this.observabilitySinks.values()]) {
      try { await sink.write(ev) } catch (e) { try { this.ctx.logger?.warn?.('observability sink %s failed: %s', sink.id, (e as Error)?.message ?? e) } catch { /* ignore */ } }
    }
  }

  listOAuthFlows() { return [...this.oauthFlows.values()].map((f) => ({ id: f.id, displayName: f.displayName })) }
  async startOAuthFlow(id: string, ctx?: unknown): Promise<unknown> {
    const flow = this.oauthFlows.get(String(id ?? '').trim())
    if (!flow) throw new Error(`OAuth flow '${id}' is not registered`)
    const r = await flow.authorize(ctx)
    if (!flow.poll) return r
    let state: Record<string, unknown> | undefined = r && typeof r === 'object' ? r as Record<string, unknown> : undefined
    const deadline = Date.now() + 5 * 60_000
    while (state && Date.now() < deadline) {
      if (state.token || state.access_token || state.completed || state.done) return state
      await new Promise((r2) => setTimeout(r2, 1000))
      state = await flow.poll(state) as Record<string, unknown> | undefined
    }
    return state ?? r
  }
  listSecretProviders() { return [...this.secretProviders.values()].map((s) => ({ id: s.id, name: s.name })) }
  async resolveSecret(key: string): Promise<{ value: string; source: string } | null> {
    for (const sp of [...this.secretProviders.values()].reverse()) {
      try {
        if (sp.available && !sp.available()) continue
        const v = await sp.get(key)
        if (typeof v === 'string' && v.length) return { value: v, source: `provider:${sp.id}` }
      } catch { /* provider failure falls through to next/env */ }
    }
    const env = process.env[key]
    if (typeof env === 'string' && env.length) return { value: env, source: 'env' }
    return null
  }

  async flushObservability(): Promise<void> {
    for (const sink of [...this.observabilitySinks.values()]) { try { await sink.flush?.() } catch { /* ignore */ } }
  }

  private loaded = false

  constructor(ctx: Context, config: PluginLoaderConfig) {
    super(ctx, 'pluginLoader')
    this.config = config
    try { setLspSubprocessGetter(() => (ctx as unknown as { get?: (n: string) => unknown }).get?.('subprocess') as never) } catch { /* ignore */ }
  }

  getCliCommand(name: string) { return this.cliCommands.get(String(name ?? '').trim().toLowerCase()) }
  listCliCommands() { return [...this.cliCommands.values()] }
  async runCliCommand(name: string, args: string[]): Promise<{ found: boolean; code: number }> {
    const cmd = this.getCliCommand(name)
    if (!cmd) return { found: false, code: 2 }
    const r = await cmd.run(args, { ctx: this.ctx })
    return { found: true, code: typeof r === 'number' ? r : 0 }
  }

  async [Service.init](): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    this.plugins.length = 0
    this.plugins.push(...discoverPlugins({ ...this.config }))
    for (const plugin of this.plugins) {
      if (!plugin.enabled || !plugin.entry || plugin.kind === 'tui') continue
      await this.loadPlugin(plugin)
    }
  }

  private entriesFor(plugin: DiscoveredPlugin): Record<string, unknown> {
    const entries = this.config.entries ?? {}
    return (entries[plugin.key] ?? entries[plugin.name] ?? {}) as Record<string, unknown>
  }

  private contrib(plugin: string): PluginContributions {
    let c = this.contribs.get(plugin)
    if (!c) {
      c = { plugin, disposers: [], hooks: new Map() }
      this.contribs.set(plugin, c)
    }
    return c
  }

  requirePluginPermission(plugin: string, permission: string): void {
    if (!permission) return
    const rec = this.pluginPermissions.get(plugin)
    if (!rec || rec.declared === null) return
    if (rec.declared.includes('*') || rec.declared.includes(permission)) return
    rec.denied.push(permission)
    throw new Error(`plugin '${plugin}' lacks permission '${permission}' (declared: ${rec.declared.join(', ') || 'none'})`)
  }
  pluginPermissionReport(): Record<string, { declared: string[] | null; denied: string[] }> {
    return Object.fromEntries([...this.pluginPermissions.entries()].map(([k, v]) => [k, { declared: v.declared, denied: [...new Set(v.denied)] }]))
  }

  /** Controlled PluginContext (cached per plugin key). */
  api(plugin: string, config: Record<string, unknown> = {}): PluginContext {
    const c = this.contrib(plugin)
    const self = this
    return {
      plugin,
      config,
      registerTool(tool) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerTool'] ?? '')
        const dispose = self.ctx.tools.register(tool)
        c.disposers.push(() => { try { dispose() } catch { /* ignore */ } })
        return dispose
      },
      registerHook(name, callback) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerHook'] ?? '')
        const list = c.hooks.get(name) ?? []
        list.push(callback)
        c.hooks.set(name, list)
        return () => { const cur = c.hooks.get(name); if (!cur) return; const i = cur.indexOf(callback); if (i >= 0) cur.splice(i, 1) }
      },
      registerSystemPromptSection(section) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerSystemPromptSection'] ?? '')
        const entry: PluginPromptSection = { id: `${plugin}:${section.id}`, plugin, content: section.content, position: section.position ?? 'after_memory', maxChars: section.maxChars ?? 4000, order: typeof section.order === 'number' ? section.order : 1000, ...(section.condition ? { condition: section.condition } : {}), ...(section.title ? { title: section.title } : {}) }
        self.promptSections.push(entry)
        return () => { const i = self.promptSections.indexOf(entry); if (i >= 0) self.promptSections.splice(i, 1) }
      },
      registerSlashCommand(cmd) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerSlashCommand'] ?? '')
        const entry = { plugin, help: cmd.help, run: cmd.run }
        self.slashCommands.set(cmd.name, entry)
        return () => { if (self.slashCommands.get(cmd.name) === entry) self.slashCommands.delete(cmd.name) }
      },
      registerComputerUseProvider(provider) {
        const id = String(provider?.id ?? '').trim()
        if (!id) throw new Error('computer-use provider requires an id')
        const svc = (self.ctx as unknown as { get?: (n: string) => unknown }).get?.('computerUse') as { register?: (name: string, options?: { tools?: readonly string[] }) => () => void } | undefined
        if (!svc?.register) throw new Error('computerUse service is not available in this runtime')
        const d = svc.register(id, { ...(Array.isArray(provider.tools) ? { tools: provider.tools.map(String) } : {}) })
        c.disposers.push(d)
        return d
      },
      onDispose(fn) {
        if (typeof fn !== 'function') throw new Error('onDispose requires a function')
        c.disposers.push(fn)
        return fn
      },
      registerSessionStore(backend) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerSessionStore'] ?? '')
        const id = String(backend?.id ?? '').trim()
        if (!id) throw new Error('session store provider requires an id')
        const sp = (self.ctx as unknown as { get?: (n: string) => unknown }).get?.('sessionPersistence') as Record<string, unknown> | undefined
        if (!sp) throw new Error('sessionPersistence service is not available in this runtime')
        const methods = ['create', 'open', 'flush', 'stat', 'list', 'delete', 'rewriteEvents']
        const saved: Record<string, { own: boolean; value: unknown }> = {}
        let patched = false
        for (const m of methods) {
          const fn = (backend as Record<string, unknown>)[m]
          if (typeof fn !== 'function') continue
          saved[m] = { own: Object.prototype.hasOwnProperty.call(sp, m), value: sp[m] }
          const orig = typeof sp[m] === 'function' ? (sp[m] as (...a: unknown[]) => unknown) : undefined
          sp[m] = (...args: unknown[]) => (fn as (...a: unknown[]) => unknown).apply(backend, args)
          patched = true
        }
        if (!patched) throw new Error(`session store provider '${id}' must implement at least one of: ${methods.join(', ')}`)
        const dispose = () => {
          for (const [m, old] of Object.entries(saved)) {
            if (old.own) sp[m] = old.value
            else { try { delete sp[m] } catch { sp[m] = old.value } }
          }
        }
        c.disposers.push(dispose)
        return dispose
      },
      registerSkillProvider(provider) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerSkillProvider'] ?? '')
        const d = self.ctx.skills.registerSkillProvider(provider as never)
        c.disposers.push(() => { try { d() } catch { /* ignore */ } })
        return d
      },
      registerSkill(skill) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerSkill'] ?? '')
        void skill.name
        return self.ctx.skills.registerExternalRoot(plugin.replace(/^model-providers\//, ''), skill.path)
      },
      registerChannelAdapter(adapter) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerChannelAdapter'] ?? '')
        const channels = (self.ctx as unknown as { get?: (n: string) => unknown }).get?.('channels') as { registerAdapter?: (a: unknown) => () => void } | undefined
        if (!channels?.registerAdapter) throw new Error('channel service is not available in this runtime (start gateway instead of one-shot CLI)')
        const dispose = channels.registerAdapter(adapter)
        c.disposers.push(() => { try { dispose() } catch { /* ignore */ } })
        return dispose
      },
      registerWebSearchProvider(provider) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerWebSearchProvider'] ?? '')
        const legacyDisp = self.ctx.tools.registerWebSearchProvider(provider)
        const webDisps: Array<() => void> = []
        try {
          const web = (self.ctx as unknown as { get?: (n: string) => unknown }).get?.('web') as {
            registerSearchProvider?: (p: Record<string, unknown>) => () => void
            registerFetchProvider?: (p: Record<string, unknown>) => () => void
          } | undefined
          const id = String(provider?.name ?? '').trim()
          const avail = () => { try { return Boolean(provider.available()) } catch { return false } }
          if (web?.registerSearchProvider && id && typeof provider.search === 'function') {
            try {
              const off = web.registerSearchProvider({
                id, ...(provider.displayName ? { title: provider.displayName } : {}), ...(provider.keyEnv ? { description: `plugin provider (${provider.keyEnv})` } : {}),
                available: avail, ready: avail,
                search: async (req: { query: string; maxResults?: number; timeoutMs?: number }) => {
                  const hits = await provider.search!(req.query, req.maxResults ?? 10, req.timeoutMs ?? 30_000)
                  return { sources: (hits ?? []).map((h) => ({ url: String(h.url ?? ''), title: String(h.title ?? ''), snippet: String(h.description ?? ''), ...((h as { publishedAt?: string }).publishedAt ? { publishedAt: String((h as { publishedAt?: string }).publishedAt) } : {}) })) }
                },
              })
              webDisps.push(off)
            } catch (e) { try { self.ctx.logger?.warn?.('register web search provider %s failed: %s', id, (e as Error)?.message ?? e) } catch { /* ignore */ } }
          }
          if (web?.registerFetchProvider && id && id !== 'http' && typeof provider.extract === 'function') {
            try {
              const off = web.registerFetchProvider({
                id, ...(provider.displayName ? { title: provider.displayName } : {}),
                // the legacy-extract-adapted fetch provider is only available when the user explicitly pins it as fetchProvider, avoiding ambiguity with the built-in http
                available: () => { try { const w = (self.ctx as unknown as { get?: (n: string) => unknown }).get?.('web') as { configuredProviders?: () => { fetchProvider?: string } } | undefined; if (w?.configuredProviders?.().fetchProvider !== id) return false; return avail() } catch { return false } },
                ready: () => { try { const w = (self.ctx as unknown as { get?: (n: string) => unknown }).get?.('web') as { configuredProviders?: () => { fetchProvider?: string } } | undefined; if (w?.configuredProviders?.().fetchProvider !== id) return false; return avail() } catch { return false } },
                fetch: async (req: { url: string; timeoutMs?: number }) => {
                  const out = await provider.extract!([req.url], req.timeoutMs ?? 30_000)
                  const doc = Array.isArray(out) ? out.find((d) => String(d?.url ?? '') === req.url) ?? out[0] : undefined
                  if (!doc) throw new Error(`provider returned no result for ${req.url}`)
                  if (doc.error) throw new Error(String(doc.error))
                  return { finalUrl: String(doc.url ?? req.url), statusCode: 200, body: { kind: 'text' as const, content: String(doc.raw_content ?? doc.content ?? '') }, truncated: false }
                },
              })
              webDisps.push(off)
            } catch (e) { try { self.ctx.logger?.warn?.('register web fetch provider %s failed: %s', id, (e as Error)?.message ?? e) } catch { /* ignore */ } }
          }
        } catch { /* legacy registry remains functional */ }
        const disp = () => { try { legacyDisp() } catch { /* ignore */ } for (const d of webDisps) { try { d() } catch { /* ignore */ } } }
        c.disposers.push(disp)
        return disp
      },
      registerModelProvider(provider) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerModelProvider'] ?? '')
        const name = String(provider?.name ?? '').trim()
        if (!name) throw new Error('model provider requires a name')
        if (!provider.adapter || typeof provider.adapter.stream !== 'function') throw new Error(`model provider '${name}' requires an adapter with stream()`)
        const aliases = (provider.aliases ?? []).map((x: string) => String(x).trim()).filter(Boolean)
        const routes = [...new Set([name, ...aliases])]
        const llm = (self.ctx as unknown as { get?: (n: string) => unknown }).get?.('llm') as { registerAdapter?: (r: string[], a: unknown, meta?: unknown) => () => void } | undefined
        if (!llm?.registerAdapter) throw new Error('llm service is not available in this runtime')
        const d = llm.registerAdapter(routes, provider.adapter as never, provider.meta as never)
        c.disposers.push(d)
        return d
      },
      registerApprovalPolicy(provider) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerApprovalPolicy'] ?? '')
        const approval = (self.ctx as unknown as { get?: (n: string) => unknown }).get?.('approval') as { registerPolicyProvider?: (p: unknown) => () => void } | undefined
        if (!approval?.registerPolicyProvider) throw new Error('approval service is not available in this runtime')
        const d = approval.registerPolicyProvider(provider)
        c.disposers.push(d)
        return d
      },
      registerPlanProvider(provider) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerPlanProvider'] ?? '')
        const plan = (self.ctx as unknown as { get?: (n: string) => unknown }).get?.('planMode') as { registerProvider?: (p: unknown) => () => void } | undefined
        if (!plan?.registerProvider) throw new Error('planMode service is not available in this runtime')
        const d = plan.registerProvider(provider)
        c.disposers.push(d)
        return d
      },
      registerDelegationProvider(provider) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerDelegationProvider'] ?? '')
        const del = (self.ctx as unknown as { get?: (n: string) => unknown }).get?.('delegate') as { registerProvider?: (p: unknown) => () => void } | undefined
        if (del?.registerProvider) { const d = del.registerProvider(provider); c.disposers.push(d); return d }
        const d = self.registerSimplePluginCapability('delegation', provider); c.disposers.push(d); return d
      },
      registerContextEngine(provider) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerContextEngine'] ?? '')
        const comp = (self.ctx as unknown as { get?: (n: string) => unknown }).get?.('compaction') as { registerProvider?: (p: unknown) => () => void } | undefined
        if (!comp?.registerProvider) throw new Error('compaction service is not available in this runtime')
        const d = comp.registerProvider(provider)
        c.disposers.push(d)
        return d
      },
      registerCronProvider(provider) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerCronProvider'] ?? '')
        const cron = (self.ctx as unknown as { get?: (n: string) => unknown }).get?.('cron') as { registerProvider?: (p: unknown) => () => void } | undefined
        if (cron?.registerProvider) { const d = cron.registerProvider(provider); c.disposers.push(d); return d }
        const d = self.registerSimplePluginCapability('cron', provider); c.disposers.push(d); return d
      },
      registerObservabilitySink(sink) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerObservabilitySink'] ?? '')
        const id = String(sink?.id ?? '').trim()
        if (!id) throw new Error('observability sink requires an id')
        if (typeof sink.write !== 'function') throw new Error(`observability sink '${id}' requires write()`)
        if (self.observabilitySinks.has(id)) throw new Error(`observability sink '${id}' is already registered`)
        self.observabilitySinks.set(id, sink)
        const d = () => { if (self.observabilitySinks.get(id) === sink) self.observabilitySinks.delete(id) }
        c.disposers.push(d)
        return d
      },
      registerObservabilityHook(hook) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerObservabilityHook'] ?? '')
        const d = self.registerSimplePluginCapability('observability', hook); c.disposers.push(d); return d },
      registerSecretProvider(provider) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerSecretProvider'] ?? '')
        const id = String(provider?.id ?? '').trim()
        if (!id) throw new Error('secret provider requires an id')
        if (typeof provider.get !== 'function') throw new Error(`secret provider '${id}' requires get(key)`)
        if (self.secretProviders.has(id)) throw new Error(`secret provider '${id}' is already registered`)
        self.secretProviders.set(id, { ...provider, id })
        const d = () => { if (self.secretProviders.get(id) === provider) self.secretProviders.delete(id) }
        c.disposers.push(d)
        return d
      },
      registerVaultProvider(provider) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerVaultProvider'] ?? '')
        const d = registerVaultSeam(provider)
        c.disposers.push(d)
        return d
      },
      registerTerminalBackend(provider) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerTerminalBackend'] ?? '')
        const d = registerTerminalSeam(provider as never)
        c.disposers.push(d)
        return d
      },
      registerOAuthFlow(flow) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerOAuthFlow'] ?? '')
        const id = String(flow?.id ?? '').trim()
        if (!id) throw new Error('OAuth flow requires an id')
        if (typeof flow.authorize !== 'function') throw new Error(`OAuth flow '${id}' requires authorize()`)
        if (self.oauthFlows.has(id)) throw new Error(`OAuth flow '${id}' is already registered`)
        self.oauthFlows.set(id, { ...flow, id })
        const d = () => { if (self.oauthFlows.get(id)?.authorize === flow.authorize) self.oauthFlows.delete(id) }
        c.disposers.push(d)
        const cap = self.registerSimplePluginCapability('oauth', flow); c.disposers.push(cap)
        return d
      },
      registerTuiWidget(widget) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerTuiWidget'] ?? '')
        const d = self.registerSimplePluginCapability('tuiWidget', widget); c.disposers.push(d); return d },
      registerImageGenProvider(provider) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerImageGenProvider'] ?? '')
        const d = self.ctx.tools.registerImageGenProvider(provider); c.disposers.push(d); return d },
      registerVideoGenProvider(provider) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerVideoGenProvider'] ?? '')
        const d = self.ctx.tools.registerVideoGenProvider(provider); c.disposers.push(d); return d },
      registerCliCommand(cmd) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerCliCommand'] ?? '')
        const name = String(cmd?.name ?? '').trim().toLowerCase()
        if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(name)) throw new Error(`invalid plugin CLI command name '${cmd?.name ?? ''}'`)
        if (typeof cmd.run !== 'function') throw new Error(`plugin CLI command '${name}' requires a run(args) function`)
        if (self.cliCommands.has(name)) throw new Error(`plugin CLI command '${name}' is already registered`)
        self.cliCommands.set(name, { ...cmd, name })
        const disp = () => { if (self.cliCommands.get(name)?.run === cmd.run) self.cliCommands.delete(name) }
        c.disposers.push(disp)
        return disp
      },
      async registerMcpServer(def) {
        const mcp = (self.ctx as unknown as { get?: (n: string) => unknown }).get?.('mcp') as { install?: (name: string, target: unknown) => Promise<unknown>; remove?: (name: string) => unknown } | undefined
        if (!mcp?.install) throw new Error('mcp service is not available in this runtime')
        const { name, enabled: _enabled, ...target } = def
        if (!name || typeof name !== 'string') throw new Error('registerMcpServer requires a name')
        await mcp.install(name, target)
        const dispose = async () => { try { mcp.remove?.(name) } catch { /* ignore */ } }
        c.disposers.push(() => { void dispose() })
        return dispose
      },
      registerLspProvider(provider) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerLspProvider'] ?? '')
        const disp = registerLspSeam(provider)
        c.disposers.push(disp)
        return disp
      },
      registerBrowserProvider(provider) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerBrowserProvider'] ?? '')
        const disp = self.ctx.tools.registerBrowserProvider(provider)
        c.disposers.push(disp)
        return disp
      },
      registerMemoryBackend(backend) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerMemoryBackend'] ?? '')
        const mem = self.ctx.memory as unknown as { registerBackend?: (b: unknown) => () => void }
        if (!mem?.registerBackend) throw new Error('memory service registerBackend is not available')
        const d = mem.registerBackend(backend)
        c.disposers.push(d)
        return d
      },
      registerMemoryProvider(provider) {
        self.requirePluginPermission(plugin, API_PERMISSION['registerMemoryProvider'] ?? '')
        const selected = (self.config.memoryProvider ?? 'builtin').trim()
        if (!provider?.name) return
        if (!(selected === provider.name || selected === plugin || selected === plugin.replace(/^model-providers\//, ''))) return
        if (provider.isAvailable && !provider.isAvailable()) {
          self.ctx.logger?.warn('[plugin-loader] memory provider %s unavailable', provider.name)
          return
        }
        const mem = self.ctx.memory as unknown as { registerExternalProvider?: (p: DeapthMemoryProvider) => void }
        mem.registerExternalProvider?.(provider)
        void provider.initialize?.('', { deapthHome: (self.ctx as unknown as { deapthHomePath?: string }).deapthHomePath })
        for (const tool of provider.getTools?.() ?? []) {
          const dispose = self.ctx.tools.register(tool)
          c.disposers.push(() => { try { dispose() } catch { /* ignore */ } })
        }
        self.ctx.logger?.info('[plugin-loader] memory provider %s active', provider.name)
      },
      getService<T = unknown>(name: string): T | undefined {
        try {
          const g = (self.ctx as unknown as { get?: (n: string) => unknown }).get
          if (typeof g === 'function') { const v = g.call(self.ctx, name); if (v !== undefined) return v as T }
        } catch { /* fall through */ }
        try { return (self.ctx as unknown as Record<string, T>)[name] } catch { return undefined }
      },
    }
  }

  private async loadPlugin(plugin: DiscoveredPlugin): Promise<void> {
    const config = this.entriesFor(plugin)
    try {
      // manifest config_schema validation (a mismatch fails outright, plugin not loaded; the core unaffected)
      try {
        const mf = ['plugin.yaml', 'plugin.yml', 'plugin.json'].map((f) => join(plugin.dir, f)).find((f) => existsSync(f))
        if (mf) {
          const m = mf.endsWith('.json') ? JSON.parse(readFileSync(mf, 'utf8')) as Record<string, unknown> : (parseYaml(readFileSync(mf, 'utf8')) as Record<string, unknown> | null) ?? {}
          const errs = validatePluginConfig(m.config_schema, config)
          if (errs.length) throw new Error(`invalid config: ${errs.join('; ')}`)
          const perms = m.permissions
          if (perms !== undefined && (!Array.isArray(perms) || perms.some((p) => typeof p !== 'string'))) throw new Error('manifest permissions must be an array of strings')
          if (Array.isArray(perms)) {
            const unknown = perms.filter((p) => !PLUGIN_PERMISSIONS.has(String(p)))
            if (unknown.length) throw new Error(`manifest permissions contains unknown entries: ${unknown.join(', ')}`)
            this.pluginPermissions.set(plugin.key, { declared: perms.map(String), denied: [] })
          } else this.pluginPermissions.set(plugin.key, { declared: null, denied: [] })
        }
      } catch (e) { throw new Error(`plugin '${plugin.key}' ${(e as Error)?.message ?? e}`) }
      const mod = (await import(pathToFileURL(plugin.entry!).href)) as Record<string, unknown>
      if (typeof mod.register === 'function') {
        await (mod.register as (a: PluginContext, c: Record<string, unknown>) => unknown)(this.api(plugin.key, config), config)
        this.ctx.logger?.info('[plugin-loader] loaded %s (register)', plugin.key)
        return
      }
      await this.ctx.loader.create({ id: plugin.key, name: pathToFileURL(plugin.entry!).href, config } as EntryOptions)
      this.ctx.logger?.info('[plugin-loader] loaded %s (cordis)', plugin.key)
    } catch (error) {
      this.ctx.logger?.warn('[plugin-loader] failed to load %s: %s', plugin.key, (error as Error)?.message ?? error)
    }
  }

  /** Safe hot reload: run all plugin disposers in reverse order first, then re-discover/load (disposer exceptions isolated). */
  /** Re-read plugins.enabled/disabled/entries and memory.provider from ~/.deapth/config.yaml. */
  refreshConfigFromDisk(): boolean {
    try {
      const home = process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth')
      const file = join(home, 'config.yaml')
      if (!existsSync(file)) return false
      const raw = parseYaml(readFileSync(file, 'utf8')) as { plugins?: { enabled?: unknown; disabled?: unknown; entries?: unknown }; memory?: { provider?: unknown } } | null
      const cfg = raw?.plugins
      if (cfg && typeof cfg === 'object') {
        if (Array.isArray(cfg.enabled)) this.config.enabled = cfg.enabled.filter((x): x is string => typeof x === 'string')
        if (Array.isArray(cfg.disabled)) this.config.disabled = cfg.disabled.filter((x): x is string => typeof x === 'string')
        if (cfg.entries && typeof cfg.entries === 'object') this.config.entries = cfg.entries as Record<string, unknown>
      }
      if (raw?.memory && typeof raw.memory.provider === 'string' && raw.memory.provider.trim()) this.config.memoryProvider = raw.memory.provider.trim()
      return true
    } catch { return false }
  }

  async reload(): Promise<{ plugins: number; configRefreshed: boolean }> {
    const configRefreshed = this.refreshConfigFromDisk()
    for (const c of [...this.contribs.values()].reverse()) {
      for (const d of [...c.disposers].reverse()) { try { d() } catch (e) { try { this.ctx.logger?.warn?.('[plugin-loader] disposer failed for %s: %s', c.plugin, (e as Error)?.message ?? e) } catch { /* ignore */ } } }
    }
    this.contribs.clear()
    this.cliCommands.clear()
    this.slashCommands.clear()
    this.promptSections.length = 0
    this.pluginCapabilities.clear()
    this.observabilitySinks.clear()
    this.oauthFlows.clear()
    this.secretProviders.clear()
    this.pluginPermissions.clear()
    this.loaded = false
    await this[Service.init]()
    return { plugins: this.plugins.filter((p) => p.enabled).length, configRefreshed }
  }

  /** Trigger a hook (a single callback's timeout/error never blocks). */
  async runHook(name: string, payload: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
    let result: Record<string, unknown> | undefined
    for (const c of this.contribs.values()) {
      for (const hook of c.hooks.get(name) ?? []) {
        try {
          const out = await Promise.race([
            Promise.resolve(hook({ ...payload, plugin: c.plugin })),
            new Promise((resolve) => setTimeout(() => resolve(undefined), 5000)),
          ])
          if (out && typeof out === 'object') result = { ...(result ?? {}), ...(out as Record<string, unknown>) }
        } catch (e) {
          this.ctx.logger?.warn('[plugin-loader] hook %s (%s) failed: %s', name, c.plugin, (e as Error)?.message ?? e)
        }
      }
    }
    return result
  }

  renderPromptSections(session: Record<string, unknown> = {}): string {
    const blocks: string[] = []
    // total budget: default 12000 chars, overridable in the plugin entries/loader config (promptSectionsMaxChars)
    const totalBudget = Math.max(1000, Number((this.config as unknown as { promptSectionsMaxChars?: number }).promptSectionsMaxChars ?? 12_000))
    let used = 0
    const ordered = [...this.promptSections].sort((a, b) => (a.order ?? 1000) - (b.order ?? 1000))
    for (const s of ordered) {
      try {
        if (s.condition) { const ok = s.condition(session); if (!ok) continue }
        const raw = typeof s.content === 'function' ? s.content(session) : s.content
        let text = String(raw ?? '').trim()
        if (!text) continue
        if (s.title) text = `## ${s.title}\n${text}`
        const max = Math.max(1, Math.min(s.maxChars ?? 4000, totalBudget - used))
        if (max <= 0) break
        if (text.length > max) text = `${text.slice(0, max)}…`
        blocks.push(text); used += text.length + 2
      } catch { /* a single section failure doesn't affect others */ }
    }
    return blocks.join('\n\n')
  }

  pluginCommands(): Array<{ name: string; plugin: string; help: string }> {
    return [...this.slashCommands.entries()].map(([name, v]) => ({ name, plugin: v.plugin, help: v.help }))
  }

  async runPluginCommand(name: string, arg: string, ctx?: unknown): Promise<{ handled: boolean; output?: string }> {
    const cmd = this.slashCommands.get(name)
    if (!cmd) return { handled: false }
    try { return { handled: true, output: String((await cmd.run(arg, ctx)) ?? '') } }
    catch (e) { return { handled: true, output: `plugin command /${name} failed: ${(e as Error)?.message ?? e}` } }
  }

  summaries(): Array<Record<string, unknown>> {
    return this.plugins.map((p) => ({
      key: p.key, name: p.name, kind: p.kind, enabled: p.enabled, defaultOn: p.defaultOn,
      hooks: [...(this.contribs.get(p.key)?.hooks.keys() ?? [])],
      promptSections: this.promptSections.filter((s) => s.plugin === p.key).map((s) => s.id),
      commands: [...this.slashCommands.entries()].filter(([, v]) => v.plugin === p.key).map(([n]) => n),
    }))
  }
}

export default PluginLoaderService

declare module '@deapth/cordis' {
  interface Context {
    pluginLoader: PluginLoaderService
  }
}
