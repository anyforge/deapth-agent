/** stdio language-server provider (adapted from a similar implementation's lsp-stdio): JSON-RPC Content-Length framing, process pool, transient document sync, timeout/cancel, shutdown. */
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { LspError, registerLspProvider, getLspSubprocess, type LspHover, type LspLocation, type LspProvider, type LspProviderQuery, type LspQueryResult, type LspRange } from '@deapth/lsp'

export interface StdioLspServerConfig {
  /** Executable command: the string "gopls" or an array ["typescript-language-server", "--stdio"]. */
  command: string | string[]
  /** lowercase extension → LSP languageId (e.g. {".ts":"typescript"}). */
  extensions: Record<string, string>
  /** Optional: root-dir marker files for checking/hinting (workspaceRoot is supplied by the caller at query time). */
  root_markers?: string[]
  /** Per-LSP-request timeout (seconds, default 30). */
  timeout_seconds?: number
  /** Extra env vars (merged over process.env; never logged). */
  env?: Record<string, string>
  /** Process cwd override (optional). */
  cwd?: string
  disabled?: boolean
}

interface PendingReq {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  timer: ReturnType<typeof setTimeout>
  method: string
  cancel?: () => void
}

class JsonRpcStdio {
  private handle: any
  private buffer = Buffer.alloc(0)
  private nextId = 1
  private pending = new Map<number, PendingReq>()
  private closed = false
  private stderrTail: string[] = []
  readonly workspaceRoot: string

  constructor(private readonly exec: string, private readonly args: string[], workspaceRoot: string, env: Record<string, string>, cwd?: string) {
    this.workspaceRoot = workspaceRoot
    const subprocess = getLspSubprocess()
    if (!subprocess) throw new LspError('LSP_SERVER_ERROR', 'LSP stdio requires ctx.subprocess (subprocess seam unavailable)')
    try {
      this.handle = subprocess.spawn({
        command: exec, args, cwd: cwd || workspaceRoot,
        env, envMode: 'scrub',
        stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', windowsHide: true,
        meta: { service: 'lsp', server: this.exec },
      })
    } catch (e) {
      throw new LspError('LSP_SERVER_ERROR', `LSP server failed to start (${exec}): ${String((e as Error)?.message ?? e)}`)
    }
    this.handle.onEvent((ev: any) => {
      if (ev.type === 'stdout') this.onData(Buffer.from(ev.chunk))
      else if (ev.type === 'stderr') {
        this.stderrTail.push(Buffer.from(ev.chunk).toString('utf8'))
        if (this.stderrTail.length > 20) this.stderrTail.shift()
      } else if (ev.type === 'error') {
        this.closed = true
        this.failAll(new LspError('LSP_SERVER_ERROR', `LSP server failed to start (${exec}): ${ev.error?.message ?? String(ev.error)}`))
      } else if (ev.type === 'exit') {
        this.closed = true
        this.failAll(new LspError('LSP_SERVER_ERROR', `LSP server exited (code=${ev.exit.code ?? 'null'}, signal=${ev.exit.signal ?? 'null'}${ev.exit.error ? `, error=${ev.exit.error}` : ''})`))
      }
    })
    if (!this.handle.pid) {
      this.closed = true
    }
  }

  get alive(): boolean { return !this.closed && !this.handle?.exited }

  private failAll(err: Error): void {
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(err) }
    this.pending.clear()
  }

  private send(payload: Record<string, unknown>): void {
    const stdin = this.handle?.stdin
    if (this.closed || !stdin || this.handle?.exited) throw new LspError('LSP_SERVER_ERROR', 'LSP server stdio is closed')
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    try {
      stdin.write(`Content-Length: ${body.length}\r\n\r\n`)
      stdin.write(body)
    } catch (e) {
      throw new LspError('LSP_SERVER_ERROR', `LSP server stdio write failed: ${String((e as Error)?.message ?? e)}`)
    }
  }

  notify(method: string, params?: unknown): void { this.send({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }) }

  request(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    const id = this.nextId++
    return new Promise((resolveP, rejectP) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        try { this.notify('$/cancelRequest', { id }) } catch { /* ignore */ }
        rejectP(new LspError('LSP_TIMEOUT', `LSP request ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()
      const pending: PendingReq = { resolve: (v) => { clearTimeout(timer); resolveP(v) }, reject: (e) => { clearTimeout(timer); rejectP(e) }, timer, method }
      if (signal) {
        const onAbort = () => {
          if (!this.pending.has(id)) return
          this.pending.delete(id)
          try { this.notify('$/cancelRequest', { id }) } catch { /* ignore */ }
          rejectP(new LspError('LSP_TIMEOUT', `LSP request ${method} was aborted`))
        }
        if (signal.aborted) { onAbort(); return }
        signal.addEventListener('abort', onAbort, { once: true })
        pending.cancel = () => signal.removeEventListener('abort', onAbort)
      }
      this.pending.set(id, pending)
      try { this.send({ jsonrpc: '2.0', id, method, params }) } catch (e) {
        this.pending.delete(id); clearTimeout(timer); rejectP(e as Error)
      }
    })
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk])
    while (true) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n')
      if (headerEnd < 0) {
        if (this.buffer.length > 1024 * 1024) this.buffer = Buffer.alloc(0)
        return
      }
      const headers = this.buffer.subarray(0, headerEnd).toString('ascii')
      const m = /content-length:\s*(\d+)/i.exec(headers)
      if (!m) { this.buffer = this.buffer.subarray(headerEnd + 4); continue }
      const len = Number(m[1])
      const start = headerEnd + 4
      if (this.buffer.length < start + len) return
      const body = this.buffer.subarray(start, start + len).toString('utf8')
      this.buffer = this.buffer.subarray(start + len)
      let msg: Record<string, unknown>
      try { msg = JSON.parse(body) as Record<string, unknown> } catch { continue }
      this.handleMessage(msg)
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    if (typeof msg.id === 'number' && (msg.result !== undefined || msg.error !== undefined)) {
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      p.cancel?.()
      if (msg.error) {
        const err = msg.error as { code?: number; message?: string; data?: unknown }
        const code = err.code === -32601 ? 'LSP_UNSUPPORTED_OPERATION' : 'LSP_SERVER_ERROR'
        p.reject(new LspError(code, `LSP ${p.method} error: ${err.message ?? 'unknown error'}`, err))
      } else p.resolve(msg.result)
      return
    }
    if (typeof msg.id === 'number' && typeof msg.method === 'string') {
      const method = msg.method
      let result: unknown = null
      if (method === 'workspace/configuration') {
        const items = ((msg.params as { items?: unknown[] } | undefined)?.items ?? []) as unknown[]
        result = items.map(() => null)
      } else if (method === 'workspace/applyEdit') result = { applied: false }
      try { this.send({ jsonrpc: '2.0', id: msg.id, result }) } catch { /* ignore */ }
    }
  }

  async shutdown(): Promise<void> {
    if (!this.alive) return
    try { await this.request('shutdown', null, 1500) } catch { /* ignore */ }
    try { this.notify('exit', null) } catch { /* ignore */ }
    setTimeout(() => { if (this.alive) { try { void this.handle?.terminate({ graceMs: 200 }) } catch { /* ignore */ } } }, 500).unref?.()
  }

  kill(): void { if (this.alive) { try { void this.handle?.terminate({ graceMs: 200 }) } catch { /* ignore */ } } this.closed = true }

  stderrText(): string { return this.stderrTail.join('') }
}

function commandOf(command: string | string[]): { exec: string; args: string[] } {
  if (Array.isArray(command)) return { exec: command[0] ?? '', args: command.slice(1) }
  const parts = command.trim().split(/\s+/).filter(Boolean)
  return { exec: parts[0] ?? '', args: parts.slice(1) }
}

function normalizeUri(uri: string): string { try { return fileURLToPath(uri) } catch { return uri } }

function normalizeRange(r: unknown): LspRange | null {
  const x = r as { start?: { line?: number; character?: number }; end?: { line?: number; character?: number } } | null
  if (!x?.start || !x?.end) return null
  return { start: { line: Number(x.start.line ?? 0), character: Number(x.start.character ?? 0) }, end: { line: Number(x.end.line ?? 0), character: Number(x.end.character ?? 0) } }
}

function normalizeLocations(result: unknown): LspLocation[] {
  const list = Array.isArray(result) ? result : result ? [result] : []
  const out: LspLocation[] = []
  for (const raw of list) {
    const item = raw as { uri?: string; targetUri?: string; range?: unknown; targetRange?: unknown; targetSelectionRange?: unknown }
    const uri = item.uri ?? item.targetUri
    const range = normalizeRange(item.targetSelectionRange ?? item.targetRange ?? item.range)
    if (uri && range) out.push({ uri, range })
  }
  return out
}

function normalizeHover(result: unknown): LspHover | null {
  const h = result as { contents?: unknown; range?: unknown } | null
  if (!h || h.contents === undefined || h.contents === null) return null
  const joinMarked = (c: unknown): string => {
    if (typeof c === 'string') return c
    if (Array.isArray(c)) return c.map(joinMarked).filter(Boolean).join('\n\n')
    if (c && typeof c === 'object') {
      const o = c as { kind?: string; value?: string; language?: string }
      if (typeof o.value === 'string') return o.language ? '```' + o.language + '\n' + o.value + '\n```' : o.value
    }
    return ''
  }
  const contents = joinMarked(h.contents).trim()
  const range = normalizeRange(h.range) ?? undefined
  if (!contents && !range) return null
  return { contents, ...(range ? { range } : {}) }
}

class StdioLspProvider implements LspProvider {
  readonly id: string
  readonly extensionToLanguage: Readonly<Record<string, string>>
  private readonly exec: string
  private readonly args: string[]
  private readonly timeoutMs: number
  private readonly env: Record<string, string>
  private readonly cwd?: string
  private readonly conns = new Map<string, JsonRpcStdio>()
  private readonly versions = new Map<string, number>()
  private readonly opened = new Map<string, string>()
  private readonly inits = new Map<string, Promise<JsonRpcStdio>>()
  private disposed = false

  constructor(id: string, cfg: StdioLspServerConfig) {
    this.id = id
    this.extensionToLanguage = { ...cfg.extensions }
    const { exec, args } = commandOf(cfg.command)
    if (!exec) throw new LspError('LSP_INVALID_PROVIDER', `LSP server '${id}' has an empty command`)
    this.exec = exec; this.args = args
    this.timeoutMs = Math.max(1000, Math.round((cfg.timeout_seconds ?? 30) * 1000))
    this.env = cfg.env ?? {}
    this.cwd = cfg.cwd
  }

  private async getConnection(root: string): Promise<JsonRpcStdio> {
    if (this.disposed) throw new LspError('LSP_DISPOSED', `LSP provider '${this.id}' is disposed`)
    const canonical = (() => { try { return realpathSync(root) } catch { return resolve(root) } })()
    const existing = this.conns.get(canonical)
    if (existing?.alive) return existing
    const pendingInit = this.inits.get(canonical)
    if (pendingInit) return pendingInit
    const init = (async () => {
      const conn = new JsonRpcStdio(this.exec, this.args, canonical, this.env, this.cwd)
      try {
        const rootUri = pathToFileURL(canonical).href
        await conn.request('initialize', {
          processId: process.pid,
          rootUri,
          workspaceFolders: [{ uri: rootUri, name: canonical.split(/[\\/]/).pop() || 'workspace' }],
          capabilities: {
            textDocument: {
              definition: { linkSupport: true }, references: {}, implementation: { linkSupport: true },
              hover: { contentFormat: ['markdown', 'plaintext'] },
              synchronization: { didSave: false, dynamicRegistration: false },
            },
            workspace: { workspaceFolders: true, configuration: false },
          },
        }, Math.max(10_000, this.timeoutMs))
        conn.notify('initialized', {})
        this.conns.set(canonical, conn)
        return conn
      } catch (e) {
        conn.kill()
        throw e instanceof LspError ? e : new LspError('LSP_SERVER_ERROR', `failed to initialize LSP server '${this.id}': ${String((e as Error)?.message ?? e)}`)
      }
    })()
    this.inits.set(canonical, init)
    try { return await init } finally { this.inits.delete(canonical) }
  }

  private syncDocument(conn: JsonRpcStdio, root: string, filePath: string, languageId: string): string {
    const abs = resolve(root, filePath)
    if (!existsSync(abs)) throw new LspError('LSP_SERVER_ERROR', `file not found: ${abs}`)
    const text = readFileSync(abs, 'utf8')
    const uri = pathToFileURL(abs).href
    const prevText = this.opened.get(uri)
    const version = (this.versions.get(uri) ?? 0) + 1
    this.versions.set(uri, version)
    if (prevText === undefined) {
      conn.notify('textDocument/didOpen', { textDocument: { uri, languageId, version, text } })
    } else if (prevText !== text) {
      conn.notify('textDocument/didChange', { textDocument: { uri, version }, contentChanges: [{ text }] })
    }
    this.opened.set(uri, text)
    return uri
  }

  async query(req: LspProviderQuery, signal?: AbortSignal): Promise<LspQueryResult> {
    const root = resolve(req.workspaceRoot)
    const conn = await this.getConnection(root)
    const uri = this.syncDocument(conn, root, req.filePath, req.languageId)
    const pos = { line: req.position.line, character: req.position.character }
    const td = { textDocument: { uri }, position: pos }
    let method = ''
    let params: Record<string, unknown> = td
    if (req.operation === 'goToDefinition') method = 'textDocument/definition'
    else if (req.operation === 'goToImplementation') method = 'textDocument/implementation'
    else if (req.operation === 'findReferences') { method = 'textDocument/references'; params = { ...td, context: { includeDeclaration: true } } }
    else if (req.operation === 'hover') method = 'textDocument/hover'
    else throw new LspError('LSP_UNSUPPORTED_OPERATION', `unsupported LSP operation '${String(req.operation)}'`)
    const raw = await conn.request(method, params, this.timeoutMs, signal)
    const resolvedWorkspaceUri = pathToFileURL(root).href
    if (req.operation === 'hover') {
      return { kind: 'hover', hover: normalizeHover(raw) }
    }
    const locations = normalizeLocations(raw)
    if (req.operation === 'findReferences') {
      // force-include the declaration: if the server omitted the declaration site, supplement with one definition query (same-file cursor)
      try {
        const decl = normalizeLocations(await conn.request('textDocument/definition', td, Math.min(this.timeoutMs, 5000), signal))
        for (const d of decl) if (!locations.some((l) => l.uri === d.uri && l.range.start.line === d.range.start.line && l.range.start.character === d.range.start.character)) locations.push(d)
      } catch { /* best effort; server already asked for includeDeclaration */ }
    }
    return { kind: 'locations', locations, resolvedWorkspaceUri }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const conns = [...this.conns.values()]
    this.conns.clear(); this.opened.clear(); this.versions.clear()
    await Promise.all(conns.map(async (c) => { await c.shutdown(); c.kill() }))
  }
}

export function createStdioLspProvider(id: string, cfg: StdioLspServerConfig): LspProvider & { dispose(): Promise<void> } {
  return new StdioLspProvider(id, cfg)
}

/** Read config.lsp.servers and register all stdio providers; returns a disposer. */
export function registerStdioLspServers(servers: Record<string, StdioLspServerConfig>, register: (p: LspProvider) => () => void = registerLspProvider): () => void {
  const disposers: Array<() => void> = []
  const created: Array<LspProvider & { dispose?: () => Promise<void> }> = []
  for (const [id, cfg] of Object.entries(servers ?? {})) {
    if (!cfg || cfg.disabled === true) continue
    try {
      const provider = createStdioLspProvider(id, cfg)
      created.push(provider)
      disposers.push(register(provider))
    } catch (e) {
      process.stderr.write(`[lsp] failed to register server '${id}': ${(e as Error)?.message ?? e}\n`)
    }
  }
  return () => { for (const d of disposers) { try { d() } catch { /* ignore */ } } for (const p of created) void p.dispose?.().catch(() => {}) }
}
