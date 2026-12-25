/**
 * Gateway extension RPC (methods adapted from Hermes tui_gateway within deapth's scope):
 * cron.* / mcp.servers.* / config.show / i18n.* / tools.list / toolsets.list /
 * session.history|context_breakdown|prune / prompt.cancel|history.* / learning.* /
 * plugins.manage / image|file|pdf attach / model.options|save_key|disconnect /
 * usage.bars / subagent.* / verification.status / rollback.list|diff / machine.facts|project.facts …
 *
 * Each handler returns {handled:false} to mean it's not this module's business (goes to the gateway default branch).
 */

import { resolveProtocol, normalizeProtocolBaseUrl, heuristicVisionSupport, modelSupportsVision } from '@deapth/llm'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, appendFileSync, statSync, unlinkSync, renameSync, rmSync, cpSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import '@deapth/execution-subprocess'
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'
import { homedir, cpus, totalmem, platform, arch, release } from 'node:os'
import { parse as parseYaml, parseDocument } from 'yaml'
import { safeUnzip, DEFAULT_MARKET_LIMITS } from '@deapth/skills'
import { TOOLSETS } from '@deapth/toolsets'
import { SessionId, SESSION_FORMAT_VERSION } from '@deapth/session'
import { Session as SessionImpl } from '@deapth/session-store'
import '@deapth/execution-shell'
import { createRequire } from 'node:module'
import { allocateArtifactPath, sessionTag } from '@deapth/paste'
import { getCuaDriverStatus, getCuaPermissionsStatus, installCuaDriverFromRepo, runCuaDriver, setCuaPreference, readCuaPreferences, getCuaAutostartStatus, syncCuaAutostart } from '@deapth/shared/computer-use'

/** First non-blank string: an empty config value (`api_key: ''`) must not mask key_env / env fallbacks. */
function firstNonEmpty(...vals: unknown[]): string {
  for (const v of vals) { const s = typeof v === 'string' ? v.trim() : ''; if (s) return s }
  return ''
}

export interface ExtraRpcBridge {
  ctx: any
  home: string
  currentSession: () => any
  ensureSession: (id?: string, meta?: Record<string, unknown>) => Promise<any>
  emitEvent: (type: string, payload: Record<string, unknown>, sid?: string) => void
  setConfigValue: (path: string[], value: string) => unknown
  patchConfig?: (path: string[], value: unknown) => unknown
  readConfig: () => Record<string, any>
  startSideTask?: (kind: 'background' | 'btw', prompt: string, parentSessionId?: string) => Promise<Record<string, unknown>>
  listSideTasks?: () => Record<string, unknown>[]
  cancelSideTask?: (taskId: string) => Promise<Record<string, unknown>>
}

const requireCjs = createRequire(import.meta.url)
type PngJsModule = { PNG: { sync: { read: (buf: Buffer) => { width: number; height: number; data: Buffer | Uint8Array } } } }
function loadPng(): PngJsModule | null {
  try { return requireCjs('pngjs') as PngJsModule } catch { return null }
}
function imageMimeOf(path: string): string | null {
  const p = path.toLowerCase()
  if (p.endsWith('.png')) return 'image/png'
  if (p.endsWith('.jpg') || p.endsWith('.jpeg')) return 'image/jpeg'
  if (p.endsWith('.gif')) return 'image/gif'
  if (p.endsWith('.webp')) return 'image/webp'
  return null
}
function pngDimensions(path: string): { width: number; height: number } | null {
  try {
    const m = loadPng(); if (!m) return null
    const png = m.PNG.sync.read(readFileSync(path))
    return { width: png.width, height: png.height }
  } catch { return null }
}
function renderPngUnicode(path: string, cols: number, maxRows: number): Record<string, unknown> {
  try {
    const m = loadPng()
    if (!m) return { mode: 'off' }
    const png = m.PNG.sync.read(readFileSync(path))
    const w = png.width, h = png.height
    if (!w || !h) return { mode: 'off' }
    const data = png.data
    const maxCols = Math.max(1, Math.min(160, Math.floor(cols || 40)))
    const rowBudget = Math.max(1, Math.min(80, Math.floor(maxRows || 16)))
    // one character cell = 2 pixels high (half-block char); scale proportionally to no more than cols x rowBudget
    const scale = Math.max(w / maxCols, h / (rowBudget * 2), 1)
    const outCols = Math.max(1, Math.ceil(w / scale))
    const outRows = Math.max(1, Math.ceil(h / scale / 2))
    const sample = (x: number, y: number): [number, number, number, number] => {
      const px = Math.max(0, Math.min(w - 1, Math.floor(x)))
      const py = Math.max(0, Math.min(h - 1, Math.floor(y)))
      const i = (py * w + px) * 4
      return [data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0, data[i + 3] ?? 0]
    }
    const cells: number[][][] = []
    const avgSample = (cx: number, py: number): [number, number, number, number] => {
      // horizontally average 2 samples near the cell center, vertically take the pixel-row center
      let r = 0, g = 0, b = 0, a = 0, n = 0
      for (const fx of [0.25, 0.75]) {
        const [pr, pg, pb, pa] = sample((cx + fx) * scale, py * scale + scale / 2)
        r += pr; g += pg; b += pb; a += pa; n++
      }
      return [Math.round(r / n), Math.round(g / n), Math.round(b / n), Math.round(a / n)]
    }
    for (let ry = 0; ry < outRows; ry++) {
      const row: number[][] = []
      for (let cx = 0; cx < outCols; cx++) {
        const [tr, tg, tb, ta] = avgSample(cx, ry * 2)
        const [br, bg, bb, ba] = avgSample(cx, ry * 2 + 1)
        row.push([tr, tg, tb, ta, br, bg, bb, ba])
      }
      cells.push(row)
    }
    return { mode: 'unicode', cols: outCols, rows: outRows, cells }
  } catch { return { mode: 'off' } }
}

export interface ExtraRpcOutcome {
  handled: boolean
  result?: unknown
  error?: { code: number; message: string }
}

const ok = (result: unknown): ExtraRpcOutcome => ({ handled: true, result })
const err = (message: string, code = -32602): ExtraRpcOutcome => ({ handled: true, error: { code, message } })

function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/api_key|api_keys|token|secret|password|authorization/i.test(k)) out[k] = v ? '[REDACTED]' : v
      else out[k] = redact(v)
    }
    return out
  }
  return value
}

const str = (a: Record<string, unknown>, k: string): string | undefined => (typeof a[k] === 'string' && (a[k] as string).trim() ? (a[k] as string).trim() : undefined)
const num = (a: Record<string, unknown>, k: string): number | undefined => (typeof a[k] === 'number' && Number.isFinite(a[k]) ? (a[k] as number) : undefined)


/**
 * List models for a provider according to its wire protocol (adapted from Hermes's per-protocol fetchers):
 * OpenAI-compatible → Bearer GET {base}/models; Anthropic → x-api-key + anthropic-version GET {base}/models;
 * Gemini → x-goog-api-key GET {base}/models (ids stripped of the "models/" prefix).
 */
async function listProviderModels(protocol: 'openai' | 'anthropic' | 'gemini', base: string, apiKey: string): Promise<{ ok: boolean; status: number; names: string[]; entries: any[]; error?: string }> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (protocol === 'anthropic') {
    if (apiKey) headers['x-api-key'] = apiKey
    headers['anthropic-version'] = '2023-06-01'
  } else if (protocol === 'gemini') {
    if (apiKey) headers['x-goog-api-key'] = apiKey
  } else if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`
  }
  const root = (normalizeProtocolBaseUrl(protocol, base) ?? base.replace(/\/+$/, ''))
  try {
    if (protocol === 'anthropic') {
      // Anthropic /v1/models is cursor-paginated (default page 20): follow has_more / last_id (Hermes fetch_models).
      const all: any[] = []
      let cursor: string | undefined
      let status = 200
      for (let page = 0; page < 5; page++) {
        const u = new URL(`${root}/models`)
        u.searchParams.set('limit', '1000')
        if (cursor) u.searchParams.set('after_id', cursor)
        const res = await fetch(u, { headers, signal: AbortSignal.timeout(9000) })
        status = res.status
        let body: any = null
        try { body = await res.json() } catch { /* non-json */ }
        if (!res.ok) {
          if (page === 0) return { ok: false, status: res.status, names: [], entries: [], error: `HTTP ${res.status} ${String(body?.error?.message ?? body?.message ?? '').slice(0, 200)}` }
          break
        }
        const data: any[] = Array.isArray(body?.data) ? body.data : []
        all.push(...data)
        if (body?.has_more && body?.last_id && String(body.last_id) !== cursor) { cursor = String(body.last_id); continue }
        break
      }
      const entries = all
      const names = [...new Set(entries.map((x: any) => String(x?.id ?? x?.name ?? '')).filter(Boolean))]
      return { ok: true, status, names, entries }
    }
    const url = protocol === 'gemini' ? `${root}/models?pageSize=1000` : `${root}/models`
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(9000) })
    let body: any = null
    try { body = await res.json() } catch { /* non-json */ }
    if (!res.ok) {
      return { ok: false, status: res.status, names: [], entries: [], error: `HTTP ${res.status} ${String(body?.error?.message ?? body?.message ?? '').slice(0, 200)}` }
    }
    const raw: any[] = protocol === 'gemini'
      ? (Array.isArray(body?.models) ? body.models : [])
      : (Array.isArray(body?.data) ? body.data : (Array.isArray(body?.models) ? body.models : []))
    const entries = protocol === 'gemini'
      ? raw.map((x: any) => ({ ...x, id: String(x?.name ?? x?.id ?? '').replace(/^models\//, '') }))
      : raw
    const names = [...new Set(entries.map((x: any) => String(x?.id ?? x?.name ?? '').replace(/^models\//, '')).filter(Boolean))]
    return { ok: true, status: res.status, names, entries }
  } catch (e) {
    return { ok: false, status: 0, names: [], entries: [], error: String((e as Error)?.message ?? e) }
  }
}

/**
 * models.dev catalog (adapted from Hermes `agent/models_dev.py`): context window, max output,
 * vision (input modalities) and reasoning flags for known providers. Cached on disk for 24h in
 * `~/.deapth/states/cache/models-dev.json`; silently unavailable offline → heuristics stay in charge.
 */
function modelsDevProviderId(slug: string, base: string): string {
  const s = slug.toLowerCase()
  const u = base.toLowerCase()
  if (s === 'anthropic' || s === 'claude' || u.includes('anthropic.com')) return 'anthropic'
  if (s === 'openai' || u.includes('api.openai.com')) return 'openai'
  if (s === 'gemini' || s === 'google' || s === 'vertex' || s === 'vertex-ai' || u.includes('googleapis.com')) return 'google'
  if (s === 'openrouter' || u.includes('openrouter.ai')) return 'openrouter'
  if (s === 'deepseek' || u.includes('deepseek.com')) return 'deepseek'
  if (s === 'groq' || u.includes('groq.com')) return 'groq'
  if (s === 'mistral' || u.includes('mistral.ai')) return 'mistral'
  if (s === 'xai' || u.includes('x.ai')) return 'xai'
  if (s === 'qwen' || s === 'dashscope' || u.includes('dashscope')) return 'alibaba'
  if (s === 'moonshot' || s === 'kimi' || u.includes('moonshot')) return 'moonshotai'
  return s || 'unknown'
}

const modelsDevMem: { at: number; data: Record<string, any> | null } = { at: 0, data: null }

async function loadModelsDevCatalog(): Promise<Record<string, any> | null> {
  const home = process.env.DEAPTH_HOME || join(homedir(), '.deapth')
  const cachePath = join(home, 'states', 'cache', 'models-dev.json')
  const now = Date.now()
  if (modelsDevMem.data && now - modelsDevMem.at < 60 * 60 * 1000) return modelsDevMem.data
  try {
    if (existsSync(cachePath) && now - statSync(cachePath).mtimeMs < 24 * 60 * 60 * 1000) {
      const data = JSON.parse(readFileSync(cachePath, 'utf8')) as Record<string, any>
      modelsDevMem.at = now; modelsDevMem.data = data
      return data
    }
  } catch { /* fall through to fetch */ }
  try {
    const res = await fetch('https://models.dev/api.json', { signal: AbortSignal.timeout(6000) })
    if (!res.ok) return modelsDevMem.data ?? null
    const data = await res.json() as Record<string, any>
    try { mkdirSync(join(home, 'states', 'cache'), { recursive: true }); writeFileSync(cachePath, JSON.stringify(data)) } catch { /* best effort */ }
    modelsDevMem.at = now; modelsDevMem.data = data
    return data
  } catch { return modelsDevMem.data ?? null }
}

async function modelsDevCaps(slug: string, base: string, model: string): Promise<{ vision?: boolean; context_length?: number; max_output_tokens?: number } | null> {
  const cat = await loadModelsDevCatalog()
  if (!cat) return null
  const pid = modelsDevProviderId(slug, base)
  const provider = cat[pid] ?? Object.values(cat).find((p: any) => String(p?.id ?? '').toLowerCase() === pid) as any
  const models = provider?.models
  if (!models || typeof models !== 'object') return null
  const want = model.toLowerCase()
  const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, '')
  let entry: any = models[model]
  if (!entry) {
    const key = Object.keys(models).find((k) => k.toLowerCase() === want || norm(k) === norm(want))
    if (key) entry = models[key]
  }
  if (!entry) return null
  const input: string[] = Array.isArray(entry?.modalities?.input) ? entry.modalities.input.map(String) : []
  const ctx = Number(entry?.limit?.context ?? 0)
  const out = Number(entry?.limit?.output ?? 0)
  return {
    ...(input.length ? { vision: input.some((x) => /image/i.test(x)) } : {}),
    ...(ctx > 0 ? { context_length: ctx } : {}),
    ...(out > 0 ? { max_output_tokens: out } : {}),
  }
}

function inferModelCaps(model: string, modelCfg: Record<string, any>, live?: any): { vision: boolean; context_length: number; max_output_tokens: number; visionSource: string; contextSource: string; outputSource: string } {
  const name = String(model || '').toLowerCase()
  const liveMods = Array.isArray(live?.architecture?.input_modalities) ? live.architecture.input_modalities.map(String) : (Array.isArray(live?.input_modalities) ? live.input_modalities.map(String) : [])
  const liveVision = liveMods.some((x: string) => /image|vision/i.test(x))
  const heuristicVision = heuristicVisionSupport(name)
  const visionCfg = typeof modelCfg?.vision === 'boolean' ? modelCfg.vision : undefined
  const vision = visionCfg ?? (live ? liveVision || heuristicVision : heuristicVision)
  const contextCfg = Number(modelCfg?.context_length)
  const liveContext = Number(live?.context_length ?? live?.context_window ?? live?.max_context_length)
  let ctx = 128000
  if (/gpt-4\.1|gpt-5|gemini|qwen4/.test(name)) ctx = 1000000
  else if (/claude/.test(name)) ctx = 200000
  else if (/qwen/.test(name)) ctx = 128000
  else if (/deepseek/.test(name)) ctx = 128000
  else if (/gpt-4o/.test(name)) ctx = 128000
  const context_length = Number.isFinite(contextCfg) && contextCfg > 0 ? contextCfg : (Number.isFinite(liveContext) && liveContext > 0 ? liveContext : ctx)
  const maxCfg = Number(modelCfg?.max_tokens)
  const liveMax = Number(live?.top_provider?.max_completion_tokens ?? live?.max_output_tokens ?? live?.max_completion_tokens)
  let maxOut = 8192
  if (/gemini/.test(name)) maxOut = 65536
  else if (/claude/.test(name)) maxOut = 64000
  else if (/gpt-4\.1/.test(name)) maxOut = 32768
  else if (/gpt-4o|qwen|deepseek/.test(name)) maxOut = 8192
  const max_output_tokens = Number.isFinite(maxCfg) && maxCfg > 0 ? maxCfg : (Number.isFinite(liveMax) && liveMax > 0 ? liveMax : maxOut)
  return { vision, context_length, max_output_tokens, visionSource: visionCfg !== undefined ? 'config' : (Number.isFinite(liveMax) || liveVision ? 'provider' : 'heuristic'), contextSource: Number.isFinite(contextCfg) && contextCfg > 0 ? 'config' : (Number.isFinite(liveContext) && liveContext > 0 ? 'provider' : 'heuristic'), outputSource: Number.isFinite(maxCfg) && maxCfg > 0 ? 'config' : (Number.isFinite(liveMax) && liveMax > 0 ? 'provider' : 'heuristic') }
}

function readStoredCaps(pconf: any, model: string): Record<string, any> | null {
  try { const m = pconf?.model_capabilities; if (m && typeof m === 'object') { const c = m[model]; if (c && typeof c === 'object') return c } } catch { /* ignore */ }
  return null
}
function resolveCapsWithStored(model: string, pconf: any, live?: any) {
  const base = inferModelCaps(model, pconf, live)
  const stored = readStoredCaps(pconf, model)
  if (!stored) return base
  const hasCfgVision = typeof pconf?.vision === 'boolean'
  const hasCfgCtx = Number(pconf?.context_length) > 0
  const hasCfgMax = Number(pconf?.max_tokens) > 0
  const vision = hasCfgVision ? base.vision : (typeof stored.vision === 'boolean' ? stored.vision : base.vision)
  const context_length = hasCfgCtx ? base.context_length : (Number(stored.context_length) > 0 ? Number(stored.context_length) : base.context_length)
  const max_output_tokens = hasCfgMax ? base.max_output_tokens : (Number(stored.max_output_tokens ?? stored.max_tokens) > 0 ? Number(stored.max_output_tokens ?? stored.max_tokens) : base.max_output_tokens)
  return { ...base, vision, context_length, max_output_tokens, visionSource: hasCfgVision ? 'config' : 'stored', contextSource: hasCfgCtx ? 'config' : 'stored', outputSource: hasCfgMax ? 'config' : 'stored' }
}
function persistModelCaps(b: ExtraRpcBridge, cfg: any, slug: string, isMain: boolean, model: string, caps: { vision: boolean; context_length: number; max_output_tokens: number }): void {
  try {
    if (!b.patchConfig || !model) return
    const mainProvider = String(cfg.model?.provider ?? '')
    const active = isMain || slug === mainProvider
    const pconf = isMain ? (cfg.model ?? {}) : ((cfg.model_providers ?? {})[slug] ?? {})
    const prevMap = (pconf.model_capabilities && typeof pconf.model_capabilities === 'object') ? pconf.model_capabilities : {}
    const entry = { vision: caps.vision, context_length: caps.context_length, max_tokens: caps.max_output_tokens, max_output_tokens: caps.max_output_tokens, detected_at: Date.now() }
    const merged = { ...prevMap, [model]: entry }
    b.patchConfig(isMain ? ['model', 'model_capabilities'] : ['model_providers', slug, 'model_capabilities'], merged)
    if (active) {
      b.patchConfig(['model', 'context_length'], caps.context_length)
      b.patchConfig(['model', 'max_tokens'], caps.max_output_tokens)
      b.patchConfig(['model', 'vision'], caps.vision)
    }
  } catch { /* persistence best effort */ }
}
function setEnvForCaps(cfg: any, b: ExtraRpcBridge): void {
  // Delegate to gateway runtime apply via patchConfig side effect is not always triggered; set vision env directly for media tools.
  try {
    const slug = String(cfg.model?.provider ?? '')
    const pconf = (slug && cfg.model_providers?.[slug]) ? cfg.model_providers[slug] : (cfg.model || {})
    const model = String(cfg.model?.model ?? pconf.model ?? '')
    const keyEnv = String(pconf.key_env ?? cfg.model?.key_env ?? '').trim()
    const apiKey = firstNonEmpty(pconf.api_key, cfg.model?.api_key, keyEnv ? process.env[keyEnv] : '', process.env.DEAPTH_MODEL_API_KEY)
    const base = String(pconf.base_url ?? cfg.model?.base_url ?? '').trim()
    if (apiKey) process.env.DEAPTH_MODEL_API_KEY = apiKey
    if (base) process.env.DEAPTH_MODEL_BASE_URL = base
    if (model) process.env.DEAPTH_MODEL_NAME = model
    const capsActive = ((pconf?.model_capabilities && typeof pconf.model_capabilities === 'object' ? pconf.model_capabilities : {})[model])
      ?? ((cfg.model?.model_capabilities && typeof cfg.model.model_capabilities === 'object' ? cfg.model.model_capabilities : {})[model]) ?? {}
    const activeVision = typeof cfg.model?.vision === 'boolean' ? cfg.model.vision : (typeof capsActive.vision === 'boolean' ? capsActive.vision : undefined)
    let visionModel = modelSupportsVision(model, activeVision) ? model : ''
    let visBase = base, visKey = apiKey
    if (!visionModel) {
      const candidates: Array<[string, any]> = [[slug || 'default', pconf], ...Object.entries((cfg.model_providers ?? {}) as Record<string, any>)]
      outer: for (const [s2, pc] of candidates) {
        const map = pc?.model_capabilities && typeof pc.model_capabilities === 'object' ? pc.model_capabilities : {}
        for (const [m2, c] of Object.entries(map as Record<string, any>)) {
          if (c?.vision === true) { visionModel = m2; visBase = String(pc?.base_url ?? base ?? ''); visKey = firstNonEmpty(pc?.api_key, pc?.key_env ? process.env[String(pc.key_env)] : '', apiKey); break outer }
        }
      }
    }
    process.env.DEAPTH_MODEL_VISION = visionModel ? '1' : '0'
    if (visionModel) { process.env.DEAPTH_VISION_MODEL = visionModel; if (visBase) process.env.DEAPTH_VISION_BASE_URL = visBase; if (visKey) process.env.DEAPTH_VISION_API_KEY = visKey }
    else { delete process.env.DEAPTH_VISION_MODEL; delete process.env.DEAPTH_VISION_BASE_URL; delete process.env.DEAPTH_VISION_API_KEY }
  } catch { /* ignore */ }
}

function pluginSanitizeKey(raw: string): string {
  const s = String(raw ?? '').trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 64)
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(s) ? s : ''
}
function parsePluginManifestText(fileName: string, text: string): Record<string, any> | null {
  try { const v = /\.json$/i.test(fileName) ? JSON.parse(text) : parseYaml(text); return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : null } catch { return null }
}
function installPluginZipBuffer(b: ExtraRpcBridge, buf: Buffer, label = 'ZIP'): { installed: Array<{ name: string; kind: string; path: string; manifest: Record<string, any>; files: number }> } {
  if (!buf.length) throw new Error('empty zip')
  if (buf.length > 25 * 1024 * 1024) throw new Error('plugin zip too large (max 25 MB)')
  const files = safeUnzip(buf, { ...DEFAULT_MARKET_LIMITS, maxPackageBytes: 25 * 1024 * 1024, maxUncompressedBytes: 60 * 1024 * 1024, maxFiles: 1500 })
  const clean = files.map(f => ({ ...f, path: String(f.path).replace(/\\/g, '/').replace(/^\.\//, '') })).filter(f => f.path && !f.path.split('/').some(seg => seg === '__MACOSX' || seg === '.DS_Store' || seg === '.git'))
  const manifestPaths = clean.filter(f => /(^|\/)(plugin\.json|plugin\.ya?ml)$/i.test(f.path)).map(f => f.path)
  if (!manifestPaths.length) throw new Error(`no plugin manifest found in ${label} (plugin.json / plugin.yaml / plugin.yml)`)
  const rootsRaw = [...new Set(manifestPaths.map(p => { const idx = p.lastIndexOf('/'); return idx < 0 ? '' : p.slice(0, idx) }))]
  const effectiveRoots = rootsRaw.includes('') ? rootsRaw : rootsRaw
  const groups = effectiveRoots.map(root => {
    const own = clean.filter(f => {
      if (root === '') return true
      if (f.path !== `${root}/${f.path.slice(root.length + 1)}` && !f.path.startsWith(`${root}/`)) return false
      const deeper = effectiveRoots.some(r => r && r !== root && r.startsWith(`${root}/`) && (f.path.startsWith(`${r}/`)))
      return !deeper
    }).map(f => ({ ...f, path: root === '' ? f.path : f.path.slice(root.length + 1) }))
    return { root, files: own }
  })
  const rootDir = join(b.home, 'plugins')
  const uiRoot = join(rootDir, 'ui')
  const planned: Array<{ name: string; kind: 'gateway' | 'ui'; target: string; files: Array<{ path: string; data: Uint8Array }>; manifest: Record<string, any> }> = []
  const seen = new Set<string>()
  for (const g of groups) {
    const manifestFile = g.files.find(f => /\.(json|ya?ml)$/i.test(f.path) && /^plugin\.(json|ya?ml)$/i.test(f.path)) || g.files.find(f => /^plugin\.(json|ya?ml)$/i.test(f.path))
    // manifest is always at group root after slicing; locate it directly
    const mf = g.files.find(f => /^plugin\.(json|ya?ml)$/i.test(f.path))
    if (!mf) throw new Error(`plugin manifest missing at ${g.root || '(root)'}`)
    const text = new TextDecoder().decode(mf.data)
    const manifest = parsePluginManifestText(mf.path, text)
    if (!manifest) throw new Error(`invalid plugin manifest at ${g.root || '(root)'}/${mf.path}`)
    const segs = g.root ? g.root.split('/').filter(Boolean) : []
    const dirBase = segs.length ? segs[segs.length - 1]! : ''
    const isUi = (segs[0] === 'ui' && segs.length >= 2) || manifest.kind === 'ui' || manifest.ui === true
    if (isUi) {
      const id = pluginSanitizeKey(String(manifest.id ?? manifest.name ?? dirBase))
      if (!id) throw new Error(`invalid UI plugin id '${manifest.id ?? manifest.name ?? dirBase}'`)
      if (!g.files.some(f => f.path === 'plugin.json')) throw new Error(`UI plugin '${id}' requires plugin.json`)
      const key = `ui/${id}`
      if (seen.has(key)) throw new Error(`duplicate UI plugin in zip: ${id}`)
      if (existsSync(join(uiRoot, id))) throw new Error(`UI plugin '${id}' already installed`)
      seen.add(key)
      planned.push({ name: id, kind: 'ui', target: join(uiRoot, id), files: g.files, manifest })
    } else {
      const name = pluginSanitizeKey(String(manifest.name ?? dirBase))
      if (!name) throw new Error(`invalid plugin name '${manifest.name ?? dirBase}'`)
      const hasIndex = g.files.some(f => ['index.mjs', 'index.js', 'index.cjs'].includes(f.path))
      const entry = typeof manifest.entry === 'string' && manifest.entry.trim() ? g.files.some(f => f.path === manifest.entry.trim().replace(/^\.\//, '')) : hasIndex
      if (!entry) throw new Error(`plugin '${name}' has no entry module (entry or index.mjs/js/cjs)`)
      if (seen.has(name)) throw new Error(`duplicate plugin in zip: ${name}`)
      if (existsSync(join(rootDir, name))) throw new Error(`plugin '${name}' already installed`)
      seen.add(name)
      planned.push({ name, kind: 'gateway', target: join(rootDir, name), files: g.files, manifest })
    }
  }
  const tmp = join(rootDir, `.upload-${process.pid}-${Date.now().toString(36)}`)
  const installed: Array<{ name: string; kind: string; path: string; manifest: Record<string, any>; files: number }> = []
  try {
    mkdirSync(tmp, { recursive: true })
    for (const pl of planned) {
      const targetTmp = join(tmp, pl.kind === 'ui' ? 'ui' : 'gw', pl.name)
      for (const f of pl.files) {
        const rel = String(f.path).replace(/\\/g, '/')
        if (!rel || rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.includes('\u0000') || rel.split('/').some(seg => seg === '..' || seg === '')) throw new Error(`unsafe path in plugin zip: ${rel}`)
        const dest = join(targetTmp, rel)
        mkdirSync(join(dest, '..'), { recursive: true })
        writeFileSync(dest, Buffer.from(f.data))
      }
    }
    for (const pl of planned) {
      if (existsSync(pl.target)) throw new Error(`${pl.kind === 'ui' ? 'UI plugin' : 'plugin'} '${pl.name}' already installed`)
      mkdirSync(dirname(pl.target), { recursive: true })
      renameSync(join(tmp, pl.kind === 'ui' ? 'ui' : 'gw', pl.name), pl.target)
      installed.push({ name: pl.name, kind: pl.kind, path: pl.target, manifest: { name: pl.manifest.name ?? pl.name, version: pl.manifest.version, description: pl.manifest.description, kind: pl.manifest.kind }, files: pl.files.length })
    }
    try { b.emitEvent('plugins.changed', { reason: 'upload', count: installed.length }) } catch { /* ignore */ }
    return { installed }
  } catch (e) {
    for (const ins of installed) { try { rmSync(ins.path, { recursive: true, force: true }) } catch { /* ignore */ } }
    throw e
  } finally { try { rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ } }
}
function mcpSlugName(raw: string, fallback = 'mcp-server'): string {
  const s = String(raw ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+|[-_]+$/g, '').slice(0, 60)
  return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(s) ? s : fallback
}
function writeSecretEnvLocal(b: ExtraRpcBridge, name: string, value: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`invalid secret name ${name}`)
  if (/[\r\n]/.test(value)) throw new Error('secret value contains newline')
  const file = join(b.home, '.env')
  let lines: string[] = []
  try { lines = readFileSync(file, 'utf8').split(/\r?\n/).filter((l, i, arr) => !(i === arr.length - 1 && l === '')) } catch { lines = [] }
  const re = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`)
  const idx = lines.findIndex(l => re.test(l))
  const line = `${name}=${JSON.stringify(value)}`
  if (idx >= 0) lines[idx] = line; else lines.push(line)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 })
  try { process.env[name] = value } catch { /* ignore */ }
}
function parseMcpJsonEntries(input: unknown): Array<{ name: string; cfg: Record<string, any> }> {
  let obj: any = input
  if (typeof input === 'string') obj = JSON.parse(input)
  if (!obj || typeof obj !== 'object') throw new Error('MCP config must be a JSON object')
  if (Array.isArray(obj)) {
    return obj.map((x, i) => {
      if (!x || typeof x !== 'object') throw new Error(`entry ${i} must be an object`)
      const name = mcpSlugName(String(x.name ?? x.id ?? x.serverName ?? ''), '')
      if (!name) throw new Error(`entry ${i} requires a valid name (or serverName)`)
      return { name, cfg: x as Record<string, any> }
    })
  }
  const multi = obj.mcpServers ?? obj.servers
  if (multi && typeof multi === 'object' && !Array.isArray(multi)) {
    const out: Array<{ name: string; cfg: Record<string, any> }> = []
    for (const [k, v] of Object.entries(multi)) {
      if (!v || typeof v !== 'object') throw new Error(`server '${k}' config must be an object`)
      const name = mcpSlugName(k, '')
      if (!name) throw new Error(`invalid server name '${k}'`)
      out.push({ name, cfg: v as Record<string, any> })
    }
    return out
  }
  const looksSingle = obj.name || obj.command || obj.url || obj.type || obj.transport || obj.serverUrl
  if (looksSingle) {
    const name = mcpSlugName(String(obj.name ?? obj.id ?? obj.serverName ?? ''), '')
    const cfg = { ...obj }
    if (!name) {
      const derive = String(cfg.command ?? '').split(/[\\/]/).pop() || (cfg.url ? new URL(String(cfg.url)).hostname : '') || 'mcp-server'
      cfg.name = mcpSlugName(derive.replace(/^npx$|^uvx$/, 'mcp-server'))
      return [{ name: cfg.name, cfg }]
    }
    return [{ name, cfg }]
  }
  throw new Error('Unrecognized MCP JSON: use {"mcpServers": {...}}, a single {name, command|url} object, or an array of servers')
}
function normalizeMcpImport(b: ExtraRpcBridge, name: string, rawCfg: Record<string, any>): { target: Record<string, any>; kind: 'stdio' | 'http' | 'local' | 'remote'; auth: string[]; secrets: string[] } {
  const cfg = { ...rawCfg }
  const t = String(cfg.type ?? cfg.transport ?? '').trim().toLowerCase()
  const url = String(cfg.url ?? cfg.serverUrl ?? cfg.endpoint ?? '').trim()
  const command = String(cfg.command ?? cfg.cmd ?? '').trim()
  let headers: Record<string, string> = {}
  if (cfg.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers)) for (const [k, v] of Object.entries(cfg.headers)) { if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') headers[k] = String(v) }
  const secrets: string[] = []
  const auth: string[] = []
  const baseSecret = `MCP_${name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`
  const saveAuthHeader = (headerName: string, rawValue: string, isBearer: boolean) => {
    const v = rawValue.trim()
    if (!v) return
    if (/\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(v)) { headers[headerName] = v; auth.push(headerName.toLowerCase() === 'authorization' ? 'bearer' : 'header'); return }
    const secretName = `${baseSecret}_${headerName.toLowerCase() === 'authorization' ? 'TOKEN' : headerName.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`
    const token = isBearer ? v.replace(/^Bearer\s+/i, '') : v
    writeSecretEnvLocal(b, secretName, token)
    headers[headerName] = isBearer ? `Bearer \${${secretName}}` : `\${${secretName}}`
    secrets.push(secretName); auth.push(isBearer ? 'bearer' : 'header')
  }
  // explicit auth object / api key / token fields
  const explicitToken = typeof cfg.token === 'string' ? cfg.token : (typeof cfg.access_token === 'string' ? cfg.access_token : (typeof cfg.accessToken === 'string' ? cfg.accessToken : ''))
  const explicitApiKey = typeof cfg.api_key === 'string' ? cfg.api_key : (typeof cfg.apiKey === 'string' ? cfg.apiKey : '')
  if (explicitToken && !Object.keys(headers).some(k => k.toLowerCase() === 'authorization')) saveAuthHeader('Authorization', explicitToken, true)
  if (explicitApiKey && !Object.keys(headers).some(k => k.toLowerCase() === 'x-api-key' || k.toLowerCase() === 'authorization')) saveAuthHeader('X-API-Key', explicitApiKey, false)
  if (cfg.auth && typeof cfg.auth === 'object' && !Array.isArray(cfg.auth)) {
    const a = cfg.auth as Record<string, any>
    const tok = String(a.token ?? a.access_token ?? a.api_key ?? a.key ?? a.value ?? '').trim()
    if (tok) {
      const scheme = String(a.type ?? a.scheme ?? 'bearer').toLowerCase()
      if (scheme.includes('api') || scheme.includes('key')) saveAuthHeader(String(a.header ?? 'X-API-Key'), tok, false)
      else saveAuthHeader('Authorization', tok, true)
    }
  }
  for (const k of Object.keys(headers)) {
    const lk = k.toLowerCase()
    if (lk === 'authorization') saveAuthHeader('Authorization', headers[k]!, true)
    else if (lk === 'x-api-key' || lk === 'api-key' || lk === 'x-auth-token' || lk === 'token') saveAuthHeader(k, headers[k]!, false)
  }
  const target: Record<string, any> = {}
  if (url && (t === 'http' || t === 'sse' || t === 'remote' || t === 'http-sse' || !command)) target.url = url
  if (command && !target.url) target.command = command
  if (!target.url && !target.command) throw new Error(`server '${name}' needs url (http) or command (stdio/local)`)
  if (Array.isArray(cfg.args)) target.args = cfg.args.map(String)
  else if (typeof cfg.args === 'string' && cfg.args.trim()) target.args = cfg.args.trim().split(/\s+/)
  if (typeof cfg.cwd === 'string' && cfg.cwd.trim()) target.cwd = cfg.cwd.trim()
  if (Object.keys(headers).length) target.headers = headers
  if (cfg.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env)) { const env: Record<string, string> = {}; for (const [k, v] of Object.entries(cfg.env)) if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') env[k] = String(v); if (Object.keys(env).length) target.env = env }
  if (Array.isArray(cfg.env_keys)) target.env_keys = cfg.env_keys.map(String)
  if (cfg.auth === 'oauth' || cfg.auth === 'none') target.auth = cfg.auth
  else if (auth.includes('bearer') || auth.includes('header')) target.auth = 'none'
  if (typeof cfg.connect_timeout === 'number') target.connect_timeout = cfg.connect_timeout
  if (cfg.tools && typeof cfg.tools === 'object') target.tools = cfg.tools
  const kind: 'stdio' | 'http' | 'local' | 'remote' = t === 'local' ? 'local' : t === 'remote' ? 'remote' : (target.url ? 'http' : 'stdio')
  return { target, kind, auth, secrets, ...(cfg.enabled === false ? { disabled: true } : {}) } as { target: Record<string, any>; kind: 'stdio' | 'http' | 'local' | 'remote'; auth: string[]; secrets: string[] }
}
function pickCronInput(a: Record<string, unknown>): Record<string, unknown> {
  const keys = [
    'name', 'prompt', 'schedule', 'repeat', 'deliver', 'failure_deliver', 'wrap_response', 'skills', 'script',
    'monitor', 'no_agent', 'context_from', 'continuity', 'enabled_toolsets', 'workdir', 'timezone',
    'attach_to_session', 'catch_up', 'pinned', 'provider', 'model',
  ]
  const out: Record<string, unknown> = {}
  for (const k of keys) if (a[k] !== undefined) out[k] = a[k]
  return out
}

/** value-loading helper: event/meta copy (for branch, export). */
async function loadSourceSession(ctx: any, sid: string): Promise<{ header: any; events: any[] } | null> {
  const live = ctx.sessions?.get?.(sid)
  if (live) return { header: live.header, events: live.events() }
  try {
    const h = await ctx.sessionPersistence.open(sid, 'read')
    try { return await h.read() } finally { await h.close().catch(() => undefined) }
  } catch {
    return null
  }
}
function copyEvents(target: any, events: any[]): number {
  let n = 0
  for (const ev of events ?? []) {
    try {
      target.append(ev.type, ev.data, {
        ...(ev.startedAt !== undefined ? { startedAt: ev.startedAt } : {}),
        ...(ev.finishedAt !== undefined ? { finishedAt: ev.finishedAt } : {}),
        ...(ev.usage !== undefined ? { usage: ev.usage } : {}),
      })
      n++
    } catch { /* skip bad event */ }
  }
  return n
}
function renderTranscript(sessionId: string, events: any[]): string {
  const lines: string[] = [`# Session ${sessionId}`, '']
  for (const ev of events ?? []) {
    const d = (ev.data ?? {}) as Record<string, unknown>
    if (ev.type === 'user/message' && typeof d.content === 'string') lines.push('## User', '', d.content, '')
    else if (ev.type === 'assistant/message' && typeof d.content === 'string' && d.content.trim()) lines.push('## Assistant', '', d.content, '')
    else if (ev.type === 'assistant/thinking' && typeof d.content === 'string') lines.push('<details><summary>Thinking</summary>', '', d.content, '', '</details>', '')
    else if (ev.type === 'tool/result') {
      const content = String(d.content ?? '')
      lines.push(`### Tool ${String(d.name ?? '')}${d.isError ? ' (error)' : ''}`, '', '```', content.slice(0, 4000), '```', '')
    }
  }
  return lines.join('\n')
}
const META_FILE = (home: string) => join(home, 'sessions', 'meta.json')
function readSessionMeta(home: string): Record<string, { hidden?: boolean; archived?: boolean }> {
  try { return JSON.parse(readFileSync(META_FILE(home), 'utf8')) } catch { return {} }
}
function writeSessionMeta(home: string, meta: Record<string, unknown>): void {
  mkdirSync(dirname(META_FILE(home)), { recursive: true })
  writeFileSync(META_FILE(home), JSON.stringify(meta, null, 2), 'utf8')
}

export async function handleExtraRpc(b: ExtraRpcBridge, method: string, params: Record<string, unknown>): Promise<ExtraRpcOutcome> {
  const ctx = b.ctx
  switch (method) {
    // ── cron ────────────────────────────────────────────────────────
    case 'cron.manage': {
      if (!ctx.cron) return err('cron service unavailable', -32603)
      const action = String(params.action ?? 'list').toLowerCase()
      const jobId = str(params, 'job_id') ?? str(params, 'jobId') ?? ''
      switch (action) {
        case 'list': {
          const jobs = ctx.cron.listJobs().map((j: any) => ({ ...j, running: ctx.cron.isRunning(j.id) }))
          return ok({ ok: true, jobs })
        }
        case 'create': {
          const r = await ctx.cron.create(pickCronInput(params))
          return ok(r)
        }
        case 'update': {
          if (!jobId) return err('job_id is required for update')
          const r = await ctx.cron.update(jobId, pickCronInput(params))
          return ok(r)
        }
        case 'pause': {
          if (!jobId) return err('job_id is required for pause')
          return ok(await ctx.cron.pause(jobId))
        }
        case 'resume': {
          if (!jobId) return err('job_id is required for resume')
          return ok(await ctx.cron.resume(jobId))
        }
        case 'remove': {
          if (!jobId) return err('job_id is required for remove')
          return ok(await ctx.cron.remove(jobId))
        }
        case 'run': {
          if (!jobId) return err('job_id is required for run')
          return ok(await ctx.cron.runNow(jobId))
        }
        case 'cancel': {
          if (!jobId) return err('job_id is required for cancel')
          return ok(await ctx.cron.cancel(jobId))
        }
        case 'output': {
          const ref = jobId || str(params, 'job_name') || ''
          if (!ref) return err('job_id is required for output')
          const out = ctx.cron.latestOutput(ref)
          return ok({ ok: out !== null, job_id: ref, output: out ?? '' })
        }
        case 'history': {
          const limit = typeof params.limit === 'number' && params.limit > 0 ? Math.min(Math.trunc(params.limit), 200) : 20
          return ok({ ok: true, executions: ctx.cron.history({ ...(jobId ? { ref: jobId } : {}), limit }) })
        }
        default:
          return err(`unknown cron action '${action}'`)
      }
    }
    case 'profile.list': {
      const baseDir = process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth')
      const root = join(baseDir, 'profiles')
      const names = ['default']
      if (existsSync(root)) for (const e of readdirSync(root, { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'default') names.push(e.name)
      names.sort((a, b) => a === 'default' ? -1 : b === 'default' ? 1 : a.localeCompare(b))
      let active = process.env.DEAPTH_PROFILE?.trim() || 'default'
      try { const f = join(root, 'active.json'); if (!process.env.DEAPTH_PROFILE && existsSync(f)) { const raw = readFileSync(f, 'utf8').trim(); if (raw.startsWith('{')) active = String((JSON.parse(raw) as any).profile || 'default'); else if (raw) active = raw } } catch { /* default */ }
      return ok({ current: active, profiles: names.map(name => ({ name, active: name === active, home: name === 'default' ? baseDir : join(root, name) })) })
    }
    case 'profile.use':
    case 'profile.switch': {
      const name = (str(params, 'name') ?? str(params, 'profile') ?? '').trim()
      if (!name) return err('name is required')
      const baseDir = process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth')
      const root = join(baseDir, 'profiles')
      if (name !== 'default' && (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(name) || !existsSync(join(root, name)))) return err(`PROFILE_NOT_FOUND: profile '${name}' not found`, -32000)
      const file = join(root, 'active.json')
      try {
        mkdirSync(root, { recursive: true, mode: 0o700 })
        if (name === 'default') { try { unlinkSync(file) } catch { /* ignore */ } }
        else writeFileSync(file, JSON.stringify({ version: 1, profile: name }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
      } catch (e) { return err(String((e as Error)?.message ?? e), -32603) }
      return ok({ ok: true, profile: name, current: name, restart_required: true })
    }
    case 'profile.create': {
      const name = (str(params, 'name') ?? '').trim()
      if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(name) || ['default', 'local', 'profiles'].includes(name)) return err(`PROFILE_INVALID_NAME: invalid profile name '${name}'`, -32602)
      const baseDir = process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth')
      const dir = join(baseDir, 'profiles', name)
      if (existsSync(dir)) return err(`PROFILE_EXISTS: profile '${name}' already exists`, -32000)
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        const cloneFromRaw = String(params.clone_from ?? params.cloneFrom ?? 'default').trim() || 'default'
        const srcHome = cloneFromRaw === 'default' ? baseDir : join(baseDir, 'profiles', cloneFromRaw)
        const srcOk = cloneFromRaw === 'default' ? existsSync(baseDir) : existsSync(srcHome)
        if (cloneFromRaw !== 'none' && srcOk && srcHome !== dir) {
          // Copy reusable profile assets (not sessions/logs/states): config, skills, mcp, plugins.
          for (const item of ['config.yaml', 'skills', 'mcp', 'plugins', 'persona']) {
            const src = join(srcHome, item); if (!existsSync(src)) continue
            try { cpSync(src, join(dir, item), { recursive: true, force: true }) } catch { /* best effort per item */ }
          }
        }
        const cfgPath = join(dir, 'config.yaml'); if (!existsSync(cfgPath)) writeFileSync(cfgPath, '_config_version: 1\n', { encoding: 'utf8', mode: 0o600 })
        const p = params.persona && typeof params.persona === 'object' ? params.persona as Record<string, any> : null
        const markdownParam = typeof params.persona_markdown === 'string' ? params.persona_markdown.trim() : ''
        const section = (title: string, v: any) => { const t = String(v ?? '').trim(); return t ? `## ${title}\n\n${t}\n\n` : '' }
        let md = markdownParam
        if (!md && p) {
          const body = section('Identity', p.identity) + section('Soul', p.soul ?? p.tone) + section('Rules', p.rules ?? p.boundaries) + section('Tools', p.tools ?? p.responsibilities) + section('Extra Instructions', p.extra)
          if (body.trim()) md = `# Persona\n\n${body}`.trim() + '\n'
        }
        if (md) { mkdirSync(join(dir, 'persona'), { recursive: true, mode: 0o700 }); writeFileSync(join(dir, 'persona', 'persona.md'), md, { encoding: 'utf8', mode: 0o600 }) }
        return ok({ ok: true, profile: { name, active: false, home: dir, cloned_from: cloneFromRaw }, has_persona: Boolean(md), restart_required: true })
      } catch (e) { return err(String((e as Error)?.message ?? e), -32603) }
    }
    case 'profile.detail': {
      const name = (str(params, 'name') ?? str(params, 'profile') ?? '').trim()
      if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(name)) return err('invalid profile name', -32602)
      const baseDir = process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth')
      const home = name === 'default' ? baseDir : join(baseDir, 'profiles', name)
      if (!existsSync(home)) return err(`PROFILE_NOT_FOUND: profile '${name}' not found`, -32000)
      const listDirs = (d: string) => { try { return readdirSync(d, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name).sort() } catch { return [] } }
      const enabled = listDirs(join(home, 'skills'))
      const disabled = listDirs(join(home, 'skills-disabled'))
      let mcp: Array<{ name: string; enabled: boolean }> = []
      try { const raw = JSON.parse(readFileSync(join(home, 'mcp', 'servers.json'), 'utf8')) as Record<string, any>; const map = raw && typeof raw === 'object' && raw.servers && typeof raw.servers === 'object' ? raw.servers : raw; mcp = Object.entries(map || {}).map(([n, c]: [string, any]) => ({ name: n, enabled: c?.enabled !== false && c?.disabled !== true })) } catch { /* none */ }
      let persona = ''
      try { persona = readFileSync(join(home, 'persona', 'persona.md'), 'utf8') } catch { /* none */ }
      let cfgObj: Record<string, any> = {}
      try { cfgObj = (parseYaml(readFileSync(join(home, 'config.yaml'), 'utf8')) ?? {}) as Record<string, any> } catch { /* default */ }
      const enabledNames = new Set(Array.isArray(cfgObj?.plugins?.enabled) ? cfgObj.plugins.enabled.map(String) : [])
      const disabledNames = new Set(Array.isArray(cfgObj?.plugins?.disabled) ? cfgObj.plugins.disabled.map(String) : [])
      const pluginDirs = listDirs(join(home, 'plugins')).filter(x => x !== 'ui')
      const plugins = pluginDirs.map(n => {
        let manifest: Record<string, any> = {}
        for (const f of ['plugin.json', 'plugin.yaml', 'plugin.yml']) { try { const fp = join(home, 'plugins', n, f); if (existsSync(fp)) { manifest = (f.endsWith('.json') ? JSON.parse(readFileSync(fp, 'utf8')) : parseYaml(readFileSync(fp, 'utf8')) ?? {}) as Record<string, any>; break } } catch { /* next */ } }
        const nm = String(manifest.name || n)
        const kind = String(manifest.kind || 'standalone')
        const spell = [nm, n, `model-providers/${n}`]
        const disabled = spell.some(x => disabledNames.has(x))
        const explicitly = spell.some(x => enabledNames.has(x))
        const enabled = !disabled && (kind === 'model-provider' || explicitly)
        return { name: nm, dir: n, kind, enabled }
      })
      return ok({ ok: true, name, home, skills: { enabled, disabled }, mcp, plugins, persona, config_path: join(home, 'config.yaml') })
    }
    case 'profile.configure': {
      const name = (str(params, 'name') ?? str(params, 'profile') ?? '').trim()
      if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(name)) return err('invalid profile name', -32602)
      const baseDir = process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth')
      const home = name === 'default' ? baseDir : join(baseDir, 'profiles', name)
      if (!existsSync(home)) return err(`PROFILE_NOT_FOUND: profile '${name}' not found`, -32000)
      try {
        if (Array.isArray(params.skills_enabled)) {
          const wanted = new Set(params.skills_enabled.map(String))
          const skRoot = join(home, 'skills'); const disRoot = join(home, 'skills-disabled')
          const listDirs = (d: string) => { try { return readdirSync(d, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name) } catch { return [] } }
          const all = new Set([...listDirs(skRoot), ...listDirs(disRoot)])
          for (const sk of all) {
            const wantEnabled = wanted.has(sk)
            const from = wantEnabled ? join(disRoot, sk) : join(skRoot, sk)
            const to = wantEnabled ? join(skRoot, sk) : join(disRoot, sk)
            if (existsSync(from) && !existsSync(to)) { mkdirSync(dirname(to), { recursive: true }); renameSync(from, to) }
          }
        }
        if (params.mcp_enabled && typeof params.mcp_enabled === 'object') {
          const f = join(home, 'mcp', 'servers.json')
          if (existsSync(f)) {
            const raw = JSON.parse(readFileSync(f, 'utf8')) as Record<string, any>
            const map = raw && typeof raw === 'object' && raw.servers && typeof raw.servers === 'object' ? raw.servers : raw
            for (const [n, on] of Object.entries(params.mcp_enabled as Record<string, unknown>)) {
              if (map[n] && typeof map[n] === 'object') { map[n].enabled = Boolean(on); delete map[n].disabled }
            }
            writeFileSync(f, JSON.stringify(raw, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
          }
        }
        if (params.plugins_enabled && typeof params.plugins_enabled === 'object') {
          const cfgPath = join(home, 'config.yaml')
          let doc: any
          try { doc = parseDocument(existsSync(cfgPath) ? readFileSync(cfgPath, 'utf8') : '{}\n') } catch { doc = parseDocument('{}\n') }
          const cur = doc.toJS ? doc.toJS() as Record<string, any> : {}
          const en = new Set(Array.isArray(cur?.plugins?.enabled) ? cur.plugins.enabled.map(String) : [])
          let dis = new Set(Array.isArray(cur?.plugins?.disabled) ? cur.plugins.disabled.map(String) : [])
          const dirs: string[] = (() => { try { return readdirSync(join(home, 'plugins'), { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'ui').map(e => e.name) } catch { return [] } })()
          for (const dir of dirs) {
            const on = Boolean((params.plugins_enabled as Record<string, unknown>)[dir])
            let nm = dir
            for (const f of ['plugin.json', 'plugin.yaml', 'plugin.yml']) { try { const fp = join(home, 'plugins', dir, f); if (existsSync(fp)) { const m = (f.endsWith('.json') ? JSON.parse(readFileSync(fp, 'utf8')) : parseYaml(readFileSync(fp, 'utf8')) ?? {}) as Record<string, any>; if (m?.name) nm = String(m.name); break } } catch { /* next */ } }
            const spell = [dir, nm]
            for (const sp of spell) {
              if (on) { en.add(sp); dis.delete(sp) } else { dis.add(sp); en.delete(sp) }
            }
          }
          doc.setIn(['plugins', 'enabled'], [...en].sort() as never)
          doc.setIn(['plugins', 'disabled'], [...dis].sort() as never)
          writeFileSync(cfgPath, String(doc), { encoding: 'utf8', mode: 0o600 })
        }
        return ok({ ok: true, name, restart_required: true })
      } catch (e) { return err(String((e as Error)?.message ?? e), -32603) }
    }
    case 'profile.delete': {
      const name = (str(params, 'name') ?? str(params, 'profile') ?? '').trim()
      if (!name || name === 'default') return err('the default profile cannot be removed', -32602)
      const baseDir = process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth')
      const root = join(baseDir, 'profiles'); const dir = join(root, name)
      if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(name) || !existsSync(dir)) return err(`PROFILE_NOT_FOUND: profile '${name}' not found`, -32000)
      try {
        const activeFile = join(root, 'active.json')
        const cur = existsSync(activeFile) ? (() => { try { const raw = readFileSync(activeFile, 'utf8').trim(); return raw.startsWith('{') ? String(JSON.parse(raw).profile || 'default') : raw || 'default' } catch { return 'default' } })() : 'default'
        if (cur === name) return err('cannot remove the active profile; switch to another profile first', -32602)
        rmSync(dir, { recursive: true, force: true })
        return ok({ ok: true, profile: name })
      } catch (e) { return err(String((e as Error)?.message ?? e), -32603) }
    }
    case 'profile.rename': {
      const name = (str(params, 'name') ?? str(params, 'profile') ?? '').trim()
      const newName = (str(params, 'new_name') ?? str(params, 'newName') ?? '').trim()
      if (!name || name === 'default') return err('the default profile cannot be renamed', -32602)
      if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(newName) || ['default', 'local', 'profiles'].includes(newName)) return err(`PROFILE_INVALID_NAME: invalid profile name '${newName}'`, -32602)
      const baseDir = process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth')
      const root = join(baseDir, 'profiles'); const dir = join(root, name); const next = join(root, newName)
      if (!existsSync(dir)) return err(`PROFILE_NOT_FOUND: profile '${name}' not found`, -32000)
      if (existsSync(next)) return err(`PROFILE_EXISTS: profile '${newName}' already exists`, -32000)
      try {
        renameSync(dir, next)
        const activeFile = join(root, 'active.json')
        if (existsSync(activeFile)) { try { const raw = readFileSync(activeFile, 'utf8').trim(); const cur = raw.startsWith('{') ? String(JSON.parse(raw).profile || '') : raw; if (cur === name) writeFileSync(activeFile, JSON.stringify({ version: 1, profile: newName }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 }) } catch { /* ignore */ } }
        return ok({ ok: true, profile: newName, previous: name })
      } catch (e) { return err(String((e as Error)?.message ?? e), -32603) }
    }
        case 'memory.list': {
      const mem = ctx.memory
      if (!mem) return err('memory service unavailable', -32603)
      const kind = str(params, 'kind') ?? 'all'
      const kinds = kind === 'all' ? ['memory', 'user', 'transient'] : [kind]
      const out: Record<string, any> = {}
      for (const k of kinds) {
        try { out[k] = { entries: await mem.entries(k), usage: await mem.usage(k) } } catch (e) { out[k] = { error: String((e as Error)?.message ?? e) } }
      }
      return ok({ kinds: out, backend: mem.backendId?.() ?? 'builtin-local' })
    }
    case 'memory.search': {
      const mem = ctx.memory
      if (!mem) return err('memory service unavailable', -32603)
      const query = str(params, 'query') ?? ''
      const limit = Math.max(1, Math.min(50, Number(params.limit) || 20))
      if (!query.trim()) return ok({ results: [] })
      return ok({ results: await mem.search(query.trim(), { limit }) })
    }
    case 'memory.add': {
      const mem = ctx.memory
      if (!mem) return err('memory service unavailable', -32603)
      const kind = (str(params, 'kind') ?? 'memory').toLowerCase() as any
      const content = (str(params, 'content') ?? str(params, 'text') ?? '').trim()
      if (!content) return err('content is required')
      if (!['memory', 'user', 'transient'].includes(kind)) return err(`invalid memory kind '${kind}'`)
      try { const r: any = await mem.add(kind, content, params.layer === 'transient' ? 'transient' : 'stable'); if (r && r.ok === false) return err(String(r.message ?? r.error ?? 'add failed')); return ok({ ok: true, result: r ?? null }) } catch (e) { return err(String((e as Error)?.message ?? e), -32603) }
    }
    case 'memory.remove': {
      const mem = ctx.memory
      if (!mem) return err('memory service unavailable', -32603)
      const kind = (str(params, 'kind') ?? 'memory').toLowerCase() as any
      const oldText = (str(params, 'text') ?? str(params, 'old_text') ?? str(params, 'content') ?? '').trim()
      if (!oldText) return err('text is required')
      if (!['memory', 'user', 'transient'].includes(kind)) return err(`invalid memory kind '${kind}'`)
      try { const r: any = await mem.remove(kind, oldText); if (r && r.ok === false) return err(String(r.message ?? r.error ?? 'remove failed')); return ok({ ok: true, result: r ?? null }) } catch (e) { return err(String((e as Error)?.message ?? e), -32603) }
    }
    case 'memory.update': {
      const mem = ctx.memory
      if (!mem) return err('memory service unavailable', -32603)
      const kind = (str(params, 'kind') ?? 'memory').toLowerCase() as any
      const oldText = (str(params, 'old_text') ?? str(params, 'text') ?? '').trim()
      const content = (str(params, 'content') ?? str(params, 'new_text') ?? '').trim()
      if (!oldText || !content) return err('old_text and content are required')
      if (!['memory', 'user', 'transient'].includes(kind)) return err(`invalid memory kind '${kind}'`)
      try { const rr: any = await mem.remove(kind, oldText); if (rr && rr.ok === false) return err(String(rr.message ?? rr.error ?? 'remove failed')); const ar: any = await mem.add(kind, content, params.layer === 'transient' ? 'transient' : 'stable'); if (ar && ar.ok === false) return err(String(ar.message ?? ar.error ?? 'add failed')); return ok({ ok: true }) } catch (e) { return err(String((e as Error)?.message ?? e), -32603) }
    }
    case 'cron.status': {
      if (!ctx.cron) return err('cron service unavailable', -32603)
      try { await ctx.cron.recoverStale?.() } catch { /* ignore */ }
      const jobs = ctx.cron.listJobs()
      return ok({
        ok: true,
        count: jobs.length,
        active: jobs.filter((j: any) => j.enabled).length,
        running: jobs.filter((j: any) => j.last_status === 'running').map((j: any) => j.id),
        running_count: jobs.filter((j: any) => j.last_status === 'running').length,
        jobs: jobs.map((j: any) => ({ id: j.id, name: j.name, enabled: j.enabled, last_status: j.last_status, next_run_at: j.next_run_at, last_run_at: j.last_run_at, current_stage: j.current_stage ?? null, progress_at: j.progress_at ?? null })),
        executions: ctx.cron.history({ limit: 50 }),
      })
    }
    case 'cron.submit':
      return handleExtraRpc(b, 'cron.manage', { ...params, action: 'create' })
    case 'cron.cancel': {
      if (!ctx.cron) return err('cron service unavailable', -32603)
      const jobId = str(params, 'job_id') ?? str(params, 'jobId') ?? ''
      return ok(await ctx.cron.cancel(jobId))
    }
    case 'cron.recover':
    case 'cron.resume': {
      if (!ctx.cron) return err('cron service unavailable', -32603)
      const jobId = str(params, 'job_id') ?? str(params, 'jobId') ?? ''
      return ok(await ctx.cron.resume(jobId))
    }

    // ── MCP ─────────────────────────────────────────────────────────
    case 'mcp.servers.list': {
      if (!ctx.mcp) return err('mcp service unavailable', -32603)
      const servers = ctx.mcp.list()
      const counts = ctx.mcp.registeredToolCounts?.() ?? {}
      return ok({
        ok: true,
        servers: Object.entries(servers).map(([name, cfg]: [string, any]) => ({
          name,
          config: redact(cfg),
          connected: (counts[name] ?? 0) > 0,
          tools: counts[name] ?? 0,
        })),
      })
    }
    case 'mcp.catalog':
      return handleExtraRpc(b, 'mcp.servers.list', params)
    case 'mcp.servers.status': {
      if (!ctx.mcp) return err('mcp service unavailable', -32603)
      const rows = await ctx.mcp.status({
        ...(str(params, 'name') ? { names: [str(params, 'name')] } : {}),
        ...(str(params, 'state') ? { state: str(params, 'state') } : {}),
        ...(str(params, 'query') ? { query: str(params, 'query') } : {}),
      })
      return ok({ ok: true, servers: rows })
    }
    case 'mcp.servers.add': {
      if (!ctx.mcp) return err('mcp service unavailable', -32603)
      const name = str(params, 'name')
      if (!name) return err('name is required')
      const target = params.target && typeof params.target === 'object' ? params.target : undefined
      if (!target) return err('target is required (e.g. { type: "http", url } or { type: "stdio", command, args })')
      const r = await ctx.mcp.install(name, target)
      return ok({ ok: true, ...r })
    }
    case 'mcp.servers.import_json': {
      if (!ctx.mcp) return err('mcp service unavailable', -32603)
      const raw = params.json ?? params.config ?? params.data ?? params.text
      if (raw === undefined || raw === null || raw === '') return err('json is required')
      let entries: Array<{ name: string; cfg: Record<string, any> }>
      try { entries = parseMcpJsonEntries(typeof raw === 'string' ? raw : raw) } catch (e) { return err(`Invalid MCP JSON: ${String((e as Error)?.message ?? e)}`, -32602) }
      if (!entries.length) return err('no MCP servers found in JSON', -32602)
      const existing = ctx.mcp.list() as Record<string, any>
      const dup = entries.filter(e => existing[e.name] !== undefined).map(e => e.name)
      if (dup.length) return err(`MCP server already exists: ${dup.join(', ')}`, -32000)
      const seen = new Set<string>(); const dup2: string[] = []
      for (const e of entries) { if (seen.has(e.name)) dup2.push(e.name); seen.add(e.name) }
      if (dup2.length) return err(`duplicate server name in JSON: ${[...new Set(dup2)].join(', ')}`, -32000)
      const normalized: Array<{ name: string; kind: string; auth: string[]; target: Record<string, any>; disabled?: boolean }> = []
      const errors: string[] = []
      for (const e of entries) {
        try {
          const n = normalizeMcpImport(b, e.name, e.cfg)
          normalized.push({ name: e.name, kind: n.kind, auth: n.auth, target: n.target, ...((e.cfg as any).enabled === false ? { disabled: true } : {}) })
        } catch (err) { errors.push(`${e.name}: ${String((err as Error)?.message ?? err)}`) }
      }
      if (errors.length) return err(`Import validation failed: ${errors.join('; ')}`, -32602)
      const installed: Array<{ name: string; kind: string; auth: string[]; transport?: string; toolCount?: number; needsOAuth?: boolean }> = []
      try {
        for (const n of normalized) {
          const outcome = await ctx.mcp.install(n.name, n.target)
          if (n.disabled) { try { await ctx.mcp.setEnabled(n.name, false) } catch { /* ignore */ } }
          installed.push({ name: n.name, kind: n.kind, auth: n.auth, transport: outcome?.transport, toolCount: outcome?.toolCount, needsOAuth: outcome?.needsOAuth })
        }
        return ok({ ok: true, installed, count: installed.length })
      } catch (e) {
        // rollback newly installed servers on failure (pre-checked no existing name collision)
        for (const ins of installed) { try { ctx.mcp.remove(ins.name) } catch { /* ignore */ } }
        return err(`Import failed: ${String((e as Error)?.message ?? e)}`, -32603)
      }
    }
    case 'mcp.servers.remove': {
      if (!ctx.mcp) return err('mcp service unavailable', -32603)
      const name = str(params, 'name')
      if (!name) return err('name is required')
      return ok({ ok: true, ...ctx.mcp.remove(name) })
    }
    case 'mcp.servers.test': {
      if (!ctx.mcp) return err('mcp service unavailable', -32603)
      const name = str(params, 'name')
      if (!name) return err('name is required')
      const cfg = ctx.mcp.get(name)
      if (!cfg) return err(`MCP server '${name}' not found`)
      try {
        const tools = await ctx.mcp.probe(name, cfg)
        return ok({ ok: true, name, tools: tools.length, tool_names: tools.map((t: any) => t.name ?? t) })
      } catch (e) {
        return ok({ ok: false, name, error: String((e as Error)?.message ?? e) })
      }
    }
    case 'mcp.servers.enable':
    case 'mcp.servers.disable': {
      if (!ctx.mcp) return err('mcp service unavailable', -32603)
      const name = str(params, 'name')
      if (!name) return err('name is required')
      return ok({ ok: true, ...(await ctx.mcp.setEnabled(name, method === 'mcp.servers.enable')) })
    }
    case 'mcp.servers.set_api_key': {
      if (!ctx.mcp?.setApiKey) return err('mcp service unavailable', -32603)
      const name = str(params, 'name')
      const apiKey = str(params, 'api_key') ?? str(params, 'key')
      if (!name || !apiKey) return err('name and api_key are required')
      return ok(await ctx.mcp.setApiKey(name, apiKey))
    }
    case 'mcp.servers.oauth.start': {
      if (!ctx.mcp?.oauthStart) return err('mcp oauth unavailable', -32603)
      const name = str(params, 'name')
      if (!name) return err('name is required')
      return ok(await ctx.mcp.oauthStart(name, {
        ...(str(params, 'redirect_uri') ? { redirectUri: str(params, 'redirect_uri') } : {}),
        ...(str(params, 'client_id') ? { clientId: str(params, 'client_id') } : {}),
      }))
    }
    case 'mcp.servers.oauth.poll': {
      if (!ctx.mcp?.oauthPoll) return err('mcp oauth unavailable', -32603)
      const flow = str(params, 'flow_id') ?? str(params, 'name') ?? ''
      return ok(await ctx.mcp.oauthPoll(flow))
    }
    case 'mcp.servers.oauth.cancel': {
      if (!ctx.mcp?.oauthCancel) return err('mcp oauth unavailable', -32603)
      const flow = str(params, 'flow_id') ?? str(params, 'name') ?? ''
      return ok(ctx.mcp.oauthCancel(flow))
    }
    case 'mcp.servers.oauth.callback': {
      if (!ctx.mcp?.oauthCallback) return err('mcp oauth unavailable', -32603)
      return ok(ctx.mcp.oauthCallback({
        ...(str(params, 'flow_id') ? { flowId: str(params, 'flow_id') } : {}),
        ...(str(params, 'code') ? { code: str(params, 'code') } : {}),
        ...(str(params, 'state') ? { state: str(params, 'state') } : {}),
      }))
    }

    // ── config / i18n / directory discovery ─────────────────────────────────────
    case 'config.show': {
      return ok({ config: redact(b.readConfig()), path: join(b.home, 'config.yaml') })
    }
    case 'i18n.languages': {
      return ok({ languages: ['en', 'zh'], locale: ctx.i18n?.locale ?? 'en' })
    }
    case 'i18n.catalog': {
      let locale = ctx.i18n?.locale ?? 'en'
      if (str(params, 'locale') && ctx.i18n?.setLocale) ctx.i18n.setLocale(str(params, 'locale'))
      locale = ctx.i18n?.locale ?? locale
      const surface = (str(params, 'surface') ?? 'core').toLowerCase()
      const rawLang = str(params, 'lang') ?? str(params, 'locale') ?? locale
      if (surface === 'tui') {
        // TUI packs are flat dotted maps merged over the bundled English tree by the TUI runtime.
        const l = rawLang.toLowerCase().replace(/_/g, '-')
        const id = l.startsWith('zh-hant') || l.startsWith('zh-tw') || l.startsWith('zh-hk') ? 'zh-hant' : l.startsWith('zh') ? 'zh' : ''
        if (!id) return ok({ lang: rawLang, surface: 'tui', messages: {} })
        let pack = tuiPackCache.get(id)
        if (!pack) {
          try {
            pack = JSON.parse(readFileSync(new URL(`../locales/${id}.tui.json`, import.meta.url), 'utf8')) as Record<string, string>
          } catch { pack = {} }
          tuiPackCache.set(id, pack)
        }
        return ok({ lang: id, surface: 'tui', messages: pack })
      }
      return ok({ lang: locale, locale, messages: ctx.i18n?.catalog?.() ?? {} })
    }
    case 'tools.list': {
      return ok({
        tools: ctx.tools.list().map((t: any) => ({
          name: t.name,
          description: t.description,
          serial: t.serialOnly === true,
          available: ctx.tools.isAvailable(t.name),
        })),
      })
    }
    case 'toolsets.list': {
      const registered = new Set<string>(ctx.tools.list().map((t: any) => t.name))
      return ok({
        toolsets: Object.entries(TOOLSETS).map(([name, def]: [string, any]) => ({
          name,
          tools: def.tools.filter((x: string) => registered.has(x)),
        })),
      })
    }

    // ── session extensions ─────────────────────────────────────────────────
    case 'session.history': {
      const sid = str(params, 'session_id') ?? (b.currentSession() ? String(b.currentSession().id) : '')
      const limit = typeof params.limit === 'number' && params.limit > 0 ? Math.trunc(params.limit) : 500
      if (!sid) return err('session_id is required')
      const beforeRaw = params.before_seq ?? params.cursor
      const afterRaw = params.after_seq
      const beforeSeq = beforeRaw !== undefined && beforeRaw !== null && beforeRaw !== '' && Number.isFinite(Number(beforeRaw)) ? Number(beforeRaw) : undefined
      const afterSeq = afterRaw !== undefined && afterRaw !== null && afterRaw !== '' && Number.isFinite(Number(afterRaw)) ? Number(afterRaw) : undefined
      const pageOf = (allEvents: Array<Record<string, unknown>>, rawEvents: unknown[] = []) => {
        const all = allEvents.map((e, i) => ({ seq: typeof e.seq === 'number' ? e.seq : i, ...e }))
        let filtered = all
        if (beforeSeq !== undefined) filtered = filtered.filter((e) => Number(e.seq) < beforeSeq)
        if (afterSeq !== undefined) filtered = filtered.filter((e) => Number(e.seq) > afterSeq)
        const paged = afterSeq !== undefined && beforeSeq === undefined ? filtered.slice(0, limit) : filtered.slice(-limit)
        const hasMore = filtered.length > paged.length
        const nextCursor = hasMore ? (afterSeq !== undefined && beforeSeq === undefined ? (typeof paged[paged.length - 1]?.seq === 'number' ? Number(paged[paged.length - 1]!.seq) + 1 : null) : (typeof paged[0]?.seq === 'number' ? Number(paged[0]!.seq) : null)) : null
        void rawEvents
        return { events: paged, total_count: all.length, has_more: hasMore, next_cursor: nextCursor }
      }
      const live = ctx.sessions?.get?.(sid)
      if (live) {
        const page = pageOf(live.events())
        return ok({ session_id: sid, header: live.header, ...page })
      }
      try {
        const handle = await ctx.sessionPersistence.open(sid, 'read')
        try {
          const inspection = await handle.read()
          const page = pageOf(inspection.events)
          return ok({ session_id: sid, header: inspection.header, ...page })
        } finally {
          await handle.close().catch(() => undefined)
        }
      } catch (e) {
        return err(`Session ${sid} not found or unreadable: ${String((e as Error)?.message ?? e)}`, -32000)
      }
    }
    case 'session.context_breakdown': {
      const session = b.currentSession()
      if (!session) return ok({ messages: 0, events: 0, estimated_tokens: 0 })
      const events = session.events()
      const msgs = events.filter((e: any) => e.type === 'user/message' || e.type === 'assistant/message' || e.type === 'assistant/thinking' || e.type === 'tool/result')
      let chars = 0
      for (const e of msgs) chars += JSON.stringify(e).length || 0
      return ok({
        session_id: String(session.id),
        messages: msgs.length,
        events: events.length,
        chars,
        estimated_tokens: Math.ceil(chars / 3.5),
      })
    }
    case 'session.prune': {
      const olderDays = typeof params.older_than_days === 'number' ? params.older_than_days : 30
      const keepLast = typeof params.keep_last === 'number' ? Math.max(0, Math.trunc(params.keep_last)) : 0
      const dryRun = params.dry_run === true
      const cutoff = Date.now() - olderDays * 24 * 60 * 60 * 1000
      try {
        const snaps = await ctx.sessionPersistence.list()
        const rows = snaps.map((s: any) => ({
          id: String(s.id ?? s.sessionId ?? s.header?.id ?? ''),
          createdAt: s.createdAt ?? s.header?.createdAt ?? 0,
        })).filter((r: any) => r.id)
        const currentId = b.currentSession() ? String(b.currentSession().id) : ''
        const sorted = rows.sort((a: any, c: any) => c.createdAt - a.createdAt)
        const keep = new Set(sorted.slice(0, keepLast).map((r: any) => r.id))
        const targets = sorted.filter((r: any) => r.id !== currentId && !keep.has(r.id) && r.createdAt > 0 && r.createdAt < cutoff)
        const deleted: string[] = []
        for (const t of targets) {
          if (!dryRun) {
            try { await ctx.sessionPersistence.delete(t.id) } catch { /* skip */ }
          }
          deleted.push(t.id)
        }
        return ok({ ok: true, dry_run: dryRun, matched: targets.length, deleted })
      } catch (e) {
        return err(`session.prune failed: ${String((e as Error)?.message ?? e)}`, -32603)
      }
    }

    // ── prompt extensions ──────────────────────────────────────────────────
    case 'prompt.cancel': {
      if (typeof ctx.agentLoop?.interrupt === 'function') {
        const sid = str(params, 'session_id') ?? (b.currentSession() ? String(b.currentSession()!.id) : undefined)
        ctx.agentLoop.hardInterrupt(undefined, sid)
        return ok({ cancelled: true })
      }
      return err('agentLoop unavailable', -32603)
    }
    case 'prompt.history.list': {
      const limit = typeof params.limit === 'number' && params.limit > 0 ? Math.min(Math.trunc(params.limit), 200) : 50
      const p = join(b.home, 'history', 'prompts.jsonl')
      if (!existsSync(p)) return ok({ entries: [] })
      try {
        const lines = readFileSync(p, 'utf8').split('\n').filter(Boolean)
        const entries: unknown[] = []
        for (const line of lines.reverse()) {
          if (entries.length >= limit) break
          try { entries.push(JSON.parse(line)) } catch { /* skip */ }
        }
        return ok({ entries: entries.reverse() })
      } catch {
        return ok({ entries: [] })
      }
    }
    case 'prompt.history.add': {
      const text = str(params, 'text')
      if (!text) return err('text is required')
      const p = join(b.home, 'history', 'prompts.jsonl')
      try {
        mkdirSync(dirname(p), { recursive: true })
        appendFileSync(p, `${JSON.stringify({ text, ts: Date.now(), session_id: str(params, 'session_id') ?? null })}\n`, 'utf8')
        return ok({ ok: true })
      } catch (e) {
        return err(`prompt.history.add failed: ${String((e as Error)?.message ?? e)}`, -32603)
      }
    }

    // ── learning (lesson CRUD) ────────────────────────────────────────
    case 'learning.list': {
      if (!ctx.selfImprove?.store) return err('selfImprove unavailable', -32603)
      const lessons = await ctx.selfImprove.lessons()
      return ok({ lessons })
    }
    case 'learning.detail': {
      if (!ctx.selfImprove?.store) return err('selfImprove unavailable', -32603)
      const id = str(params, 'id') ?? str(params, 'lesson_id')
      if (!id) return err('id is required')
      const lessons = await ctx.selfImprove.lessons()
      const q = id.toLowerCase()
      const hit = lessons.find((l: any) => l.id.toLowerCase() === q || l.id.toLowerCase().startsWith(q))
      return ok(hit ? { ok: true, lesson: hit } : { ok: false, error: `Lesson '${id}' not found.` })
    }
    case 'learning.frames': {
      if (!ctx.selfImprove?.store) return err('selfImprove unavailable', -32603)
      const id = str(params, 'id') ?? ''
      const lessons = await ctx.selfImprove.lessons()
      const hit = lessons.find((l: any) => l.id.toLowerCase().startsWith(id.toLowerCase()))
      return ok({ ok: true, frames: hit ? hit.related ?? [] : [] })
    }
    case 'learning.edit': {
      if (!ctx.selfImprove?.store) return err('selfImprove unavailable', -32603)
      const id = str(params, 'id') ?? str(params, 'lesson_id')
      if (!id) return err('id is required')
      const patch: { text?: string; category?: string } = {}
      if (typeof params.text === 'string') patch.text = params.text
      if (typeof params.category === 'string') patch.category = params.category
      return ok({ ok: true, ...(await ctx.selfImprove.store.update(id, patch)) })
    }
    case 'learning.delete': {
      if (!ctx.selfImprove?.store) return err('selfImprove unavailable', -32603)
      const id = str(params, 'id') ?? str(params, 'lesson_id')
      if (!id) return err('id is required')
      return ok({ ok: true, ...(await ctx.selfImprove.store.remove(id)) })
    }

    // ── plugins ─────────────────────────────────────────────────────
    case 'plugins.manage':
    case 'plugins.list': {
      const action = String(params.action ?? 'list').toLowerCase()
      const pluginsRoot = join(b.home, 'plugins')
      const uiRoot = join(pluginsRoot, 'ui')
      if (action === 'delete' || action === 'remove') {
        const key = (str(params, 'key') ?? str(params, 'name') ?? '').trim()
        if (!key || !/^[\w.-]+$/.test(key)) return err('valid plugin key is required')
        const isUi = String(params.kind ?? params.type ?? '').toLowerCase() === 'ui' || params.ui === true
        const dir = isUi ? join(uiRoot, key) : join(pluginsRoot, key)
        if (!existsSync(dir)) return err(`plugin '${key}' not found`, -32000)
        try { rmSync(dir, { recursive: true, force: true }); try { b.emitEvent('plugins.changed', { reason: 'delete', key, kind: isUi ? 'ui' : 'gateway' }) } catch { /* ignore */ }; return ok({ ok: true, removed: key, kind: isUi ? 'ui' : 'gateway' }) } catch (e) { return err(String((e as Error)?.message ?? e), -32603) }
      }
      if (action === 'list') {
        const plugins: Array<Record<string, unknown>> = []
        try {
          for (const e of readdirSync(pluginsRoot, { withFileTypes: true })) {
            if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'ui') continue
            let manifest: Record<string, unknown> = {}
            for (const f of ['plugin.json', 'plugin.yaml', 'plugin.yml']) {
              try {
                const mp = join(pluginsRoot, e.name, f)
                if (existsSync(mp)) { manifest = ((f.endsWith('.json') ? JSON.parse(readFileSync(mp, 'utf8')) : parseYaml(readFileSync(mp, 'utf8'))) ?? {}) as Record<string, unknown>; break }
              } catch { /* try next */ }
            }
            const hasEntry = existsSync(join(pluginsRoot, e.name, 'index.mjs')) || existsSync(join(pluginsRoot, e.name, 'index.js')) || existsSync(join(pluginsRoot, e.name, 'index.cjs')) || (typeof manifest.entry === 'string' && existsSync(join(pluginsRoot, e.name, String(manifest.entry))))
            plugins.push({ key: e.name, path: join(pluginsRoot, e.name), ...manifest, hasEntry })
          }
        } catch { /* no plugins dir */ }
        return ok({ ok: true, plugins })
      }
      if (action === 'upload_zip') {
        const b64 = String(params.zip_base64 ?? params.data_base64 ?? params.data ?? '').trim()
        if (!b64) return err('zip_base64 is required', -32602)
        let buf: Buffer
        try { buf = Buffer.from(b64.replace(/^data:[^,]*,/, ''), 'base64') } catch { return err('invalid base64 zip', -32602) }
        try { const r = installPluginZipBuffer(b, buf, 'zip'); return ok({ ok: true, ...r, count: r.installed.length }) } catch (e) { return err(`Plugin upload rejected: ${String((e as Error)?.message ?? e)}`, -32000) }
      }
      if (action === 'search') {
        const q = String(params.query ?? params.q ?? '').trim()
        if (!q) return err('query is required', -32602)
        try {
          const token = String(process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? '').trim()
          const headers: Record<string, string> = { accept: 'application/vnd.github+json', 'user-agent': 'deapth-agent' }
          if (token) headers.authorization = `Bearer ${token}`
          let ghQuery = `${q} plugin in:name,description`
          if (!/plugin/i.test(q)) ghQuery = `${q} plugin in:name,description`
          const res = await fetch(`https://api.github.com/search/repositories?q=${encodeURIComponent(ghQuery)}&per_page=18&sort=stars&order=desc`, { headers, signal: AbortSignal.timeout(12000) })
          let body: any = null; try { body = await res.json() } catch { /* ignore */ }
          if (!res.ok) return err(`GitHub search failed: HTTP ${res.status} ${String(body?.message ?? '').slice(0, 160)}`, -32603)
          const installed = new Set<string>()
          try { for (const e of readdirSync(pluginsRoot, { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'ui') installed.add(e.name.toLowerCase()) } catch { /* none */ }
          try { for (const e of readdirSync(uiRoot, { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith('.')) installed.add(e.name.toLowerCase()) } catch { /* none */ }
          const hits = (Array.isArray(body?.items) ? body.items : []).map((r: any) => {
            const full = String(r.full_name ?? ''); const repo = full.split('/').pop() || full
            return { source: 'github', full_name: full, name: String(r.name ?? repo), owner: String(r.owner?.login ?? full.split('/')[0] ?? ''), description: String(r.description ?? ''), stars: Number(r.stargazers_count ?? 0), url: String(r.html_url ?? ''), default_branch: String(r.default_branch ?? 'main'), updated_at: String(r.updated_at ?? ''), zip_url: String(r.zipball_url ?? ''), installed: installed.has(repo.toLowerCase()) || installed.has(pluginSanitizeKey(repo).toLowerCase()) }
          })
          return ok({ ok: true, source: 'github', query: q, hits })
        } catch (e) { return err(`Plugin search failed: ${String((e as Error)?.message ?? e)}`, -32603) }
      }
      if (action === 'install_search') {
        let url = String(params.zip_url ?? params.url ?? '').trim()
        const full = String(params.full_name ?? '').trim()
        if (!url && full) url = `https://api.github.com/repos/${full}/zipball`
        if (url && /^https:\/\/github\.com\/[^/]+\/[^/]+/i.test(url)) {
          const m = /^https:\/\/github\.com\/([^/]+)\/([^/?#]+)/i.exec(url); if (m) url = `https://api.github.com/repos/${m[1]}/${m[2]}/zipball`
        }
        if (!url || !/^https:\/\//i.test(url)) return err('zip_url or GitHub repo url is required', -32602)
        try {
          const token = String(process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? '').trim()
          const headers: Record<string, string> = { accept: 'application/zip, application/octet-stream', 'user-agent': 'deapth-agent' }
          if (token && /github/i.test(url)) headers.authorization = `Bearer ${token}`
          const cfgNow = b.readConfig() as Record<string, any>
          const cloneSec = Math.max(5, Math.min(600, Number(cfgNow?.plugins?.clone_timeout_seconds ?? 120)))
          const res = await fetch(url, { headers, signal: AbortSignal.timeout(cloneSec * 1000), redirect: 'follow' })
          if (!res.ok) return err(`Plugin download failed: HTTP ${res.status}`, -32603)
          const len = Number(res.headers.get('content-length') ?? 0)
          if (len > 25 * 1024 * 1024) return err('plugin package too large (max 25 MB)', -32000)
          const ab = await res.arrayBuffer(); const buf = Buffer.from(ab)
          const r = installPluginZipBuffer(b, buf, 'download')
          return ok({ ok: true, ...r, count: r.installed.length })
        } catch (e) { return err(`Plugin install failed: ${String((e as Error)?.message ?? e)}`, -32603) }
      }
      return ok({ ok: false, error: `plugins.manage action '${action}' requires editing plugins.enabled/disabled in config.yaml and restarting.` })
    }

    // ── attachments (image/file/pdf) ────────────────────────────────────────
    case 'image.attach_bytes':
    case 'file.attach':
    case 'pdf.attach':
    case 'image.attach': {
      const session = params.session_id ? await b.ensureSession(String(params.session_id)) : b.currentSession()
      const rawB64 = str(params, 'data_base64') ?? str(params, 'base64') ?? str(params, 'data')
      if (!rawB64) {
        // URL/path form: only register the reference (no download)
        const ref = str(params, 'url') ?? str(params, 'path')
        if (!ref) return err('data_base64 (or base64/data) is required')
        let local = ref
        if (/^file:\/\//i.test(local)) { try { local = decodeURIComponent(new URL(local).pathname) } catch { /* ignore */ } }
        if (local.startsWith('~/') || local === '~') local = join(homedir(), local.slice(1))
        if (existsSync(local) && statSync(local).isFile()) {
          const mime = imageMimeOf(local)
          const dims = mime === 'image/png' ? pngDimensions(local) : null
          const name = str(params, 'name') ?? local.split(/[\\/]/).filter(Boolean).pop() ?? 'attachment'
          const size = statSync(local).size
          if (size > 20 * 1024 * 1024) {
            return ok({ ok: false, attached: false, error: `file too large: ${(size / 1048576).toFixed(1)} MB (max 20 MB)` })
          }
          // stage: true copies the file into the session workspace artifacts (uploads/) so the attachment gets a
          // persistent, previewable reference (Hermes file.attach staging). Without it the path is only registered.
          let storedPath = local
          if (params.stage === true) {
            try {
              const artifactDir = String(session?.header?.artifactDir ?? join(b.home, 'workspace', 'default', 'artifacts'))
              const buf = readFileSync(local)
              const sidStage = session ? String(session.id) : 'global'
              if (ctx.paste?.saveArtifact) {
                storedPath = await ctx.paste.saveArtifact(sidStage, 'uploads', name, buf, artifactDir)
              } else {
                const dir = join(artifactDir, 'uploads'); mkdirSync(dir, { recursive: true })
                const target = allocateArtifactPath(artifactDir, 'uploads', sidStage, name)
                writeFileSync(target, buf)
                storedPath = target
              }
            } catch { storedPath = local }
          }
          return ok({ ok: true, attached: true, kind: mime ? 'image' : method.split('.')[0], ref: storedPath, path: storedPath, ...(storedPath !== local ? { source_path: local } : {}), name, ...(mime ? { mime, mime_type: mime } : {}), size, ...(dims ?? {}), token_estimate: Math.ceil(size / 4096) })
        }
        if (params.stage === true && existsSync(local)) {
          return ok({ ok: false, attached: false, error: `folder not supported: ${local.split(/[\\/]/).filter(Boolean).pop() || local} — attach files instead` })
        }
        return ok({ ok: true, attached: true, kind: method.split('.')[0], ref, name: str(params, 'name') ?? ref.split('/').pop() ?? 'attachment' })
      }
      const mime = str(params, 'mime_type') ?? str(params, 'mime') ?? (method === 'pdf.attach' ? 'application/pdf' : method === 'image.attach_bytes' ? 'image/png' : 'application/octet-stream')
      const extMap: Record<string, string> = {
        'image/png': '.png', 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp',
        'application/pdf': '.pdf', 'text/plain': '.txt', 'text/markdown': '.md',
      }
      const ext = extMap[mime.toLowerCase()] ?? ''
      const safeName = (str(params, 'name') ?? `attachment_${Date.now()}${ext}`).replace(/[^\w.\-]+/g, '_')
      const sid = session ? String(session.id) : 'global'
      const artifactDir = String(session?.header?.artifactDir ?? join(b.home, 'workspace', 'default', 'artifacts'))
      const buf = Buffer.from(rawB64, 'base64')
      let target: string
      if (ctx.paste?.saveArtifact) {
        target = await ctx.paste.saveArtifact(sid, 'uploads', safeName.endsWith(ext) || !ext ? safeName : `${safeName}${ext}`, buf, artifactDir)
      } else {
        const dir = join(artifactDir, 'uploads')
        mkdirSync(dir, { recursive: true })
        const base = allocateArtifactPath(artifactDir, 'uploads', sid, safeName.endsWith(ext) || !ext ? safeName : `${safeName}${ext}`)
        const fileName = base.slice(dir.length + 1)
        const dot = fileName.lastIndexOf('.')
        const stem = dot > 0 ? fileName.slice(0, dot) : fileName
        const fext = dot > 0 ? fileName.slice(dot) : ''
        target = base
        for (let i = 2, exists = existsSync(base); exists; i += 1) {
          const candidate = join(dir, `${stem}-${i}${fext}`)
          if (!existsSync(candidate)) { target = candidate; exists = false } else if (i > 500) throw new Error('failed to allocate attachment name')
        }
        writeFileSync(target, buf, { flag: 'wx' })
      }
      return ok({ ok: true, attached: true, kind: method.startsWith('image') ? 'image' : method.startsWith('pdf') ? 'pdf' : 'file', id: `${sid}:${safeName}`, name: safeName, mime_type: mime, size: buf.length, path: target })
    }
    case 'image.detach': {
      return ok({ ok: true, detached: true, id: str(params, 'id') ?? str(params, 'path') ?? null })
    }
    case 'image.generate': {
      const tool = ctx.tools.get('image_generate')
      if (!tool) return err('image_generate tool not available', -32603)
      const session = b.currentSession()
      const res = await tool.execute(params, { ...(session ? { sessionId: String(session.id) } : {}), ...(session?.header?.cwd ? { cwd: session.header.cwd } : {}) })
      return ok({ ok: true, result: typeof res === 'string' ? res : JSON.stringify(res) })
    }

    // ── model ───────────────────────────────────────────────────────
    case 'model.options': {
      const cfg = b.readConfig()
      const main = cfg.model ?? {}
      const currentProvider = String(main.provider ?? '')
      const providers: Array<Record<string, unknown>> = []
      const mk = (name: string, p: Record<string, any>, primary: boolean) => {
        const modelList = Array.isArray(p.models) ? p.models.map(String) : (p.model ? [String(p.model)] : [])
        const hasKey = Boolean(p.api_key || p.api_keys?.length || p.key_env || (primary && process.env.DEAPTH_MODEL_API_KEY))
        return {
          slug: name,
          name,
          model: p.model ?? p.default ?? null,
          models: modelList,
          total_models: modelList.length,
          is_current: primary ? (currentProvider ? currentProvider === 'default' || currentProvider === name : true) : currentProvider === name,
          authenticated: hasKey,
          has_key: hasKey,
          base_url: p.base_url ?? p.api_base ?? null,
          primary,
          source: primary ? 'default' : 'profile',
          model_capabilities: (p as any).model_capabilities ?? {},
        }
      }
      if (main.provider || main.model) providers.push(mk(String(main.provider ?? 'default'), main, true))
      for (const [name, p] of Object.entries((cfg.model_providers ?? {}) as Record<string, any>)) {
        if (providers.some((x) => x.slug === name)) continue
        providers.push(mk(name, p ?? {}, false))
      }
      return ok({ providers })
    }
    case 'model.capabilities': {
      const cfg = b.readConfig() as Record<string, any>
      const slug = (str(params, 'provider') ?? str(params, 'slug') ?? String(cfg.model?.provider ?? 'default')).trim()
      const isMain = slug === 'default' || slug === String(cfg.model?.provider ?? '')
      const pconf = isMain ? (cfg.model ?? {}) : ((cfg.model_providers ?? {})[slug] ?? {})
      const model = (str(params, 'model') ?? String(params.model ?? pconf.model ?? cfg.model?.model ?? '')).trim()
      const caps = resolveCapsWithStored(model, pconf, params.live_info)
      return ok({ ok: true, provider: slug, model, ...caps, stored: Boolean(readStoredCaps(pconf, model)) })
    }
    case 'model.detect': {
      try {
        const cfg = b.readConfig() as Record<string, any>
        const slug = (str(params, 'provider') ?? str(params, 'slug') ?? String(cfg.model?.provider ?? 'default')).trim()
        const isMain = slug === 'default' || slug === String(cfg.model?.provider ?? '')
        const pconf = isMain ? (cfg.model ?? {}) : ((cfg.model_providers ?? {})[slug] ?? null)
        if (!pconf) return err(`provider '${slug}' is not configured`, -32000)
        const force = params.force === true
        const existing = Array.isArray(pconf.models) ? pconf.models.map(String).filter(Boolean) : []
        if (!force && existing.length > 0) return ok({ ok: true, provider: slug, models: existing, cached: true })
        const base = String(params.base_url ?? pconf.base_url ?? cfg.model?.base_url ?? 'https://api.openai.com/v1').trim().replace(/\/+$/, '')
        const keyEnv = String(pconf.key_env ?? cfg.model?.key_env ?? '').trim()
        const apiKey = firstNonEmpty(pconf.api_key, cfg.model?.api_key, keyEnv ? process.env[keyEnv] : '', process.env.DEAPTH_MODEL_API_KEY)
        const protocolDetect = resolveProtocol(slug, base, pconf.api_mode ?? cfg.model?.api_mode)
        const listed = await listProviderModels(protocolDetect, base, apiKey)
        if (!listed.ok) return ok({ ok: false, provider: slug, cached: false, error: listed.error })
        const names = listed.names
        if (names.length && b.patchConfig) {
          const patchTarget: Record<string, any> = { ...pconf, models: names }
          if (!patchTarget.model) patchTarget.model = names[0]
          b.patchConfig(isMain ? ['model', 'models'] : ['model_providers', slug], isMain ? names : patchTarget)
          if (isMain && !pconf.model) b.patchConfig(['model', 'model'], names[0])
          if (!isMain && !pconf.model) b.patchConfig(['model_providers', slug, 'model'], names[0])
          if (!isMain) b.patchConfig(['model_providers', slug, 'models'], names)
        }
        return ok({ ok: true, provider: slug, models: names, cached: false, default_model: pconf.model || names[0] || null })
      } catch (e) { return ok({ ok: false, error: String((e as Error)?.message ?? e) }) }
    }
    case 'model.select': {
      const cfg = b.readConfig() as Record<string, any>
      const mainProvider = String(cfg.model?.provider ?? '')
      const slug = (str(params, 'provider') ?? str(params, 'slug') ?? mainProvider ?? 'default').trim()
      const isMain = slug === 'default' || slug === mainProvider
      const pconf = isMain ? (cfg.model ?? {}) : ((cfg.model_providers ?? {})[slug] ?? null)
      if (!pconf) return err(`provider '${slug}' is not configured`, -32000)
      const model = (str(params, 'model') ?? String(pconf.model ?? cfg.model?.model ?? '')).trim()
      if (!model) return err('model is required', -32602)
      const caps = resolveCapsWithStored(model, pconf)
      if (b.patchConfig) {
        b.patchConfig(['model', 'provider'], slug === 'default' ? mainProvider || slug : slug)
        b.patchConfig(['model', 'model'], model)
        persistModelCaps(b, { ...cfg, model: { ...(cfg.model ?? {}), provider: slug, model } }, slug, isMain, model, caps)
      }
      const cfg2 = b.readConfig() as Record<string, any>
      setEnvForCaps(cfg2, b)
      try { (ctx.agentLoop as any)?.reloadCredentials?.() } catch { /* ignore */ }
      return ok({ ok: true, provider: slug, model, ...caps, persisted: true })
    }
    case 'model.test': {
      const cfg = b.readConfig() as Record<string, any>
      const slug = (str(params, 'provider') ?? str(params, 'slug') ?? String(cfg.model?.provider ?? 'default')).trim()
      const isMain = slug === 'default' || slug === String(cfg.model?.provider ?? '')
      const pconf = isMain ? (cfg.model ?? {}) : ((cfg.model_providers ?? {})[slug] ?? {})
      const model = (str(params, 'model') ?? String(pconf.model ?? cfg.model?.model ?? '')).trim()
      const base = String(params.base_url ?? pconf.base_url ?? cfg.model?.base_url ?? 'https://api.openai.com/v1').trim().replace(/\/+$/, '')
      const keyEnv = String(pconf.key_env ?? cfg.model?.key_env ?? '').trim()
      const apiKey = firstNonEmpty(pconf.api_key, cfg.model?.api_key, keyEnv ? process.env[keyEnv] : '', process.env.DEAPTH_MODEL_API_KEY)
      const started = Date.now()
      try {
        const protocolTest = resolveProtocol(slug, base, pconf.api_mode ?? cfg.model?.api_mode)
        const listed = await listProviderModels(protocolTest, base, apiKey)
        const latency_ms = Date.now() - started
        if (!listed.ok) return ok({ ok: false, provider: slug, model, base_url: base, status: listed.status, latency_ms, error: listed.error, ...resolveCapsWithStored(model, pconf) })
        const names = listed.names
        const hit = listed.entries.find((x: any) => String(x?.id ?? x?.name ?? '').replace(/^models\//, '') === model)
        const caps0 = inferModelCaps(model, pconf, hit ?? undefined)
        const devCaps = await modelsDevCaps(slug, base, model)
        const caps = devCaps ? {
          ...caps0,
          ...(caps0.visionSource === 'heuristic' && typeof devCaps.vision === 'boolean' ? { vision: devCaps.vision, visionSource: 'catalog' } : {}),
          ...(caps0.contextSource === 'heuristic' && devCaps.context_length ? { context_length: devCaps.context_length, contextSource: 'catalog' } : {}),
          ...(caps0.outputSource === 'heuristic' && devCaps.max_output_tokens ? { max_output_tokens: devCaps.max_output_tokens, outputSource: 'catalog' } : {}),
        } : caps0
        const persistedModels = Array.isArray(pconf.models) && pconf.models.length >= names.length ? pconf.models : names
        if (names.length && b.patchConfig) { b.patchConfig(isMain ? ['model', 'models'] : ['model_providers', slug, 'models'], persistedModels); if (isMain && !pconf.model) b.patchConfig(['model', 'model'], names[0]); if (!isMain && !pconf.model) b.patchConfig(['model_providers', slug, 'models'], persistedModels) }
        persistModelCaps(b, cfg, slug, isMain, model, caps)
        const cfgAfter = b.readConfig() as Record<string, any>; setEnvForCaps(cfgAfter, b)
        return ok({ ok: true, provider: slug, model, base_url: base, status: listed.status || 200, latency_ms, models: names.slice(0, 200), model_found: names.length ? names.includes(model) : undefined, ...caps, capabilities_persisted: true })
      } catch (e) {
        return ok({ ok: false, provider: slug, model, base_url: base, latency_ms: Date.now() - started, error: String((e as Error)?.message ?? e), ...resolveCapsWithStored(model, pconf) })
      }
    }
    case 'model.save_key': {
      const provider = str(params, 'provider') ?? str(params, 'slug') ?? 'default'
      const apiKey = str(params, 'api_key') ?? str(params, 'key')
      if (!apiKey) return err('api_key is required')
      const cfg = b.readConfig()
      const mainProvider = String(cfg.model?.provider ?? '')
      const isMain = provider === 'default' || provider === mainProvider
      const path = isMain ? ['model', 'api_key'] : ['model_providers', provider, 'api_key']
      b.setConfigValue(path, apiKey)
      const al = ctx.agentLoop as unknown as { reloadCredentials?: () => void } | undefined
      try { al?.reloadCredentials?.() } catch { /* ignore */ }
      const cfg2 = b.readConfig()
      const p2 = isMain ? (cfg2.model ?? {}) : ((cfg2.model_providers ?? {})[provider] ?? {})
      const slug = isMain ? String(cfg2.model?.provider ?? provider) : provider
      const modelList = Array.isArray(p2.models) ? p2.models.map(String) : (p2.model ? [String(p2.model)] : [])
      const hasKey = Boolean((p2 as any).api_key || (p2 as any).api_keys?.length || (p2 as any).key_env || (isMain && process.env.DEAPTH_MODEL_API_KEY))
      return ok({ ok: true, provider: { slug, name: slug, model: (p2 as any).model ?? null, models: modelList, total_models: modelList.length, is_current: isMain, authenticated: hasKey, has_key: hasKey, base_url: (p2 as any).base_url ?? null, primary: isMain }, saved: true, note: 'Key written to config.yaml.' })
    }
    // ── browser.manage (TUI /browser connect|status|disconnect) ─────────────────
    case 'browser.manage': {
      const action = String(params.action ?? 'status').toLowerCase()
      const cfg = b.readConfig() as { browser?: { cdp_url?: string } }
      const readEndpoint = (): string => (process.env.BROWSER_CDP_URL || String(cfg?.browser?.cdp_url ?? '')).trim()
      if (action === 'status') {
        const endpoint = readEndpoint()
        return ok({ connected: Boolean(endpoint), ...(endpoint ? { url: endpoint } : {}), messages: [] })
      }
      if (action === 'disconnect') {
        delete process.env.BROWSER_CDP_URL
        try { b.setConfigValue(['browser', 'cdp_url'], '') } catch { /* ignore */ }
        return ok({ connected: false, messages: ['browser disconnected (browser.cdp_url cleared)'] })
      }
      if (action === 'connect') {
        const raw = String(params.url ?? 'http://127.0.0.1:9222').trim()
        let wsUrl = raw
        let messages: string[] = []
        if (raw.startsWith('http://') || raw.startsWith('https://')) {
          try {
            const base = raw.replace(/\/+$/, '')
            const res = await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(4000) })
            if (!res.ok) return err(`browser endpoint ${base}/json/version returned HTTP ${res.status}`, -32603)
            const info = (await res.json()) as { webSocketDebuggerUrl?: string; Browser?: string }
            if (!info.webSocketDebuggerUrl) return err(`no webSocketDebuggerUrl at ${base}/json/version — is this Chrome with --remote-debugging-port?`, -32603)
            wsUrl = info.webSocketDebuggerUrl
            messages = [`connected to ${info.Browser ?? 'browser'} at ${wsUrl}`]
          } catch (e) {
            return err(`cannot reach browser CDP at ${raw}: ${String((e as Error)?.message ?? e)}`, -32603)
          }
        } else if (!wsUrl.startsWith('ws://') && !wsUrl.startsWith('wss://')) {
          return err(`browser connect expects an http://host:port or ws://... endpoint, got '${raw}'`, -32602)
        }
        // verify the WebSocket is reachable (a real handshake; don't persist config on failure)
        try {
          await new Promise<void>((resolveP, rejectP) => {
            const sock = new WebSocket(wsUrl)
            const timer = setTimeout(() => { try { sock.close() } catch { /* ignore */ } rejectP(new Error('CDP websocket connect timed out')) }, 4000)
            sock.onopen = () => { clearTimeout(timer); try { sock.close() } catch { /* ignore */ }; resolveP() }
            sock.onerror = () => { clearTimeout(timer); rejectP(new Error('CDP websocket handshake failed')) }
          })
        } catch (e) {
          return err(`browser CDP websocket not reachable (${wsUrl}): ${String((e as Error)?.message ?? e)}`, -32603)
        }
        process.env.BROWSER_CDP_URL = wsUrl
        try { b.setConfigValue(['browser', 'cdp_url'], wsUrl) } catch { /* a persist failure doesn't affect this connection */ }
        if (!messages.length) messages = [`connected to ${wsUrl}`]
        try { (ctx as unknown as { tools?: { get?: (n: string) => unknown } }).tools?.get?.('browser_cdp') } catch { /* ignore */ }
        return ok({ connected: true, url: wsUrl, messages })
      }
      return err(`unknown browser.manage action '${action}' (use connect|status|disconnect)`, -32602)
    }

    case 'process.list': {
      const sid = str(params, 'session_id') ?? ''
      const reg = (ctx as unknown as { processes?: { list?: (owner?: string) => unknown } }).processes
      return ok(reg?.list ? reg.list(sid || undefined) : { processes: [] })
    }
    case 'subagent.tail': {
      const id = str(params, 'subagent_id') ?? str(params, 'id') ?? ''
      if (!id) return err('subagent_id is required')
      if (!ctx.delegate || typeof ctx.delegate.tail !== 'function') return ok({ subagent_id: id, available: false, text: '', truncated: false })
      const tail = ctx.delegate.tail(id, num(params, 'max_chars') ?? 20000)
      if (!tail) return ok({ subagent_id: id, available: false, text: '', truncated: false })
      return ok(tail)
    }
    case 'session.account_usage': {
      // Deapth connects to its own provider directly, not a Nous Portal subscription; honestly returns no plan info (not a fake success)
      const provider = String(b.readConfig().model?.provider ?? '').toLowerCase()
      const nous = provider === 'nous' || provider === 'nous_portal'
      return ok({ lines: [], nous_lines: [], nous_route: nous })
    }
    case 'input.detect_drop': {
      const raw = String(str(params, 'text') ?? '')
      let t = raw.trim()
      if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) t = t.slice(1, -1)
      if (/^file:\/\//i.test(t)) { try { t = decodeURIComponent(new URL(t).pathname) } catch { /* ignore */ } }
      if (t.startsWith('~/') || t === '~') t = join(homedir(), t.slice(1))
      // only handle when the whole input is one existing local path (including space-containing paths wrapped in quotes)
      try {
        if (t && /^(?:\/|[A-Za-z]:[\\/]|~)/.test(t) && existsSync(t)) {
          const st = statSync(t)
          const isImage = st.isFile() && Boolean(imageMimeOf(t))
          const name = t.split(/[\\/]/).filter(Boolean).pop() ?? t
          const dims = isImage ? pngDimensions(t) : null
          return ok({
            matched: true,
            ...(isImage ? { is_image: true, count: 1, path: t, ...(dims ?? {}) } : { is_image: false }),
            name,
            text: t,
          })
        }
      } catch { /* ignore */ }
      return ok({ matched: false })
    }
    case 'image.render': {
      const path = str(params, 'path') ?? ''
      const cols = num(params, 'cols') ?? 40
      const rows = num(params, 'rows') ?? 16
      if (!path) return err('path is required')
      try {
        const cfg = b.readConfig()
        const inline = cfg?.display?.inline_images
        if (inline === false || String(inline).toLowerCase() === 'off' || String(inline).toLowerCase() === 'false') return ok({ mode: 'off' })
        if (!existsSync(path)) return ok({ mode: 'off' })
        if (imageMimeOf(path) !== 'image/png') return ok({ mode: 'off' })
        return ok(renderPngUnicode(path, cols, rows))
      } catch { return ok({ mode: 'off' }) }
    }
    case 'shared_metrics.slash_command':
    case 'shared_metrics.startup_latency':
    case 'shared_metrics.set': {
      // local metrics persisted (logs/metrics.jsonl), never reported to any external service; only safe fields recorded when there's no matching backend field
      try {
        const p = join(b.home, 'logs', 'metrics.jsonl')
        mkdirSync(dirname(p), { recursive: true })
        const rec: Record<string, unknown> = { ts: Date.now(), method, surface: 'tui' }
        for (const k of ['command', 'elapsed_ms', 'launch_id', 'name', 'value']) {
          const v = params[k]
          if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') rec[k] = v
        }
        appendFileSync(p, JSON.stringify(rec) + '\n', 'utf8')
      } catch { /* metrics best-effort */ }
      return ok({ ok: true })
    }
    case 'model.disconnect': {
      const provider = str(params, 'provider') ?? str(params, 'slug') ?? 'default'
      const cfg = b.readConfig()
      const mainProvider = String(cfg.model?.provider ?? '')
      const isMain = provider === 'default' || provider === mainProvider
      const path = isMain ? ['model', 'api_key'] : ['model_providers', provider, 'api_key']
      b.setConfigValue(path, '')
      const cfg2 = b.readConfig()
      const p2 = isMain ? (cfg2.model ?? {}) : ((cfg2.model_providers ?? {})[provider] ?? {})
      const slug = isMain ? String(cfg2.model?.provider ?? provider) : provider
      const modelList = Array.isArray(p2.models) ? p2.models.map(String) : (p2.model ? [String(p2.model)] : [])
      return ok({ ok: true, disconnected: true, provider: { slug, name: slug, model: (p2 as any).model ?? null, models: modelList, total_models: modelList.length, is_current: isMain, authenticated: false, has_key: false, base_url: (p2 as any).base_url ?? null, primary: isMain } })
    }

    // ── subagents ──────────────────────────────────────────────────────
    case 'subagent.list': {
      if (!ctx.delegate) return ok({ subagents: [], delegations: [] })
      const records: Array<Record<string, unknown>> =
        typeof ctx.delegate.listRecords === 'function' ? ctx.delegate.listRecords() as Array<Record<string, unknown>> : []
      const filterSid = str(params, 'session_id')
      const filtered = filterSid ? records.filter((r) => !r.parentId || r.parentId === filterSid) : records
      return ok({
        text: typeof ctx.delegate.list === 'function' ? ctx.delegate.list() : '',
        subagents: filtered.map((r) => ({
          subagent_id: r.id,
          child_session_id: r.id,
          parent_id: r.parentId ?? filterSid ?? null,
          delegation_id: r.delegationId ?? null,
          depth: Number(r.depth ?? 1),
          goal: r.goal,
          model: r.model ?? null,
          started_at: Math.floor(Number(r.startedAt ?? 0) / 1000),
          status: r.status,
          tool_count: Number(r.toolCount ?? 0),
          last_tool: r.lastTool ?? null,
          toolsets: r.toolsets ?? null,
          task_index: r.taskIndex ?? 0,
          task_count: r.taskCount ?? 1,
        })),
        delegations: [],
      })
    }
    case 'delegation.status': {
      if (!ctx.delegate) return ok({ active: [], paused: false, max_spawn_depth: 1, max_concurrent_children: 0 })
      const records: Array<Record<string, unknown>> =
        typeof ctx.delegate.listRecords === 'function' ? ctx.delegate.listRecords() as Array<Record<string, unknown>> : []
      return ok({
        active: records.filter((r) => r.status === 'running' || r.status === 'queued').map((r) => ({
          subagent_id: r.id,
          child_session_id: r.id,
          parent_id: r.parentId ?? null,
          delegation_id: r.delegationId ?? null,
          depth: Number(r.depth ?? 1),
          goal: r.goal,
          model: r.model ?? null,
          started_at: Math.floor(Number(r.startedAt ?? 0) / 1000),
          status: r.status,
          tool_count: Number(r.toolCount ?? 0),
          last_tool: r.lastTool ?? null,
          toolsets: r.toolsets ?? null,
          task_index: r.taskIndex ?? 0,
          task_count: r.taskCount ?? 1,
        })),
        paused: Boolean(ctx.delegate.isPaused),
        max_spawn_depth: typeof (ctx.delegate as unknown as { maxSpawnDepth?: number }).maxSpawnDepth === 'number' ? (ctx.delegate as unknown as { maxSpawnDepth: number }).maxSpawnDepth : 1,
        max_concurrent_children: typeof ctx.delegate.maxConcurrent === 'number' ? ctx.delegate.maxConcurrent : 1,
      })
    }
    case 'setup.runtime_check': {
      const cfg = b.readConfig()
      const al = ctx.agentLoop as { provider?: string; model?: string } | undefined
      const requested = str(params, 'provider') ?? ''
      const providers = (cfg.model_providers ?? {}) as Record<string, { model?: string; api_key?: string; base_url?: string }>
      const provider = requested || String(cfg.model?.provider ?? al?.provider ?? '').trim()
      const pconf = provider && provider !== 'default' ? providers[provider] : undefined
      const model = String(pconf?.model ?? cfg.model?.model ?? al?.model ?? '').trim() || null
      const resolved = Boolean(provider) && (provider === 'default' || provider === String(cfg.model?.provider ?? '') || Boolean(pconf))
      const hasCredential = Boolean(pconf?.api_key || cfg.model?.api_key) || Boolean(pconf?.base_url) || Boolean(process.env.DEAPTH_MODEL_API_KEY)
      const okValue = resolved && Boolean(model) && (provider === 'default' || Boolean(pconf) || provider === String(cfg.model?.provider ?? '')) && (hasCredential || Boolean(process.env.DEAPTH_MODEL_BASE_URL))
      return ok({
        ok: okValue,
        provider: provider || null,
        model,
        ...(okValue ? { source: pconf ? 'profile' : 'default' } : { error: !resolved ? `provider '${provider || '(none)'}' is not configured` : !model ? 'no model configured for provider' : 'provider has no credential or endpoint', error_code: 'runtime_not_ready' }),
      })
    }
    case 'session.status': {
      const requestedId = str(params, 'session_id') ?? (b.currentSession() ? String(b.currentSession().id) : '')
      const live = requestedId ? ((ctx as { sessions?: { get?: (id: string) => unknown } }).sessions?.get?.(requestedId) ?? (b.currentSession() && String(b.currentSession().id) === requestedId ? b.currentSession() : undefined)) : b.currentSession()
      if (!live) return ok({ output: `No active session${requestedId ? ` (${requestedId})` : ''}.` })
      const header = (live as { header?: Record<string, unknown> }).header ?? {}
      const events = typeof (live as { events?: () => unknown[] }).events === 'function' ? ((live as { events: () => unknown[] }).events() ?? []) : []
      const lines = [
        `Session: ${String((live as { id?: unknown }).id ?? requestedId)}`,
        `Events: ${events.length}`,
        ...(header.cwd ? [`Working directory: ${String(header.cwd)}`] : []),
        ...(header.projectDir ? [`Project: ${String(header.projectDir)}`] : []),
        ...(header.artifactDir ? [`Artifacts: ${String(header.artifactDir)}`] : []),
      ]
      return ok({ output: lines.join('\n') })
    }
    case 'terminal.resize': {
      const cols = Number(params.cols ?? 80)
      return ok({ cols: Number.isFinite(cols) && cols > 0 ? Math.trunc(cols) : 80, supported: false, note: 'terminal.resize is not supported (no PTY resize backend is attached); size tracking stays local to the client' })
    }
    case 'subagent.roster': {
      const records: Array<Record<string, unknown>> = typeof ctx.delegate?.listRecords === 'function' ? ctx.delegate.listRecords() as Array<Record<string, unknown>> : []
      const byParent = new Map<string, Array<Record<string, unknown>>>()
      for (const r of records) {
        const pid = String(r.parentId ?? '')
        if (!pid) continue
        const arr = byParent.get(pid) ?? []
        arr.push(r); byParent.set(pid, arr)
      }
      const sessions = [...byParent.entries()].map(([sessionId, rows]) => ({
        session_id: sessionId,
        subagents: rows.length,
        background: rows.filter((r) => r.background === true).length,
        tasks: rows.map((r) => ({ subagent_id: String(r.id ?? ''), goal: String(r.goal ?? ''), status: String(r.status ?? 'unknown'), started_at: Math.floor(Number(r.startedAt ?? 0) / 1000) })),
      }))
      return ok({ sessions })
    }
    case 'agents.list': {
      const reg = (ctx as unknown as { processes?: { list?: (owner?: string) => { processes?: Array<Record<string, unknown>> } } }).processes
      const rows = (reg?.list ? reg.list(undefined).processes ?? [] : []).map((p) => ({
        session_id: String(p.session_id ?? ''), command: String(p.command ?? ''), status: String(p.status ?? ''), uptime: Number(p.uptime_seconds ?? 0),
      }))
      return ok({ processes: rows })
    }
    case 'wake.status': {
      return ok({ available: false, enabled: false, listening: false, armed: false, hint: 'wake word listening is not supported in this runtime' })
    }
    case 'system.battery': {
      if (platform() !== 'darwin') return ok({ available: false })
      try {
        const r = spawnSync('pmset', ['-g', 'batt'], { encoding: 'utf8', timeout: 3000 })
        const out = r.stdout ?? ''
        const m = /(\d+)%/.exec(out)
        if (!m) return ok({ available: false })
        const plugged = /AC Power/.test(out)
        return ok({ available: true, percent: Number(m[1]), plugged, category: plugged ? 'ac' : 'battery' })
      } catch { return ok({ available: false }) }
    }
    case 'clipboard.paste': {
      const sid = str(params, 'session_id') ?? (() => { try { return String(b.currentSession()?.id ?? '') } catch { return '' } })()
      if (!sid) return ok({ attached: false, message: 'no active session' })
      try {
        const liveSess = (() => { try { return ctx.sessions?.get?.(sid) ?? b.currentSession() } catch { return undefined } })()
        const artifactDir = String(liveSess?.header?.artifactDir ?? join(b.home, 'workspace', 'default', 'artifacts'))
        const dir = join(artifactDir, 'uploads')
        mkdirSync(dir, { recursive: true })
        const tag = sessionTag(sid)
        let outPath = join(dir, `${tag}-clipboard-${Date.now()}.png`)
        for (let i = 2; existsSync(outPath) && i < 500; i += 1) outPath = join(dir, `${tag}-clipboard-${Date.now()}-${i}.png`)
        if (platform() === 'darwin') {
          const script = `ObjC.import("AppKit");
function run(argv) {
  var img = $.NSImage.alloc.initWithPasteboard($.NSPasteboard.generalPasteboard);
  if (img.isNil()) return JSON.stringify({ ok: false, reason: 'no image in clipboard' });
  var rep = $.NSBitmapImageRep.imageRepWithData(img.TIFFRepresentation);
  if (!rep || rep.isNil()) return JSON.stringify({ ok: false, reason: 'unsupported clipboard image' });
  var png = rep.representationUsingTypeProperties($.NSPNGFileType, $({}));
  var okWrite = png.writeToFileAtomically(argv[0], true);
  return JSON.stringify({ ok: Boolean(okWrite), width: img.size.width, height: img.size.height });
}`
          const r = spawnSync('osascript', ['-l', 'JavaScript', '-e', script, outPath], { encoding: 'utf8', timeout: 8000 })
          let parsed: { ok?: boolean; width?: number; height?: number; reason?: string } = {}
          try { parsed = JSON.parse((r.stdout ?? '').trim()) as typeof parsed } catch { /* ignore */ }
          if (parsed.ok && existsSync(outPath)) {
            return ok({ attached: true, path: outPath, mime: 'image/png', width: parsed.width, height: parsed.height, count: 1, token_estimate: 0 })
          }
          return ok({ attached: false, message: parsed.reason === 'unsupported clipboard image' ? 'clipboard image format is not supported (PNG/TIFF expected)' : 'No image found in clipboard' })
        }
        if (platform() === 'linux') {
          const r = spawnSync('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o'], { timeout: 5000 })
          if (r.status === 0 && r.stdout && r.stdout.length > 0) {
            writeFileSync(outPath, r.stdout)
            return ok({ attached: true, path: outPath, mime: 'image/png', count: 1, token_estimate: 0 })
          }
          return ok({ attached: false, message: 'No image found in clipboard (xclip required)' })
        }
        return ok({ attached: false, message: 'clipboard image paste is not supported on this platform' })
      } catch (e) {
        return ok({ attached: false, message: `clipboard paste failed: ${String((e as Error)?.message ?? e)}` })
      }
    }
    case 'subagent.steer': {
      if (!ctx.delegate?.steer) return err('delegate unavailable', -32603)
      const id = str(params, 'subagent_id') ?? str(params, 'id')
      if (!id) return err('subagent_id is required')
      return ok({ result: ctx.delegate.steer(id, str(params, 'message') ?? '') })
    }
    case 'subagent.interrupt': {
      if (!ctx.delegate?.stop) return err('delegate unavailable', -32603)
      const id = str(params, 'subagent_id') ?? str(params, 'id')
      if (!id) return err('subagent_id is required')
      return ok({ result: ctx.delegate.stop(id) })
    }

    // ── stats / diagnostics / misc ───────────────────────────────────────────
    case 'usage.bars': {
      const session = b.currentSession()
      let input = 0, output = 0, cacheRead = 0, lastPrompt = 0
      if (session) {
        for (const ev of session.events()) {
          if (ev.usage) {
            input += ev.usage.inputTokens ?? 0
            output += ev.usage.outputTokens ?? 0
            cacheRead += ev.usage.cacheReadTokens ?? 0
            lastPrompt = ev.usage.inputTokens ?? lastPrompt
          }
        }
      }
      const cfg = b.readConfig()
      const total = Number(cfg.model?.context_length) > 0 ? Number(cfg.model.context_length) : 200_000
      return ok({
        bars: [
          { key: 'context', used: lastPrompt, total, pct: total > 0 ? Math.min(100, Math.round((lastPrompt / total) * 100)) : 0 },
          { key: 'tokens_in', used: input, total: null, pct: null },
          { key: 'tokens_out', used: output, total: null, pct: null },
          { key: 'cache_read', used: cacheRead, total: input || null, pct: input > 0 ? Math.round((cacheRead / input) * 100) : null },
        ],
      })
    }
    case 'verification.status': {
      const sid = str(params, 'session_id') ?? (b.currentSession() ? String(b.currentSession().id) : '')
      const st = ctx.agentLoop?.verificationStatus?.(sid) ?? { status: 'unknown', edited_since_verify: false, last_edit_at: null, last_verify_at: null, last_verify_command: null }
      return ok({ verification: st })
    }
    case 'rollback.list': {
      const session = str(params, 'session_id') ? await b.ensureSession(str(params, 'session_id')) : b.currentSession()
      const cwd = str(params, 'cwd') ?? (session?.header?.projectDir ?? session?.header?.cwd)
      if (!cwd || !ctx.checkpoint?.listFileCheckpoints) return ok({ ok: true, enabled: false, directory: cwd ?? null, checkpoints: [] })
      const list = ctx.checkpoint.listFileCheckpoints(cwd)
      return ok({
        ok: true,
        enabled: true,
        directory: cwd,
        checkpoints: list.map((m: any, i: number) => ({
          hash: m.id,
          index: i + 1,
          saved_at: m.createdAt,
          files: m.files?.length ?? 0,
          session_id: m.sessionId,
        })),
      })
    }
    case 'rollback.diff': {
      const session = str(params, 'session_id') ? await b.ensureSession(str(params, 'session_id')) : b.currentSession()
      const cwd = str(params, 'cwd') ?? (session?.header?.projectDir ?? session?.header?.cwd)
      const hash = str(params, 'hash') ?? ''
      if (!cwd || !ctx.checkpoint?.diffFileCheckpoint) return ok({ ok: false, error: 'no working directory for this session', stat: '', diff: '' })
      const d = ctx.checkpoint.diffFileCheckpoint(cwd, hash)
      if (!d) return ok({ ok: false, error: `checkpoint '${hash}' not found for ${cwd}`, stat: '', diff: '' })
      return ok({ ok: true, hash: d.hash, saved_at: d.savedAt, added: d.added, deleted: d.deleted, modified: d.modified, stat: d.stat, diff: d.diff, rendered: d.diff })
    }
    case 'rollback.restore': {
      const session = str(params, 'session_id') ? await b.ensureSession(str(params, 'session_id')) : b.currentSession()
      const cwd = str(params, 'cwd') ?? (session?.header?.projectDir ?? session?.header?.cwd)
      const hash = str(params, 'hash') ?? ''
      if (!cwd || !ctx.checkpoint?.restoreFileCheckpoint) return ok({ success: false, error: 'no working directory for this session', restored_files: [], skipped_user_edits: [], failed_deletes: [] })
      const r = ctx.checkpoint.restoreFileCheckpoint(cwd, hash, {
        ...(str(params, 'file_path') ? { file_path: str(params, 'file_path') } : {}),
        ...(params.all === true ? { all: true } : {}),
      })
      return ok(r)
    }
    case 'rollback.session_diff':
      return handleExtraRpc(b, 'rollback.diff', params)
    case 'machine.facts':
      return ok({ platform: platform(), arch: arch(), release: release(), cpus: cpus().length, total_mem_bytes: totalmem(), home: b.home })
    case 'project.facts': {
      const session = b.currentSession()
      const header = session?.header ?? {}
      return ok({ cwd: header.cwd ?? null, project_dir: header.projectDir ?? header.cwd ?? null })
    }
    // ── background side tasks (prompt.background / prompt.btw): unified startSideTask (context inheritance / persistence / cancelable / CompletionQueue) ──
    case 'prompt.background':
    case 'prompt.btw': {
      const prompt = str(params, 'prompt') ?? str(params, 'text') ?? str(params, 'message')
      if (!prompt) return err('prompt is required')
      const kind = method === 'prompt.btw' ? 'btw' : 'background'
      const parent = str(params, 'session_id') ? await b.ensureSession(str(params, 'session_id')) : b.currentSession()
      const sid = parent ? String(parent.id) : undefined
      if (!sid) return err('no active session for side task')
      try {
        const res = await b.startSideTask?.(kind, prompt, sid) ?? { error: 'side task service unavailable' }
        if (res && typeof res === 'object' && 'error' in res) return err(String((res as { error?: unknown }).error ?? 'failed to start side task'))
        return ok(res)
      } catch (e) {
        return err(String((e as Error)?.message ?? e))
      }
    }
    case 'background.list': {
      return ok({ tasks: typeof b.listSideTasks === 'function' ? b.listSideTasks() : [] })
    }
    case 'background.cancel': {
      const taskId = str(params, 'task_id') ?? str(params, 'taskId') ?? str(params, 'id') ?? ''
      if (!taskId) return err('task_id is required')
      try {
        const res = await b.cancelSideTask?.(taskId) ?? { status: 'not_found', error: 'side task service unavailable' }
        if (res && typeof res === 'object' && res.status === 'not_found') return err(String(res.error ?? 'not found'))
        return ok(res)
      } catch (e) {
        return err(String((e as Error)?.message ?? e))
      }
    }

    // ── command resolve / dispatch / observe + cli.exec ─────────────────────────────
    case 'command.resolve': {
      const rawInput = (str(params, 'input') ?? str(params, 'name') ?? '').trim()
      if (!rawInput) return err('input (or name) is required')
      const command = rawInput.startsWith('/') ? rawInput : `/${rawInput}`
      const name = command.replace(/^\//, '').split(/\s+/)[0]?.toLowerCase() ?? ''
      const args = command.replace(/^\//, '').split(/\s+/).slice(1).join(' ')
      try {
        const resolution = await ctx.slash.resolve(command)
        const skills = ctx.skills ? await ctx.skills.list?.() : []
        const builtin = ['learn', 'compress', 'skills', 'sessions', 'memory', 'model', 'usage', 'cron', 'approve', 'deny', 'help', 'tools', 'mcp', 'plugins', 'statusbar', 'reasoning', 'new', 'clear', 'exit']
        return ok({
          ok: true,
          found: Boolean(resolution) || builtin.includes(name) || (skills as string[]).includes(name),
          name,
          args,
          kind: resolution ? (resolution.kind ?? (skills as string[]).includes(name) ? 'skill' : 'builtin') : builtin.includes(name) ? 'builtin' : (skills as string[]).includes(name) ? 'skill' : 'unknown',
          resolution: resolution ?? null,
        })
      } catch (e) {
        return ok({ ok: false, found: false, name, args, error: String((e as Error)?.message ?? e) })
      }
    }
    case 'command.observe': {
      const rawInput = (str(params, 'input') ?? str(params, 'name') ?? '').trim()
      if (!rawInput) return err('input (or name) is required')
      const command = rawInput.startsWith('/') ? rawInput : `/${rawInput}`
      const name = command.replace(/^\//, '').split(/\s+/)[0]?.toLowerCase() ?? ''
      return ok({ ok: true, observed: true, name, input: command })
    }
    case 'command.dispatch': {
      const rawInput = (str(params, 'input') ?? str(params, 'name') ?? '').trim()
      if (!rawInput) return err('input (or name) is required')
      const command = rawInput.startsWith('/') ? rawInput : `/${rawInput}`
      try {
        const session = str(params, 'session_id') ? await b.ensureSession(str(params, 'session_id')) : b.currentSession()
        if (!session) return ok({ ok: false, error: 'no active session' })
        const resolution = await ctx.slash.resolve(command)
        if (!resolution) return ok({ ok: false, error: `unknown command '${command.split(/\s+/)[0]}'` })
        const output = await ctx.slash.execute(resolution, session)
        return ok({ ok: true, output, type: null })
      } catch (e) {
        return ok({ ok: false, error: String((e as Error)?.message ?? e) })
      }
    }
    case 'cli.exec': {
      const argv = Array.isArray(params.argv) ? (params.argv as unknown[]).map(String) : []
      if (!argv.length) return err('argv is required')
      const blockedInteractive = new Set(['tui', 'chat', 'serve', 'gateway', 'mcp'])
      if (blockedInteractive.has(argv[0] ?? '')) {
        return ok({ blocked: true, code: 0, output: '', hint: `'deapth ${argv[0]}' is interactive and cannot be run via cli.exec.` })
      }
      const timeoutMs = typeof params.timeout === 'number' && params.timeout > 0 ? Math.min(Math.trunc(params.timeout * 1000), 300_000) : 30_000
      let entry: string | undefined
      try {
        const here = dirname(fileURLToPath(import.meta.url))
        const cliRoot = join(here, '..', '..', '..', '..', 'apps', 'deapth-cli')
        const candidate = existsSync(join(cliRoot, 'bin', 'deapth.mjs')) ? join(cliRoot, 'bin', 'deapth.mjs') : join(cliRoot, 'lib', 'index.js')
        if (existsSync(candidate)) entry = candidate
      } catch { /* ignore */ }
      const cmd = entry ? process.execPath : 'deapth'
      const args = entry ? [entry, ...argv] : argv
      const sub = (ctx as unknown as { subprocess?: { spawn: (req: Record<string, unknown>) => any } }).subprocess
      if (!sub?.spawn) return ok({ blocked: false, code: -1, output: '', hint: 'subprocess service unavailable' })
      let handle: any
      try {
        handle = sub.spawn({ command: cmd, args, env: { DEAPTH_HOME: b.home, DEAPTH_APP: 'deapth-cli' }, envMode: 'inherit', stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', windowsHide: true, meta: { service: 'cli.exec' } })
      } catch (e) {
        return ok({ blocked: false, code: -1, output: String((e as Error)?.message ?? e), hint: 'failed to spawn deapth CLI' })
      }
      return await new Promise<ExtraRpcOutcome>((resolve) => {
        let out = ''
        let settled = false
        const timer = setTimeout(() => { void handle.terminate({ graceMs: 500 }).catch(() => {}) }, timeoutMs)
        const finish = (code: number, timedOut = false) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(ok({ blocked: false, code, output: out, ...(timedOut ? { hint: `timed out after ${timeoutMs / 1000}s` } : {}) }))
        }
        handle.onEvent((ev: any) => {
          if ((ev.type === 'stdout' || ev.type === 'stderr') && out.length < 200_000) out += ev.chunk.toString()
        })
        void handle.wait().then((exit: any) => {
          if (exit.error) finish(-1)
          else finish(exit.code ?? -1)
        }).catch((e: unknown) => resolve(ok({ blocked: false, code: -1, output: String((e as Error)?.message ?? e), hint: 'failed to spawn deapth CLI' })))
        setTimeout(() => { if (!settled) finish(-1, true) }, timeoutMs + 100)
      })
    }

    // ── session extensions (branch/cwd/export/save/redirect/hidden/archive/workspace/foreign) ──
    case 'session.branch':
    case 'session.branch_whole':
    case 'session.branch_stored': {
      const sourceId = str(params, 'session_id') ?? str(params, 'stored_session_id') ?? str(params, 'parent_session_id') ?? (b.currentSession() ? String(b.currentSession().id) : '')
      if (!sourceId) return err('session_id is required')
      const src = await loadSourceSession(ctx, sourceId)
      if (!src) return err(`Session '${sourceId}' not found`, -32000)
      const newId = `local-${randomBytes(32).toString('hex')}`
      const child = await b.ensureSession(newId, {
        ...(src.header?.cwd ? { cwd: src.header.cwd } : {}),
        ...(src.header?.projectDir ? { projectDir: src.header.projectDir } : {}),
        parentSession: sourceId,
      })
      const copied = copyEvents(child, src.events)
      try { await ctx.sessions.flush?.(child) } catch { /* ignore */ }
      return ok({
        ok: true,
        session_id: newId,
        stored_session_id: newId,
        parent_session: sourceId,
        messages: copied,
        ...(method === 'session.branch_whole' ? {} : { events: child.events?.() ?? [] }),
      })
    }
    case 'session.cwd.set': {
      const newCwd = str(params, 'cwd')
      if (!newCwd) return err('cwd is required')
      const session = str(params, 'session_id') ? await b.ensureSession(str(params, 'session_id')) : b.currentSession()
      if (!session) return err('no active session')
      try {
        ;(session as any).header = { ...session.header, cwd: newCwd }
      } catch (e) {
        return err(`session.cwd.set failed: ${String((e as Error)?.message ?? e)}`, -32603)
      }
      return ok({ ok: true, cwd: newCwd, session_id: String(session.id) })
    }
    case 'session.export': {
      const sid = str(params, 'session_id') ?? (b.currentSession() ? String(b.currentSession().id) : '')
      if (!sid) return err('session_id is required')
      const src = await loadSourceSession(ctx, sid)
      if (!src) return err(`Session '${sid}' not found`, -32000)
      const format = str(params, 'format') ?? 'markdown'
      if (format === 'jsonl') {
        const content = src.events.map((e) => JSON.stringify(e)).join('\n') + (src.events.length ? '\n' : '')
        return ok({ ok: true, session_id: sid, format: 'jsonl', content, suggested_filename: `${sid}.jsonl` })
      }
      if (format === 'json') {
        return ok({ ok: true, session_id: sid, format: 'json', content: JSON.stringify({ session_id: sid, header: src.header, events: src.events }, null, 2) + '\n', suggested_filename: `${sid}.json` })
      }
      const content = renderTranscript(sid, src.events)
      return ok({ ok: true, session_id: sid, format: 'markdown', content, suggested_filename: `${sid}.md` })
    }
    case 'session.save': {
      const sid = str(params, 'session_id') ?? (b.currentSession() ? String(b.currentSession().id) : '')
      if (!sid) return err('session_id is required')
      const src = await loadSourceSession(ctx, sid)
      if (!src) return err(`Session '${sid}' not found`, -32000)
      const dir = join(b.home, 'sessions', 'saved')
      mkdirSync(dir, { recursive: true })
      const path = join(dir, `${sid.replace(/[^A-Za-z0-9._-]/g, '_')}.md`)
      writeFileSync(path, renderTranscript(sid, src.events), 'utf8')
      return ok({ ok: true, saved: true, session_id: sid, path })
    }
    case 'session.redirect': {
      const message = str(params, 'message') ?? str(params, 'text') ?? str(params, 'content')
      if (!message) return err('message is required')
      if (typeof ctx.agentLoop?.interrupt !== 'function') return err('agentLoop unavailable', -32603)
      const sid = str(params, 'session_id') ?? (b.currentSession() ? String(b.currentSession()!.id) : undefined)
      ctx.agentLoop.interrupt(message, sid)
      const liveRunning = Boolean((ctx.agentLoop as any).isInterruptPending?.(sid) ?? (ctx.agentLoop as any).interruptPending)
      return ok({ ok: true, redirected: true, queued: true, running: liveRunning })
    }
    case 'session.set_hidden':
    case 'session.archive': {
      const sid = str(params, 'session_id')
      if (!sid) return err('session_id is required')
      const field = method === 'session.set_hidden' ? 'hidden' : 'archived'
      const value = params.value === true || params[field] === true || params.hidden === true || params.archived === true
      const meta = readSessionMeta(b.home)
      const row = meta[sid] ?? {}
      if (value) (row as any)[field] = true
      else delete (row as any)[field]
      meta[sid] = row
      writeSessionMeta(b.home, meta)
      return ok({ ok: true, session_id: sid, [field]: value })
    }
    case 'session.workspace.move': {
      const sid = str(params, 'session_id')
      const newCwd = str(params, 'cwd') ?? str(params, 'workspace')
      if (!sid || !newCwd) return err('session_id and cwd are required')
      const session = ctx.sessions?.get?.(sid)
      if (session) {
        try { (session as any).header = { ...session.header, cwd: newCwd } } catch { /* ignore */ }
      }
      return ok({ ok: true, session_id: sid, cwd: newCwd })
    }
    case 'session.foreign.list': {
      const dir = join(b.home, 'sessions', 'saved')
      const sessions: Array<Record<string, unknown>> = []
      try {
        for (const f of readdirSync(dir)) {
          if (!f.endsWith('.md')) continue
          const st = statSync(join(dir, f))
          sessions.push({ id: f.replace(/\.md$/, ''), name: f, size: st.size, saved_at: st.mtimeMs, path: join(dir, f) })
        }
      } catch { /* none */ }
      return ok({ ok: true, sessions })
    }
    case 'session.foreign.preview': {
      const path = str(params, 'path') ?? str(params, 'name')
      const sid = str(params, 'session_id')
      const file = path && existsSync(path) ? path : sid ? join(b.home, 'sessions', 'saved', `${sid}.md`) : undefined
      if (!file || !existsSync(file)) return err('foreign session not found')
      const content = readFileSync(file, 'utf8')
      return ok({ ok: true, path: file, preview: content.slice(0, 4000), chars: content.length })
    }
    case 'session.foreign.import': {
      const file = str(params, 'path')
      if (!file || !existsSync(file)) return err('path to an exported .md file is required')
      const content = readFileSync(file, 'utf8')
      const newId = `local-${randomBytes(32).toString('hex')}`
      const child = await b.ensureSession(newId)
      child.append('user/message', { content: `Imported foreign transcript:\n\n${content}` })
      try { await ctx.sessions.flush?.(child) } catch { /* ignore */ }
      return ok({ ok: true, session_id: newId, stored_session_id: newId, chars: content.length })
    }
    case 'session.worktrees':
      return ok({ ok: true, supported: false, worktrees: [], reason: 'session.worktrees is not supported by the gateway runtime; use the CLI worktree commands.' })
    case 'session.automation':
      return ok({ ok: false, error: 'session.automation (/goal, /loop, /heartbeat) is not supported in this runtime.' })
    case 'session.control':
    case 'session.control.read': {
      const sid = str(params, 'session_id')
      const paused = existsSync(join(b.home, 'states', 'paused.json'))
      const running = Boolean(sid ? (ctx.agentLoop as any)?.isInterruptPending?.(sid) : (ctx.agentLoop as any)?.interruptPending)
      return ok({ ok: false, supported: false, error: 'session.control is not supported in this runtime (use delegation.pause / session.interrupt)', control: { paused, running, supported: [] } })
    }

    case 'computer_use.status': {
      const st = getCuaDriverStatus(b.home)
      const permissions = st.installed ? getCuaPermissionsStatus() : { platform: process.platform, platform_supported: process.platform === 'darwin', installed: false, ready: false, can_grant: process.platform === 'darwin' }
      const optIn = Boolean(((b.readConfig() || {}) as any)?.computer_use?.autostart === true)
      return ok({ ok: true, ...st, permissions, autostart: getCuaAutostartStatus(optIn) })
    }
    case 'computer_use.install': {
      const r = installCuaDriverFromRepo({ upgrade: params.upgrade === true, cn: params.cn === true || process.env.DEAPTH_MIRROR === 'cn', url: str(params, 'url'), timeoutMs: 300000 })
      if (!r.ok) return err(`computer_use.install failed: ${(r.output || `exit ${r.code}`).slice(-1200)}`, -32000)
      const st = getCuaDriverStatus(b.home)
      const optIn = Boolean(((b.readConfig() || {}) as any)?.computer_use?.autostart === true)
      const autostart = process.platform === 'win32' ? syncCuaAutostart(optIn) : getCuaAutostartStatus(optIn)
      return ok({ ok: true, output: r.output.slice(-2000), status: st, autostart })
    }
    case 'computer_use.grant': {
      if (process.platform !== 'darwin') return err('computer_use.grant is only supported on macOS (no TCC permission model on this platform)', -32602)
      const st = getCuaDriverStatus(b.home)
      if (!st.installed) return err('cua-driver is not installed; run computer_use.install first', -32000)
      const r = runCuaDriver(['permissions', 'grant'], 180000)
      return ok({ ok: r.ok, code: r.code, output: `${r.stdout}\n${r.stderr}`.trim().slice(-2000), permissions: getCuaPermissionsStatus(), status: getCuaDriverStatus(b.home) })
    }
    case 'computer_use.skip': {
      setCuaPreference(params.skipped !== false, b.home)
      return ok({ ok: true, ...readCuaPreferences(b.home), status: getCuaDriverStatus(b.home) })
    }
    case 'connection.respond':
      return ok({ ok: true, accepted: true })
    case 'diagnostics.share_nous':
      return ok({ ok: false, error: 'diagnostics sharing is not supported by deapth.' })
    case 'prompt.receipt':
      return ok({ ok: true, receipt: { received: true, session_id: b.currentSession() ? String(b.currentSession().id) : null } })
    case 'prompt.resolve_unknown':
      return ok({ ok: true, resolved: false, note: 'No unknown prompt state to resolve.' })

    default:
      return { handled: false }
  }
}

/** Check whether an unknown dir's mtime changed (for the change watcher). */
export function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs
  } catch {
    return 0
  }
}

const tuiPackCache = new Map<string, Record<string, string>>()
