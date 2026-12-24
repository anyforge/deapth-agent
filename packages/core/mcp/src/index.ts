/**
 * MCP system backend (`ctx.mcp`). Adapted from Hermes's MCP client:
 *   - tools/connectors/mcp_ops.py (install/enable/disable/remove/authorize/status orchestration)
 *   - tools/connectors/mcp_launch.py (launch target: url preferred, otherwise command/args/cwd)
 *   - hermes_cli/mcp_config.py (servers read/write) · tools/mcp/transport.py (stdio + Streamable HTTP)
 *
 * Storage: ~/.deapth/mcp/servers.json (install/enable/disable/remove read/write).
 * MCP client protocol skeleton: stdio = node:child_process spawn + newline-delimited JSON-RPC;
 * HTTP = fetch + SSE (Streamable HTTP). The OAuth 2.1 PKCE interactive flow (discovery/dynamic registration/token exchange/refresh)
 * and live tool registration are already wired. Credentials are never stored in plaintext: secrets go through env_keys + ${VAR} placeholders, resolved at runtime.
 */

import { Context, Service } from '@deapth/cordis'
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { generateCodeVerifier, codeChallengeS256 } from './oauth.ts'
import { withFileLock } from '@deapth/shared/file-lock'
import type { ToolDefinition } from '@deapth/tools'
// import tools to load the `ctx.tools` module augmentation (MCP tools register into ctx.tools)
import '@deapth/tools'
import { loadServers, saveServers } from './store.ts'
import { validateServerEntry } from './validate.ts'
import { StdioMcpClient } from './stdio-transport.ts'
import '@deapth/execution-subprocess'
import { HttpMcpClient } from './http-transport.ts'
import type {
  McpServerConfig,
  McpTarget,
  McpTool,
  McpStatusRow,
  McpState,
  McpInstallOutcome,
  McpAuthorizeOutcome,
} from './types.ts'

export type {
  McpServerConfig,
  McpTarget,
  McpTool,
  McpStatusRow,
  McpState,
  McpInstallOutcome,
  McpAuthorizeOutcome,
} from './types.ts'
export { MCP_NAME_PATTERN, isValidMcpName } from './validate.ts'
export { generateCodeVerifier, codeChallengeS256 } from './oauth.ts'

/** Keys overridden by launch semantics on install (adapted from Hermes _LAUNCH_KEYS); other keys are preserved on update. */
const LAUNCH_KEYS = new Set(['url', 'command', 'args', 'cwd', 'headers', 'env', 'auth', 'env_keys'])
/** Status-probe result cache TTL (avoids reconnecting on every status). */
const STATUS_CACHE_TTL_MS = 30_000

export interface McpServiceConfig {
  /** Config storage directory (default ~/.deapth/mcp, where servers.json lives). */
  dir: string
  /** mcp.discovery_timeout: tools/list probe timeout (milliseconds, default 10_000). */
  discoveryTimeout?: number
  /** mcp.connect_timeout: initialize connect timeout (milliseconds, default 30_000). */
  connectTimeout?: number
  /** mcp.call_timeout: tools/call invocation timeout (milliseconds, default connectTimeout). */
  callTimeout?: number
  /** mcp.retry_attempts: connect/probe retry count (default 0). */
  retryAttempts?: number
  /** mcp.retry_delay_ms: retry interval milliseconds (default 500). */
  retryDelayMs?: number
}

/** Decide whether a server is enabled (adapted from models.mcp_server_enabled: enabled defaults true, legacy disabled kept for compat). */
export function isServerEnabled(cfg: McpServerConfig): boolean {
  return parseBoolish(cfg.enabled, true) && !parseBoolish(cfg.disabled, false)
}

function parseBoolish(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase()
    if (['1', 'true', 'yes', 'on'].includes(s)) return true
    if (['0', 'false', 'no', 'off'].includes(s)) return false
  }
  if (typeof value === 'number') return value !== 0
  return fallback
}

/** Resolve `${VAR}` placeholders (secret references), returning the substituted text plus a "has missing reference" flag. */
export function resolveTemplate(
  value: string,
  env: NodeJS.ProcessEnv = process.env,
): { text: string; missed: boolean } {
  let missed = false
  const text = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, name: string) => {
    const v = env[name]
    if (v === undefined) {
      missed = true
      return whole
    }
    return v
  })
  return { text, missed }
}

interface StatusCacheEntry {
  time: number
  connected: boolean
  toolCount: number
  error?: string
}

/** Minimal interface of an abstract transport client (the common face of stdio / http). */
interface McpClient {
  initialize(): Promise<unknown>
  listTools(): Promise<McpTool[]>
  callTool(name: string, args?: unknown): Promise<unknown>
  close(): void
}

/** MCP tool name (wire name): `mcp_<sanitizedServer>_<sanitizedTool>` (adapted from the Hermes mcp prefix, single-underscore variant). */
function mcpToolName(serverName: string, toolName: string): string {
  const s = serverName.replace(/[^A-Za-z0-9_]/g, '_')
  const t = toolName.replace(/[^A-Za-z0-9_]/g, '_')
  return `mcp_${s}_${t}`
}

/** Extract text from an MCP tools/call result (joining content[].text), JSON-serializing the raw result when there's no text. */
function extractMcpResult(result: unknown): string {
  if (result && typeof result === 'object') {
    const content = (result as { content?: unknown }).content
    if (Array.isArray(content)) {
      const texts = content
        .map((c) => (c && typeof c === 'object' ? (c as { text?: unknown }).text : undefined))
        .filter((t): t is string => typeof t === 'string')
      if (texts.length) return texts.join('')
    }
    const isError = (result as { isError?: unknown }).isError === true
    const json = JSON.stringify(result)
    return isError ? `error: ${json}` : json
  }
  return typeof result === 'string' ? result : JSON.stringify(result ?? '')
}

export class McpService extends Service {
  static inject = ['tools', 'subprocess'] as const

  private readonly dir: string
  /** Pending OAuth 2.1 PKCE flows (flowId → state). */
  private readonly pendingFlows = new Map<string, { id: string; name: string; verifier: string; state: string; authUrl: string; tokenEndpoint: string; clientId: string; redirectUri: string; createdAt: number; code?: string }>()
  private discoveryTimeoutMs: number
  private connectTimeoutMs: number
  private callTimeoutMs: number
  private retryAttempts: number
  private retryDelayMs: number
  private readonly statusCache = new Map<string, StatusCacheEntry>()
  /** Unregisterers of MCP tools registered into ctx.tools: server name → tool name → unregister. */
  private readonly registeredTools = new Map<string, Map<string, () => void>>()

  constructor(ctx: Context, config: McpServiceConfig) {
    super(ctx, 'mcp')
    this.dir = config.dir
    this.discoveryTimeoutMs = config.discoveryTimeout ?? 10_000
    this.connectTimeoutMs = config.connectTimeout ?? 30_000
    this.callTimeoutMs = config.callTimeout ?? this.connectTimeoutMs
    this.retryAttempts = Math.max(0, Math.trunc(config.retryAttempts ?? 0))
    this.retryDelayMs = Math.max(0, Math.trunc(config.retryDelayMs ?? 500))
  }

  /** Hot-apply mcp.* timeout/retry config (called by gateway applyRuntimeConfig). */
  updateConfig(config: { discoveryTimeout?: number; connectTimeout?: number; callTimeout?: number; retryAttempts?: number; retryDelayMs?: number }): void {
    if (config.discoveryTimeout !== undefined) this.discoveryTimeoutMs = Math.max(1000, config.discoveryTimeout)
    if (config.connectTimeout !== undefined) this.connectTimeoutMs = Math.max(1000, config.connectTimeout)
    if (config.callTimeout !== undefined) this.callTimeoutMs = Math.max(1000, config.callTimeout)
    else if (config.connectTimeout !== undefined) this.callTimeoutMs = this.connectTimeoutMs
    if (config.retryAttempts !== undefined) this.retryAttempts = Math.max(0, Math.trunc(config.retryAttempts))
    if (config.retryDelayMs !== undefined) this.retryDelayMs = Math.max(0, Math.trunc(config.retryDelayMs))
  }

  /** All configured servers (name → cfg). */
  list(): Record<string, McpServerConfig> {
    return loadServers(this.dir)
  }

  get(name: string): McpServerConfig | undefined {
    return loadServers(this.dir)[name]
  }

  /** On startup, connect enabled servers and register their tools into ctx.tools (previously only registered in install/enable). */
  async [Service.init](): Promise<void> {
    try {
      await this.reloadAll()
    } catch (e) {
      this.ctx.logger?.warn?.('[mcp] startup connect failed: %s', (e as Error)?.message ?? e)
    }
  }

  /** Re-probe all servers and refresh registered tools (for startup / reload.mcp; a single failure isn't fatal). */
  async reloadAll(): Promise<{ ok: boolean; servers: number; tools: number; errors: string[] }> {
    const servers = loadServers(this.dir)
    let connected = 0
    let toolCount = 0
    const errors: string[] = []
    for (const [name, cfg] of Object.entries(servers)) {
      if (!isServerEnabled(cfg)) {
        this.unregisterServerTools(name)
        continue
      }
      try {
        const names = await this.refreshRegisteredTools(name)
        connected += 1
        toolCount += names.length
      } catch (e) {
        this.unregisterServerTools(name)
        errors.push(`${name}: ${(e as Error)?.message ?? String(e)}`)
        this.ctx.logger?.warn?.('[mcp] %s connect failed: %s', name, (e as Error)?.message ?? e)
      }
    }
    return { ok: errors.length === 0, servers: connected, tools: toolCount, errors }
  }

  /** Number of tools each server has registered into ctx.tools (for sessionInfo / status). */
  registeredToolCounts(): Record<string, number> {
    const out: Record<string, number> = {}
    for (const [name, byTool] of this.registeredTools.entries()) out[name] = byTool.size
    return out
  }

  /**
   * install: create or update. url → HTTP/OAuth transport; command/args/cwd → stdio (url preferred).
   * On update, preserve non-launch keys (oauth/tools/connect_timeout/enabled etc.) then overlay the new launch keys.
   * Non-OAuth probes first (initialize + tools/list) then persists; OAuth persists and waits for authorize.
   */
  async install(name: string, target: McpTarget): Promise<McpInstallOutcome> {
    const servers = loadServers(this.dir)
    const existing = servers[name]
    const isUpdate = existing !== undefined

    const incoming: McpServerConfig = {}
    if (target.url !== undefined) incoming.url = target.url
    if (target.command !== undefined) incoming.command = target.command
    if (target.args !== undefined) incoming.args = target.args
    if (target.cwd !== undefined) incoming.cwd = target.cwd
    if (target.headers !== undefined) incoming.headers = target.headers
    if (target.env !== undefined) incoming.env = target.env
    if (target.env_keys !== undefined && target.env_keys.length > 0) incoming.env_keys = target.env_keys
    if (target.auth !== undefined) incoming.auth = target.auth

    const issues = validateServerEntry(name, incoming)
    if (issues.length > 0) {
      throw new Error(`MCP server '${name}' rejected: ${issues.join('; ')}`)
    }

    // adapted from build_install_plan: preserve non-launch keys, overlay new launch keys (dropping old url/command when switching transport).
    const preserved = isUpdate
      ? Object.fromEntries(Object.entries(existing).filter(([k]) => !LAUNCH_KEYS.has(k)))
      : {}
    const cfg: McpServerConfig = { ...preserved, ...incoming }

    const transport = cfg.url ? 'http' : 'stdio'
    const needsOAuth = cfg.auth === 'oauth'

    let probedTools: string[] = []
    let probedToolDefs: McpTool[] = []
    let registered = false
    let registrationError = ''

    if (needsOAuth) {
      // OAuth: without a token, don't probe here — authorize completes the grant after persisting, then probes.
    } else {
      try {
        probedToolDefs = await this.probe(name, cfg)
        probedTools = probedToolDefs.map((t) => t.name)
        registered = true
      } catch (e) {
        registrationError = (e as Error)?.message ?? String(e)
      }
    }

    cfg.enabled = true
    delete cfg.disabled
    servers[name] = cfg
    saveServers(this.dir, servers)
    this.statusCache.delete(name)

    // register/refresh MCP tools into ctx.tools (tools registrable only on probe success; unregister old tools on failure / no probe).
    if (registered) {
      this.registerTools(name, probedToolDefs)
    } else {
      this.unregisterServerTools(name)
    }

    return {
      name,
      action: 'install',
      isUpdate,
      transport,
      needsOAuth,
      probedTools,
      toolCount: probedTools.length,
      registered,
      registrationError,
    }
  }

  /** enable/disable: rewrite config.enabled (clear the legacy disabled key); register tools on enable, unregister on disable. */
  async setEnabled(name: string, enabled: boolean): Promise<{ name: string; action: 'enable' | 'disable'; enabled: boolean }> {
    const servers = loadServers(this.dir)
    const cfg = servers[name]
    if (cfg === undefined) throw new Error(`'${name}' is not a configured MCP server`)
    cfg.enabled = enabled
    delete cfg.disabled
    saveServers(this.dir, servers)
    this.statusCache.delete(name)
    if (enabled) {
      // re-probe and register (connection failure is silent: the state is left to status() to report, never blocks enable).
      try {
        await this.refreshRegisteredTools(name)
      } catch {
        this.unregisterServerTools(name)
      }
    } else {
      this.unregisterServerTools(name)
    }
    return { name, action: enabled ? 'enable' : 'disable', enabled }
  }

  /** remove: delete the config (throws if missing). */
  remove(name: string): { name: string; action: 'remove'; removed: boolean } {
    const servers = loadServers(this.dir)
    if (!(name in servers)) throw new Error(`'${name}' is not a configured MCP server`)
    delete servers[name]
    saveServers(this.dir, servers)
    this.statusCache.delete(name)
    this.unregisterServerTools(name)
    try {
      const all = this.readTokens()
      if (name in all) { delete all[name]; this.writeTokens(all) }
    } catch { /* ignore */ }
    return { name, action: 'remove', removed: true }
  }

  /** authorize: start the OAuth 2.1 PKCE interactive flow (returns the authorization URL; completed later via oauthCallback + oauthPoll). */
  async authorize(name: string): Promise<McpAuthorizeOutcome> {
    const cfg = this.get(name)
    if (cfg === undefined) throw new Error(`'${name}' is not a configured MCP server`)
    if (this.hasOauthTokens(name)) {
      return { name, action: 'authorize', authorized: true, note: 'OAuth token already stored; run `deapth mcp test ' + name + '`.' }
    }
    const started = await this.oauthStart(name)
    if (!started.ok || !started.auth_url) {
      return { name, action: 'authorize', authorized: false, note: started.error ?? 'OAuth start failed' }
    }
    return { name, action: 'authorize', authorized: false, note: `Open this URL to authorize, then run oauthComplete/callback: ${started.auth_url}` }
  }

  /** Connection status rows (adapted from build_mcp_status_rows + _normalize_mcp_state). */
  async status(opts: { names?: string[]; state?: string; query?: string } = {}): Promise<McpStatusRow[]> {
    const servers = loadServers(this.dir)
    const wanted = opts.names && opts.names.length > 0 ? new Set(opts.names.map((n) => n.toLowerCase())) : null
    const out: McpStatusRow[] = []

    for (const [name, cfg] of Object.entries(servers)) {
      if (wanted !== null && !wanted.has(name.toLowerCase())) continue
      const transport = cfg.url ? 'http' : cfg.command ? 'stdio' : 'unknown'

      let state: McpState
      let nextAction: 'enable' | 'authorize' | undefined
      let error: string | undefined
      let toolCount = 0
      let connected = false
      let needsAuth = false

      if (!isServerEnabled(cfg)) {
        state = 'disabled'
        nextAction = 'enable'
      } else if (cfg.auth === 'oauth' && !this.hasOauthTokens(name)) {
        state = 'needs_auth'
        needsAuth = true
        nextAction = 'authorize'
      } else {
        const cached = this.statusCache.get(name)
        if (cached && Date.now() - cached.time < STATUS_CACHE_TTL_MS) {
          connected = cached.connected
          toolCount = cached.toolCount
          error = cached.error
        } else {
          try {
            const tools = await this.probe(name, cfg)
            toolCount = tools.length
            connected = true
            this.statusCache.set(name, { time: Date.now(), connected: true, toolCount })
          } catch (e) {
            error = (e as Error)?.message ?? String(e)
            connected = false
            this.statusCache.set(name, { time: Date.now(), connected: false, toolCount: 0, error })
          }
        }
        if (connected) state = 'connected'
        else if (error) {
          state = 'error'
          if (transport === 'http') nextAction = 'authorize'
        } else state = 'not_connected'
      }

      if (opts.state && state !== opts.state) continue
      if (opts.query) {
        const q = opts.query.toLowerCase()
        if (!name.toLowerCase().includes(q) && !transport.includes(q)) continue
      }

      const row: McpStatusRow = { name, kind: 'mcp', transport, state, tool_count: toolCount, connected }
      if (nextAction) row.next_action = nextAction
      if (needsAuth) row.needs_auth = true
      if (error) row.error = error
      out.push(row)
    }
    return out
  }

  /** Connect and list tools (initialize + tools/list), then disconnect. Throws on failure. */
  async probe(name: string, cfg: McpServerConfig): Promise<McpTool[]> {
    await this.ensureFreshToken(name)
    let lastErr: unknown
    for (let attempt = 0; attempt <= this.retryAttempts; attempt++) {
      const client = this.buildClient(name, cfg)
      try {
        await this.withTimeout(client.initialize(), this.connectTimeoutMs, `MCP '${name}' initialize`)
        return await this.withTimeout(client.listTools(), this.discoveryTimeoutMs, `MCP '${name}' tools/list`)
      } catch (e) {
        lastErr = e
        if (attempt < this.retryAttempts) await new Promise(r => setTimeout(r, this.retryDelayMs))
      } finally {
        client.close()
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? 'MCP probe failed'))
  }

  /** Call an MCP server's tool (tools/call); connects and disconnects each time (no long-lived connections in this skeleton). */
  async callTool(serverName: string, toolName: string, args?: unknown): Promise<unknown> {
    const cfg = this.get(serverName)
    if (cfg === undefined) throw new Error(`'${serverName}' is not a configured MCP server`)
    if (!isServerEnabled(cfg)) throw new Error(`MCP server '${serverName}' is disabled`)
    await this.ensureFreshToken(serverName)
    const client = this.buildClient(serverName, cfg)
    try {
      await this.withTimeout(client.initialize(), this.connectTimeoutMs, `MCP '${serverName}' initialize`)
      // tools/call also gets a timeout: a single stdio/http call can hang (server unresponsive, network half-open),
      // and without a timeout it would pend forever (http fetch has no abort, stdio has no read timeout).
      return await this.withTimeout(client.callTool(toolName, args), this.callTimeoutMs, `MCP '${serverName}' tools/call '${toolName}'`)
    } finally {
      client.close()
    }
  }

  /** Register a server's tools into ctx.tools (`mcp_<server>_<tool>`), returning the registered tool-name list. */
  private registerTools(name: string, tools: McpTool[]): string[] {
    this.unregisterServerTools(name)
    const byTool = new Map<string, () => void>()
    for (const tool of tools) {
      const wireName = mcpToolName(name, tool.name)
      const definition: ToolDefinition = {
        name: wireName,
        description: tool.description ?? `MCP tool '${tool.name}' from server '${name}'.`,
        parameters: (tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : { type: 'object', properties: {} }) as Record<string, unknown>,
        execute: async (args: unknown) => extractMcpResult(await this.callTool(name, tool.name, args)),
      }
      byTool.set(tool.name, this.ctx.tools.register(definition))
    }
    this.registeredTools.set(name, byTool)
    return tools.map((t) => mcpToolName(name, t.name))
  }

  /** Re-probe a server and refresh its tools registered into ctx.tools (called on enable). */
  private async refreshRegisteredTools(name: string): Promise<string[]> {
    const cfg = this.get(name)
    if (cfg === undefined) return []
    return this.registerTools(name, await this.probe(name, cfg))
  }

  /** Unregister all of a server's tools registered into ctx.tools (idempotent). */
  private unregisterServerTools(name: string): void {
    const byTool = this.registeredTools.get(name)
    if (!byTool) return
    for (const unregister of byTool.values()) {
      try {
        unregister()
      } catch {
        // already unregistered / not registered: ignore
      }
    }
    this.registeredTools.delete(name)
  }

  /** Timeout wrapper: ms<=0 disables the timeout; times out by throwing. */
  private withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
    if (ms <= 0) return promise
    return Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms)
      }),
    ])
  }

  private buildClient(name: string, cfg: McpServerConfig): McpClient {
    if (typeof cfg.url === 'string' && cfg.url.trim() !== '') {
      const headers = this.resolveMap(cfg.headers)
      // OAuth token injection: authorized servers get their Authorization header overridden with Bearer
      const tok = this.getOauthTokens(name)
      if (tok?.access_token) headers.Authorization = `Bearer ${tok.access_token}`
      return new HttpMcpClient(cfg.url.trim(), headers)
    }
    if (typeof cfg.command === 'string' && cfg.command.trim() !== '') {
      const env = this.resolveMap(cfg.env)
      const args = Array.isArray(cfg.args) ? cfg.args.map(String) : []
      return new StdioMcpClient(cfg.command.trim(), args, env, cfg.cwd, this.ctx.subprocess)
    }
    throw new Error(`MCP server '${name}' has neither url nor command`)
  }

  private resolveMap(map: Record<string, string> | undefined): Record<string, string> {
    if (!map) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(map)) {
      out[k] = resolveTemplate(v).text
    }
    return out
  }

  // ── OAuth token storage / PKCE interactive flow (adapted from Hermes mcp_oauth) ─────────────

  private get tokensFile(): string {
    return join(this.dir, 'oauth-tokens.json')
  }

  private readTokens(): Record<string, { access_token?: string; refresh_token?: string; token_type?: string; expires_at?: number; obtained_at?: number; token_endpoint?: string; client_id?: string }> {
    try {
      if (!existsSync(this.tokensFile)) return {}
      return JSON.parse(readFileSync(this.tokensFile, 'utf8')) as Record<string, any>
    } catch {
      return {}
    }
  }

  private writeTokens(all: Record<string, unknown>): void {
    try {
      saveTokensTo(this.tokensFile, all)
    } catch (e) {
      this.ctx.logger?.warn?.('[mcp] failed to persist oauth tokens: %s', (e as Error)?.message ?? e)
    }
  }

  private getOauthTokens(name: string) {
    return this.readTokens()[name]
  }

  private hasOauthTokens(name: string): boolean {
    return Boolean(this.getOauthTokens(name)?.access_token)
  }

  /** `mcp.servers.set_api_key`: write a profile `.env` variable and reference it in the server config (http → Authorization header; stdio → env). */
  async setApiKey(name: string, apiKey: string): Promise<{ ok: boolean; name: string; env_var: string; target: 'header' | 'env'; error?: string }> {
    const servers = loadServers(this.dir)
    const cfg = servers[name]
    if (!cfg) return { ok: false, name, env_var: '', target: 'header', error: `MCP server '${name}' not found` }
    const envVar = `MCP_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`
    // write to ~/.deapth/.env (profile .env; keeps a single VAR=... line)
    try {
      const envPath = join(this.dir, '..', '.env')
      await withFileLock(`${envPath}.lock`, async () => {
        const existing = existsSync(envPath) ? readFileSync(envPath, 'utf8') : ''
        const lines = existing.split('\n').filter((l) => l.trim() !== '' && !l.startsWith(`${envVar}=`))
        lines.push(`${envVar}=${apiKey}`)
        writeFileSync(envPath, `${lines.join('\n')}\n`, 'utf8')
      })
    } catch (e) {
      return { ok: false, name, env_var: envVar, target: 'header', error: `failed to write .env: ${String((e as Error)?.message ?? e)}` }
    }
    process.env[envVar] = apiKey
    let target: 'header' | 'env' = 'header'
    if (typeof cfg.url === 'string' && cfg.url.trim()) {
      cfg.headers = { ...(cfg.headers ?? {}), Authorization: `Bearer \${${envVar}}` }
    } else {
      target = 'env'
      cfg.env = { ...(cfg.env ?? {}), [envVar]: `\${${envVar}}` }
      cfg.env_keys = [...new Set([...(cfg.env_keys ?? []), envVar])]
    }
    servers[name] = cfg
    saveServers(this.dir, servers)
    try { await this.refreshRegisteredTools(name) } catch { /* server may be unreachable until started */ }
    return { ok: true, name, env_var: envVar, target }
  }

  /** Refresh an expiring OAuth token (60s early) via refresh_token and persist; a refresh failure throws prompting a re-login. */
  private async ensureFreshToken(name: string): Promise<void> {
    const tok = this.getOauthTokens(name)
    if (!tok?.access_token) return
    if (!tok.expires_at || tok.expires_at > Date.now() + 60_000) return
    if (!tok.refresh_token || !tok.token_endpoint) {
      throw new Error(`MCP server '${name}' OAuth token expired — run: deapth mcp login ${name}`)
    }
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: tok.refresh_token,
      ...(tok.client_id ? { client_id: tok.client_id } : {}),
    })
    const res = await fetch(tok.token_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: body.toString(),
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).slice(0, 300)
      throw new Error(`MCP server '${name}' OAuth refresh failed (HTTP ${res.status}): ${text} — run: deapth mcp login ${name}`)
    }
    const fresh = (await res.json()) as { access_token?: string; refresh_token?: string; token_type?: string; expires_in?: number }
    if (!fresh.access_token) throw new Error(`MCP server '${name}' OAuth refresh returned no access_token — run: deapth mcp login ${name}`)
    await withFileLock(`${this.tokensFile}.lock`, async () => {
      const all = this.readTokens()
      all[name] = {
        ...all[name],
        access_token: fresh.access_token,
        ...(fresh.refresh_token ? { refresh_token: fresh.refresh_token } : {}),
        ...(fresh.token_type ? { token_type: fresh.token_type } : {}),
        ...(typeof fresh.expires_in === 'number' ? { expires_at: Date.now() + fresh.expires_in * 1000 } : {}),
        obtained_at: Date.now(),
      }
      this.writeTokens(all)
    })
    this.statusCache.delete(name)
  }

  /** Start the PKCE OAuth flow: metadata discovery (RFC 9728/8414) + optional dynamic registration → returns auth_url; the client polls oauth.poll. */
  async oauthStart(name: string, opts: { redirectUri?: string; clientId?: string } = {}): Promise<{ ok: boolean; flow_id?: string; status: string; auth_url?: string; redirect_uri?: string; error?: string }> {
    const cfg = this.get(name)
    if (!cfg) return { ok: false, status: 'error', error: `MCP server '${name}' not found` }
    if (!cfg.url) return { ok: false, status: 'error', error: `MCP server '${name}' has no url (OAuth only applies to HTTP servers)` }
    const timeout = () => AbortSignal.timeout(8000)
    try {
      const origin = new URL(cfg.url).origin
      let asBase = origin
      try {
        const pr = await fetch(`${origin}/.well-known/oauth-protected-resource`, { headers: { accept: 'application/json' }, signal: timeout() })
        if (pr.ok) {
          const j = (await pr.json()) as { authorization_servers?: string[] }
          if (Array.isArray(j.authorization_servers) && j.authorization_servers[0]) asBase = j.authorization_servers[0].replace(/\/+$/, '')
        }
      } catch { /* fall back to origin */ }
      let meta: { authorization_endpoint?: string; token_endpoint?: string; registration_endpoint?: string } | undefined
      for (const wellKnown of ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration']) {
        try {
          const r = await fetch(`${asBase}${wellKnown}`, { headers: { accept: 'application/json' }, signal: timeout() })
          if (r.ok) { meta = (await r.json()) as any; break }
        } catch { /* try next */ }
      }
      if (!meta?.authorization_endpoint || !meta?.token_endpoint) {
        return { ok: false, status: 'error', error: `OAuth metadata discovery failed for ${asBase} (authorization/token endpoint not found)` }
      }
      const verifier = generateCodeVerifier()
      const challenge = codeChallengeS256(verifier)
      const state = randomBytes(16).toString('hex')
      const redirectUri = opts.redirectUri ?? 'http://127.0.0.1:33418/callback'
      let clientId = opts.clientId
      if (!clientId && meta.registration_endpoint) {
        try {
          const reg = await fetch(meta.registration_endpoint, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ client_name: 'deapth-agent', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
            signal: timeout(),
          })
          if (reg.ok) clientId = ((await reg.json()) as { client_id?: string }).client_id
        } catch { /* fall back below */ }
      }
      if (!clientId) clientId = 'deapth'
      const url = new URL(meta.authorization_endpoint)
      url.searchParams.set('response_type', 'code')
      url.searchParams.set('client_id', clientId)
      url.searchParams.set('redirect_uri', redirectUri)
      url.searchParams.set('code_challenge', challenge)
      url.searchParams.set('code_challenge_method', 'S256')
      url.searchParams.set('state', state)
      const id = `oauth_${randomBytes(6).toString('hex')}`
      this.pendingFlows.set(id, { id, name, verifier, state, authUrl: url.toString(), tokenEndpoint: meta.token_endpoint, clientId, redirectUri, createdAt: Date.now() })
      return { ok: true, flow_id: id, status: 'pending', auth_url: url.toString(), redirect_uri: redirectUri }
    } catch (e) {
      return { ok: false, status: 'error', error: String((e as Error)?.message ?? e) }
    }
  }

  private findFlow(flowIdOrName: string): { id: string; name: string; verifier: string; state: string; authUrl: string; tokenEndpoint: string; clientId: string; redirectUri: string; createdAt: number; code?: string } | undefined {
    const q = String(flowIdOrName ?? '').trim()
    if (!q) return [...this.pendingFlows.values()].sort((a, b) => b.createdAt - a.createdAt)[0]
    const byId = this.pendingFlows.get(q)
    if (byId) return byId
    const matches = [...this.pendingFlows.values()].filter((f) => f.name === q).sort((a, b) => b.createdAt - a.createdAt)
    return matches[0]
  }

  /** `mcp.servers.oauth.callback`: backfill the client-captured code/state into the waiting flow. */
  oauthCallback(input: { flowId?: string; code?: string; state?: string }): { ok: boolean; flow_id?: string; status: string; error?: string } {
    const code = String(input.code ?? '').trim()
    if (!code) return { ok: false, status: 'error', error: 'code is required' }
    let flow = input.flowId ? this.pendingFlows.get(input.flowId) : undefined
    if (!flow && input.state) flow = [...this.pendingFlows.values()].find((f) => f.state === input.state)
    if (!flow) return { ok: false, status: 'error', error: 'no pending OAuth flow matches this callback' }
    if (input.state && input.state !== flow.state) return { ok: false, status: 'error', error: 'state mismatch' }
    flow.code = code
    return { ok: true, flow_id: flow.id, status: 'code_received' }
  }

  /** `mcp.servers.oauth.poll`: no code yet → pending; code obtained → exchange for token, persist, probe and register tools. */
  async oauthPoll(flowIdOrName: string): Promise<{ ok: boolean; status: 'pending' | 'approved' | 'error'; flow_id?: string; auth_url?: string; tools?: string[]; error?: string }> {
    const flow = this.findFlow(flowIdOrName)
    if (!flow) return { ok: false, status: 'error', error: 'no pending OAuth flow' }
    if (!flow.code) return { ok: true, status: 'pending', flow_id: flow.id, auth_url: flow.authUrl }
    try {
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code: flow.code,
        redirect_uri: flow.redirectUri,
        client_id: flow.clientId,
        code_verifier: flow.verifier,
      })
      const res = await fetch(flow.tokenEndpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: body.toString(),
        signal: AbortSignal.timeout(15_000),
      })
      if (!res.ok) {
        const text = (await res.text().catch(() => '')).slice(0, 400)
        return { ok: false, status: 'error', flow_id: flow.id, error: `token exchange failed (HTTP ${res.status}): ${text}` }
      }
      const tok = (await res.json()) as { access_token?: string; refresh_token?: string; token_type?: string; expires_in?: number }
      if (!tok.access_token) return { ok: false, status: 'error', flow_id: flow.id, error: 'token response has no access_token' }
      await withFileLock(`${this.tokensFile}.lock`, async () => {
        const all = this.readTokens()
        all[flow.name] = {
          access_token: tok.access_token,
          ...(tok.refresh_token ? { refresh_token: tok.refresh_token } : {}),
          ...(tok.token_type ? { token_type: tok.token_type } : {}),
          ...(typeof tok.expires_in === 'number' ? { expires_at: Date.now() + tok.expires_in * 1000 } : {}),
          token_endpoint: flow.tokenEndpoint,
          client_id: flow.clientId,
          obtained_at: Date.now(),
        }
        this.writeTokens(all)
      })
      this.pendingFlows.delete(flow.id)
      let tools: string[] = []
      try {
        tools = await this.refreshRegisteredTools(flow.name)
      } catch { /* probe failed but the token is saved */ }
      return { ok: true, status: 'approved', flow_id: flow.id, tools }
    } catch (e) {
      return { ok: false, status: 'error', flow_id: flow.id, error: String((e as Error)?.message ?? e) }
    }
  }

  /** `mcp.servers.oauth.cancel`: cancel a waiting flow. */
  oauthCancel(flowIdOrName: string): { ok: boolean; cancelled: boolean; flow_id?: string; error?: string } {
    const flow = this.findFlow(flowIdOrName)
    if (!flow) return { ok: false, cancelled: false, error: 'no pending OAuth flow' }
    this.pendingFlows.delete(flow.id)
    return { ok: true, cancelled: true, flow_id: flow.id }
  }
}

function saveTokensTo(path: string, all: Record<string, unknown>): void {
  const dir = dirname(path)
  // ensure the directory exists
  try { appendFileSync(path + '.probe', '') } catch { /* ignore */ }
  writeFileSync(path, JSON.stringify(all, null, 2), { encoding: 'utf8', mode: 0o600 })
  void dir
}

export default McpService

declare module '@deapth/cordis' {
  interface Context {
    mcp: McpService
  }
}

export { StdioMcpClient } from './stdio-transport.ts'
export { HttpMcpClient } from './http-transport.ts'
