import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

export interface GatewayGrant { url: string; protocols: string[]; profile_id?: string; instance_id?: string; app_version?: string; pid?: number }
export interface RemoteGatewayInput { kind?: 'local' | 'remote'; url?: string; ticket?: string }
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

function findRoot(): string {
  const env = process.env.DEAPTH_ROOT?.trim()
  if (env) return env
  const bundled = process.env.DEAPTH_RUNTIME_ROOT?.trim() || (process.resourcesPath ? join(process.resourcesPath, 'deapth') : '')
  if (bundled && existsSync(join(bundled, 'scripts', 'serve-gateway.mjs'))) return bundled
  let dir = __dirname
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, 'scripts', 'serve-gateway.mjs'))) return dir
    const parent = resolve(dir, '..')
    if (parent === dir) break
    dir = parent
  }
  return resolve(__dirname, '../../..')
}

let child: ChildProcess | undefined
let cached: GatewayGrant | null = null
let grantDir: string | null = null

function alive(c: ChildProcess | undefined): boolean { return c !== undefined && c.exitCode === null && c.signalCode === null }
function pidAlive(pid: number): boolean { try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException)?.code === 'EPERM' } }
function cmpVer(a: string, b: string): number {
  const pa = String(a || '').replace(/^v/i, '').split(/[.-]/).slice(0, 3).map(x => Number(x) || 0)
  const pb = String(b || '').replace(/^v/i, '').split(/[.-]/).slice(0, 3).map(x => Number(x) || 0)
  for (let i = 0; i < 3; i++) { const d = (pa[i] ?? 0) - (pb[i] ?? 0); if (d) return d }
  return 0
}
function looksLikeGatewayProcess(pid: number): boolean {
  if (process.platform === 'win32') return true
  try {
    const r = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 2500 })
    const cmd = String(r.stdout || '')
    if (!cmd.trim()) return false
    return /serve-gateway\.mjs|deapth-gateway|deapth[\\/]gateway/i.test(cmd)
  } catch { return false }
}
async function waitDead(pid: number, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) { if (!pidAlive(pid)) return true; await sleep(60) }
  return !pidAlive(pid)
}
/** Gracefully stop a verified Deapth gateway process (SIGTERM → SIGKILL fallback). Returns false if not ours or still alive. */
async function stopGatewayPid(pid: number): Promise<boolean> {
  if (!pidAlive(pid)) return true
  if (!looksLikeGatewayProcess(pid)) return false
  try { process.kill(pid, 'SIGTERM') } catch { /* ignore */ }
  if (await waitDead(pid, 3500)) return true
  try { process.kill(pid, 'SIGKILL') } catch { /* ignore */ }
  return await waitDead(pid, 1500)
}

interface RuntimeLive { grant: GatewayGrant; pid: number; app_version?: string; startedAt?: number }
function readLiveRuntime(): RuntimeLive | null {
  try {
    const home = process.env.DEAPTH_HOME?.trim() || join(process.env.HOME || '', '.deapth')
    const file = join(home, 'gateway', 'runtime.json')
    if (!existsSync(file)) return null
    const doc = JSON.parse(readFileSync(file, 'utf8')) as Partial<GatewayGrant> & { pid?: number; app_version?: string; startedAt?: number }
    if (!doc || typeof doc.url !== 'string' || !Array.isArray(doc.protocols) || typeof doc.pid !== 'number') return null
    if (!pidAlive(doc.pid)) return null
    return {
      pid: doc.pid,
      app_version: doc.app_version,
      startedAt: doc.startedAt,
      grant: { url: doc.url, protocols: doc.protocols.map(String), profile_id: String(doc.profile_id ?? 'default'), instance_id: String(doc.instance_id ?? ''), ...(doc.app_version ? { app_version: doc.app_version } : {}), pid: doc.pid },
    } as RuntimeLive
  } catch { return null }
}

export function remoteGrant(input: RemoteGatewayInput): GatewayGrant {
  const raw = String(input.url ?? '').trim()
  let u: URL
  try { u = new URL(raw) } catch { throw new Error('invalid gateway URL') }
  if (!['ws:', 'wss:'].includes(u.protocol)) throw new Error('remote gateway requires ws:// or wss://')
  const loopback = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(u.hostname)
  if (!loopback && u.protocol !== 'wss:') throw new Error('remote gateway outside loopback must use wss://')
  const ticket = String(input.ticket ?? '').trim()
  if (!ticket) throw new Error('remote gateway ticket is required')
  const proto = ticket.startsWith('deapth-gateway-ticket.') ? ticket : `deapth-gateway-ticket.${ticket}`
  return { url: u.toString(), protocols: ['deapth-gateway-v1', proto] }
}

/** Real WebSocket handshake + gateway.capabilities probe. Does not rely only on PID/files. */
async function probeGrant(grant: GatewayGrant, timeoutMs = 4500): Promise<{ ok: boolean; app_version?: string; protocol?: string; latency_ms?: number; error?: string }> {
  const WS = (globalThis as any).WebSocket
  if (typeof WS !== 'function') return { ok: false, error: 'WebSocket unavailable in this runtime' }
  const started = Date.now()
  return await new Promise((resolve) => {
    let settled = false; let ws: any
    const finish = (r: { ok: boolean; app_version?: string; protocol?: string; latency_ms?: number; error?: string }) => {
      if (settled) return; settled = true; clearTimeout(timer)
      try { ws?.close() } catch { /* ignore */ }
      resolve(r)
    }
    const timer = setTimeout(() => finish({ ok: false, error: `gateway handshake timed out after ${timeoutMs}ms` }), timeoutMs)
    try { ws = new WS(grant.url, grant.protocols) } catch (e) { finish({ ok: false, error: String((e as Error)?.message ?? e) }); return }
    ws.onopen = () => {
      try { ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'gateway.capabilities', params: {} }) + '\n') } catch { /* ignore */ }
    }
    ws.onmessage = (ev: any) => {
      try {
        const raw = typeof ev.data === 'string' ? ev.data : String(ev.data ?? '')
        for (const line of raw.split(/\r?\n/)) {
          if (!line.trim()) continue
          let msg: any; try { msg = JSON.parse(line) } catch { continue }
          if (msg?.id === 1 && msg?.result && typeof msg.result === 'object') {
            finish({ ok: true, latency_ms: Date.now() - started, protocol: String(msg.result.protocol ?? ''), ...(typeof msg.result.app_version === 'string' ? { app_version: msg.result.app_version } : {}) })
            return
          }
        }
      } catch { /* ignore */ }
    }
    ws.onerror = () => finish({ ok: false, error: 'WebSocket handshake failed' })
    ws.onclose = (ev: any) => { if (!settled) finish({ ok: false, error: `connection closed before handshake (code ${ev?.code ?? '?'})` }) }
  })
}

function expectedAppVersion(): string { return process.env.DEAPTH_APP_VERSION?.trim() || '' }

async function spawnGateway(): Promise<GatewayGrant> {
  const root = findRoot()
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: string }
    const expected = expectedAppVersion()
    if (expected && pkg.version && pkg.version !== expected) {
      throw new Error(`Deapth runtime/desktop version mismatch: runtime ${pkg.version} vs desktop ${expected}. Install matching Desktop/runtime build (or restart Desktop after updating the runtime).`)
    }
  } catch (e) {
    if (String((e as Error)?.message ?? '').includes('version mismatch')) throw e
  }
  grantDir = mkdtempSync(join(tmpdir(), 'deapth-gui-gateway-'))
  const grantFile = join(grantDir, 'grant.json')
  const env: NodeJS.ProcessEnv = { ...process.env, DEAPTH_APP: 'deapth-gateway', ELECTRON_RUN_AS_NODE: '1' }
  child = spawn(process.execPath, ['--use-env-proxy', join(root, 'scripts', 'serve-gateway.mjs'), '--ws', '--grant-file', grantFile], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const spawnedChild = child
  let stderr = ''
  child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
  child.on('error', (err) => { stderr += `\nspawn error: ${err.message}` })
  child.on('exit', () => { if (child === spawnedChild) { child = undefined; cached = null } })
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (!alive(spawnedChild)) {
      const live = readLiveRuntime()
      const extra = live ? `\nAnother Deapth gateway is running (pid ${live.pid}, v${live.app_version ?? '?'}); close the other client (e.g. Deapth TUI) or stop it, then retry.` : ''
      child = undefined
      throw new Error(`gateway unavailable: gateway exited before grant (code=${spawnedChild.exitCode})${extra}\n${stderr.slice(-1200)}`)
    }
    if (existsSync(grantFile)) {
      try {
        const raw = JSON.parse(readFileSync(grantFile, 'utf8')) as Partial<GatewayGrant>
        if (typeof raw.url === 'string' && Array.isArray(raw.protocols)) {
          const grant: GatewayGrant = { url: raw.url, protocols: raw.protocols.map(String), profile_id: String(raw.profile_id ?? 'default'), instance_id: String(raw.instance_id ?? '') }
          const probe = await probeGrant(grant, 5000)
          if (!probe.ok) { try { spawnedChild.kill('SIGTERM') } catch { /* ignore */ } throw new Error(`gateway started but failed health probe: ${probe.error ?? 'unreachable'}`) }
          const expected = expectedAppVersion()
          if (expected && probe.app_version && probe.app_version !== expected) {
            try { spawnedChild.kill('SIGTERM') } catch { /* ignore */ }
            throw new Error(`gateway version mismatch after start: gateway ${probe.app_version} vs desktop ${expected}`)
          }
          cached = { ...grant, ...(probe.app_version ? { app_version: probe.app_version } : {}) }
          return cached
        }
      } catch (e) {
        const msg = String((e as Error)?.message ?? e)
        if (msg.includes('health probe') || msg.includes('version mismatch')) { child = undefined; throw e }
        /* partial write/retry */
      }
    }
    await sleep(30)
  }
  try { child?.kill('SIGTERM') } catch { /* ignore */ }
  child = undefined
  throw new Error(`gateway unavailable: no grant within 60s\n${stderr.slice(-1200)}`)
}

export async function ensureGatewayGrant(remote?: RemoteGatewayInput, opts: { verify?: boolean } = {}): Promise<GatewayGrant> {
  if (remote?.kind === 'remote') { cached = remoteGrant(remote); return cached }
  // Owned child still alive: optionally verify/respawn if unresponsive (desktop reconnect after gateway hang).
  if (cached && alive(child)) {
    if (!opts.verify) return cached
    const probe = await probeGrant(cached)
    if (probe.ok) return cached
    try { child?.kill('SIGTERM') } catch { /* ignore */ }
    await sleep(200)
    try { if (alive(child) && child) child.kill('SIGKILL') } catch { /* ignore */ }
    child = undefined; cached = null
  }
  const live = readLiveRuntime()
  if (live) {
    const expected = expectedAppVersion()
    const probe = await probeGrant(live.grant)
    const liveVer = live.app_version || probe.app_version || ''
    if (expected && liveVer && liveVer !== expected) {
      const gatewayNewer = cmpVer(liveVer, expected) > 0
      if (gatewayNewer && probe.ok) {
        // Gateway/runtime was updated independently and is newer but protocol-compatible: reuse it.
        cached = live.grant; return cached
      }
      // Desktop is newer (or gateway unresponsive): take over old/stale gateway.
      const stopped = await stopGatewayPid(live.pid)
      if (!stopped) {
        throw new Error(`Existing Deapth gateway (pid ${live.pid}, v${liveVer || '?'}) could not be stopped; it may belong to another client (Deapth TUI) or lack permission. Close it or restart it, then retry.`)
      }
    } else if (probe.ok) {
      // Same version (or unknown expected) + healthy handshake → reuse existing gateway (no duplicate daemon).
      cached = live.grant; return cached
    } else {
      // Runtime file says alive but WebSocket handshake fails → stale/hung gateway; restart it.
      const stopped = await stopGatewayPid(live.pid)
      if (!stopped) throw new Error(`Existing gateway (pid ${live.pid}) is not responding and could not be stopped: ${probe.error ?? 'handshake failed'}`)
    }
  }
  return await spawnGateway()
}

export function currentGrant(): GatewayGrant | null { return cached }

/** Stop only a gateway spawned by this desktop; reused external gateways are left running. */
export function stopGatewayHost(): void {
  try { child?.kill('SIGTERM') } catch { /* ignore */ }
  child = undefined; cached = null
  if (grantDir) { try { rmSync(grantDir, { recursive: true, force: true }) } catch { /* ignore */ } grantDir = null }
}

/** Manual/automatic desktop-side restart: stop owned or verified external local gateway; next grant request spawns fresh. */
export async function restartGatewayHost(): Promise<{ stopped: boolean; pid?: number }> {
  let stopped = false; let pid: number | undefined
  if (alive(child) && child?.pid) {
    pid = child.pid
    try { child.kill('SIGTERM') } catch { /* ignore */ }
    const dead = await (async () => { const end = Date.now() + 3000; while (Date.now() < end) { if (!alive(child)) return true; await sleep(60) } return !alive(child) })()
    if (!dead && child) { try { child.kill('SIGKILL') } catch { /* ignore */ } }
    stopped = true
  } else {
    const live = readLiveRuntime()
    if (live) { pid = live.pid; stopped = await stopGatewayPid(live.pid) }
  }
  child = undefined; cached = null
  if (grantDir) { try { rmSync(grantDir, { recursive: true, force: true }) } catch { /* ignore */ } grantDir = null }
  return { stopped, ...(pid ? { pid } : {}) }
}
