/**
 * Browser auto-launch / lifecycle (adapted from the core of Hermes browser.launcher):
 * - launch per launcher key: default an independent temp profile per session; browser.user_data_dir shares a persistent profile;
 *   browser.engine=lightpanda → per-session `lightpanda serve`; cloud_provider (browser-use/browserbase/auto) → a cloud API;
 *   browser.use_real_profile=true + browser_exec local=true → a snapshot copy of the user's default Chromium profile;
 * - --remote-debugging-port=0 + DevToolsActivePort; headless by default / browser.headed shows a window;
 * - inactivity_timeout closes by key when idle; cleanup on exit; 0700 records + an orphan reaper (owner dead + ps-verified cmdline);
 * - auto_launch:false disables auto-launch.
 */
import { spawnSync } from 'node:child_process'
import { activeSubprocess, type SubprocessHandle } from '@deapth/execution-subprocess'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { getBrowserProvider, listBrowserProviders } from '@deapth/tools'

export interface BrowserLaunchConfig {
  autoLaunch?: boolean
  executablePath?: string
  userDataDir?: string
  chromiumArgs?: string[]
  headed?: boolean
  inactivityTimeoutSeconds?: number
  engine?: string
  cloudProvider?: string
  useRealProfile?: boolean
  realProfileSource?: string
}

interface LaunchedBrowser {
  key: string
  kind: 'chromium' | 'lightpanda' | 'real-profile' | 'cloud'
  child?: SubprocessHandle
  pid?: number
  url: string
  userDataDir?: string
  ephemeral: boolean
  lastUsed: number
  idleTimer?: ReturnType<typeof setTimeout>
  cloud?: { provider: string; id: string; baseUrl: string; apiKey?: string; projectId?: string }
}

let launchConfig: BrowserLaunchConfig = {}
const browsers = new Map<string, LaunchedBrowser>()
const launching = new Map<string, Promise<LaunchedBrowser>>()
const notes = new Map<string, string>()
let exitHookInstalled = false

export function configureBrowserLauncher(config: BrowserLaunchConfig = {}): void { launchConfig = { ...config } }
function deapthBase(): string { return process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth') }
function recordsDir(): string {
  const d = join(deapthBase(), 'states', 'cache', 'browser', 'chromium-records')
  try { mkdirSync(d, { recursive: true, mode: 0o700 }) } catch { /* ignore */ }
  return d
}
function recordPath(key: string): string { return join(recordsDir(), `${createHash('sha1').update(key).digest('hex').slice(0, 16)}.json`) }
function pidAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException)?.code === 'EPERM' }
}
function processCommand(pid: number): string {
  try { return (spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 2000 }).stdout ?? '').trim() } catch { return '' }
}
function reapOrphaned(): void {
  try {
    const dir = recordsDir()
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.json')) continue
      const file = join(dir, f)
      try {
        const rec = JSON.parse(readFileSync(file, 'utf8')) as { pid?: number; ownerPid?: number; userDataDir?: string; port?: number; ephemeral?: boolean }
        if (rec.ownerPid === process.pid || pidAlive(rec.ownerPid)) continue
        if (rec.pid && pidAlive(rec.pid)) {
          const cmd = processCommand(rec.pid)
          const match = rec.userDataDir ? cmd.includes(rec.userDataDir) : rec.port ? (cmd.includes('lightpanda') && cmd.includes(String(rec.port))) : false
          if (match) { try { process.kill(rec.pid, 'SIGTERM') } catch { /* ignore */ } }
        }
        if (rec.ephemeral && rec.userDataDir) { try { rmSync(rec.userDataDir, { recursive: true, force: true }) } catch { /* ignore */ } }
        try { rmSync(file, { force: true }) } catch { /* ignore */ }
      } catch { /* skip */ }
    }
  } catch { /* ignore */ }
}
function writeRecord(b: LaunchedBrowser, extra: Record<string, unknown> = {}): void {
  try {
    writeFileSync(recordPath(b.key), JSON.stringify({ key: b.key, kind: b.kind, pid: b.pid, ownerPid: process.pid, userDataDir: b.userDataDir, ephemeral: b.ephemeral, url: b.url, startedAt: Date.now(), ...extra }), { encoding: 'utf8', mode: 0o600 })
  } catch { /* ignore */ }
}
function removeRecord(key: string): void { try { rmSync(recordPath(key), { force: true }) } catch { /* ignore */ } }

function installExitHook(): void {
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.once('exit', () => {
    for (const b of browsers.values()) {
      if (b.child && !b.child.exited) { try { b.child.kill('SIGTERM') } catch { /* ignore */ }; try { b.child.kill('SIGKILL') } catch { /* ignore */ } }
      if (b.cloud) {
        const reg = getBrowserProvider(b.cloud.provider)
        try { reg?.emergencyCleanup?.(b.cloud.id) } catch { /* ignore */ }
      }
    }
  })
}

async function releaseCloud(b: LaunchedBrowser): Promise<void> {
  const c = b.cloud
  if (!c) return
  const reg = getBrowserProvider(c.provider)
  if (!reg) return
  try { await reg.closeSession(c.id) } catch { /* best effort */ }
}

function stopBrowser(key: string, _clearEnv = true): void {
  const b = browsers.get(key)
  if (!b) return
  browsers.delete(key)
  if (b.idleTimer) clearTimeout(b.idleTimer)
  if (b.cloud) void releaseCloud(b)
  if (b.child && !b.child.exited) {
    void b.child.terminate({ graceMs: 1500 }).catch(() => {})
  }
  if (b.ephemeral && b.userDataDir) { const udd = b.userDataDir; setTimeout(() => { try { rmSync(udd, { recursive: true, force: true }) } catch { /* ignore */ } }, 2500).unref?.() }
  removeRecord(key)
}

export function stopLocalBrowser(): void { for (const k of [...browsers.keys()]) stopBrowser(k, true) }

function scheduleIdle(b: LaunchedBrowser): void {
  if (b.idleTimer) clearTimeout(b.idleTimer)
  const timeoutS = Math.max(5, Math.round(launchConfig.inactivityTimeoutSeconds ?? 120))
  b.idleTimer = setTimeout(() => { if (browsers.get(b.key) === b) stopBrowser(b.key, true) }, timeoutS * 1000)
  b.idleTimer.unref?.()
}
export function touchLocalBrowser(key?: string): void {
  const targets = key ? [browsers.get(key)].filter(Boolean) as LaunchedBrowser[] : [...browsers.values()]
  for (const b of targets) { b.lastUsed = Date.now(); scheduleIdle(b) }
}
export function localBrowserStatus(): Array<Record<string, unknown>> {
  return [...browsers.values()].map((b) => ({ key: b.key, kind: b.kind, running: b.child ? !b.child.exited : true, pid: b.pid ?? null, url: b.url, user_data_dir: b.userDataDir ?? null, ephemeral: b.ephemeral }))
}
export function takeLauncherNote(key?: string): string | undefined {
  const k = key && notes.has(key) ? key : [...notes.keys()][0]
  if (!k) return undefined
  const n = notes.get(k)!
  notes.delete(k)
  return n
}

function findChromium(): string | null {
  const explicit = launchConfig.executablePath?.trim() || process.env.BROWSER_EXECUTABLE_PATH?.trim()
  if (explicit) {
    const p = explicit.startsWith('~') ? join(homedir(), explicit.slice(1)) : explicit
    if (existsSync(p)) return p
    if (!p.includes('/') && !p.includes('\\')) return p
    return null
  }
  const candidates = process.platform === 'darwin'
    ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser']
    : process.platform === 'win32'
      ? [join(process.env.PROGRAMFILES ?? 'C:\\Program Files', 'Google/Chrome/Application/chrome.exe'), join(process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)', 'Google/Chrome/Application/chrome.exe'), join(process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe')]
      : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium']
  for (const c of candidates) if (existsSync(c)) return c
  return null
}
function findLightpanda(): string | null {
  const explicit = process.env.LIGHTPANDA_PATH?.trim()
  if (explicit && existsSync(explicit)) return explicit
  for (const c of [join(homedir(), '.lightpanda', 'lightpanda'), join(homedir(), '.local', 'bin', 'lightpanda'), join(deapthBase(), 'bin', 'lightpanda'), '/opt/homebrew/bin/lightpanda', '/usr/local/bin/lightpanda']) if (existsSync(c)) return c
  const p = (spawnSync('which', ['lightpanda'], { encoding: 'utf8' }).stdout ?? '').trim()
  return p || null
}
function pickFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer()
    s.once('error', rej)
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      s.close(() => res(port))
    })
  })
}
function waitForDevToolsPort(userDataDir: string, timeoutMs: number, child: SubprocessHandle): Promise<string> {
  const portFile = join(userDataDir, 'DevToolsActivePort')
  const deadline = Date.now() + timeoutMs
  return new Promise<string>((resolveP, rejectP) => {
    const poll = () => {
      if (existsSync(portFile)) {
        try {
          const lines = readFileSync(portFile, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean)
          const port = Number(lines[0]); const path = lines[1]
          if (port > 0 && path) { resolveP(`ws://127.0.0.1:${port}${path}`); return }
        } catch { /* mid-write */ }
      }
      if (child.exited) { rejectP(new Error(`browser exited before DevTools port was ready (code ${child.exit?.code ?? child.exit?.signal ?? 'unknown'})`)); return }
      if (Date.now() > deadline) { rejectP(new Error(`local browser did not expose a DevTools port within ${Math.round(timeoutMs / 1000)}s (user_data_dir=${userDataDir})`)); return }
      setTimeout(poll, 100).unref?.()
    }
    poll()
  })
}
function browserSpawn(command: string, args: string[], meta: Record<string, unknown>): SubprocessHandle {
  const sub = activeSubprocess()
  if (!sub) throw new Error('SUBPROCESS_UNAVAILABLE: browser launcher requires active ctx.subprocess')
  return sub.spawn({ command, args, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', detached: false, windowsHide: true, meta })
}

// real-profile snapshot (needs browser.use_real_profile=true + browser_exec local=true)
function detectRealProfileSource(): { browser: string; dir: string } | null {
  const explicit = launchConfig.realProfileSource?.trim()
  const bases = explicit
    ? [{ browser: 'chromium', dir: explicit.startsWith('~') ? join(homedir(), explicit.slice(1)) : resolve(explicit) }]
    : process.platform === 'darwin'
      ? [
          { browser: 'chrome', dir: join(homedir(), 'Library', 'Application Support', 'Google', 'Chrome') },
          { browser: 'chromium', dir: join(homedir(), 'Library', 'Application Support', 'Chromium') },
          { browser: 'edge', dir: join(homedir(), 'Library', 'Application Support', 'Microsoft Edge') },
          { browser: 'brave', dir: join(homedir(), 'Library', 'Application Support', 'BraveSoftware', 'Brave-Browser') },
        ]
      : process.platform === 'win32'
        ? [{ browser: 'chrome', dir: join(process.env.LOCALAPPDATA ?? '', 'Google/Chrome/User Data') }, { browser: 'edge', dir: join(process.env.LOCALAPPDATA ?? '', 'Microsoft/Edge/User Data') }]
        : [{ browser: 'chrome', dir: join(homedir(), '.config', 'google-chrome') }, { browser: 'chromium', dir: join(homedir(), '.config', 'chromium') }]
  for (const c of bases) if (c.dir && existsSync(join(c.dir, 'Default'))) return c
  return null
}
const SKIP_DIRS = new Set(['Cache', 'Code Cache', 'GPUCache', 'Service Worker', 'CacheStorage', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'ShaderCache', 'GrShaderCache', 'component_crx_cache', 'extensions_crx_cache', 'Crashpad', 'optimization_guide_model_store', 'Safe Browsing', 'GamepadData'])
const SKIP_FILES = new Set(['History', 'History-journal', 'Visited Links', 'Top Sites', 'Network Persistent State'])
function snapshotRealProfile(): { dir: string; browser: string } {
  const src = detectRealProfileSource()
  if (!src) throw new Error('real-profile browsing: no supported Chromium default profile found (Chrome/Chromium/Edge/Brave); set browser.real_profile_source or disable browser.use_real_profile')
  const dest = join(deapthBase(), 'states', 'cache', 'browser', 'real-profile', src.browser)
  try { rmSync(dest, { recursive: true, force: true }) } catch { /* ignore */ }
  mkdirSync(dest, { recursive: true, mode: 0o700 })
  for (const rel of ['Local State', join('Default', 'Preferences'), join('Default', 'Cookies'), join('Default', 'Network', 'Cookies'), join('Default', 'Login Data'), join('Default', 'Web Data'), join('Default', 'Bookmarks')]) {
    const from = join(src.dir, rel)
    if (!existsSync(from)) continue
    try { mkdirSync(dirname(join(dest, rel)), { recursive: true }); cpSync(from, join(dest, rel), { force: true }) } catch { /* locked / missing: best effort */ }
  }
  try { cpSync(src.dir, dest, { recursive: true, force: true, filter: (source) => { const rel = source.slice(src.dir.length); if (!rel) return true; const base = source.split(/[\\/]/).pop() ?? ''; if (SKIP_FILES.has(base)) return false; for (const s of SKIP_DIRS) if (rel.includes(`/${s}`) || rel.includes(`\\${s}`)) return false; return true } }) } catch { /* best effort */ }
  return { dir: dest, browser: src.browser }
}

function resolveCloudProvider(): string | null {
  const raw = (launchConfig.cloudProvider ?? '').trim().toLowerCase()
  const sel = raw === 'browser_use' || raw === 'nous' ? 'browser-use' : raw
  if (sel === 'local' || sel === 'chromium' || sel === 'lightpanda') return null
  if (sel && sel !== 'auto') {
    const reg = getBrowserProvider(sel)
    if (!reg) throw new Error(`unknown browser.cloud_provider '${launchConfig.cloudProvider}' — install/enable the browser provider plugin (plugins/browser/${sel}) or use local/auto`)
    if (!reg.available()) throw new Error(`browser.cloud_provider=${sel} plugin is installed but unavailable (missing credentials/env)`)
    return sel
  }
  for (const p of listBrowserProviders()) {
    try { if (p.available()) return p.name } catch { /* ignore */ }
  }
  return null
}
async function createCloudBrowser(provider: string): Promise<LaunchedBrowser> {
  const reg = getBrowserProvider(provider)
  if (!reg) throw new Error(`browser cloud provider '${provider}' is not registered`)
  const s = await reg.createSession(`task_${Date.now().toString(36)}`)
  if (!s?.sessionId || !s?.cdpUrl) throw new Error(`${provider} browser provider returned no sessionId/cdpUrl`)
  return { key: `cloud:${provider}`, kind: 'cloud', url: s.cdpUrl, ephemeral: true, lastUsed: Date.now(), cloud: { provider, id: s.sessionId, baseUrl: '' } }
}

async function launchChromium(key: string, kind: 'chromium' | 'real-profile', opts: { realProfile?: boolean } = {}): Promise<LaunchedBrowser> {
  const exe = findChromium()
  if (!exe) throw new Error('No local Chromium-family browser found for auto-launch. Install Google Chrome/Chromium/Edge, set browser.executable_path in config.yaml, or provide an explicit CDP endpoint (browser.cdp_url / BROWSER_CDP_URL).')
  const persistent = kind === 'chromium' && Boolean(launchConfig.userDataDir?.trim())
  let userDataDir: string
  let extraFlags: string[] = []
  if (opts.realProfile) {
    userDataDir = snapshotRealProfile().dir
    extraFlags = ['--disable-hang-monitor', '--disable-popup-blocking', '--disable-prompt-on-repost', '--disable-features=KeychainKeyProviderUserDataDirProtection']
  } else if (persistent) {
    const raw = launchConfig.userDataDir!.trim()
    userDataDir = raw.startsWith('~') ? join(homedir(), raw.slice(1)) : resolve(raw)
  } else {
    const safe = key.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 40) || 'default'
    userDataDir = join(deapthBase(), 'states', 'cache', 'browser', 'chromium', `${safe}-${process.pid}`)
  }
  if (!persistent && !opts.realProfile) { try { rmSync(userDataDir, { recursive: true, force: true }) } catch { /* ignore */ } }
  mkdirSync(userDataDir, { recursive: true, mode: 0o700 })
  const headed = launchConfig.headed === true
  const args = ['--remote-debugging-port=0', `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', '--disable-default-apps', '--disable-sync', '--disable-features=Translate', '--remote-allow-origins=*', ...(headed ? [] : ['--headless=new']), ...extraFlags, ...(launchConfig.chromiumArgs ?? []), 'about:blank']
  installExitHook()
  reapOrphaned()
  const child = browserSpawn(exe, args, { service: 'browser-launcher', engine: 'chromium', key })
  const url = await waitForDevToolsPort(userDataDir, 25_000, child)
  const b: LaunchedBrowser = { key, kind, child, pid: child.pid ?? 0, url, userDataDir, ephemeral: !persistent && !opts.realProfile, lastUsed: Date.now() }
  browsers.set(key, b)
  writeRecord(b, { engine: 'chromium' })
  void child.wait().then(() => { if (browsers.get(key) === b) { browsers.delete(key); removeRecord(key) } }).catch(() => {})
  scheduleIdle(b)
  return b
}

async function launchLightpanda(key: string): Promise<LaunchedBrowser> {
  const bin = findLightpanda()
  if (!bin) throw new Error('browser.engine=lightpanda but no lightpanda binary found. Install from https://lightpanda.io/docs/run-locally/installation/one-liner (or set LIGHTPANDA_PATH)')
  const port = await pickFreePort()
  installExitHook()
  reapOrphaned()
  const child = browserSpawn(bin, ['serve', '--host', '127.0.0.1', '--port', String(port)], { service: 'browser-launcher', engine: 'lightpanda', key })
  const deadline = Date.now() + 10_000
  let wsUrl = ''
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(800) })
      if (r.ok) { const info = (await r.json()) as { webSocketDebuggerUrl?: string }; if (info.webSocketDebuggerUrl) { wsUrl = info.webSocketDebuggerUrl; break } }
    } catch { /* not ready */ }
    if (child.exited) throw new Error(`lightpanda serve exited with code ${child.exit?.code ?? 'unknown'} before exposing CDP`)
    await new Promise((r) => setTimeout(r, 100))
  }
  if (!wsUrl) { try { void child.terminate({ graceMs: 300 }).catch(() => {}) } catch { /* ignore */ }; throw new Error(`lightpanda serve did not expose CDP within 10s (port ${port})`) }
  const b: LaunchedBrowser = { key, kind: 'lightpanda', child, pid: child.pid ?? 0, url: wsUrl, ephemeral: true, lastUsed: Date.now() }
  browsers.set(key, b)
  writeRecord(b, { engine: 'lightpanda', port })
  void child.wait().then(() => { if (browsers.get(key) === b) { browsers.delete(key); removeRecord(key) } }).catch(() => {})
  scheduleIdle(b)
  return b
}

function launcherKeyFor(sessionKey: string, opts: { realProfile?: boolean } = {}): { key: string; kind: LaunchedBrowser['kind'] } {
  const cloud = resolveCloudProvider()
  if (cloud) return { key: `cloud:${cloud}`, kind: 'cloud' }
  if ((launchConfig.engine ?? '').trim().toLowerCase() === 'lightpanda') return { key: `lightpanda:${sessionKey}`, kind: 'lightpanda' }
  if (opts.realProfile) {
    if (launchConfig.useRealProfile !== true) throw new Error('real-profile browsing requires explicit consent: set browser.use_real_profile: true in config.yaml')
    return { key: 'real-profile', kind: 'real-profile' }
  }
  if (launchConfig.userDataDir?.trim()) {
    const raw = launchConfig.userDataDir.trim()
    return { key: `profile:${resolve(raw.startsWith('~') ? join(homedir(), raw.slice(1)) : raw)}`, kind: 'chromium' }
  }
  return { key: `session:${sessionKey}`, kind: 'chromium' }
}

export async function ensureLocalBrowser(sessionKey = 'default', opts: { realProfile?: boolean } = {}): Promise<string> {
  const { key, kind } = launcherKeyFor(sessionKey, opts)
  const existing = browsers.get(key)
  if (existing && (!existing.child || !existing.child.exited)) { touchLocalBrowser(key); return existing.url }
  const inflight = launching.get(key)
  if (inflight) return (await inflight).url
  const p = (async () => {
    let b: LaunchedBrowser
    if (kind === 'cloud') b = await createCloudBrowser(resolveCloudProvider()!)
    else if (kind === 'lightpanda') b = await launchLightpanda(key)
    else b = await launchChromium(key, kind, { realProfile: kind === 'real-profile' || opts.realProfile === true })
    if (kind === 'cloud') {
      browsers.set(key, b)
      writeRecord(b)
      scheduleIdle(b)
    }
    if (kind === 'lightpanda') notes.set(key, 'Lightpanda engine: no graphical renderer — capture_screenshot is unavailable; work text-first (new_tab once, goto_url afterwards).')
    return b
  })()
  launching.set(key, p)
  try { return (await p).url } finally { launching.delete(key) }
}

void processCommand
