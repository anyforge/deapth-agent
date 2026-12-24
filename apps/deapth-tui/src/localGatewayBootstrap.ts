/** Local gateway bootstrap for the Ink TUI: spawn the TS gateway
 *  (`node scripts/serve-gateway.mjs --ws`) and read its WebSocket grant
 *  (url + ticket subprotocols) from a grant file. Kept out of the transport
 *  class; Ink's `GatewayClient` passes it as the shared client's `connect`.
 *
 *  Hermes's equivalent is `gateway_bootstrap.py` (attach to a resident owner daemon); deapth's
 *  gateway is a TS stdio JSON-RPC (scripts/serve-gateway.mjs, boot + `ctx.gateway.serve()`),
 *  with no resident owner and no Python launcher —— so here we spawn this process's TS gateway and read the grant instead.
 *
 *  grant lifecycle: the ticket stays valid for the lifetime of the gateway process; bootstrap caches the grant;
 *  child still alive → reuse directly (reconnect with the same ticket); child dead → respawn (new ticket).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { resolveTuiProfile } from './profileHome.js'

import type { GatewayConnection } from '@deapth/shared/gateway-client'

// The gateway subprocess should print the grant file within the start budget; add a buffer afterward to cover cold start.
const BOOTSTRAP_ENSURE_DEADLINE_MS = 60_000
const GRANT_POLL_MS = 25

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

/** Locate the repo root (containing `scripts/serve-gateway.mjs`), preferring `DEAPTH_ROOT`, then probing upward. */
const findRoot = (): string => {
  const env = process.env.DEAPTH_ROOT?.trim()

  if (env) return env

  let dir = import.meta.dirname

  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, 'scripts', 'serve-gateway.mjs'))) return dir
    const parent = resolve(dir, '..')
    if (parent === dir) break
    dir = parent
  }

  return resolve(import.meta.dirname, '../../../')
}

/** gateway_bootstrap.py's "interpreter can't load Deapth" terminal verdict; the deapth equivalent is "spawn failed / grant timeout". */
export const isTerminalBootstrapFailure = (message: string) => /^gateway unavailable: /m.test(message)

interface GatewayState {
  child: ChildProcess
  grant: GatewayConnection
}

let state: GatewayState | null = null
const spawnedChildren = new Set<ChildProcess>()
let exitCleanupRegistered = false

// Kill the spawned gateway subprocess when the parent (TUI) exits, to avoid an orphaned resident process.
const ensureExitCleanup = () => {
  if (exitCleanupRegistered) return
  exitCleanupRegistered = true
  process.on('exit', () => {
    for (const child of spawnedChildren) {
      try {
        child.kill('SIGTERM')
      } catch {
        // best effort
      }
    }
  })
}

const isAlive = (child: ChildProcess | undefined): boolean => child !== undefined && child.exitCode === null && child.signalCode === null

async function spawnAndReadGrant(): Promise<GatewayConnection> {
  ensureExitCleanup()
  const root = findRoot()
  const grantDir = mkdtempSync(join(tmpdir(), 'deapth-tui-gateway-'))
  const grantFile = join(grantDir, 'grant.json')

  // Proxy: Node fetch needs --use-env-proxy to honor HTTPS_PROXY; if the proxy only lives in ~/.deapth/.env, copy it into the subprocess env
  const childEnv: NodeJS.ProcessEnv = { ...process.env, DEAPTH_APP: 'deapth-gateway' }
  try {
    const envFile = join(resolveTuiProfile().home, '.env')
    if (existsSync(envFile)) {
      for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
        const m = /^(?:export\s+)?(HTTPS_PROXY|HTTP_PROXY|ALL_PROXY|NO_PROXY|https_proxy|http_proxy|all_proxy|no_proxy)\s*=\s*(.*)$/.exec(line.trim())
        if (m && childEnv[m[1]!] === undefined) childEnv[m[1]!] = m[2]!.replace(/^["']|["']$/g, '')
      }
    }
  } catch { /* ignore */ }
  const child = spawn(process.execPath, ['--use-env-proxy', join(root, 'scripts', 'serve-gateway.mjs'), '--ws', '--grant-file', grantFile], {
    cwd: root,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  spawnedChildren.add(child)

  let stderr = ''
  let stdout = ''
  child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
  child.stdout?.on('data', (d: Buffer) => { stdout += d.toString() })

  function fail(reason: string): never {
    rmSync(grantDir, { recursive: true, force: true })
    throw new Error(`gateway unavailable: ${reason}\n${stderr.slice(-2000)}`)
  }

  const deadline = Date.now() + BOOTSTRAP_ENSURE_DEADLINE_MS

  while (Date.now() < deadline) {
    if (!isAlive(child)) {
      fail(`gateway exited before grant (code=${child.exitCode}, signal=${child.signalCode})`)
    }

    if (existsSync(grantFile)) {
      try {
        const grant = JSON.parse(readFileSync(grantFile, 'utf8')) as GatewayConnection

        if (typeof grant.url === 'string' && Array.isArray(grant.protocols)) {
          state = { child, grant }
          return grant
        }
      } catch {
        // half-written / not flushed: retry
      }
    }

    await sleep(GRANT_POLL_MS)
  }

  fail(`gateway did not emit a grant within ${BOOTSTRAP_ENSURE_DEADLINE_MS}ms (stdout: ${stdout.slice(-500)})`)
}

/** Read runtime.json of an already-running gateway (`deapth gateway run` or spawned by another TUI), verify the pid is alive, then reuse it. */
function readLiveRuntime(): GatewayConnection | null {
  try {
    const profile = resolveTuiProfile()
    const file = join(profile.home, 'gateway', 'runtime.json')
    if (!existsSync(file)) return null
    const doc = JSON.parse(readFileSync(file, 'utf8')) as Partial<GatewayConnection> & { pid?: number }
    if (!doc || typeof doc.url !== 'string' || !Array.isArray(doc.protocols) || typeof doc.pid !== 'number') return null
    if (String(doc.profile_id ?? 'default') !== profile.name) return null
    try { process.kill(doc.pid, 0) } catch { return null } // stale pid
    return {
      url: doc.url,
      protocols: doc.protocols.map(String),
      profile_id: String(doc.profile_id ?? 'default'),
      instance_id: String(doc.instance_id ?? ''),
    }
  } catch {
    return null
  }
}

export const bootstrapLocalGateway = async (start: boolean, recover = false): Promise<GatewayConnection> => {
  // the gateway this TUI itself spawned is still alive → reuse the cached grant (ticket stays valid long-term, reconnect with the same ticket).
  if (state && isAlive(state.child)) {
    return state.grant
  }

  // an external gateway is already running (user manually `deapth gateway run`, or another TUI) → reuse it directly, don't spawn a second one.
  const external = readLiveRuntime()
  if (external) {
    return external
  }

  // discover-only (no reusable gateway and not re-ensure): error so the client retries (its recovery budget takes over).
  if (!start && !recover) {
    throw new Error('gateway unavailable: gateway not running')
  }

  return spawnAndReadGrant()
}
