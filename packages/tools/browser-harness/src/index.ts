// Browser tools (adapted from Hermes browser_* semantics):
//   - browser_cdp: real CDP WebSocket calls (browser-level / target-level attach flatten).
//   - browser_exec: actually executes Python code (stdlib + pre-imported helpers: new_tab/goto_url/wait_for_load/
//     page_info/js/fill_input/click_at_xy/capture_screenshot/cdp/ensure_real_tab/tabs…);
//     helpers execute CDP via RPC back to the Node side; session/workspace persist across calls (agent_helpers.py auto-loaded).
//   - browser_dialog: handles native JS alert/confirm/prompt (Page.handleJavaScriptDialog; records the dialog queue).
//   - browser_vault: local encrypted vault (~/.deapth/vault/vault.enc) → list/fill/enter_code(2FA TOTP)/unlock;
//     the page origin must match the saved entry; passwords/codes are never returned to the model. save_login needs an interactive masked prompt, and errors explicitly under the CLI.
// Credentials never hardcoded: the CDP endpoint comes from config.browser.cdp_url / BROWSER_CDP_URL and similar env vars.

import WebSocket from 'ws'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type { ToolDefinition, ToolExecutionContext } from '@deapth/tools'
import { redactSensitiveText } from '@deapth/redact'
import type { ApprovalService } from '@deapth/approval'
import { normalizeOrigin, totpCode, vaultAdd, vaultItem, vaultList, getVaultProvider, listVaultProviders } from './vault.ts'
import { activeSubprocess } from '@deapth/execution-subprocess'
import { configureBrowserLauncher, ensureLocalBrowser, localBrowserStatus, stopLocalBrowser, takeLauncherNote, touchLocalBrowser } from './launcher.ts'

// ---------------------------------------------------------------------------
// CDP client (browser-level WebSocket; flatten session multipath + event callbacks)
// ---------------------------------------------------------------------------

interface PendingCall {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
}

export interface BrowserDialogRecord {
  id: string
  type: string
  message: string
  url: string
  sessionId: string
  targetId?: string
  createdAt: number
}

class CdpClient {
  private ws: WebSocket
  private nextId = 1
  private pending = new Map<number, PendingCall>()
  readonly sessionTargets = new Map<string, string>()
  /** supervisor cache: targetId/frameId → live sessionId, avoiding a re-attach per cdp call (reuses the same live connection for signed-URL scenarios) */
  readonly targetSessions = new Map<string, string>()
  readonly dialogs: BrowserDialogRecord[] = []
  private dialogSeq = 0
  private closed = false

  private constructor(ws: WebSocket) {
    this.ws = ws
    ws.on('message', (data) => {
      let msg: { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string; result?: unknown; error?: { message: string } }
      try {
        msg = JSON.parse(data.toString()) as typeof msg
      } catch {
        return
      }
      if (msg.method) {
        this.handleEvent(msg.method, msg.params ?? {}, msg.sessionId)
        return
      }
      if (typeof msg.id === 'number') {
        const p = this.pending.get(msg.id)
        if (p) {
          this.pending.delete(msg.id)
          if (msg.error) p.reject(new Error(`CDP ${msg.error.message}`))
          else p.resolve(msg.result)
        }
      }
    })
    ws.on('close', () => {
      this.closed = true
      const err = new Error('CDP connection closed')
      for (const p of this.pending.values()) p.reject(err)
      this.pending.clear()
      this.dialogs.length = 0
      this.sessionTargets.clear()
      this.targetSessions.clear()
    })
  }

  static connect(url: string, timeoutMs: number): Promise<CdpClient> {
    return new Promise((resolveP, reject) => {
      const ws = new WebSocket(url, { handshakeTimeout: timeoutMs })
      const timer = setTimeout(() => {
        try { ws.terminate() } catch { /* ignore */ }
        reject(new Error(`CDP connect timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      ws.once('open', () => { clearTimeout(timer); resolveP(new CdpClient(ws)) })
      ws.once('error', (e) => { clearTimeout(timer); reject(e) })
    })
  }

  get isOpen(): boolean {
    return !this.closed && this.ws.readyState === WebSocket.OPEN
  }

  private handleEvent(method: string, params: Record<string, unknown>, sessionId?: string): void {
    if (method === 'Page.javascriptDialogOpening') {
      const targetId = sessionId ? this.sessionTargets.get(sessionId) : undefined
      this.dialogs.push({
        id: `dlg-${++this.dialogSeq}`,
        type: String(params.type ?? 'alert'),
        message: String(params.message ?? ''),
        url: String(params.url ?? ''),
        sessionId: sessionId ?? '',
        targetId,
        createdAt: Date.now(),
      })
      return
    }
    if (method === 'Target.detachedFromTarget') {
      const sid = String(params.sessionId ?? '')
      const target = this.sessionTargets.get(sid)
      if (target) { this.targetSessions.delete(target); this.sessionTargets.delete(sid) }
      return
    }
    if (method === 'Page.javascriptDialogClosed') {
      const idx = this.dialogs.findIndex((d) => (sessionId ? d.sessionId === sessionId : false))
      if (idx >= 0) this.dialogs.splice(idx, 1)
    }
  }

  call(method: string, params?: Record<string, unknown>, sessionId?: string, timeoutMs = 30_000): Promise<unknown> {
    const id = this.nextId++
    const msg: Record<string, unknown> = { id, method, params: params ?? {} }
    if (sessionId) msg.sessionId = sessionId
    return new Promise((resolveP, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolveP(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
      })
      try { this.ws.send(JSON.stringify(msg)) } catch (e) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error(`CDP send failed: ${String((e as Error)?.message ?? e)}`))
      }
    })
  }

  close(): void {
    try { this.ws.close() } catch { /* noop */ }
  }
}

const cdpConnections = new Map<string, CdpClient>()

function sessionKey(context: ToolExecutionContext, explicit?: string): string {
  return explicit?.trim() || context.sessionId?.trim() || 'default'
}

let browserConfig: {
  cdpUrl?: string
  backend?: string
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
} = {}
export function configureBrowser(config: typeof browserConfig = {}): void {
  browserConfig = { ...config }
  configureBrowserLauncher({
    ...(config.autoLaunch !== undefined ? { autoLaunch: config.autoLaunch } : {}),
    ...(config.executablePath ? { executablePath: config.executablePath } : {}),
    ...(config.userDataDir ? { userDataDir: config.userDataDir } : {}),
    ...(config.chromiumArgs ? { chromiumArgs: config.chromiumArgs } : {}),
    ...(config.headed !== undefined ? { headed: config.headed } : {}),
    ...(config.inactivityTimeoutSeconds !== undefined ? { inactivityTimeoutSeconds: config.inactivityTimeoutSeconds } : {}),
    ...(config.engine ? { engine: config.engine } : {}),
    ...(config.cloudProvider ? { cloudProvider: config.cloudProvider } : {}),
    ...(config.useRealProfile !== undefined ? { useRealProfile: config.useRealProfile } : {}),
    ...(config.realProfileSource ? { realProfileSource: config.realProfileSource } : {}),
  })
}

export function setBrowserCdpUrl(url: string | null): void {
  browserConfig = { ...browserConfig, cdpUrl: url ?? '' }
  if (url) process.env.BROWSER_CDP_URL = url
  else delete process.env.BROWSER_CDP_URL
}

let approvalService: ApprovalService | null = null
export function configureApproval(approval: ApprovalService | null): void {
  approvalService = approval
}

async function gateBrowserAction(toolName: string, description: string, context: ToolExecutionContext): Promise<string | null> {
  const approval = approvalService
  if (!approval) return null
  const sessionKey = context.sessionId ?? ''
  const verdict = await approval.requestToolApproval(toolName, description, { sessionKey, gateway: true, ...(context.unattended ? { unattended: true, unattendedKind: context.unattended } : {}) })
  if (verdict.approvalPending) {
    const ok = await approval.waitForApproval(sessionKey, verdict.requestId ?? '', verdict.patternKey ?? '')
    if (!ok) return `BLOCKED: ${toolName} 被拒绝或审批超时。请勿重试或改写该操作，等待用户指示。`
    return null
  }
  if (!verdict.approved) return verdict.message ?? `${toolName} 被拦截。`
  return null
}

function resolveCdpEndpoint(): string {
  return (process.env.BROWSER_CDP_URL || browserConfig.cdpUrl || process.env.BU_CDP_WS || process.env.BU_CDP_URL || '').trim()
}

async function getConnection(context: ToolExecutionContext, explicitSession: string, timeoutMs: number, opts: { realProfile?: boolean } = {}): Promise<CdpClient> {
  const key = sessionKey(context, explicitSession)
  const existing = cdpConnections.get(key)
  if (existing && existing.isOpen) { touchLocalBrowser(key); return existing }
  let endpoint = resolveCdpEndpoint()
  if (!endpoint || opts.realProfile) {
    // auto-launch the local/cloud browser (adapted from Hermes browser.launcher; disable via browser.auto_launch: false)
    if (browserConfig.autoLaunch === false) {
      throw new Error(
        "No CDP endpoint is available and browser.auto_launch is disabled. Start Chrome with --remote-debugging-port and connect via /browser connect <url> (TUI), " +
        'or set browser.cdp_url in config.yaml to the ws://... webSocketDebuggerUrl (from http://127.0.0.1:9222/json/version), or env BROWSER_CDP_URL.',
      )
    }
    try {
      endpoint = await ensureLocalBrowser(key, opts)
    } catch (e) {
      throw new Error(`browser auto-launch failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  if (!endpoint.startsWith('ws://') && !endpoint.startsWith('wss://')) {
    throw new Error(`CDP endpoint is not a WebSocket URL: ${endpoint}. Expected ws://... or wss://...`)
  }
  const conn = await CdpClient.connect(endpoint, timeoutMs)
  cdpConnections.set(key, conn)
  touchLocalBrowser(key)
  return conn
}

async function attachTargetSession(conn: CdpClient, targetId: string, timeoutMs: number): Promise<string> {
  const cached = conn.targetSessions.get(targetId)
  if (cached) return cached
  const attached = (await conn.call('Target.attachToTarget', { targetId, flatten: true }, undefined, timeoutMs)) as { sessionId?: string }
  if (!attached?.sessionId) throw new Error('Target.attachToTarget did not return a sessionId')
  conn.targetSessions.set(targetId, attached.sessionId)
  conn.sessionTargets.set(attached.sessionId, targetId)
  // enable the Page domain to receive Page.javascriptDialogOpening/Closed (browser_dialog's supervisor queue depends on it)
  try { await conn.call('Page.enable', {}, attached.sessionId, Math.min(timeoutMs, 5000)) } catch { /* non-fatal */ }
  return attached.sessionId
}

async function cdpCall(conn: CdpClient, method: string, params: Record<string, unknown>, targetId: string | undefined, timeoutMs: number): Promise<unknown> {
  if (!targetId) return conn.call(method, params, undefined, timeoutMs)
  let sid = await attachTargetSession(conn, targetId, timeoutMs)
  try {
    return await conn.call(method, params, sid, timeoutMs)
  } catch (e) {
    const msg = String((e as Error)?.message ?? e)
    // re-attach once after the session is destroyed by the browser/navigation (supervisor semantics)
    if (/session|attached|detached|target closed/i.test(msg)) {
      conn.targetSessions.delete(targetId); conn.sessionTargets.delete(sid)
      sid = await attachTargetSession(conn, targetId, timeoutMs)
      return await conn.call(method, params, sid, timeoutMs)
    }
    throw e
  }
}

function clampTimeout(value: unknown, def: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : def
  return Math.max(min, Math.min(Math.floor(n), max))
}

// ---------------------------------------------------------------------------
// browser_exec engine: Python helper execution + CDP RPC
// ---------------------------------------------------------------------------

const RPC_PREFIX = '#DEAPTH_RPC#'

interface ExecState {
  key: string
  conn: CdpClient
  targetId?: string
  pageSessionId?: string
  enabledSessions: Set<string>
  workspace: string
  screenshots: string[]
}

const execStates = new Map<string, ExecState>()

function shortTag(key: string): string {
  const cleaned = String(key ?? '').replace(/[^A-Za-z0-9]/g, '')
  return cleaned.slice(-8) || 'sess'
}

function browserWorkspace(context: ToolExecutionContext, key: string): string {
  const fromEnv = process.env.BH_AGENT_WORKSPACE?.trim()
  if (fromEnv) return fromEnv
  // unified artifact area: workspaceDir/artifacts/browser/<session>; uses the default workspace's artifacts when no artifactDir is provided
  const base = context.artifactDir ?? join(process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth'), 'workspace', 'default', 'artifacts')
  const safe = key.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 48) || 'default'
  const dir = join(base, 'browser', safe)
  try { mkdirSync(dir, { recursive: true }) } catch { /* ignore */ }
  return dir
}

const HELPER_PY = `# Auto-generated by deapth browser_exec. Functions here are auto-imported into every call.
def new_tab(url=None):
    """Open a new tab (use for the FIRST navigation) and return its info."""
    return _rpc('new_tab', url=url)

def goto_url(url):
    """Navigate the current tab to url."""
    return _rpc('goto_url', url=url)

def wait_for_load(timeout=30):
    """Wait until the page reports readyState complete/interactive."""
    return _rpc('wait_for_load', timeout=timeout)

def page_info():
    """Summarize the current page: url/title/readyState/text excerpt/tabs."""
    return _rpc('page_info')

def js(expr):
    """Evaluate a JavaScript expression in the current page and return its value."""
    return _rpc('js', expr=expr)

def fill_input(selector, text):
    """Set an input/textarea/contenteditable value (native setter + input/change events)."""
    return _rpc('fill_input', selector=selector, text=text)

def click_at_xy(x, y):
    """Click viewport coordinates with a real mouse event."""
    return _rpc('click_at_xy', x=x, y=y)

def capture_screenshot(path=None):
    """Capture a PNG screenshot to the workspace (or path), print and return the path."""
    p = _rpc('capture_screenshot', path=path)
    print(p)
    return p

def cdp(method, **kwargs):
    """Raw Chrome DevTools Protocol call (current tab session; Target.*/Browser.* are browser-level)."""
    return _rpc('cdp', method=method, params=kwargs)

def ensure_real_tab():
    """Recover from a stale/closed/internal tab (creates about:blank when needed)."""
    return _rpc('ensure_real_tab')

def switch_tab(tab_id):
    """Switch the active tab to a targetId from tabs()."""
    return _rpc('switch_tab', tab_id=tab_id)

def tabs():
    """List open page tabs (targetId/title/url)."""
    return _rpc('tabs')
`

const RUNNER_PY = `import sys, json, os
RPC_PREFIX = ${JSON.stringify(RPC_PREFIX)}

def _rpc(op, **kwargs):
    sys.stdout.write(RPC_PREFIX + json.dumps({"op": op, "kwargs": kwargs}) + "\\n")
    sys.stdout.flush()
    line = sys.stdin.readline()
    if not line:
        raise RuntimeError("deapth browser RPC channel closed")
    rep = json.loads(line)
    if isinstance(rep, dict) and rep.get("error"):
        raise RuntimeError(str(rep["error"]))
    return rep.get("result") if isinstance(rep, dict) else rep

g = {"__name__": "__main__", "_rpc": _rpc, "print": print}
helper_path = os.environ.get("DEAPTH_BROWSER_HELPERS", "")
if helper_path and os.path.exists(helper_path):
    with open(helper_path, encoding="utf-8") as f:
        exec(compile(f.read(), helper_path, "exec"), g)
code_path = sys.argv[1]
with open(code_path, encoding="utf-8") as f:
    exec(compile(f.read(), code_path, "exec"), g)
`

function ensurePython(): void {
  const r = spawnSync('python3', ['--version'], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error('python3 is required for browser_exec (helper runtime executes Python code) but was not found in PATH')
}

async function ensureExecState(context: ToolExecutionContext, explicitSession: string, timeoutMs: number, opts: { realProfile?: boolean } = {}): Promise<ExecState> {
  const key = sessionKey(context, explicitSession)
  let st = execStates.get(key)
  const conn = await getConnection(context, explicitSession, timeoutMs, opts)
  if (!st || st.conn !== conn || !st.conn.isOpen) {
    st = { key, conn, enabledSessions: new Set(), workspace: browserWorkspace(context, key), screenshots: [] }
    execStates.set(key, st)
  }
  return st
}

async function attachPage(st: ExecState): Promise<string> {
  if (!st.targetId) {
    const created = (await st.conn.call('Target.createTarget', { url: 'about:blank' })) as { targetId?: string }
    if (!created?.targetId) throw new Error('Target.createTarget returned no targetId')
    st.targetId = created.targetId
    st.pageSessionId = undefined
  }
  if (st.pageSessionId && st.enabledSessions.has(st.pageSessionId)) return st.pageSessionId
  const attached = (await st.conn.call('Target.attachToTarget', { targetId: st.targetId, flatten: true })) as { sessionId?: string }
  if (!attached?.sessionId) throw new Error(`cannot attach to tab ${st.targetId}`)
  st.pageSessionId = attached.sessionId
  st.conn.sessionTargets.set(attached.sessionId, st.targetId)
  try { await st.conn.call('Page.enable', {}, attached.sessionId) } catch { /* ignore */ }
  st.enabledSessions.add(attached.sessionId)
  return attached.sessionId
}

async function pageEval(st: ExecState, expression: string, timeoutMs = 30_000): Promise<unknown> {
  const sid = await attachPage(st)
  const r = (await st.conn.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }, sid, timeoutMs)) as {
    result?: { value?: unknown }
    exceptionDetails?: { text?: string; exception?: { description?: string } }
  }
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'JS evaluation failed')
  }
  return r.result?.value
}

async function browserTabs(st: ExecState): Promise<Array<{ targetId: string; title: string; url: string }>> {
  const r = (await st.conn.call('Target.getTargets', {})) as { targetInfos?: Array<{ targetId: string; type: string; title?: string; url?: string }> }
  return (r.targetInfos ?? []).filter((t) => t.type === 'page').map((t) => ({ targetId: t.targetId, title: t.title ?? '', url: t.url ?? '' }))
}

async function execRpc(st: ExecState, op: string, kw: Record<string, unknown>): Promise<unknown> {
  switch (op) {
    case 'new_tab': {
      const url = typeof kw.url === 'string' && kw.url ? kw.url : 'about:blank'
      const created = (await st.conn.call('Target.createTarget', { url })) as { targetId?: string }
      if (!created?.targetId) throw new Error('Target.createTarget returned no targetId')
      st.targetId = created.targetId
      st.pageSessionId = undefined
      await attachPage(st)
      return { targetId: st.targetId, url }
    }
    case 'goto_url': {
      const url = String(kw.url ?? '')
      if (!url) throw new Error('goto_url requires url')
      const sid = await attachPage(st)
      const r = await st.conn.call('Page.navigate', { url }, sid)
      return r ?? { url }
    }
    case 'wait_for_load': {
      const timeout = Math.min(120, Math.max(1, Number(kw.timeout ?? 30) || 30))
      const end = Date.now() + timeout * 1000
      let state = 'loading'
      while (Date.now() < end) {
        try {
          state = String(await pageEval(st, 'document.readyState', 5000))
          if (state === 'complete' || state === 'interactive') return { readyState: state }
        } catch { /* navigation may be in flight */ }
        await new Promise((r) => setTimeout(r, 200))
      }
      return { readyState: state, timed_out: true }
    }
    case 'page_info': {
      await attachPage(st)
      const info = await pageEval(st, `JSON.stringify({url: location.href, title: document.title, readyState: document.readyState, text: (document.body ? document.body.innerText : '').slice(0, 3000)})`)
      let parsed: Record<string, unknown> = {}
      try { parsed = JSON.parse(String(info ?? '{}')) as Record<string, unknown> } catch { /* ignore */ }
      return { ...parsed, tabs: await browserTabs(st) }
    }
    case 'js': {
      const expr = String(kw.expr ?? kw.expression ?? '')
      if (!expr) throw new Error('js requires expr')
      const val = await pageEval(st, expr)
      return val === undefined ? null : val
    }
    case 'fill_input': {
      const selector = String(kw.selector ?? '')
      const text = String(kw.text ?? '')
      if (!selector) throw new Error('fill_input requires selector')
      const expr = `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { ok: false, error: 'element not found: ' + ${JSON.stringify(selector)} };
        el.focus();
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'INPUT' ? HTMLInputElement.prototype : null;
        const setter = proto && Object.getOwnPropertyDescriptor(proto, 'value') && Object.getOwnPropertyDescriptor(proto, 'value').set;
        const value = ${JSON.stringify(text)};
        if (el.isContentEditable) { el.textContent = value; }
        else if (setter) { setter.call(el, value); }
        else { el.value = value; }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, tag: el.tagName };
      })()`
      const r = (await pageEval(st, expr)) as { ok?: boolean; error?: string; tag?: string }
      if (!r?.ok) throw new Error(r?.error ?? 'fill_input failed')
      return r
    }
    case 'click_at_xy': {
      const x = Number(kw.x)
      const y = Number(kw.y)
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('click_at_xy requires numeric x, y')
      const sid = await attachPage(st)
      await st.conn.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, sid)
      await st.conn.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, sid)
      await st.conn.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, sid)
      return { clicked: [x, y] }
    }
    case 'capture_screenshot': {
      const sid = await attachPage(st)
      const shot = (await st.conn.call('Page.captureScreenshot', { format: 'png' }, sid)) as { data?: string }
      if (!shot?.data) throw new Error('Page.captureScreenshot returned no data')
      const tag = shortTag(st.key)
      const autoName = `shot-${tag}-${Date.now()}.png`
      const requested = typeof kw.path === 'string' && kw.path.trim() ? kw.path.trim() : autoName
      let file = resolve(st.workspace, requested)
      if (!(typeof kw.path === 'string' && kw.path.trim())) {
        let n = 2
        while (existsSync(file) && n < 500) file = resolve(st.workspace, autoName.replace(/\.png$/, `-${n++}.png`))
      }
      mkdirSync(resolve(file, '..'), { recursive: true })
      writeFileSync(file, Buffer.from(shot.data, 'base64'), { flag: typeof kw.path === 'string' && kw.path.trim() ? 'w' : 'wx' })
      if (!st.screenshots.includes(file)) st.screenshots.push(file)
      return file
    }
    case 'cdp': {
      const method = String(kw.method ?? '')
      const params = (kw.params && typeof kw.params === 'object' ? kw.params : {}) as Record<string, unknown>
      if (!method) throw new Error('cdp requires method')
      if (method.startsWith('Target.') || method.startsWith('Browser.') || method.startsWith('Storage.')) {
        return await st.conn.call(method, params)
      }
      const sid = await attachPage(st)
      return await st.conn.call(method, params, sid)
    }
    case 'ensure_real_tab': {
      const tabs = await browserTabs(st)
      const cur = tabs.find((t) => t.targetId === st.targetId && !t.url.startsWith('devtools://'))
      if (cur) {
        await attachPage(st)
        return cur
      }
      const created = (await st.conn.call('Target.createTarget', { url: 'about:blank' })) as { targetId?: string }
      if (!created?.targetId) throw new Error('Target.createTarget returned no targetId')
      st.targetId = created.targetId
      st.pageSessionId = undefined
      await attachPage(st)
      return { targetId: st.targetId, title: '', url: 'about:blank' }
    }
    case 'switch_tab': {
      const id = String(kw.tab_id ?? kw.tabId ?? '')
      if (!id) throw new Error('switch_tab requires tab_id')
      const tabs = await browserTabs(st)
      if (!tabs.some((t) => t.targetId === id)) throw new Error(`tab ${id} not found (tabs: ${tabs.map((t) => t.targetId).join(', ')})`)
      st.targetId = id
      st.pageSessionId = undefined
      await attachPage(st)
      return tabs.find((t) => t.targetId === id)
    }
    case 'tabs':
      return await browserTabs(st)
    default:
      throw new Error(`unknown browser helper RPC op '${op}'`)
  }
}

async function runPythonBrowserCode(
  st: ExecState,
  code: string,
  timeoutS: number,
): Promise<{ ok: boolean; result: string; error?: string; workspace: string }> {
  ensurePython()
  mkdirSync(st.workspace, { recursive: true })
  const helpersPath = join(st.workspace, 'agent_helpers.py')
  try { if (!existsSync(helpersPath)) writeFileSync(helpersPath, HELPER_PY, 'utf8') } catch { /* ignore */ }
  const runnerPath = join(st.workspace, '.deapth_browser_runner.py')
  writeFileSync(runnerPath, RUNNER_PY, 'utf8')
  const codePath = join(st.workspace, `.deapth_call_${Date.now().toString(36)}.py`)
  writeFileSync(codePath, code, 'utf8')

  const sub = activeSubprocess()
  if (!sub) return { ok: false, error: 'browser_exec requires active ctx.subprocess', result: '', workspace: st.workspace }
  const child = sub.spawn({
    command: 'python3', args: ['-u', runnerPath, codePath],
    cwd: st.workspace,
    env: { BH_AGENT_WORKSPACE: st.workspace, DEAPTH_BROWSER_HELPERS: helpersPath },
    envMode: 'inherit', stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', windowsHide: true,
    meta: { service: 'browser-exec' },
  })
  const out: string[] = []
  let errOut = ''
  let timedOut = false
  let rpcQueue: Promise<void> = Promise.resolve()
  const rl = createInterface({ input: child.stdout as NodeJS.ReadableStream })
  rl.on('line', (line) => {
    if (line.startsWith(RPC_PREFIX)) {
      let req: { op?: string; kwargs?: Record<string, unknown> }
      try { req = JSON.parse(line.slice(RPC_PREFIX.length)) as typeof req } catch { req = {} }
      rpcQueue = rpcQueue.then(async () => {
        try {
          const result = await execRpc(st, String(req.op ?? ''), req.kwargs ?? {})
          try { child.stdin?.write(JSON.stringify({ result: result ?? null }) + '\n') } catch { /* child gone */ }
        } catch (e) {
          try { child.stdin?.write(JSON.stringify({ error: String((e as Error)?.message ?? e) }) + '\n') } catch { /* ignore */ }
        }
      })
      return
    }
    out.push(line)
  })
  child.stderr?.on('data', (chunk: Buffer) => { errOut += chunk.toString('utf8'); if (errOut.length > 16_000) errOut = errOut.slice(-16_000) })
  const timer = setTimeout(() => {
    timedOut = true
    void child.terminate({ graceMs: 300 }).catch(() => {})
  }, timeoutS * 1000)
  const exit = await child.wait()
  clearTimeout(timer)
  await rpcQueue.catch(() => {})
  try { rl.close() } catch { /* ignore */ }
  try { child.stdin?.end() } catch { /* ignore */ }
  const result = out.join('\n')
  if (exit.error) return { ok: false, error: `browser_exec spawn error: ${exit.error}`, result, workspace: st.workspace }
  if (timedOut) return { ok: false, error: `browser_exec timed out after ${timeoutS}s`, result, workspace: st.workspace }
  if (exit.code !== 0) {
    return { ok: false, error: (errOut.trim() || `python exited with code ${exit.code}`).slice(-4000), result, workspace: st.workspace }
  }
  return { ok: true, result, workspace: st.workspace }
}

// ---------------------------------------------------------------------------
// browser_exec tool
// ---------------------------------------------------------------------------

const BROWSER_EXEC_DESC =
  'Drive a real browser for JS pages, logins, forms and clicks. `code` runs as full Python (stdlib available); ' +
  'print(...) any data you need back. Start `code` with a one-line comment describing the step for the user in plain ' +
  'language, max 60 chars (e.g. `# Searching Amazon for paper towels`) — the UI shows it as the step label.\n\n' +
  'STATE: the browser session and workspace persist across calls; Python variables do NOT (fresh interpreter each call). ' +
  'The workspace dir is $BH_AGENT_WORKSPACE (also returned as `workspace`); functions defined in agent_helpers.py there ' +
  'are auto-imported into every call. For multi-item tasks append each batch to a JSON/CSV file in the workspace, then ' +
  'read it back and aggregate in code.\n\n' +
  'HELPERS (pre-imported): new_tab(url) opens/navigates; goto_url(url) navigates the current tab; wait_for_load() after ' +
  'navigation; page_info() summarizes the current page/url/title/readyState/text excerpt/tabs; js(expr) evaluates JS and ' +
  'returns the value; fill_input(selector, text) types into inputs; click_at_xy(x, y) clicks viewport coordinates; ' +
  'capture_screenshot() saves a PNG and prints the path; cdp("Domain.method", **kwargs) is raw CDP; ensure_real_tab() ' +
  'recovers from a stale tab; tabs()/switch_tab(id) manage tabs.'

function notImplemented(tool: string, detail: string) {
  return { success: false, error_type: 'not_implemented', tool, error: detail }
}

const browserExec: ToolDefinition = {
  name: 'browser_exec',
  description: BROWSER_EXEC_DESC,
  parameters: {
    type: 'object',
    properties: {
      code: { type: 'string', description: 'Python using the pre-imported browser helpers.' },
      session: { type: 'string', description: 'Named isolated browser session; reuse the same name; omit for the shared default session.' },
      timeout_s: { type: 'integer', default: 300, description: 'Max seconds to wait for the code to finish.', maximum: 1800 },
      local: { type: 'boolean', default: false, description: "Use the user's own local browser profile (real-profile browser) when enabled." },
    },
    required: ['code'],
  },
  serialOnly: true,
  maxResultSizeChars: 200_000,
  async execute(args, context) {
    const code = String((args as { code?: unknown }).code ?? '')
    const session = String((args as { session?: unknown }).session ?? '')
    if (!code.trim()) {
      return { ok: false, error: 'No code provided. Pass code that uses the pre-imported helpers, e.g. new_tab("https://example.com") then print(page_info()).' }
    }
    if (session && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(session)) {
      return { ok: false, error: `Invalid session name ${session}: use 1-64 letters, digits, dashes, or underscores.` }
    }
    const timeoutS = clampTimeout((args as { timeout_s?: unknown }).timeout_s, 300, 5, 1800)
    const gateBlock = await gateBrowserAction(
      'browser_exec',
      'browser_exec runs arbitrary Python code in a real browser (can log in, click, fill forms, submit).',
      context,
    )
    if (gateBlock) return { ok: false, error: gateBlock }
    try {
      const useLocal = (args as { local?: unknown }).local === true
      const st = await ensureExecState(context, session, timeoutS * 1000, { realProfile: useLocal })
      if (!st.targetId) await attachPage(st)
      st.screenshots = []
      const result = await runPythonBrowserCode(st, code, timeoutS)
      if (result && typeof result === 'object' && st.screenshots.length) (result as Record<string, unknown>).images = [...st.screenshots]
      const note = takeLauncherNote(st.key)
      if (note) return { ...result, ...(result.ok ? { note } : {}) }
      return result
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  },
}

// ---------------------------------------------------------------------------
// browser_cdp private-address/metadata guard (adapted from Hermes tools/browser_cdp_tool.py)
// ---------------------------------------------------------------------------
const CDP_DOCS_URL = 'https://chromedevtools.github.io/devtools-protocol/'
const CDP_PRIVATE_PAGE_ALLOWED = new Set([
  'Browser.getVersion', 'Target.getTargets', 'Target.attachToTarget', 'Target.detachFromTarget',
  'Target.createTarget', 'Target.activateTarget', 'Target.closeTarget',
  'Page.navigate', 'Page.reload', 'Page.stopLoading',
])
const CDP_NON_FETCHING = new Set([
  'Network.setBlockedURLs', 'Network.setRequestInterception', 'Fetch.enable',
  'Page.handleJavaScriptDialog', 'Network.setCookie', 'Network.setCookies', 'Network.deleteCookies', 'Storage.setCookies',
])
const METADATA_HOSTS = new Set(['metadata.google.internal', 'metadata', 'instance-data', '169.254.169.254', '100.100.100.200', 'fd00:ec2::254'])

function cdpUrlBlocked(raw: string): boolean {
  const u = raw.trim()
  if (!u) return false
  let parsed: URL
  try { parsed = new URL(u.startsWith('//') ? `https:${u}` : u) } catch { return /^file:|^data:/i.test(u) }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) return true
  if (METADATA_HOSTS.has(host)) return true
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host) ||
      /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(host) || /^100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\./.test(host) ||
      host === '::1' || host === '::' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true
  return false
}
function isMetadataUrl(raw: string): boolean {
  const u = raw.trim()
  try {
    const parsed = new URL(u.startsWith('//') ? `https:${u}` : u)
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    return METADATA_HOSTS.has(host) || host === '169.254.169.254' || host === '100.100.100.200'
  } catch { return METADATA_HOSTS.has(u.toLowerCase()) }
}
function cdpUrlLiterals(value: unknown, key = ''): string[] {
  if (typeof value === 'string') {
    const out: string[] = key === 'url' && value.trim() ? [value.trim()] : []
    for (const m of value.matchAll(/https?:\/\/[^\s)\]"'<>]+/gi)) out.push(m[0])
    for (const m of value.matchAll(/(?:^|[\s(='"])\/\/([a-z0-9.-]+\.[a-z]{2,}[^\s)\]"'<>]*)/gi)) out.push(`https://${m[1]}`)
    return out
  }
  if (Array.isArray(value)) return value.flatMap((v) => cdpUrlLiterals(v, key))
  if (value && typeof value === 'object') return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => cdpUrlLiterals(v, k))
  return []
}
function fetchedParamUrls(method: string, params: Record<string, unknown>): string[] {
  if (method.startsWith('Input.') || CDP_NON_FETCHING.has(method)) return []
  return [...new Set(cdpUrlLiterals(params))]
}
async function cdpPrivateGuard(conn: CdpClient, method: string, params: Record<string, unknown>, targetId: string | undefined, timeoutMs: number): Promise<string | null> {
  const literals = fetchedParamUrls(method, params)
  const metadata = literals.find((u) => isMetadataUrl(u))
  if (metadata) return `Blocked: CDP ${method} targets a cloud metadata endpoint (${metadata}).`
  if (method === 'Page.navigate') {
    const raw = String(params.url ?? '').trim()
    if (raw && cdpUrlBlocked(raw)) return `Blocked: CDP Page.navigate target is a private or internal address (${raw}).`
  } else if (method === 'Target.createTarget') {
    const raw = String(params.url ?? '').trim()
    if (raw && raw.toLowerCase() !== 'about:blank' && cdpUrlBlocked(raw)) return `Blocked: CDP Target.createTarget url is a private or internal address (${raw}).`
  } else if (method === 'Runtime.evaluate') {
    const expr = String(params.expression ?? '')
    const bad = [...expr.matchAll(/https?:\/\/[^\s)\]"'<>]+/gi)].map((m) => m[0]).find((u) => cdpUrlBlocked(u))
    if (bad) return `Blocked: CDP Runtime.evaluate expression targets a private or internal address (${bad}).`
  }
  const genericBad = literals.find((u) => /^https?:/i.test(u) && cdpUrlBlocked(u))
  if (genericBad) return `Blocked: CDP ${method} params target a private or internal address (${genericBad}).`
  if (CDP_PRIVATE_PAGE_ALLOWED.has(method) || method.startsWith('Input.') || CDP_NON_FETCHING.has(method)) return null
  try {
    const r = (await cdpCall(conn, 'Target.getTargets', {}, undefined, Math.min(timeoutMs, 5000))) as { targetInfos?: Array<{ targetId?: string; type?: string; url?: string }> }
    const infos = r?.targetInfos ?? []
    const acted = targetId ? infos.find((t) => t.targetId === targetId) : undefined
    const isOriginless = (u: string) => /^(about:|chrome:|chrome-untrusted:|chrome-search:|devtools:|edge:|brave:)/i.test(u)
    if (acted?.url) {
      if (acted.type === 'page' && !cdpUrlBlocked(acted.url)) return null
      if (cdpUrlBlocked(acted.url)) return `Blocked: page URL targets a private or internal address (${acted.url}). Raw CDP method ${method} could expose private page content or state.`
    }
    const badPage = infos.filter((t) => t.type === 'page').map((t) => String(t.url ?? '')).find((u) => u && !isOriginless(u) && cdpUrlBlocked(u))
    if (badPage) return `Blocked: page URL targets a private or internal address (${badPage}). Raw CDP method ${method} could expose private page content or state.`
    return null
  } catch {
    return `Blocked: could not read the browser's targets to verify that raw CDP method '${method}' cannot reach a private or internal page (fail-closed).`
  }
}

// CDP binary-result redaction exemptions (adapted from Hermes tools/browser_cdp_tool.py)
const CDP_ALWAYS_BINARY_PATHS: Record<string, string[]> = {
  'Page.captureScreenshot': ['data'], 'Page.printToPDF': ['data'], 'Network.streamResourceContent': ['bufferedData'],
  'HeadlessExperimental.beginFrame': ['screenshotData'], 'CacheStorage.requestCachedResponse': ['body'],
}
const CDP_FLAGGED_BINARY_PATHS: Record<string, string[]> = {
  'Network.getResponseBody': ['body'], 'Fetch.getResponseBody': ['body'], 'IO.read': ['data'], 'Network.getRequestPostData': ['postData'],
}
function redactCdpValue(value: unknown, path: string, always: Set<string>, flagged: Set<string>, parentBase64: boolean): unknown {
  if (typeof value === 'string') {
    if (always.has(path) || (flagged.has(path) && parentBase64)) return value
    return redactSensitiveText(value)
  }
  if (Array.isArray(value)) return value.map((v, i) => redactCdpValue(v, `${path}[${i}]`, always, flagged, false))
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    const isBase64 = obj.base64Encoded === true
    for (const [k, v] of Object.entries(obj)) {
      const p = path ? `${path}.${k}` : k
      out[k] = redactCdpValue(v, p, always, flagged, isBase64)
    }
    return out
  }
  return value
}
function redactCdpResult(method: string, result: unknown): unknown {
  const always = new Set(CDP_ALWAYS_BINARY_PATHS[method] ?? [])
  const flagged = new Set(CDP_FLAGGED_BINARY_PATHS[method] ?? [])
  return redactCdpValue(result, '', always, flagged, false)
}

// ---------------------------------------------------------------------------
// browser_cdp tool
// ---------------------------------------------------------------------------

const browserCdp: ToolDefinition = {
  name: 'browser_cdp',
  description:
    'Send a raw Chrome DevTools Protocol (CDP) command. Escape hatch for browser operations the other browser tools do not cover.\n\n' +
    '**Requires a reachable CDP endpoint** (browser.cdp_url / BROWSER_CDP_URL, /browser connect, or an auto-launched local/cloud browser).\n' +
    `**CDP method reference:** ${CDP_DOCS_URL} — look up a method's parameters/return shape with a docs tool.\n\n` +
    '**Common patterns:**\n' +
    "- List tabs: method='Target.getTargets', params={}\n" +
    "- Handle a native JS dialog: method='Page.handleJavaScriptDialog', params={'accept': true, 'promptText': ''}, target_id=<tabId>\n" +
    "- Get all cookies: method='Network.getAllCookies', params={}\n" +
    "- Eval in a specific tab: method='Runtime.evaluate', params={'expression': '...', 'returnByValue': true}, target_id=<tabId>\n" +
    "- Set viewport for a tab: method='Emulation.setDeviceMetricsOverride', params={'width': 1280, 'height': 720, 'deviceScaleFactor': 1, 'mobile': false}, target_id=<tabId>\n\n" +
    '**Usage rules:**\n' +
    '- Browser-level methods (Target.*, Browser.*, Storage.*): omit target_id and frame_id.\n' +
    '- Page-level methods (Page.*, Runtime.*, DOM.*, Emulation.*, Network.*): pass target_id from Target.getTargets.\n' +
    '- Cross-origin iframe (OOPIF, frame_id from Page.getFrameTree): pass frame_id; treated as the OOPIF target and attached over the live connection.\n' +
    '- Each stateless call (without frame_id) opens an independent session; event subscriptions do not persist between calls.\n' +
    '- Private/internal URLs and cloud metadata endpoints are blocked (SSRF guard, same policy as browser_exec); a page whose URL cannot be verified as public refuses page-reading methods (fail-closed).\n' +
    '- Errors include method + documentation url; pass timeout (seconds, 1-300) for long operations.',
  parameters: {
    type: 'object',
    properties: {
      method: { type: 'string', description: "CDP method name, e.g. 'Target.getTargets', 'Runtime.evaluate', 'Page.handleJavaScriptDialog'." },
      params: { type: 'object', properties: {}, additionalProperties: true, description: 'Method-specific parameters as a JSON object.' },
      target_id: { type: 'string', description: 'Optional target/tab ID from Target.getTargets (page-level methods). Mutually exclusive with frame_id.' },
      frame_id: { type: 'string', description: 'Optional OOPIF frame id from Page.getFrameTree (cross-origin iframe scope). Mutually exclusive with target_id.' },
      timeout: { type: 'number', default: 30, description: 'Timeout in seconds.', maximum: 300 },
      task_id: { type: 'string', description: 'Optional task/session id for the CDP supervisor (defaults to the current session).' },
    },
    required: ['method'],
  },
  serialOnly: false,
  maxResultSizeChars: 100_000,
  async execute(args, context) {
    const method = String((args as { method?: unknown }).method ?? '')
    if (!method) return { success: false, error: "'method' is required (e.g. 'Target.getTargets')", cdp_docs: CDP_DOCS_URL }
    let params = (args as { params?: unknown }).params
    if (params === undefined || params === null) params = {}
    if (typeof params !== 'object' || Array.isArray(params)) return { success: false, error: `'params' must be an object/dict, got ${typeof params}`, cdp_docs: CDP_DOCS_URL }
    const targetId = ((args as { target_id?: unknown }).target_id as string) || undefined
    const frameId = ((args as { frame_id?: unknown }).frame_id as string) || undefined
    if (targetId && frameId) return { success: false, error: 'target_id and frame_id are mutually exclusive', method, cdp_docs: CDP_DOCS_URL }
    const timeoutS = clampTimeout((args as { timeout?: unknown }).timeout, 30, 1, 300)
    const taskId = ((args as { task_id?: unknown }).task_id as string) || ''
    try {
      const conn = await getConnection(context, taskId, timeoutS * 1000)
      const effectiveTarget = frameId ?? targetId
      const blocked = await cdpPrivateGuard(conn, method, params as Record<string, unknown>, effectiveTarget, timeoutS * 1000)
      if (blocked) return { success: false, error: blocked, method, cdp_docs: CDP_DOCS_URL }
      const result = await cdpCall(conn, method, params as Record<string, unknown>, effectiveTarget, timeoutS * 1000)
      const payload: Record<string, unknown> = { success: true, method, result: redactCdpResult(method, result) }
      if (targetId) payload.target_id = targetId
      if (frameId) payload.frame_id = frameId
      return { __skipRedaction: true, content: JSON.stringify(payload) } as unknown
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      return { success: false, error: msg, method, cdp_docs: CDP_DOCS_URL }
    }
  },
}

// ---------------------------------------------------------------------------
// browser_dialog tool
// ---------------------------------------------------------------------------

const browserDialog: ToolDefinition = {
  name: 'browser_dialog',
  description:
    'Accept or dismiss a native JS dialog (alert/confirm/prompt) blocking the page.\n\n' +
    '**Workflow:** when a page is blocked by a native dialog the CDP supervisor captured, call this tool with action="accept" or "dismiss".\n' +
    '**Prompt dialogs:** pass prompt_text to supply the response string. Ignored for alert/confirm/beforeunload.\n' +
    'For beforeunload dialogs: accept allows the navigation, dismiss keeps the page.\n' +
    '**Multiple dialogs:** if more than one dialog is queued, pass dialog_id (the error lists the candidate ids).\n' +
    '**Availability:** requires a CDP supervisor (local browser / browser.cdp_url / browser_exec or browser_cdp attached).',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['accept', 'dismiss'], description: "'accept' clicks OK / returns prompt text. 'dismiss' clicks Cancel / returns null." },
      prompt_text: { type: 'string', description: "Response string for a prompt() dialog. Ignored for other types.", default: '' },
      dialog_id: { type: 'string', description: 'Specific dialog id when multiple are queued.' },
      task_id: { type: 'string', description: 'Optional task/session id for the CDP supervisor (defaults to the current session).' },
    },
    required: ['action'],
  },
  serialOnly: true,
  maxResultSizeChars: 10_000,
  async execute(args, context) {
    const action = String((args as { action?: unknown }).action ?? '')
    if (action !== 'accept' && action !== 'dismiss') return { success: false, error: "action must be 'accept' or 'dismiss'" }
    const promptText = String((args as { prompt_text?: unknown }).prompt_text ?? '')
    const dialogId = ((args as { dialog_id?: unknown }).dialog_id as string) || undefined
    const taskId = ((args as { task_id?: unknown }).task_id as string) || ''
    const supervisorConn = cdpConnections.get(sessionKey(context, taskId))
    const supervisorConns = supervisorConn && supervisorConn.isOpen ? [supervisorConn] : []
    try {
      let found: { conn: CdpClient; dlg: BrowserDialogRecord } | undefined
      for (const conn of (supervisorConns.length ? supervisorConns : [...cdpConnections.values()])) {
        if (!conn.isOpen) continue
        const dlg = dialogId ? conn.dialogs.find((d) => d.id === dialogId) : conn.dialogs[0]
        if (dlg) { found = { conn, dlg }; break }
      }
      if (!found) {
        if (!(supervisorConns.length ? supervisorConns : [...cdpConnections.values()]).some((c) => c.isOpen)) {
          return { success: false, error: 'No CDP supervisor is attached to this task: no browser session has been started yet. Call browser_exec, browser_cdp or /browser connect first.' }
        }
        const errors: string[] = []
        for (const conn of cdpConnections.values()) {
          if (!conn.isOpen) continue
          let targets: Array<{ targetId: string; type: string }> = []
          try {
            const r = (await conn.call('Target.getTargets', {})) as { targetInfos?: Array<{ targetId: string; type: string }> }
            targets = (r.targetInfos ?? []).filter((t) => t.type === 'page')
          } catch { continue }
          for (const t of targets) {
            try {
              const sid = await attachTargetSession(conn, t.targetId, 5000)
              await conn.call('Page.handleJavaScriptDialog', { accept: action === 'accept', promptText }, sid)
              return { success: true, action, target_id: t.targetId, dialog_type: 'unknown (handled via target probe)', dialog: { type: 'unknown', target_id: t.targetId } }
            } catch (e) {
              const msg = String((e as Error)?.message ?? e)
              if (!/no dialog/i.test(msg)) errors.push(msg)
            }
          }
        }
        const queued = [...cdpConnections.values()].flatMap((c) => c.dialogs.map((d) => d.id))
        return { success: false, error: `no pending JavaScript dialog is open${dialogId ? ` with id '${dialogId}'` : ''}${queued.length ? ` (queued: ${queued.join(', ')})` : ''}`, detail: errors.slice(0, 3) }
      }
      await found.conn.call('Page.handleJavaScriptDialog', { accept: action === 'accept', promptText }, found.dlg.sessionId)
      const idx = found.conn.dialogs.findIndex((d) => d.id === found!.dlg.id)
      if (idx >= 0) found.conn.dialogs.splice(idx, 1)
      return { success: true, action, dialog_id: found.dlg.id, dialog_type: found.dlg.type, message: found.dlg.message.slice(0, 200), dialog: { dialog_id: found.dlg.id, type: found.dlg.type, message: found.dlg.message.slice(0, 500), url: found.dlg.url, target_id: found.dlg.targetId } }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  },
}

// ---------------------------------------------------------------------------
// browser_vault tool (local encrypted vault + CDP injection; passwords never returned/echoed)
// ---------------------------------------------------------------------------

async function activePageState(context: ToolExecutionContext): Promise<ExecState> {
  return await ensureExecState(context, '', 30_000)
}

async function currentOrigin(st: ExecState): Promise<string> {
  const origin = await pageEval(st, 'location.origin')
  return normalizeOrigin(String(origin ?? ''))
}

export interface VaultPromptRequest { action: 'save_login' | 'enter_code'; origin?: string; site?: string; hint?: string }
export type VaultPromptCallback = (req: VaultPromptRequest, context?: ToolExecutionContext) => Promise<{ value?: string } | null>
let vaultPromptCallback: VaultPromptCallback | null = null
export function setVaultPromptCallback(cb: VaultPromptCallback | null): void { vaultPromptCallback = cb }

const browserVault: ToolDefinition = {
  name: 'browser_vault',
  description:
    'Fill saved logins, 2FA codes, cards and addresses on the CURRENT browser page. Secrets never enter the conversation. ' +
    'Actions: list (saved entries as handles/metadata — no secrets); fill (handle: login writes identifier + password; ' +
    'refused unless the page origin matches the saved login origin); enter_code (a TOTP code from the saved login); ' +
    'unlock (local vault is always unlocked). Never type, ask for or repeat a password, card number, CVC or code yourself. ' +
    'save_login opens a masked prompt on the active TUI surface (identifier + password) and stores the entry bound to the current origin; in non-interactive CLI without prompt support it returns interactive_required.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['list', 'fill', 'save_login', 'enter_code', 'unlock'], description: 'Vault action: list saved entries, fill one, save a login, enter a 2FA code, or report local vault unlock state.' },
      handle: { type: 'string', description: 'fill / enter_code: a handle from list.' },
      backend: { type: 'string', enum: ['onepassword', 'bitwarden'], description: 'unlock only.' },
      label: { type: 'string', description: 'save_login only: short site name (default: the host).' },
      target: { type: 'string', enum: ['browser', 'preview'], description: "'browser' = the managed CDP browser; 'preview' = an isolated preview browser session (separate CDP session key 'preview')." },
    },
    required: ['action'],
  },
  serialOnly: true,
  maxResultSizeChars: 10_000,
  async execute(args, context) {
    const action = String((args as { action?: unknown }).action ?? '')
    const handle = String((args as { handle?: unknown }).handle ?? '')
    const backend = String((args as { backend?: unknown }).backend ?? '')
    const target = String((args as { target?: unknown }).target ?? 'browser')
    if (target !== 'browser' && target !== 'preview') return { success: false, error_type: 'invalid_target', error: "target must be 'browser' or 'preview'." }

    if (action === 'fill' || action === 'save_login' || action === 'enter_code') {
      const gateBlock = await gateBrowserAction('browser_vault', 'browser_vault fills/saves login credentials or 2FA codes into the current web page.', context)
      if (gateBlock) return { success: false, error: gateBlock }
    }

    try {
      if (action === 'list') {
        const localEntries = vaultList()
        const providerEntries: Array<Record<string, unknown>> = []
        for (const prov of listVaultProviders()) {
          try { if (prov.available && !prov.available()) continue; for (const e of (await prov.list?.()) ?? []) providerEntries.push({ ...e, provider: prov.id }) } catch { /* provider failure never breaks local list */ }
        }
        const entries = [...localEntries, ...providerEntries]
        return {
          success: true,
          action: 'list',
          entries,
          locked: listVaultProviders().filter((p) => { try { return p.available ? !p.available() : false } catch { return true } }).map((p) => p.id),
          ...(entries.length === 0 ? { hint: 'no saved vault entries — add one: deapth vault add login <handle> --origin https://example.com --username you' } : {}),
        }
      }
      if (action === 'unlock') {
        const prov = backend ? getVaultProvider(backend) : undefined
        if (prov) {
          try {
            if (prov.available && !prov.available()) return { success: false, error_type: 'unavailable', error: `vault provider '${prov.id}' is unavailable` }
            const r = await prov.unlock?.()
            return { success: true, action: 'unlock', backend: prov.id, ...(r && typeof r === 'object' ? { detail: r } : {}) }
          } catch (e) { return { success: false, error_type: 'provider_error', error: String((e as Error)?.message ?? e) } }
        }
        if (backend === 'onepassword' || backend === 'bitwarden') {
          return { success: false, error_type: 'unsupported', error: `external password manager backend '${backend}' is not integrated (no vault provider registered with id '${backend}'); deapth uses a local encrypted vault (${join(process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth'), 'vault')}) which is already unlocked.` }
        }
        return { success: true, action: 'unlock', backend: 'local', note: 'local vault is unlocked (encrypted with ~/.deapth/vault/key)' }
      }
      if (action === 'save_login') {
        if (!vaultPromptCallback) {
          return {
            success: false,
            error_type: 'interactive_required',
            error: 'save_login needs an interactive masked prompt (TUI). Add it yourself with: deapth vault add login <handle> --origin <url> --username <user>',
          }
        }
        let st: ExecState
        try { st = target === 'preview' ? await ensureExecState(context, 'preview', 30_000) : await activePageState(context) }
        catch (e) { return { success: false, error_type: 'supervisor_required', error: `save_login requires a supervised browser page: ${String((e as Error)?.message ?? e)}` } }
        let originNow = ''
        try { originNow = await currentOrigin(st) } catch { /* best-effort */ }
        const host = (() => { try { return new URL(originNow).hostname.replace(/^www\./, '') } catch { return 'site' } })()
        const site = String((args as { label?: unknown }).label ?? '') || host
        const res = await vaultPromptCallback({ action: 'save_login', origin: originNow, site, hint: `Save login for ${site}` }, context)
        const value = String(res?.value ?? '')
        if (!value) return { success: false, error_type: 'cancelled', error: 'save_login cancelled (empty identifier/password)' }
        let identifier = '', password = ''
        try { const parsed = JSON.parse(value) as { identifier?: string; password?: string }; identifier = String(parsed.identifier ?? ''); password = String(parsed.password ?? '') } catch { /* ignore */ }
        if (!identifier || !password) return { success: false, error_type: 'cancelled', error: 'save_login cancelled (empty identifier/password)' }
        if (!originNow) return { success: false, error_type: 'origin_unknown', error: 'cannot determine the current page origin; nothing saved' }
        const handle2 = host.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 40) || 'login'
        vaultAdd({ handle: handle2, kind: 'login', label: site, origin: originNow, identifier, password })
        identifier = ''; password = ''
        return { success: true, action: 'save_login', kind: 'login', origin: originNow, handle: handle2 }
      }
      if (action === 'fill' || action === 'enter_code') {
        if (!handle) return { success: false, error: `${action} requires 'handle' (from list)` }
        const item = vaultItem(handle)
        if (!item) return { success: false, error: `vault item '${handle}' not found (list entries with action='list')` }
        const st = target === 'preview' ? await ensureExecState(context, 'preview', 30_000) : await activePageState(context)
        if (action === 'enter_code' && item.kind !== 'login') {
          return { success: false, error_type: 'unsupported_kind', error: `enter_code only applies to login entries (handle '${handle}' is kind '${item.kind}')` }
        }
        if (item.kind === 'card' || item.kind === 'address') {
          const originNow = await currentOrigin(st)
          if (!item.origin) return { success: false, error_type: 'origin_unbound', error: `vault ${item.kind} '${handle}' has no bound origin; re-add it with --origin <url>` }
          if (normalizeOrigin(item.origin) !== originNow) return { success: false, error_type: 'origin_mismatch', error: `vault ${item.kind} '${handle}' is bound to ${item.origin}, current page origin is ${originNow || '(unknown)'}` }
        }
        if (item.kind === 'card') {
          const fields: Record<string, string> = { number: item.number, ...(item.exp ? { exp: item.exp } : {}), ...(item.cvc ? { cvc: item.cvc } : {}), ...(item.holder ? { holder: item.holder } : {}) }
          const expr = `(() => {
            const fields = ${JSON.stringify(fields)};
            const sel = {
              number: 'input[autocomplete="cc-number"], input[name*="card" i][name*="number" i], input[id*="card" i][id*="number" i], input[name*="ccnumber" i], input[name*="number" i]',
              exp: 'input[autocomplete="cc-exp"], input[name*="exp" i], input[id*="exp" i]',
              cvc: 'input[autocomplete="cc-csc"], input[name*="cvc" i], input[name*="cvv" i], input[id*="cvc" i], input[id*="cvv" i]',
              holder: 'input[autocomplete="cc-name"], input[name*="holder" i], input[id*="holder" i], input[name*="cardholder" i]',
            };
            const filled = [];
            const setVal = (el, v) => { el.focus(); const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set; if (setter) setter.call(el, v); else el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
            for (const [k, s] of Object.entries(sel)) {
              if (fields[k] === undefined || fields[k] === '') continue;
              const el = document.querySelector(s);
              if (el) { setVal(el, fields[k]); filled.push(k); }
            }
            return { filled };
          })()`
          const r = (await pageEval(st, expr)) as { filled?: string[] }
          if (!r?.filled?.length) return { success: false, error: 'no card inputs found on the current page' }
          let origin = ''
          try { origin = await currentOrigin(st) } catch { /* best-effort */ }
          return { success: true, action: 'fill', kind: 'card', ...(origin ? { origin } : {}), filled_fields: r.filled }
        }
        if (item.kind === 'address') {
          const fields: Record<string, string> = {
            name: item.name ?? '', line1: item.line1, line2: item.line2 ?? '', city: item.city ?? '', region: item.region ?? '', postal: item.postal ?? '', country: item.country ?? '',
          }
          const expr = `(() => {
            const fields = ${JSON.stringify(fields)};
            const sel = {
              name: 'input[autocomplete="name"], input[name="name"], input[name*="fullname" i]',
              line1: 'input[autocomplete="address-line1"], input[name*="address" i]:not([name*="2" i]), input[id*="address" i]:not([id*="2" i])',
              line2: 'input[autocomplete="address-line2"], input[name*="address2" i], input[id*="address2" i]',
              city: 'input[autocomplete="address-level2"], input[name*="city" i], input[id*="city" i]',
              region: 'input[autocomplete="address-level1"], input[name*="state" i], input[name*="province" i], input[id*="state" i]',
              postal: 'input[autocomplete="postal-code"], input[name*="zip" i], input[name*="postal" i], input[id*="zip" i]',
              country: 'input[autocomplete="country-name"], select[autocomplete="country-name"], select[name*="country" i], input[name*="country" i]',
            };
            const filled = [];
            const setVal = (el, v) => { el.focus(); const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype; const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set; if (setter) setter.call(el, v); else el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
            for (const [k, s] of Object.entries(sel)) {
              if (!fields[k]) continue;
              const el = document.querySelector(s);
              if (el) { setVal(el, fields[k]); filled.push(k); }
            }
            return { filled };
          })()`
          const r = (await pageEval(st, expr)) as { filled?: string[] }
          if (!r?.filled?.length) return { success: false, error: 'no address inputs found on the current page' }
          let origin = ''
          try { origin = await currentOrigin(st) } catch { /* best-effort */ }
          return { success: true, action: 'fill', kind: 'address', ...(origin ? { origin } : {}), filled_fields: r.filled }
        }
        const origin = await currentOrigin(st)
        const expected = normalizeOrigin(item.origin)
        if (!origin || origin !== expected) {
          return { success: false, error: `refused: page origin ${origin || '(unknown)'} does not match saved origin ${expected} for handle '${handle}'` }
        }
        if (action === 'enter_code') {
          let code = ''
          if (item.totp_secret) code = totpCode(item.totp_secret)
          else if (vaultPromptCallback) {
            const host = (() => { try { return new URL(origin).hostname.replace(/^www\./, '') } catch { return handle } })()
            const res = await vaultPromptCallback({ action: 'enter_code', origin, site: host, hint: `Enter the verification code for ${host}` }, context)
            code = String(res?.value ?? '').trim()
            if (!code) return { success: false, error_type: 'cancelled', error: 'enter_code cancelled' }
          } else return { success: false, error_type: 'interactive_required', error: `no TOTP secret saved for handle '${handle}' (and no interactive prompt available)` }
          const expr = `(() => {
            const sel = 'input[autocomplete="one-time-code"], input[name*="otp" i], input[id*="otp" i], input[name*="code" i], input[id*="code" i], input[maxlength="6"]';
            const el = document.querySelector(sel);
            if (!el) return { ok: false, error: 'no one-time-code input found on page' };
            el.focus();
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
            if (setter) setter.call(el, ${JSON.stringify(code)}); else el.value = ${JSON.stringify(code)};
            el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
            return { ok: true };
          })()`
          const r = (await pageEval(st, expr)) as { ok?: boolean; error?: string }
          if (!r?.ok) return { success: false, error: r?.error ?? 'failed to fill one-time code' }
          return { success: true, action: 'enter_code', kind: 'login', origin, filled_fields: ['code'] }
        }
        const identifier = item.identifier ?? ''
        const password = item.password
        const expr = `(() => {
          const idSel = 'input[autocomplete="username"], input[type="email"], input[name*="user" i], input[id*="user" i], input[name*="email" i], input[id*="email" i], input[type="text"]';
          const idEl = document.querySelector(idSel);
          const pwEl = document.querySelector('input[type="password"]');
          const out = [];
          const setVal = (el, v) => {
            el.focus();
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
            if (setter) setter.call(el, v); else el.value = v;
            el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
          };
          if (idEl && ${JSON.stringify(identifier)} !== '') { setVal(idEl, ${JSON.stringify(identifier)}); out.push('identifier'); }
          if (pwEl) { setVal(pwEl, ${JSON.stringify(password)}); out.push('password'); }
          return { ok: out.includes('password'), fields: out };
        })()`
        const r = (await pageEval(st, expr)) as { ok?: boolean; fields?: string[]; error?: string }
        if (!r || !Array.isArray(r.fields) || !r.fields.includes('password')) {
          return { success: false, error: 'no password input found on the current page' }
        }
        return { success: true, action: 'fill', kind: 'login', origin, filled_fields: r.fields, identifier_filled: r.fields.includes('identifier') }
      }
      return { success: false, error: `unknown action '${action}'; use list, fill, save_login, enter_code or unlock` }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  },
}

export const browserTools: ToolDefinition[] = [browserExec, browserCdp, browserDialog, browserVault]
export { localBrowserStatus, stopLocalBrowser }
export * from './vault.ts'
export default browserTools
