import { app, BrowserWindow, clipboard, dialog, ipcMain, Notification, safeStorage, screen, session, shell, Menu, WebContentsView } from 'electron'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync, writeFile } from 'node:fs'
import { ensureGatewayGrant as ensureRemoteGrant, currentGrant, type RemoteGatewayInput } from './gateway-host'
import { join } from 'node:path'
import { createServer as createNetServer, connect as netConnect } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { homedir } from 'node:os'
import { ensureGatewayGrant, restartGatewayHost, stopGatewayHost } from './gateway-host'
import { ensureRuntimePath } from '@deapth/shared/runtime-env'

process.env.DEAPTH_APP_VERSION = app.getVersion()
ensureRuntimePath()

let win: BrowserWindow | null = null
const previewBridges = new Map<string, { server: ReturnType<typeof createNetServer>; port: number }>()
interface SavedConnection { id: string; name: string; kind: 'remote'; url: string; ticketEnc: string; createdAt: number; version?: string }
function connFile(): string { return join(app.getPath('userData'), 'connections.json') }
function loadConnections(): { activeId: string | null; connections: SavedConnection[] } {
  try { if (!existsSync(connFile())) return { activeId: null, connections: [] }; const d = JSON.parse(readFileSync(connFile(), 'utf8')); return { activeId: d.activeId ?? null, connections: Array.isArray(d.connections) ? d.connections : [] } } catch { return { activeId: null, connections: [] } }
}
function saveConnections(doc: { activeId: string | null; connections: SavedConnection[] }): void { try { mkdirSync(join(app.getPath('userData')), { recursive: true }); writeFileSync(connFile(), JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 }) } catch { /* ignore */ } }
function decryptTicket(c: SavedConnection): string { try { const buf = Buffer.from(c.ticketEnc, 'base64'); return safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(buf) : buf.toString('utf8') } catch { return '' } }
let previewView: WebContentsView | null = null
let previewAttached = false
const isSafeUrl = (u: string) => { try { const x = new URL(u); return x.protocol === 'http:' || x.protocol === 'https:' } catch { return false } }

// ── self-update helpers (Updates panel; mirrors `deapth update`) ────────────────────────────────
function deapthHome(): string { return process.env.DEAPTH_HOME || join(homedir(), '.deapth') }
/** Spawn a detached process and resolve true once it actually started (used for terminal launchers). */
function spawnDetached(cmd: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd, args, { detached: true, stdio: 'ignore' })
      let done = false
      child.once('error', () => { if (!done) { done = true; resolve(false) } })
      child.once('spawn', () => { if (!done) { done = true; child.unref(); resolve(true) } })
    } catch { resolve(false) }
  })
}
function sourceRepoDir(): string { return join(deapthHome(), 'app') }
/** Commits the installed source checkout is behind origin/main (GitHub compare API against local HEAD; null when unknown). */
async function sourceBehind(repo: string): Promise<{ behind: number | null; behindError?: string }> {
  const dir = sourceRepoDir()
  if (!existsSync(join(dir, '.git'))) return { behind: null, behindError: `no git checkout at ${dir}` }
  const head = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 5000 })
  const sha = String(head.stdout ?? '').trim()
  if (head.status !== 0 || !sha) return { behind: null, behindError: 'cannot read local HEAD' }
  try {
    // GitHub compare: base = local HEAD, head = main -> ahead_by is how many commits main is ahead of us.
    const res = await fetch(`https://api.github.com/repos/${repo}/compare/${sha}...main`, { headers: { 'User-Agent': `DeapthDesktop/${app.getVersion()}` }, signal: AbortSignal.timeout(9000) })
    if (!res.ok) return { behind: null, behindError: `compare HTTP ${res.status}` }
    const d = await res.json() as { ahead_by?: number }
    if (typeof d.ahead_by === 'number') return { behind: d.ahead_by }
    return { behind: null, behindError: 'unexpected compare response' }
  } catch { return { behind: null, behindError: 'commit check failed (offline?)' } }
}
/** Shell command that reopens the installed app (from desktop-installed.json); empty when unknown. */
function relaunchCommand(): string {
  try {
    const info = JSON.parse(readFileSync(join(deapthHome(), 'desktop-installed.json'), 'utf8')) as { path?: string; bin?: string }
    if (process.platform === 'darwin' && info.path) return `open "${info.path}"`
    if (process.platform === 'win32' && info.bin) return `start "" "${info.bin}"`
    if (info.bin) return `nohup "${info.bin}" >/dev/null 2>&1 &`
  } catch { /* no marker */ }
  return ''
}
function ensurePreviewView(): WebContentsView {
  if (previewView && !previewView.webContents.isDestroyed()) return previewView
  previewView = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
  previewView.webContents.setWindowOpenHandler(({ url }) => { if (isSafeUrl(url)) void shell.openExternal(url); return { action: 'deny' } })
  previewView.webContents.on('will-navigate', (e, url) => { if (!isSafeUrl(url)) e.preventDefault() })
  const send = (extra: Record<string, unknown>) => { try { win?.webContents.send('deapth:browser-event', { url: previewView?.webContents.getURL() ?? '', title: previewView?.webContents.getTitle() ?? '', loading: previewView?.webContents.isLoading() ?? false, ...extra }) } catch { /* ignore */ } }
  previewView.webContents.on('did-start-loading', () => send({ type: 'start' }))
  previewView.webContents.on('did-stop-loading', () => send({ type: 'stop' }))
  previewView.webContents.on('page-title-updated', () => send({ type: 'title' }))
  previewView.webContents.on('did-fail-load', (_e, code, desc, url) => send({ type: 'fail', code, desc, url }))
  return previewView
}
if (process.env.DEAPTH_GUI_USER_DATA) { try { app.setPath('userData', process.env.DEAPTH_GUI_USER_DATA) } catch { /* ignore */ } }
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) app.quit()
else app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus() } })

function loadWindowState(): { width: number; height: number; x?: number; y?: number; maximized?: boolean } {
  try {
    const f = join(app.getPath('userData'), 'window-state.json')
    if (!existsSync(f)) return { width: 1320, height: 860 }
    const d = JSON.parse(readFileSync(f, 'utf8'))
    const w = Number(d.width), h = Number(d.height)
    if (!Number.isFinite(w) || !Number.isFinite(h) || w < 980 || h < 620) return { width: 1320, height: 860 }
    let x = Number.isFinite(d.x) ? Number(d.x) : undefined, y = Number.isFinite(d.y) ? Number(d.y) : undefined
    if (x !== undefined && y !== undefined) {
      const visible = screen.getAllDisplays().some(dd => { const b = dd.workArea; return x! < b.x + b.width - 60 && x! + 120 > b.x && y! < b.y + b.height - 40 && y! + 80 > b.y })
      if (!visible) { x = undefined; y = undefined }
    }
    return { width: Math.round(w), height: Math.round(h), ...(x !== undefined ? { x: Math.round(x) } : {}), ...(y !== undefined ? { y: Math.round(y) } : {}), ...(d.maximized === true ? { maximized: true } : {}) }
  } catch { return { width: 1320, height: 860 } }
}
function saveWindowState(): void {
  if (!win) return
  try { const b = win.getNormalBounds(); writeFileSync(join(app.getPath('userData'), 'window-state.json'), JSON.stringify({ ...b, maximized: win.isMaximized() }, null, 2) + '\n', { mode: 0o600 }) } catch { /* ignore */ }
}
function createWindow(): void {
  const isMac = process.platform === 'darwin'
  const st = loadWindowState()
  win = new BrowserWindow({
    width: st.width, height: st.height, ...(st.x !== undefined ? { x: st.x, y: st.y } : {}), minWidth: 980, minHeight: 620,
    backgroundColor: '#0e131a',
    ...(isMac ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 14, y: 14 }, vibrancy: 'under-window' as const, visualEffectState: 'active' as const } : {}),
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true,
      additionalArguments: [`--deapth-app-version=${app.getVersion()}`],
    },
  })
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/i.test(url)) void shell.openExternal(url); return { action: 'deny' } })
  win.webContents.on('will-navigate', (e, url) => {
    const loaded = win?.webContents.getURL() ?? ''
    if (url !== loaded && !url.startsWith(loaded.split('#')[0]!)) { e.preventDefault(); if (/^https?:/i.test(url)) void shell.openExternal(url) }
  })
  const devUrl = process.env.VITE_DEV_SERVER_URL
  if (devUrl) void win.loadURL(devUrl)
  else void win.loadFile(join(__dirname, '..', 'dist', 'index.html'))
  if (st.maximized) win.maximize()
  win.on('resize', saveWindowState); win.on('move', saveWindowState); win.on('close', saveWindowState)
  win.on('focus', () => { try { if (process.platform === 'darwin') app.dock?.setBadge('') } catch { /* ignore */ } })
  win.webContents.on('did-finish-load', () => { if (process.env.DEAPTH_PERF_SELFTEST === '1') setTimeout(() => { void win?.webContents.executeJavaScript(`(() => { const ta = document.querySelector('.composer-input'); if (!ta) return false; ta.focus(); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(ta, 'hello perf'); ta.dispatchEvent(new Event('input', { bubbles: true })); return true })()`).catch(() => { /* ignore */ }) }, 3000) })
  win.on('closed', () => { win = null })
}

app.whenReady().then(() => {
  ipcMain.handle('deapth:desktop-info', () => ({ version: app.getVersion(), platform: process.platform }))
  ipcMain.handle('deapth:connections-list', () => { const d = loadConnections(); return { activeId: d.activeId, connections: d.connections.map(c => ({ id: c.id, name: c.name, kind: c.kind, url: c.url, hasTicket: Boolean(c.ticketEnc), version: c.version || '' })) } })
  ipcMain.handle('deapth:connections-save', async (_e, input: { id?: string; name?: string; url?: string; ticket?: string; version?: string }) => {
    try {
      const url = String(input.url ?? '').trim(); const name = String(input.name ?? '').trim() || url
      const parsed = new URL(url); if (!['ws:', 'wss:'].includes(parsed.protocol)) return { ok: false, error: 'ws:// or wss:// required' }
      const loop = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(parsed.hostname); if (!loop && parsed.protocol !== 'wss:') return { ok: false, error: 'non-loopback remote gateway requires wss://' }
      const d = loadConnections(); const id = input.id || `conn-${Date.now().toString(36)}`
      const prev = d.connections.find(c => c.id === id)
      const ticket = String(input.ticket ?? '')
      const ticketEnc = ticket ? (safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(ticket).toString('base64') : Buffer.from(ticket).toString('base64')) : prev?.ticketEnc ?? ''
      if (!ticketEnc) return { ok: false, error: 'ticket is required' }
      const row: SavedConnection = { id, name, kind: 'remote', url, ticketEnc, createdAt: prev?.createdAt ?? Date.now(), ...(input.version ? { version: String(input.version) } : prev?.version ? { version: prev.version } : {}) }
      d.connections = [...d.connections.filter(c => c.id !== id), row]; saveConnections(d)
      return { ok: true, id }
    } catch (e) { return { ok: false, error: String((e as Error)?.message ?? e) } }
  })
  ipcMain.handle('deapth:connections-test', async (_e, input: { url?: string; ticket?: string }) => {
    try {
      const url = String(input?.url ?? '').trim(); const ticket = String(input?.ticket ?? '').trim()
      const parsed = new URL(url); if (!['ws:', 'wss:'].includes(parsed.protocol)) return { ok: false, error: 'ws:// or wss:// required' }
      const loop = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(parsed.hostname); if (!loop && parsed.protocol !== 'wss:') return { ok: false, error: 'non-loopback remote gateway requires wss://' }
      if (!ticket) return { ok: false, error: 'ticket is required' }
      const WS = (globalThis as any).WebSocket
      if (typeof WS !== 'function') return { ok: false, error: 'WebSocket is unavailable in this Electron runtime' }
      const proto = ticket.startsWith('deapth-gateway-ticket.') ? ticket : `deapth-gateway-ticket.${ticket}`
      const started = Date.now()
      return await new Promise((resolve) => {
        let settled = false; let ws: any
        const finish = (r: any) => { if (settled) return; settled = true; try { ws?.close() } catch { /* ignore */ }; resolve(r) }
        const timer = setTimeout(() => finish({ ok: false, error: 'connection timed out after 6000ms' }), 6000)
        let version = ''; let opened = false; let versionTimer: any = null
        const done = (r: any) => { clearTimeout(timer); if (versionTimer) clearTimeout(versionTimer); finish(r) }
        try {
          ws = new WS(url, ['deapth-gateway-v1', proto])
          ws.onopen = () => {
            opened = true
            try { ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'gateway.capabilities', params: {} }) + '\n') } catch { /* ignore */ }
            versionTimer = setTimeout(() => done({ ok: true, latency_ms: Date.now() - started, version }), 1800)
          }
          ws.onmessage = (ev: any) => {
            try {
              const raw = typeof ev.data === 'string' ? ev.data : String(ev.data ?? '')
              for (const line of raw.split(/\r?\n/)) {
                if (!line.trim()) continue
                let msg: any; try { msg = JSON.parse(line) } catch { continue }
                if (msg?.id === 1 && msg?.result && typeof msg.result.app_version === 'string') {
                  version = msg.result.app_version
                  done({ ok: true, latency_ms: Date.now() - started, version })
                  return
                }
              }
            } catch { /* ignore */ }
          }
          ws.onerror = () => { if (!opened) done({ ok: false, error: 'WebSocket handshake failed (bad url, rejected ticket or unreachable host)' }) }
          ws.onclose = (ev: any) => { if (!opened) done({ ok: false, error: `connection closed during handshake (code ${ev?.code ?? '?'})` }); else done({ ok: true, latency_ms: Date.now() - started, version }) }
        } catch (err) { done({ ok: false, error: String((err as Error)?.message ?? err) }) }
      })
    } catch (e) { return { ok: false, error: String((e as Error)?.message ?? e) } }
  })
  ipcMain.handle('deapth:connections-delete', (_e, id: string) => { const d = loadConnections(); d.connections = d.connections.filter(c => c.id !== id); if (d.activeId === id) d.activeId = null; saveConnections(d); return { ok: true } })
  ipcMain.handle('deapth:connections-activate', (_e, id: string | null) => { const d = loadConnections(); d.activeId = id && d.connections.some(c => c.id === id) ? id : null; saveConnections(d); return { ok: true, activeId: d.activeId } })
  ipcMain.handle('deapth:gateway-restart', async () => {
    try { const r = await restartGatewayHost(); return { ok: true, ...r } } catch (e) { return { ok: false, error: String((e as Error)?.message ?? e) } }
  })
  ipcMain.handle('deapth:gateway-grant', async () => {
    try {
      const d = loadConnections(); const active = d.activeId ? d.connections.find(c => c.id === d.activeId) : undefined
      const grantInput: RemoteGatewayInput | undefined = active ? { kind: 'remote', url: active.url, ticket: decryptTicket(active) } : undefined
      return { ok: true, grant: await ensureRemoteGrant(grantInput, { verify: true }) }
    } catch (e) { return { ok: false, error: String((e as Error)?.message ?? e) } }
  })
  ipcMain.handle('deapth:import-theme', async () => {
    try {
      const r = await dialog.showOpenDialog(win ?? undefined as any, { properties: ['openFile'], filters: [{ name: 'Deapth Theme', extensions: ['json', 'deapththeme'] }] })
      if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true }
      const doc = JSON.parse(readFileSync(r.filePaths[0], 'utf8'))
      const tokens = doc?.tokens && typeof doc.tokens === 'object' ? doc.tokens : doc
      const clean: Record<string, string> = {}
      for (const [k, v] of Object.entries(tokens ?? {})) { if (/^[a-z0-9-]+$/i.test(k) && ['string', 'number'].includes(typeof v)) clean[k] = String(v) }
      if (!Object.keys(clean).length) return { ok: false, error: 'theme has no valid tokens' }
      return { ok: true, theme: { id: String(doc?.id || 'custom'), name: String(doc?.name || doc?.id || 'Custom theme'), tokens: clean } }
    } catch (e) { return { ok: false, error: String((e as Error)?.message ?? e) } }
  })
  ipcMain.handle('deapth:export-theme', async (_e, theme: { id?: string; name?: string; tokens?: Record<string, string> }) => {
    try {
      const r = await dialog.showSaveDialog(win ?? undefined as any, { defaultPath: `${theme?.id || 'deapth-theme'}.deapththeme.json`, filters: [{ name: 'Deapth Theme', extensions: ['json'] }] })
      if (r.canceled || !r.filePath) return { ok: false, canceled: true }
      await new Promise<void>((resolve, reject) => writeFile(r.filePath!, JSON.stringify({ id: theme?.id || 'custom', name: theme?.name || 'Custom', tokens: theme?.tokens || {} }, null, 2) + '\n', 'utf8', e => e ? reject(e) : resolve()))
      return { ok: true, path: r.filePath }
    } catch (e) { return { ok: false, error: String((e as Error)?.message ?? e) } }
  })
  // Preview bridge: local loopback TCP listener that tunnels raw bytes (HTTP + WebSocket/HMR) through the gateway's
  // CONNECT /preview-proxy/<lease>/ endpoint, so a REMOTE gateway's localhost:PORT dev server opens as if it ran here.
  ipcMain.handle('deapth:preview-bridge', async (_e, input: { origin?: string; lease?: string }) => {
    try {
      const origin = new URL(String(input?.origin ?? ''))
      if (origin.protocol !== 'https:' && origin.protocol !== 'http:') return { ok: false, error: 'bad gateway origin' }
      const lease = String(input?.lease ?? '').replace(/[^A-Za-z0-9_-]/g, '')
      if (!lease) return { ok: false, error: 'missing preview lease' }
      const key = `${origin.origin}|${lease}`
      const existing = previewBridges.get(key)
      if (existing) return { ok: true, url: `http://127.0.0.1:${existing.port}` }
      const useTls = origin.protocol === 'https:'
      const upstreamHost = origin.hostname
      const upstreamPort = Number(origin.port || (useTls ? 443 : 80))
      const server = createNetServer((client) => {
        let upstream: ReturnType<typeof netConnect> | ReturnType<typeof tlsConnect>
        try {
          upstream = useTls
            ? tlsConnect({ host: upstreamHost, port: upstreamPort, servername: upstreamHost })
            : netConnect({ host: upstreamHost, port: upstreamPort })
        } catch { client.destroy(); return }
        let settled = false
        let buf: Buffer = Buffer.alloc(0)
        const fail = () => { try { client.destroy() } catch { /* ignore */ } try { upstream.destroy() } catch { /* ignore */ } }
        const onData = (chunk: Buffer) => {
          buf = Buffer.concat([buf, chunk])
          const idx = buf.indexOf('\r\n\r\n')
          if (idx < 0) { if (buf.length > 16384) fail(); return }
          const head = buf.subarray(0, idx).toString('latin1')
          const rest = buf.subarray(idx + 4)
          if (!/^HTTP\/1\.[01] 200/.test(head)) { fail(); return }
          settled = true
          upstream.removeListener('data', onData)
          if (rest.length) { try { client.write(rest) } catch { /* ignore */ } }
          upstream.on('data', (c: Buffer) => { try { client.write(c) } catch { /* ignore */ } })
          client.on('data', (c: Buffer) => { try { upstream.write(c) } catch { /* ignore */ } })
          client.resume()
        }
        upstream.on('data', onData)
        const sendConnect = () => {
          try { upstream.write(`CONNECT /preview-proxy/${lease}/ HTTP/1.1\r\nHost: ${origin.host}\r\n\r\n`) } catch { fail() }
        }
        if (useTls) (upstream as ReturnType<typeof tlsConnect>).once('secureConnect', sendConnect)
        else (upstream as ReturnType<typeof netConnect>).once('connect', sendConnect)
        upstream.on('error', fail)
        upstream.on('close', () => { if (!settled) fail() })
        client.on('error', () => { try { upstream.destroy() } catch { /* ignore */ } })
        client.on('close', () => { try { upstream.destroy() } catch { /* ignore */ } })
        client.pause()
      })
      await new Promise<void>((resolveListen, rejectListen) => { server.once('error', rejectListen); server.listen(0, '127.0.0.1', () => resolveListen()) })
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      if (!port) return { ok: false, error: 'bridge listener failed' }
      previewBridges.set(key, { server, port })
      return { ok: true, url: `http://127.0.0.1:${port}` }
    } catch (e) { return { ok: false, error: String((e as Error)?.message ?? e) } }
  })
  // Reachability probe for auto-preview (runs in main, no CORS restrictions; any HTTP response counts as listening).
  ipcMain.handle('deapth:probe-url', async (_e, url: string) => {
    try {
      const u = new URL(String(url))
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false }
      const ctl = new AbortController()
      const t = setTimeout(() => ctl.abort(), 1500)
      try {
        const res = await fetch(u.toString(), { method: 'GET', redirect: 'manual', signal: ctl.signal })
        try { await res.body?.cancel() } catch { /* ignore */ }
        return { ok: true, status: res.status }
      } finally { clearTimeout(t) }
    } catch { return { ok: false } }
  })
  ipcMain.handle('deapth:artifact-fetch', async (_e, path: string) => {
    try {
      const g = currentGrant(); if (!g) return { ok: false, error: 'gateway not connected' }
      const p = String(path ?? ''); if (!p) return { ok: false, error: 'path is required' }
      const base = new URL(g.url); base.protocol = base.protocol === 'wss:' ? 'https:' : 'http:'
      const u = new URL('/artifact', base); u.searchParams.set('path', p)
      const res = await fetch(u, { headers: { 'x-deapth-ticket': g.protocols[1] || '' } })
      if (!res.ok) {
        let detail = ''
        try { detail = (await res.text()).trim().slice(0, 160) } catch { /* ignore */ }
        const reason = res.status === 403 ? 'outside allowed preview roots' : res.status === 404 ? 'file was deleted or moved' : 'gateway rejected the request'
        return { ok: false, error: `artifact HTTP ${res.status} (${detail || reason})` }
      }
      const len = Number(res.headers.get('content-length') || 0); if (len > 5 * 1024 * 1024) return { ok: false, error: 'file too large to preview (>5MB)' }
      const buf = Buffer.from(await res.arrayBuffer()); if (buf.length > 5 * 1024 * 1024) return { ok: false, error: 'file too large to preview (>5MB)' }
      return { ok: true, mime: res.headers.get('content-type') || 'application/octet-stream', base64: buf.toString('base64') }
    } catch (e) { return { ok: false, error: String((e as Error)?.message ?? e) } }
  })
  ipcMain.handle('deapth:ui-plugins-list', () => {
    try {
      const dir = join(process.env.DEAPTH_HOME || join(process.env.HOME || '', '.deapth'), 'plugins', 'ui')
      if (!existsSync(dir)) return { ok: true, plugins: [] }
      const plugins: Array<Record<string, unknown>> = []
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue
        let manifest: Record<string, unknown> = {}
        try { const mp = join(dir, e.name, 'plugin.json'); if (existsSync(mp)) manifest = JSON.parse(readFileSync(mp, 'utf8')) } catch { /* optional */ }
        const entry = manifest.entry && typeof manifest.entry === 'object' ? (manifest.entry as Record<string, unknown>) : {}
        const rendererFile = typeof entry.renderer === 'string' ? entry.renderer : ''
        plugins.push({ key: e.name, id: String(manifest.id || e.name), name: String(manifest.name || e.name), version: manifest.version, description: manifest.description, permissions: Array.isArray(manifest.permissions) ? manifest.permissions : [], contributes: manifest.contributes, hasEntry: rendererFile ? existsSync(join(dir, e.name, rendererFile)) : false, path: join(dir, e.name) })
      }
      return { ok: true, plugins }
    } catch (e) { return { ok: false, error: String((e as Error)?.message ?? e), plugins: [] } }
  })
  ipcMain.handle('deapth:ui-plugin-entry', async (_e, key: string) => {
    try {
      const k = String(key ?? ''); if (!/^[\w.-]+$/.test(k)) return { ok: false, error: 'invalid plugin key' }
      const base = join(process.env.DEAPTH_HOME || join(process.env.HOME || '', '.deapth'), 'plugins', 'ui', k)
      const mp = join(base, 'plugin.json'); if (!existsSync(mp)) return { ok: false, error: 'plugin.json not found' }
      const manifest = JSON.parse(readFileSync(mp, 'utf8'))
      const rel = String(manifest?.entry?.renderer ?? ''); if (!rel) return { ok: false, error: 'plugin has no entry.renderer' }
      const target = realpathSync(join(base, rel)); const rootReal = realpathSync(base)
      if (!target.startsWith(rootReal + '/')) return { ok: false, error: 'entry path escapes plugin directory' }
      if (!existsSync(target)) return { ok: false, error: 'entry file missing' }
      const buf = readFileSync(target); if (buf.length > 512 * 1024) return { ok: false, error: 'entry too large (>512KB) for sandbox preview' }
      return { ok: true, html: buf.toString('utf8'), name: String(manifest.name || k) }
    } catch (e) { return { ok: false, error: String((e as Error)?.message ?? e) } }
  })
  ipcMain.handle('deapth:notify', async (_e, input: { title?: string; body?: string }) => {
    try {
      const body = String(input?.body ?? '').slice(0, 200)
      if (win && !win.isFocused()) {
        try { new Notification({ title: String(input?.title ?? 'Deapth'), body }).show() } catch { /* ignore */ }
        try { if (process.platform === 'darwin') app.dock?.setBadge('•') } catch { /* ignore */ }
      }
      return { ok: true }
    } catch (e) { return { ok: false, error: String((e as Error)?.message ?? e) } }
  })
  ipcMain.handle('deapth:check-updates', async (_e, repoInput: string) => {
    try {
      const repo = String(repoInput ?? '').trim()
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { ok: false, error: 'enter repository as owner/name' }
      let latest = '', url = '', notes = '', publishedAt = '', releaseError: string | undefined
      try {
        const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, { headers: { 'User-Agent': `DeapthDesktop/${app.getVersion()}` }, signal: AbortSignal.timeout(9000) })
        if (res.ok) {
          const rel = await res.json() as { tag_name?: string; name?: string; html_url?: string; body?: string; published_at?: string }
          latest = String(rel.tag_name ?? rel.name ?? '').replace(/^v/i, '')
          url = rel.html_url || ''; notes = String(rel.body || '').slice(0, 2000); publishedAt = rel.published_at || ''
        } else releaseError = res.status === 404 ? 'no published releases found' : `GitHub API HTTP ${res.status}`
      } catch { releaseError = 'release check failed (offline?)' }
      const cur = app.getVersion().split('-')[0]
      const cmp = (a: string, b: string) => { const pa = a.split('.').map(n => Number(n) || 0), pb = b.split('.').map(n => Number(n) || 0); for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (pa[i] || 0) - (pb[i] || 0); if (d) return d } return 0 }
      const git = await sourceBehind(repo)
      return { ok: true, current: app.getVersion(), latest, hasUpdate: Boolean(latest && cmp(latest, cur) > 0), url, notes, publishedAt, releaseError, behind: git.behind, behindError: git.behindError }
    } catch (e) { return { ok: false, error: String((e as Error)?.message ?? e) } }
  })
  // Run `deapth update` in a visible terminal, then quit — the generated script reopens Deapth Desktop when done.
  ipcMain.handle('deapth:run-update', async () => {
    try {
      const home = deapthHome()
      const dir = sourceRepoDir()
      if (!existsSync(join(dir, '.git'))) return { ok: false, error: `no git checkout at ${dir}` }
      const launcher = join(home, 'bin', process.platform === 'win32' ? 'deapth.cmd' : 'deapth')
      if (!existsSync(launcher)) return { ok: false, error: `deapth launcher not found at ${launcher}` }
      const reopen = relaunchCommand()
      const temp = app.getPath('temp')
      let scriptPath: string
      let spawned = false
      if (process.platform === 'win32') {
        scriptPath = join(temp, 'deapth-update.cmd')
        const lines = ['@echo off', 'title Deapth update', `call "${launcher}" update`, 'if errorlevel 1 (', '  echo.', '  echo deapth update failed.', '  pause', '  exit /b 1', ')', ...(reopen ? ['echo.', 'echo Reopening Deapth Desktop...', reopen] : []), 'exit /b 0']
        writeFileSync(scriptPath, lines.join('\r\n') + '\r\n', 'utf8')
        const r = spawnSync('cmd.exe', ['/c', 'start', '', 'cmd.exe', '/c', scriptPath])
        spawned = r.status === 0
      } else {
        scriptPath = join(temp, 'deapth-update.sh')
        const lines = [
          '#!/bin/sh',
          'echo "Deapth update — rebuilding CLI / TUI / runtime and Deapth Desktop, then reopening it."',
          'echo',
          `"${launcher}" update`,
          'status=$?',
          'echo',
          'if [ "$status" -eq 0 ]; then',
          '  echo "✓ Deapth updated — reopening Deapth Desktop…"',
          ...(reopen ? [`  ${reopen}`] : []),
          'else',
          `  echo "✗ deapth update failed (exit $status). Fix the error above, then reopen: deapth-desktop"`,
          'fi',
        ]
        writeFileSync(scriptPath, lines.join('\n') + '\n', { encoding: 'utf8', mode: 0o755 })
        if (process.platform === 'darwin') {
          const r = spawnSync('osascript', ['-e', `tell application "Terminal" to do script "sh '${scriptPath}'"`, '-e', 'tell application "Terminal" to activate'])
          spawned = r.status === 0
        } else {
          for (const [cmd, args] of [['x-terminal-emulator', ['-e', 'sh', scriptPath]], ['gnome-terminal', ['--', 'sh', scriptPath]], ['konsole', ['-e', 'sh', scriptPath]], ['xterm', ['-e', 'sh', scriptPath]]] as Array<[string, string[]]>) {
            if (await spawnDetached(cmd, args)) { spawned = true; break }
          }
        }
      }
      if (!spawned) return { ok: false, error: 'could not open a terminal window' }
      // Quit so the update can replace the running app; before-quit stops the owned gateway.
      setTimeout(() => { try { app.quit() } catch { /* ignore */ } }, 900)
      return { ok: true }
    } catch (e) { return { ok: false, error: String((e as Error)?.message ?? e) } }
  })
  ipcMain.handle('deapth:perf-selftest', () => process.env.DEAPTH_PERF_SELFTEST === '1')
  ipcMain.handle('deapth:app-metrics', () => { try { return { ok: true, metrics: app.getAppMetrics().map(m => ({ type: m.type, pid: m.pid, workingSetSizeKB: m.memory?.workingSetSize ?? 0 })) } } catch (e) { return { ok: false, error: String((e as Error)?.message ?? e), metrics: [] } } })
  ipcMain.handle('deapth:save-file', async (_e, input: { defaultName?: string; content?: string; filters?: Array<{ name: string; extensions: string[] }> }) => {
    try {
      const r = await dialog.showSaveDialog(win!, { defaultPath: String(input?.defaultName ?? 'export.txt'), filters: input?.filters ?? [{ name: 'All files', extensions: ['*'] }] })
      if (r.canceled || !r.filePath) return { ok: false, canceled: true }
      writeFileSync(r.filePath, String(input?.content ?? ''), { encoding: 'utf8', mode: 0o600 })
      return { ok: true, path: r.filePath }
    } catch (e) { return { ok: false, error: String((e as Error)?.message ?? e) } }
  })
  ipcMain.handle('deapth:open-privacy', async (_e, kind: string) => {
    try {
      const k = String(kind ?? 'microphone')
      const map: Record<string, string> = { microphone: 'Microphone', camera: 'Camera', screen: 'ScreenCapture', files: 'FilesAndFolders', clipboard: 'Pasteboard', accessibility: 'Accessibility', full_disk_access: 'AllFiles', automation: 'Automation', local_network: 'LocalNetwork', notifications: 'Notifications', bluetooth: 'Bluetooth' }
      if (process.platform === 'darwin') await shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?Privacy_${map[k] || 'Microphone'}`)
      else if (process.platform === 'win32') await shell.openExternal(`ms-settings:privacy-${k === 'screen' ? 'screenshotborder' : k === 'files' ? 'broadfilesystemaccess' : k === 'clipboard' ? 'clipboard' : k}`)
      else await shell.openExternal('settings://privacy')
      return { ok: true }
    } catch (e) { return { ok: false, error: String((e as Error)?.message ?? e) } }
  })
  ipcMain.handle('deapth:run-doctor', async () => {
    try {
      const root = process.env.DEAPTH_ROOT?.trim() || join(__dirname, '..', '..', '..')
      const r = spawnSync(process.execPath, [join(root, 'apps', 'deapth-cli', 'bin', 'deapth.mjs'), 'doctor', '--json'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DEAPTH_APP: 'deapth-cli' }, encoding: 'utf8', timeout: 30_000 })
      return { ok: r.status === 0, status: r.status, stdout: (r.stdout || '').slice(-8000), stderr: (r.stderr || '').slice(-2000) }
    } catch (e) { return { ok: false, error: String((e as Error)?.message ?? e) } }
  })
  ipcMain.handle('deapth:show-in-folder', async (_e, p: string) => { try { shell.showItemInFolder(String(p ?? '')); return { ok: true } } catch (e) { return { ok: false, error: String((e as Error)?.message ?? e) } } })
  ipcMain.handle('deapth:save-paste', async (_e, input: { text?: string; seq?: number }) => {
    try {
      const text = String(input?.text ?? '')
      if (!text) return { ok: false, error: 'empty paste' }
      const root = process.env.DEAPTH_HOME?.trim() || join(app.getPath('home'), '.deapth')
      const dir = join(root, 'pastes'); mkdirSync(dir, { recursive: true, mode: 0o700 })
      const seq = Number(input?.seq) || Date.now() % 100000
      const d = new Date(); const hh = String(d.getHours()).padStart(2, '0'), mm = String(d.getMinutes()).padStart(2, '0'), ss = String(d.getSeconds()).padStart(2, '0')
      const file = join(dir, `paste_${seq}_${hh}${mm}${ss}.txt`)
      writeFileSync(file, text, { encoding: 'utf8', mode: 0o600 })
      return { ok: true, path: file, lines: text.split('\n').length }
    } catch (e) { return { ok: false, error: String((e as Error)?.message ?? e) } }
  })

  // Clipboard image paste (screenshots / copied images): save the bitmap as a PNG under ~/.deapth/pastes so it can
  // be attached like a picked file (Hermes supports pasted images in the composer).
  ipcMain.handle('deapth:save-clipboard-image', async () => {
    try {
      const img = clipboard.readImage()
      if (!img || img.isEmpty()) return null
      const root = process.env.DEAPTH_HOME?.trim() || join(app.getPath('home'), '.deapth')
      const dir = join(root, 'pastes'); mkdirSync(dir, { recursive: true, mode: 0o700 })
      const file = join(dir, `clip_${Date.now()}.png`)
      writeFileSync(file, img.toPNG())
      return file
    } catch { return null }
  })
  ipcMain.handle('deapth:open-path', async (_e, p: string) => { try { const raw = String(p ?? ''); const full = raw.startsWith('~') ? raw.replace(/^~/, app.getPath('home')) : raw; const err = await shell.openPath(full); return err ? { ok: false, error: err } : { ok: true } } catch (e) { return { ok: false, error: String((e as Error)?.message ?? e) } } })
  ipcMain.handle('deapth:open-external', async (_e, url: string) => { if (/^https?:/i.test(String(url))) await shell.openExternal(String(url)); return true })
  ipcMain.handle('deapth:pick-files', async () => { const r = await dialog.showOpenDialog(win ?? undefined as any, { properties: ['openFile', 'multiSelections'] }); return r.canceled ? [] : r.filePaths })
  ipcMain.handle('deapth:browser-show', async (_e, opts: { url?: string; bounds?: { x: number; y: number; width: number; height: number } }) => {
    try {
      if (!win) return { ok: false, error: 'no window' }
      const v = ensurePreviewView()
      const b = opts?.bounds
      if (b && Number.isFinite(b.x) && Number.isFinite(b.y) && b.width > 0 && b.height > 0) v.setBounds({ x: Math.max(0, Math.round(b.x)), y: Math.max(0, Math.round(b.y)), width: Math.max(1, Math.round(b.width)), height: Math.max(1, Math.round(b.height)) })
      if (opts?.url) { if (!isSafeUrl(opts.url)) return { ok: false, error: 'only http/https URLs are allowed' }; await v.webContents.loadURL(opts.url) }
      if (!previewAttached) { win.contentView.addChildView(v); previewAttached = true }
      return { ok: true }
    } catch (e) { return { ok: false, error: String((e as Error)?.message ?? e) } }
  })
  ipcMain.handle('deapth:browser-hide', async () => { if (win && previewView && previewAttached) { try { win.contentView.removeChildView(previewView) } catch { /* ignore */ } previewAttached = false } return { ok: true } })
  ipcMain.handle('deapth:browser-action', async (_e, action: string) => {
    const v = previewView
    if (!v || v.webContents.isDestroyed()) return { ok: false }
    try { if (action === 'back' && v.webContents.navigationHistory.canGoBack()) v.webContents.navigationHistory.goBack(); else if (action === 'forward' && v.webContents.navigationHistory.canGoForward()) v.webContents.navigationHistory.goForward(); else if (action === 'reload') v.webContents.reload(); return { ok: true } } catch (e) { return { ok: false, error: String((e as Error)?.message ?? e) } }
  })
  const sendMenu = (action: string) => () => { if (win) win.webContents.send('deapth:menu-action', action) }
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ label: app.name, submenu: [{ role: 'about' as const }, { type: 'separator' as const }, { role: 'hide' as const }, { role: 'quit' as const }] }] : []),
    { label: 'File', submenu: [{ label: 'New Session', accelerator: 'CmdOrCtrl+N', click: sendMenu('new-session') }, { type: 'separator' }, { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: sendMenu('settings') }, { type: 'separator' }, process.platform === 'darwin' ? { role: 'close' as const } : { role: 'quit' as const }] },
    { label: 'Edit', submenu: [{ role: 'undo' as const }, { role: 'redo' as const }, { type: 'separator' as const }, { role: 'cut' as const }, { role: 'copy' as const }, { role: 'paste' as const }, { role: 'selectAll' as const }, { type: 'separator' as const }, { label: 'Search Conversations', accelerator: 'CmdOrCtrl+K', click: sendMenu('focus-search') }] },
    { label: 'View', submenu: [{ label: 'Toggle Sidebar', accelerator: 'CmdOrCtrl+B', click: sendMenu('toggle-sidebar') }, { label: 'Toggle Inspector', accelerator: 'CmdOrCtrl+\\', click: sendMenu('toggle-inspector') }, { type: 'separator' as const }, { role: 'togglefullscreen' as const }] },
    { label: 'Window', submenu: [{ role: 'minimize' as const }, { role: 'zoom' as const }, { role: 'close' as const }] },
  ]))
  createWindow()
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow() })
})
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
app.on('before-quit', () => { try { if (previewView && !previewView.webContents.isDestroyed()) previewView.webContents.close() } catch { /* ignore */ } for (const b of previewBridges.values()) { try { b.server.close() } catch { /* ignore */ } } previewBridges.clear(); stopGatewayHost() })
