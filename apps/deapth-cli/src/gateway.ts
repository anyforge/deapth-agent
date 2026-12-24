/**
 * Gateway subprocess client: spawn `scripts/serve-gateway.mjs`, communicate over stdio JSON-RPC 2.0.
 * Request frame `{jsonrpc,id,method,params}` → response frame `{jsonrpc,id,result|error}`;
 * event frame `{jsonrpc,method:'event',params:{type,...}}` dispatched by type via EventEmitter.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface, type Interface } from 'node:readline'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

export class RpcError extends Error {
  constructor(public readonly code: number, message: string) {
    super(message)
    this.name = 'RpcError'
  }
}

/** One server→client event (type + other fields passed through). */
export type GatewayEvent = { type: string } & Record<string, unknown>

export class GatewayClient {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly rl: Interface
  private readonly emitter = new EventEmitter()
  private nextId = 1
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private exited = false
  private exitReason: Error | null = null

  private constructor(child: ChildProcessWithoutNullStreams, rl: Interface) {
    this.child = child
    this.rl = rl
    rl.on('line', (line) => this.handleLine(line))
    // Forward the gateway's stderr (boot logs / errors) to this process's stderr
    child.stderr.on('data', (chunk: Buffer) => {
      process.stderr.write(chunk)
    })
    child.on('exit', (code, signal) => {
      this.exited = true
      this.exitReason = new Error(`gateway exited (code=${code}, signal=${signal})`)
      const err = this.exitReason
      for (const { reject } of this.pending.values()) reject(err)
      this.pending.clear()
      this.emitter.emit('exit', { code, signal })
    })
  }

  /** Spawn the gateway subprocess and set up the stdio JSON-RPC channel (stdin/stdout/stderr all piped). */
  static async start(scriptPath: string, env?: Record<string, string>): Promise<GatewayClient> {
    if (!existsSync(scriptPath)) {
      throw new Error(`gateway script not found: ${scriptPath}`)
    }
    const child = spawn(process.execPath, ['--use-env-proxy', scriptPath], { env: env ? { ...process.env, ...env } : process.env })
    await new Promise<void>((resolve, reject) => {
      const onError = (e: Error) => reject(e)
      child.once('error', onError)
      child.once('spawn', () => {
        child.off('error', onError)
        resolve()
      })
    })
    const rl = createInterface({ input: child.stdout })
    return new GatewayClient(child, rl)
  }

  private handleLine(line: string): void {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg: {
      jsonrpc?: string
      id?: number | null
      method?: string
      params?: Record<string, unknown>
      result?: unknown
      error?: { code: number; message: string }
    }
    try {
      msg = JSON.parse(trimmed)
    } catch {
      return
    }
    if (msg.method === 'event') {
      const params = (msg.params ?? {}) as GatewayEvent
      if (typeof params.type === 'string') {
        this.emitter.emit(params.type, params)
        this.emitter.emit('event', params)
      }
      return
    }
    const id = msg.id
    if (id === null || id === undefined) return
    const entry = this.pending.get(id)
    if (!entry) return
    this.pending.delete(id)
    if (msg.error) entry.reject(new RpcError(msg.error.code, msg.error.message))
    else entry.resolve(msg.result)
  }

  /** Send a JSON-RPC request, returns the response result (rejects RpcError on error). */
  call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (this.exited) return Promise.reject(this.exitReason ?? new Error('gateway not running'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }

  /** Subscribe to a class of events, returns an unsubscribe function. */
  on(type: string, handler: (event: GatewayEvent) => void): () => void {
    this.emitter.on(type, handler)
    return () => {
      this.emitter.off(type, handler)
    }
  }

  /** End stdin + terminate the subprocess, wait for exit. */
  async close(): Promise<void> {
    if (this.exited) return
    try {
      this.child.stdin.end()
    } catch { /* stdin may already be closed */ }
    this.child.kill('SIGTERM')
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          this.child.kill('SIGKILL')
        } catch { /* process already gone */ }
        resolve()
      }, 1000)
      this.child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
    this.rl.close()
  }
}

/** Walk up to find the deapth repo root (the directory containing scripts/serve-gateway.mjs). */
export function findRepoRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 12; i++) {
    if (existsSync(join(dir, 'scripts', 'serve-gateway.mjs'))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error('cannot locate deapth repo root (scripts/serve-gateway.mjs not found)')
}

/** Resolve the gateway entry script path (env `DEAPTH_GATEWAY_SCRIPT` can override). */
export function resolveGatewayScript(): string {
  const override = process.env.DEAPTH_GATEWAY_SCRIPT
  if (override && override.trim() !== '') return resolve(override)
  return join(findRepoRoot(), 'scripts', 'serve-gateway.mjs')
}

// ── WebSocket client (attach to a running gateway; supports multiple clients, event broadcast) ──────────

/** Unified CLI-side gateway interface (both the stdio subprocess and WebSocket attach implement it). */
export interface CliGatewayClient {
  call(method: string, params?: Record<string, unknown>): Promise<unknown>
  on(type: string, handler: (event: GatewayEvent) => void): () => void
  close(): Promise<void>
}

export interface GatewayGrant {
  url: string
  protocols: string[]
  profile_id?: string
  instance_id?: string
  pid?: number
  startedAt?: number
}

export function gatewayRuntimeFile(home?: string): string {
  const base = home ?? process.env.DEAPTH_HOME?.trim() ?? join(homedir(), '.deapth')
  return join(base, 'gateway', 'runtime.json')
}

/** Parse `--gateway`: 'auto' reads ~/.deapth/gateway/runtime.json; otherwise treat it as a grant JSON file path. */
export function loadGatewayGrant(spec: string): GatewayGrant {
  const file = !spec || spec === 'auto' ? gatewayRuntimeFile() : resolve(spec)
  if (!existsSync(file)) {
    throw new Error(`no running gateway found (${file} missing). Start one with: deapth gateway run  (or pass --gateway <grant.json>)`)
  }
  let grant: GatewayGrant
  try {
    grant = JSON.parse(readFileSync(file, 'utf8')) as GatewayGrant
  } catch (e) {
    throw new Error(`invalid gateway grant file ${file}: ${String((e as Error)?.message ?? e)}`)
  }
  if (!grant.url || !Array.isArray(grant.protocols)) throw new Error(`gateway grant ${file} missing url/protocols`)
  if (typeof grant.pid === 'number') {
    try { process.kill(grant.pid, 0) } catch {
      throw new Error(`gateway runtime ${file} is stale (pid ${grant.pid} not running). Start one with: deapth gateway run`)
    }
  }
  return grant
}

export class WsGatewayClient implements CliGatewayClient {
  private readonly ws: WebSocket
  private readonly emitter = new EventEmitter()
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private nextId = 1
  private exited = false
  private exitReason: Error | null = null

  private constructor(ws: WebSocket) {
    this.ws = ws
    ws.onmessage = (ev: MessageEvent) => {
      this.handleLine(typeof ev.data === 'string' ? ev.data : String(ev.data))
    }
    ws.onclose = () => {
      this.exited = true
      this.exitReason = new Error('gateway websocket closed')
      for (const { reject } of this.pending.values()) reject(this.exitReason)
      this.pending.clear()
      this.emitter.emit('exit', {})
    }
    ws.onerror = () => {
      this.emitter.emit('protocol_error', { message: 'gateway websocket error' })
    }
  }

  static connect(grant: { url: string; protocols: string[] }): Promise<WsGatewayClient> {
    return new Promise((resolvePromise, reject) => {
      let ws: WebSocket
      try {
        ws = new WebSocket(grant.url, grant.protocols as unknown as string | string[])
      } catch (e) {
        reject(new Error(`cannot connect to gateway ${grant.url}: ${String((e as Error)?.message ?? e)}`))
        return
      }
      const timer = setTimeout(() => {
        try { ws.close() } catch { /* ignore */ }
        reject(new Error(`gateway connection timeout (${grant.url})`))
      }, 8000)
      ws.onopen = () => {
        clearTimeout(timer)
        resolvePromise(new WsGatewayClient(ws))
      }
      ws.onerror = () => {
        clearTimeout(timer)
        reject(new Error(`gateway websocket failed to connect (${grant.url})`))
      }
    })
  }

  private handleLine(raw: string): void {
    const trimmed = raw.trim()
    if (!trimmed) return
    let msg: { id?: number | null; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { code: number; message: string } }
    try { msg = JSON.parse(trimmed) } catch { return }
    if (msg.method === 'event') {
      const params = (msg.params ?? {}) as GatewayEvent
      if (typeof params.type === 'string') {
        this.emitter.emit(params.type, params)
        this.emitter.emit('event', params)
      }
      return
    }
    const id = msg.id
    if (id === null || id === undefined) return
    const entry = this.pending.get(id)
    if (!entry) return
    this.pending.delete(id)
    if (msg.error) entry.reject(new RpcError(msg.error.code, msg.error.message))
    else entry.resolve(msg.result)
  }

  call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (this.exited) return Promise.reject(this.exitReason ?? new Error('gateway not running'))
    const id = this.nextId++
    return new Promise((resolveP, rejectP) => {
      this.pending.set(id, { resolve: resolveP, reject: rejectP })
      try {
        this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      } catch (e) {
        this.pending.delete(id)
        rejectP(new Error(`gateway send failed: ${String((e as Error)?.message ?? e)}`))
      }
    })
  }

  on(type: string, handler: (event: GatewayEvent) => void): () => void {
    this.emitter.on(type, handler)
    return () => { this.emitter.off(type, handler) }
  }

  async close(): Promise<void> {
    if (this.exited) return
    try { this.ws.close() } catch { /* ignore */ }
  }
}

/** Choose by `--gateway`: if specified, attach over WebSocket; otherwise spawn a local stdio gateway as before. */
export async function connectCliGateway(opts: { gateway?: string; env?: Record<string, string> } = {}): Promise<CliGatewayClient> {
  if (opts.gateway) {
    const grant = loadGatewayGrant(opts.gateway)
    return await WsGatewayClient.connect(grant)
  }
  return await GatewayClient.start(resolveGatewayScript(), opts.env)
}
