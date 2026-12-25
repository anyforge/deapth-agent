/**
 * Gateway service (`ctx.gateway`): JSON-RPC 2.0 over stdio (newline-delimited), for CLI/TUI use.
 * Adapted from the Hermes `tui_gateway` contract (the RpcMethods +
 * GatewayEventMap of `@deapth/shared/gateway-contract.generated.ts`); method/event names match the subset the adapted TUI (apps/deapth-tui) actually calls/subscribes to.
 *
 *   - Request frame: `{"jsonrpc":"2.0","id":N|"r1","method":"prompt.submit","params":{...}}`
 *   - Response frame: `{"jsonrpc":"2.0","id":...,"result":{...}}` (errors go in `error:{code,message}`)
 *   - Event frame: `{"jsonrpc":"2.0","method":"event","params":{"type":"...","session_id":...,"seq":N,"payload":{...}}}`
 *     (payload is nested under `params.payload` — adapted from the Hermes `GatewayEvent` envelope, not flattened)
 *
 * Method surface (mapped to deapth kernel services; ones with no matching service return -32601 unsupported method):
 *   prompt.submit / session.{list,active_list,create,resume,activate,most_recent,info,stats,
 *   interrupt,mutate,close,title,usage,...} / slash.exec / tools.show / approval.respond /
 *   config.get/set / shell.exec + ping/gateway.ping/client.capabilities/runtime.describe handshake.
 *
 * Event types (Hermes naming):
 *   gateway.ready · message.{start,delta,complete} · reasoning.delta · session.{info,usage,stats}
 *   tool.{start,complete} · subagent.* · approval.{request,cancelled} · notice · error · session.updated.
 *
 * Disconnect/reconnect behavior: serve() emits `gateway.ready` on startup (with the replay_epoch handshake); every event frame is stamped with
 * `session_id`+`seq`; stdout only carries JSON-RPC frames (stderr flows separately through the child-process fd, and the client synthesizes
 * gateway.stderr), keeping the protocol stream clean (otherwise the client reports gateway.protocol_error).
 */

import { chmodSync, appendFileSync, readFileSync , unlinkSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { parse as parseYaml, parseDocument } from 'yaml'
import { createHash, randomBytes } from 'node:crypto'
import { exec as execCb } from 'node:child_process'
import { isAbsolute, basename, dirname, join, resolve, sep } from 'node:path'
import { connect as netConnect, type Socket } from 'node:net'
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { homedir } from 'node:os'
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { promisify } from 'node:util'
import { wireReasoningEffort, modelSupportsVision } from '@deapth/llm'
import { appLogger } from '@deapth/shared/logging'
import { getCuaDriverStatus, installCuaDriverFromRepo } from '@deapth/shared/computer-use'

/** Atomic config write (0600): temp file in same directory + rename, remove temp on failure.
 *  Mirrors Hermes atomic_config_replace / _path_write_lock: callers hold `${file}.lock` via withFileLockSync. */
function writeConfigAtomicSync(file: string, text: string): void {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  try {
    writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(tmp, 0o600) } catch { /* best effort */ }
    renameSync(tmp, file)
    try { chmodSync(file, 0o600) } catch { /* best effort */ }
  } catch (e) {
    try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
    throw e
  }
}
import { RPC_METHODS } from '@deapth/shared/gateway-events'
import { Context, Service } from '@deapth/cordis'
import { startWsServer, type WsSocket } from './ws-server.js'
import '@deapth/execution-shell'
import '@deapth/completions'
// Session class (session-store) — instantiated when creating/resuming a session; SessionInterface is the interface type from `@deapth/session`
import { Session } from '@deapth/session-store'
import { SessionId, SESSION_FORMAT_VERSION } from '@deapth/session'
import type { SessionHeader, Session as SessionInterface, SessionEvent, SessionUsage } from '@deapth/session'
// Import each service to load the `ctx.*` module augmentation (real imports activate the `declare module` blocks)
import '@deapth/agent-loop'
import '@deapth/session-store'
import '@deapth/session-persistence'
import '@deapth/tools'
import '@deapth/slash'
import '@deapth/skills'
import { safeUnzip, DEFAULT_MARKET_LIMITS } from '@deapth/skills'
import '@deapth/approval'
import '@deapth/paste'
import { sessionTag } from '@deapth/paste'
import { TOOLSETS, selectToolNames } from '@deapth/toolsets'
import { statSync } from 'node:fs'
import { handleExtraRpc } from './extra-rpc.ts'
import { withFileLockSync } from '@deapth/shared/file-lock'
import { setClarifyCallback, setVaultPromptCallback } from '@deapth/builtin-tools'
import { normalizeSandboxMode } from '@deapth/scope'
import '@deapth/scope'

const execAsync = promisify(execCb)

/** Application version (used for the brand-area `Deapth Agent v<version>` display; session format version is separate). */
const DEAPTH_APP_VERSION = '1.0.6'

/** Profile home used for TUI admission (canonical path, mirrors the TUI submissionDestination canonicalHome). */
function canonicalProfileHome(): string {
  const canonicalHome = (p: string): string => {
    try {
      return realpathSync(p)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      const parent = dirname(p)
      return parent === p ? p : join(canonicalHome(parent), basename(p))
    }
  }
  return canonicalHome(resolve(process.env.DEAPTH_HOME ?? join(homedir(), '.deapth')))
}

// WebSocket transport constants (adapted from Hermes `gateway/session_contract.py`):
// Client dial subprotocol = [PROTOCOL, TICKET_PREFIX + ticket]; the server echoes back PROTOCOL.
import { GATEWAY_SUPPORTED_METHODS, GATEWAY_SUPPORTED_EVENTS } from './capabilities.ts'

export const GATEWAY_WS_PROTOCOL = 'deapth-gateway-v1'
export const GATEWAY_WS_TICKET_PREFIX = 'deapth-gateway-ticket.'
function mkdirSyncBoot(dir: string): void { try { mkdirSync(dir, { recursive: true }) } catch { /* ignore */ } }
function rmSyncSafe(file: string): void { try { rmSync(file, { force: true }) } catch { /* ignore */ } }

// ---- Display helpers: citation sources + file manifest ----
// Extract written-file paths from tool args and web URLs from tool results; attach them to the payload on message.complete,
// so the TUI can render a "source index [1][2] (clickable)" + "files changed this turn" list at the end of the final reply.

const FILE_PATH_KEYS = ['path', 'file_path', 'filePath', 'filename', 'file'] as const

/** The `path` field of file-writing tools (write_file/patch/edit, etc.). */
function filePathFromArgs(args: Record<string, unknown> | undefined): string | null {
  if (!args) return null
  for (const key of FILE_PATH_KEYS) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

/** Extract http(s) URLs from tool result text (web_search / web_extract / browser_exec results).
 *  Tool function results are often JSON strings (`{"ok":true,"result":"URL: https://...\nTITLE: ..."}`),
 *  so unwrap the inner text before matching to avoid treating escape tails like `\nTITLE` as part of the URL; also exclude backslashes/backticks. */
// Only file-writing tools go into the "files changed this turn" list; read/search/terminal and the like do not.
const WRITE_TOOL_NAMES = new Set(['write_file', 'patch', 'edit_file', 'apply_patch', 'create_file', 'str_replace_editor'])
// Only web-search/browser tool result URLs enter Sources (URLs in terminal/grep logs do not count as sources).
const SOURCE_TOOL_RE = /^(web_|browser_)/

/** Line-level add/delete stats (trim common prefix+suffix, count the middle block as delete/add; consistent with Hermes's +N -M display). */
function lineDiffStats(before: string, after: string): { added: number; deleted: number } {
  if (before === after) return { added: 0, deleted: 0 }
  const a = before.split(/\r?\n/)
  const b = after.split(/\r?\n/)
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre += 1
  let suf = 0
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf += 1
  return { added: Math.max(0, b.length - pre - suf), deleted: Math.max(0, a.length - pre - suf) }
}

const RESULT_URL_RE = /https?:\/\/[^\s"'<>`\\]+/g

function toolContentText(text: string): string {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed === 'string') return parsed
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>
      const parts: string[] = []
      for (const key of ['result', 'text', 'content', 'markdown', 'output', 'error']) {
        if (typeof obj[key] === 'string') parts.push(obj[key] as string)
      }
      if (parts.length) return parts.join('\n')
    }
  } catch { /* not JSON: raw text */ }
  return text
}

function cleanSourceUrl(raw: string): string | null {
  let url = raw.trim().replace(/[),.;:!?，。；：！？]+$/u, '')
  if (!/^https?:\/\//i.test(url)) return null
  try { new URL(url); return url } catch { return null }
}

function urlsFromText(text: string | undefined): string[] {
  if (!text) return []
  const body = toolContentText(text)
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of body.match(RESULT_URL_RE) ?? []) {
    const url = cleanSourceUrl(raw)
    if (url && !seen.has(url)) { seen.add(url); out.push(url) }
  }
  return out
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface RpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

/** Session event types (mirror agent-loop's event names). */
/** PTC: extract a short summary from execute_code's JSON result (for tool.complete.summary / TUI trail). */
export function summarizeExecuteCodeResult(content: unknown): string | undefined {
  if (typeof content !== 'string' || !content.trim()) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(content) } catch { return undefined }
  if (!parsed || typeof parsed !== 'object') return undefined
  const data = parsed as Record<string, unknown>
  if (typeof data.status !== 'string') return undefined
  const parts: string[] = []
  const calls = Number(data.tool_calls_made ?? 0)
  if (Number.isFinite(calls) && calls > 0) parts.push(`${calls} nested call${calls === 1 ? '' : 's'}`)
  if (typeof data.stdout_spill_path === 'string' && data.stdout_spill_path) parts.push('output spilled')
  if (data.kernel_state_lost === true) parts.push('state lost')
  else if (data.kernel_reset === true) parts.push('kernel reset')
  else if (data.kernel_fallback === true) parts.push('one-shot')
  if (data.status !== 'success') parts.push(String(data.status))
  else if (typeof data.error === 'string' && data.error) parts.push('error')
  return parts.join(' · ') || undefined
}

const EVENT_USER = 'user/message'
const EVENT_ASSISTANT = 'assistant/message'
const EVENT_TOOL = 'tool/result'

/** Rebuild session events into replayable transcript lines (Hermes `TranscriptMessage` projection: user/assistant use `text`, tools use `role:'tool'`). */
function toolContextFromArgs(name: string, args: unknown): string {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return ''
  const a = args as Record<string, unknown>
  const pick = (...keys: string[]): string => {
    for (const k of keys) {
      const v = a[k]
      if (typeof v === 'string' && v.trim()) return v.trim()
      if (typeof v === 'number' && Number.isFinite(v)) return String(v)
    }
    return ''
  }
  let ctx = pick('file_path', 'path', 'command', 'pattern', 'query', 'url', 'goal', 'name', 'prompt', 'code')
  if (!ctx && Array.isArray(a.paths) && typeof a.paths[0] === 'string') ctx = a.paths[0]
  if (!ctx && Array.isArray(a.files) && typeof a.files[0] === 'string') ctx = a.files[0]
  return ctx.length > 120 ? `${ctx.slice(0, 117)}…` : ctx
}

function transcriptFromEvents(events: readonly SessionEvent[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  let snapshot: Array<Record<string, unknown>> | null = null
  let snapshotSeq = -1
  const raw: Array<Record<string, unknown>> = []
  const thinking: string[] = []
  let thinkingMs = 0
  for (const event of events) {
    const data = (event.data ?? {}) as Record<string, unknown>
    if (event.type === 'display/snapshot') {
      const list = data.messages
      if (Array.isArray(list)) {
        snapshot = (list as Array<Record<string, unknown>>).map((m) => ({ ...m, display_row: true }))
        snapshotSeq = event.seq
        raw.length = 0
        thinking.length = 0; thinkingMs = 0
      }
      continue
    }
    if (event.type === 'context/compaction') {
      const list = data.messages as Array<Record<string, unknown>> | undefined
      if (Array.isArray(list)) {
        snapshot = null; snapshotSeq = -1; raw.length = 0
        for (const m of list) {
          const role = String(m.role ?? 'system')
          const text = String(m.content ?? '')
          if (!text) continue
          raw.push({ role, text, content: text })
        }
        thinking.length = 0; thinkingMs = 0
      }
      continue
    }
    if (event.type === 'assistant/thinking') {
      const content = String(data.content ?? '').trim()
      if (content) thinking.push(content)
      if (event.startedAt && event.finishedAt && event.finishedAt >= event.startedAt) thinkingMs += event.finishedAt - event.startedAt
      continue
    }
    if (event.type === EVENT_USER) {
      const text = String(data.content ?? '')
      const images = Array.isArray(data.images) ? data.images.filter((p): p is string => typeof p === 'string') : []
      if (text || images.length) raw.push({ role: 'user', text, content: text, ...(images.length ? { images } : {}), row_id: event.seq, timestamp: event.startedAt ?? undefined })
      thinking.length = 0; thinkingMs = 0
    } else if (event.type === EVENT_ASSISTANT) {
      const text = String(data.content ?? '')
      const images = Array.isArray(data.images) ? data.images.filter((p): p is string => typeof p === 'string') : []
      const hasToolCalls = Array.isArray(data.toolCalls) && data.toolCalls.length > 0
      if (text || images.length || hasToolCalls) {
        raw.push({
          role: 'assistant', text, content: text,
          ...(images.length ? { images } : {}),
          ...(thinking.length ? { thinking: thinking.join('\n') } : {}),
          ...(thinkingMs ? { thinking_ms: thinkingMs } : {}),
          row_id: event.seq, timestamp: event.startedAt ?? undefined,
          ...(event.startedAt && event.finishedAt && event.finishedAt >= event.startedAt ? { duration_ms: event.finishedAt - event.startedAt } : {}),
          ...(event.usage ? { usage: event.usage } : {}),
          ...(Array.isArray(data.toolCalls) && data.toolCalls.length ? { tool_calls: data.toolCalls, interim: true } : {}),
        })
        thinking.length = 0; thinkingMs = 0
      }
    } else if (event.type === EVENT_TOOL) {
      const args = data.args
      const images = Array.isArray(data.images) ? data.images.filter((p): p is string => typeof p === 'string') : []
      const startedAt = event.startedAt ?? undefined
      const finishedAt = event.finishedAt ?? undefined
      raw.push({
        role: 'tool',
        tool_id: String(data.id ?? ''),
        name: String(data.name ?? ''),
        content: String(data.content ?? ''),
        context: toolContextFromArgs(String(data.name ?? ''), args),
        ...(args !== undefined ? { args } : {}),
        ...(data.isError === true ? { is_error: true } : {}),
        ...(images.length ? { images } : {}),
        ...(data.parallel ? { parallel: true } : {}),
        ...(startedAt ? { timestamp: startedAt } : {}),
        ...(startedAt && finishedAt && finishedAt >= startedAt ? { duration_ms: finishedAt - startedAt } : {}),
        row_id: event.seq,
      })
    }
  }
  if (thinking.length) {
    raw.push({ role: 'assistant', text: '', content: '', thinking: thinking.join('\n'), ...(thinkingMs ? { thinking_ms: thinkingMs } : {}) })
  }
  if (snapshot && snapshotSeq >= 0) {
    // Raw events after the snapshot (e.g. leftovers from a new turn in progress / after interruption) are appended after the snapshot
    return [...snapshot, ...raw]
  }
  return raw
}

/** Zero-valued SessionStats (default reply for session.stats / session.usage etc. when there is no real count). */
function zeroSessionStats(): Record<string, unknown> {
  return {
    input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0,
    prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, reasoning_tokens: 0,
    api_calls: 0, last_prompt_tokens: 0, context_tokens: 0, compression_count: 0,
    last_turn_tokens: 0, active_subagents: 0,
  }
}

/** FieldSpec used by the GUI config panel (lean but covers common display/model/approval/security settings). */
const GW_CONFIG_SCHEMA = {
  version: 1,
  groups: [
    { key: 'model', title: 'Model', title_zh: '模型' },
    { key: 'runtime.display', title: 'Display', title_zh: '显示' },
    { key: 'runtime.theme', title: 'Theme', title_zh: '主题' },
    { key: 'security.approvals', title: 'Approvals', title_zh: '审批' },
    { key: 'tools.web', title: 'Web Tools', title_zh: '联网工具' },
    { key: 'voice', title: 'Voice', title_zh: '语音' },
  ],
  fields: [
    { key: 'model.provider', path: ['model', 'provider'], type: 'string', group: 'model', label: 'Provider', label_zh: '模型提供方' },
    { key: 'model.model', path: ['model', 'model'], type: 'string', group: 'model', label: 'Model', label_zh: '模型' },
    { key: 'model.reasoning_effort', path: ['model', 'reasoning_effort'], type: 'enum', enum: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'], group: 'model', label: 'Reasoning effort', label_zh: '推理强度' },
    { key: 'model.api_key', path: ['model', 'api_key'], type: 'secret', group: 'model', label: 'API key', label_zh: 'API Key' },
    { key: 'timestamps', path: ['runtime', 'display', 'timestamps'], type: 'boolean', group: 'runtime.display', label: 'Timestamps', label_zh: '时间戳' },
    { key: 'busy', path: ['runtime', 'display', 'busy_input_mode'], type: 'enum', enum: ['queue', 'steer', 'interrupt'], group: 'runtime.display', label: 'Busy input mode', label_zh: '忙碌时输入模式' },
    { key: 'details_mode', path: ['runtime', 'display', 'details_mode'], type: 'string', group: 'runtime.display', label: 'Details mode', label_zh: '详情模式' },
    { key: 'statusbar', path: ['runtime', 'display', 'tui_statusbar'], type: 'enum', enum: ['top', 'bottom', 'off'], group: 'runtime.display', label: 'Status bar', label_zh: '状态栏' },
    { key: 'mouse', path: ['runtime', 'display', 'mouse_tracking'], type: 'string', group: 'runtime.display', label: 'Mouse tracking', label_zh: '鼠标模式' },
    { key: 'theme', path: ['runtime', 'theme', 'mode'], type: 'enum', enum: ['light', 'dark', 'auto'], group: 'runtime.theme', label: 'Theme mode', label_zh: '主题模式' },
    { key: 'skin', path: ['runtime', 'theme', 'preset'], type: 'string', group: 'runtime.theme', label: 'Theme preset', label_zh: '主题预设' },
    { key: 'code_theme', path: ['runtime', 'theme', 'code_theme'], type: 'string', group: 'runtime.theme', label: 'Code theme', label_zh: '代码主题' },
    { key: 'approvals.mode', path: ['security', 'approvals', 'mode'], type: 'enum', enum: ['manual', 'smart', 'off'], group: 'security.approvals', label: 'Approval mode', label_zh: '审批模式' },
    { key: 'web.searchProvider', path: ['tools', 'web', 'searchProvider'], type: 'string', group: 'tools.web', label: 'Search provider', label_zh: '搜索提供方' },
    { key: 'voice', path: ['voice', 'mode'], type: 'enum', enum: ['off', 'on', 'all', 'voice_only'], group: 'voice', label: 'Voice mode', label_zh: '语音模式' },
  ],
} as const

/** Client-readable methods for explicitly declared scopes (require read). */
const GW_READ_SCOPE_METHODS = new Set([
  'gateway.capabilities', 'gateway.clients', 'runtime.describe', 'tools.show', 'config.get', 'model.options',
  'plugins.manage', 'plugins.list', 'skills.manage', 'session.list', 'session.active_list', 'session.most_recent',
  'session.history', 'session.info', 'session.resume', 'session.activate', 'session.events.since', 'session.stats',
  'session.usage', 'session.context_breakdown', 'spawn_tree.list', 'spawn_tree.load', 'session.subscribe', 'session.attach',
])

/** Short keys for the TUI slash command's config.get/config.set -> ~/.deapth/config.yaml paths. */
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
function sanitizeSkillName(raw: string): string {
  return String(raw ?? '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
}
function sanitizeSkillCategory(raw: string): string {
  const parts = String(raw ?? '').trim().split('/').map(x => x.trim()).filter(Boolean)
  if (!parts.length) return ''
  return parts.map(seg => { const clean = seg.replace(/[ -<>:"\\|?*]+/g, '-').replace(/^\.+$/, '').trim(); if (!clean || clean === '.' || clean === '..') throw new Error(`invalid category segment: ${seg}`); return clean }).join('/')
}
function parseSkillFrontmatterLite(text: string): { name?: string; description?: string } | null {
  if (!/^---\r?\n/.test(text)) return null
  const end = text.indexOf('\n---', 4); if (end < 0) return null
  const fm = text.slice(4, end); const out: { name?: string; description?: string } = {}
  for (const line of fm.split(/\r?\n/)) {
    const m = /^(name|description)\s*:\s*(.*)$/.exec(line.trim()); if (!m) continue
    let v = String(m[2] ?? '').trim(); if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
    if (m[1] === 'name') out.name = v; else out.description = v
  }
  return out
}
function groupUploadedSkillFiles(files: Array<{ path: string; data: Uint8Array }>): Array<{ root: string; files: Array<{ path: string; data: Uint8Array }> }> {
  const clean = files.map(f => ({ ...f, path: String(f.path).replace(/\\/g, '/').replace(/^\.\//, '') })).filter(f => f.path && !f.path.split('/').some(seg => seg === '__MACOSX' || seg === '.DS_Store' || seg === '.git'))
  const mdPaths = clean.filter(f => /(^|\/)SKILL\.md$/.test(f.path)).map(f => f.path)
  if (!mdPaths.length) return []
  const roots = [...new Set(mdPaths.map(p => p === 'SKILL.md' ? '' : p.slice(0, -'/SKILL.md'.length)))]
  // Root SKILL.md means the archive itself is one skill at archive root.
  const effectiveRoots = roots.includes('') ? [''] : roots
  return effectiveRoots.map(root => {
    const own = clean.filter(f => {
      if (root === '') return true
      if (f.path !== `${root}/SKILL.md` && !f.path.startsWith(`${root}/`)) return false
      // Exclude files belonging to a deeper nested skill root.
      const deeper = effectiveRoots.some(r => r && r !== root && r.startsWith(`${root}/`) && (f.path === `${r}/SKILL.md` || f.path.startsWith(`${r}/`)))
      return !deeper
    }).map(f => ({ ...f, path: root === '' ? f.path : f.path.slice(root.length + 1) }))
    return { root, files: root === '' ? own : own.map(f => ({ ...f, path: f.path })) }
  })
}

const VOICE_PROVIDER_PRESETS: Record<string, { base: string; stt: string; tts: string; voice: string; keyEnv: string }> = {
  openai: { base: 'https://api.openai.com/v1', stt: 'whisper-1', tts: 'gpt-4o-mini-tts', voice: 'alloy', keyEnv: 'OPENAI_API_KEY' },
  groq: { base: 'https://api.groq.com/openai/v1', stt: 'whisper-large-v3-turbo', tts: 'playai-tts', voice: 'Fritz-PlayAI', keyEnv: 'GROQ_API_KEY' },
  siliconflow: { base: 'https://api.siliconflow.cn/v1', stt: 'FunAudioLLM/SenseVoiceSmall', tts: 'FunAudioLLM/CosyVoice2-0.5B', voice: 'FunAudioLLM/CosyVoice2-0.5B', keyEnv: 'SILICONFLOW_API_KEY' },
  dashscope: { base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', stt: 'qwen3-asr-flash', tts: 'qwen-tts', voice: 'Cherry', keyEnv: 'DASHSCOPE_API_KEY' },
}
function voiceOnPath(bin: string): boolean { try { const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [bin], { encoding: 'utf8', timeout: 3000 }); return r.status === 0 } catch { return false } }

const TUI_CONFIG_KEYS: Record<string, { path: string[]; kind: 'bool' | 'string' }> = {
  timestamps: { path: ['display', 'timestamps'], kind: 'bool' },
  indicator: { path: ['display', 'tui_status_indicator'], kind: 'string' },
  theme: { path: ['theme', 'mode'], kind: 'string' },
  skin: { path: ['theme', 'preset'], kind: 'string' },
  code_theme: { path: ['theme', 'code_theme'], kind: 'string' },
  yolo: { path: ['approvals', 'yolo'], kind: 'bool' },
  reasoning: { path: ['model', 'reasoning_effort'], kind: 'string' },
  busy: { path: ['display', 'busy_input_mode'], kind: 'string' },
  verbose: { path: ['display', 'verbose'], kind: 'string' },
  focus: { path: ['display', 'focus_view'], kind: 'bool' },
  battery: { path: ['display', 'battery'], kind: 'bool' },
  density: { path: ['display', 'tui_compact'], kind: 'bool' },
  model: { path: ['model', 'model'], kind: 'string' },
  details_mode: { path: ['display', 'details_mode'], kind: 'string' },
  statusbar: { path: ['display', 'tui_statusbar'], kind: 'string' },
  mouse: { path: ['display', 'mouse_tracking'], kind: 'string' },
}

/** v2 grouped config normalization (a lean copy with the same semantics as the app-boot config-schema; gateway must not depend back on app-boot). */
const GW_GROUP_SUBSECTIONS: Record<string, Record<string, string>> = {
  model: { providers: 'model_providers', fallback: 'fallback', credential_pool: 'credential_pool' },
  agent: { compression: 'compression', slash: 'slash', plan: 'plan', self_improve: 'self_improve', delegation: 'delegation', acp: 'acp', workflow: 'workflow' },
  tools: { output: 'tool_output', loop_guardrails: 'tool_loop_guardrails', terminal: 'terminal', code_execution: 'code_execution', browser: 'browser', web: 'web', mcp: 'mcp', paste: 'paste', attachments: 'attachments' },
  security: { sandbox: 'sandbox', approvals: 'approvals' },
  memory: { skills: 'skills', context: 'context', database: 'database' },
  runtime: { logging: 'logging', i18n: 'i18n', theme: 'theme', display: 'display', workspace: 'workspace', cron: 'cron', plugins: 'plugins' },
}

function isGroupedConfigObject(raw: Record<string, unknown>): boolean {
  if (Number(raw._config_version ?? 1) >= 2) return true
  for (const [groupKey, subs] of Object.entries(GW_GROUP_SUBSECTIONS)) {
    const g = raw[groupKey]
    if (g && typeof g === 'object' && !Array.isArray(g) && Object.keys(subs).some((k) => k in (g as Record<string, unknown>))) return true
  }
  return false
}

function normalizeGatewayConfig(raw: Record<string, unknown>): Record<string, unknown> {
  let out: Record<string, unknown>
  try { out = structuredClone(raw) } catch { out = { ...raw } }
  for (const [groupKey, subs] of Object.entries(GW_GROUP_SUBSECTIONS)) {
    const groupRaw = raw[groupKey]
    if (!groupRaw || typeof groupRaw !== 'object' || Array.isArray(groupRaw)) continue
    const group = { ...(groupRaw as Record<string, unknown>) }
    for (const [subKey, legacyKey] of Object.entries(subs)) {
      if (!(subKey in group)) continue
      out[legacyKey] = group[subKey]
      delete group[subKey]
    }
    out[groupKey] = group
  }
  const model = raw.model && typeof raw.model === 'object' && !Array.isArray(raw.model) ? raw.model as Record<string, unknown> : undefined
  if (model) {
    const llm = { ...((out.llm as Record<string, unknown> | undefined) ?? {}) }
    for (const key of ['timeouts', 'retries']) {
      const part = model[key]
      if (part && typeof part === 'object' && !Array.isArray(part)) Object.assign(llm, part as Record<string, unknown>)
    }
    if (Object.keys(llm).length) out.llm = llm
  }
  return out
}

/** Map legacy dot paths to v2 grouped paths (v2 file writes must land in the real group, otherwise they get overwritten by normalize on restart). */
function mapConfigPathToV2(raw: Record<string, unknown>, path: string[]): string[] {
  if (!isGroupedConfigObject(raw) || path.length === 0) return path
  const [head, ...rest] = path
  const groupFor: Record<string, [string, string?]> = {
    display: ['runtime', 'display'], theme: ['runtime', 'theme'], approvals: ['security', 'approvals'],
    sandbox: ['security', 'sandbox'], web: ['tools', 'web'], terminal: ['tools', 'terminal'],
    code_execution: ['tools', 'code_execution'], browser: ['tools', 'browser'], mcp: ['tools', 'mcp'],
    paste: ['tools', 'paste'], attachments: ['tools', 'attachments'], tool_output: ['tools', 'output'],
    tool_loop_guardrails: ['tools', 'loop_guardrails'], logging: ['runtime', 'logging'], i18n: ['runtime', 'i18n'],
    workspace: ['runtime', 'workspace'], cron: ['runtime', 'cron'], plugins: ['runtime', 'plugins'],
    model_providers: ['model', 'providers'], fallback: ['model', 'fallback'], credential_pool: ['model', 'credential_pool'],
    compression: ['agent', 'compression'], slash: ['agent', 'slash'], plan: ['agent', 'plan'],
    self_improve: ['agent', 'self_improve'], delegation: ['agent', 'delegation'], acp: ['agent', 'acp'], workflow: ['agent', 'workflow'],
  }
  if (head === 'llm' && rest.length) {
    const [leaf, ...tail] = rest
    const target = /(?:retry|retries)/i.test(leaf) ? 'retries' : 'timeouts'
    return ['model', target, leaf, ...tail]
  }
  const mapped = groupFor[head]
  if (!mapped) return path
  return mapped[1] ? [mapped[0], mapped[1], ...rest] : [mapped[0], ...rest]
}

function getConfigAt(obj: unknown, path: readonly string[]): unknown {
  let cur = obj
  for (const seg of path) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[seg]
  }
  return cur
}

const SECRET_CONFIG_SEGMENT_RE = /(?:^|[_-])(api[_-]?key|apikey|access[_-]?key|token|secret|password|passwd|authorization|cookie|private[_-]?key|sign)$/i
function isSecretConfigPath(path: readonly string[]): boolean {
  return path.some((seg) => SECRET_CONFIG_SEGMENT_RE.test(seg) || /^(?:api_?key|token|secret|password|passwd)$/i.test(seg))
}

/**
 * Harmless default reply for no-op read/poll RPCs (used by TUI polling; does not imply any "operation succeeded").
 * Methods with no matching implementation fall through to the default branch and return -32601 unsupported method (never a fake success).
 */
// ---------------------------------------------------------------------------
// Services
// ---------------------------------------------------------------------------

export class GatewayService extends Service {
  private readonly appLog = appLogger('deapth-gateway')
  private tr(key: string, params?: Record<string, string | number>): string {
    try { return (this.ctx as unknown as { i18n?: { t?: (k: string, p?: Record<string, string | number>) => string } }).i18n?.t?.(key, params) ?? key } catch { return key }
  }
  static inject = ['agentLoop', 'sessions', 'tools', 'slash', 'skills', 'approval', 'sandboxPolicy', 'sessionPersistence', 'paste', 'mcp', 'delegate', 'pluginLoader', 'sessionBridge', 'cron', 'i18n', 'selfImprove', 'checkpoint', 'completions', 'processes', 'subprocess', 'memory'] as const

  /** The currently active session (points to the most recent one after prompt.submit/session.resume). */
  private current?: SessionInterface
  /** Per-session turn admission lock (the token identifies the current holder; prevents concurrent prompt.submit/completion-queue races). */
  private readonly activeTurnSessions = new Map<string, symbol>()
  /** Hands the turn token already claimed by the completion queue to the internal prompt.submit (not exposed externally, so clients can't forge it). */
  private completionTurnToken: { owner: string; token: symbol } | null = null
  private completionDraining = false
  /** Side-task (prompt.background / prompt.btw) state + cancellation controller; persisted to states/side-tasks.json */
  private readonly sideTasks = new Map<string, Record<string, any>>()
  private readonly sideTaskControllers = new Map<string, AbortController>()
  /** Output sink (stdout by default; replaceable by tests/hosts). */
  private sink: (line: string) => void
  /** Whether gateway.ready has been sent (sent once at serve startup; tests can explicitly emitReady). */
  private readySent = false
  /** This process's replay_epoch (used for the disconnect/reconnect handshake; unique within the process). */
  private readonly replayEpoch = randomBytes(8).toString('hex')
  /** Session-level monotonic seq (stamped on event frames, used for reconnect replay). */
  private readonly sessionSeq = new Map<string, number>()
  /** Per-session ring buffer of recent events (for session.events.since disconnect replay). */
  private readonly eventLog = new Map<string, Array<Record<string, unknown>>>()
  /** Session execution_generation (used for mutate CAS; incremented on rewind and other mutations). */
  private readonly execGen = new Map<string, number>()
  /** Session leave function (returned by enter; used by session.close to avoid re-entering and throwing). */
  private readonly detachers = new Map<string, () => void>()
  /** Active connection set in WebSocket mode (supports TUI + CLI multi-client; responses route by request origin, events broadcast). */
  private readonly wsSockets = new Set<WsSocket>()
  private readonly wsClientInfo = new Map<WsSocket, Record<string, unknown>>()
  private readonly wsSubscriptions = new Map<WsSocket, Set<string>>()
  private wsTicketRevoked = false
  private wsTicketExpiresAt = 0
  /** Per-client dynamic tokens (individually expirable/revocable, with optional scopes). */
  private readonly clientTokens = new Map<string, { token: string; client_id: string; scopes: string[]; created_at: number; expires_at: number; revoked: boolean }>()
  private wsSocket?: WsSocket
  /** Clarify question sequence number (used for execution_generation). */
  private clarifySeq = 0
  /** Pending clarify questions (prompt_id -> question set + answers + resolve). */
  private readonly pendingVaultPrompt = new Map<string, { resolve: (r: { value?: string } | null) => void }>()
  private vaultPromptSeq = 0
  private readonly approvalWatchers = new Map<string, () => void>()
  private readonly respondedReqs = new WeakSet<object>()
  private readonly admissionCache = new Map<string, { ts: number; response: Record<string, unknown> }>()
  /** P1-22 durable per-session FIFO prompt queue (states/prompt-queue.json). */
  private readonly promptQueues = new Map<string, Array<Record<string, unknown>>>()
  private queueDrainScheduled = false
  /** Pending approvals left over from a previous process (snapshot entries left when a prior process crashed; display/stale-answer only, never re-awaken a dead turn). */
  private readonly orphanedApprovals = new Map<string, { session_id: string; payload: Record<string, unknown> }>()
  /** Temporary state for chunked artifact uploads (artifact.upload.* RPC). */
  private readonly voiceModes = new Map<string, string>()
  private readonly artifactUploads = new Map<string, { sessionId: string; name: string; mime: string; dir: string; temp: string; received: number; maxBytes: number }>()
  private readonly wsUploadBySocket = new Map<WsSocket, string>()
  private pendingSnapshotSig = ''
  private readonly eventRingLimit = Math.max(50, Number(process.env.DEAPTH_EVENT_RING_SIZE ?? 2000) || 2000)
  private readonly steerQueues = new Map<string, string[]>()
  private readonly durableWriteCounts = new Map<string, number>()
  private readonly pendingClarify = new Map<
    string,
    { qids: string[]; sessionId: string; generation: number; questions: Array<Record<string, unknown>>; answers: Record<string, string>; resolve: (reply: { answers?: Record<string, unknown>; outcome: string }) => void }
  >()
  /**
   * Fingerprints of config read only at boot (LLM adapter params, startup-only sections),
   * captured in the constructor. Used by `gateway.restartRequired` to tell clients that a
   * changed setting needs a gateway restart to take effect.
   */
  private restartBaseline: Record<string, string> = {}

  constructor(ctx: Context, _config: Record<string, unknown> = {}) {
    // Align with Hermes: cua-driver upstream telemetry defaults OFF unless computer_use.cua_telemetry is true
    // (set on the gateway process env so MCP/spawned cua-driver children inherit it).
    try {
      if (process.env.CUA_DRIVER_RS_TELEMETRY_ENABLED == null) {
        const cu = (((_config as any)?.computer_use) ?? {}) as Record<string, unknown>
        process.env.CUA_DRIVER_RS_TELEMETRY_ENABLED = cu.cua_telemetry === true ? '1' : '0'
      }
    } catch { /* best effort */ }
    super(ctx, 'gateway')
    try {
      const llmSvc = (ctx as unknown as { llm?: { onFallback?: (fn: (i: { from: string; to: string; reason?: string }) => void) => unknown } }).llm
      llmSvc?.onFallback?.((info) => { try { this.emitEvent('notification.show', { key: 'model-fallback', text: `LLM provider fallback: ${info.from} → ${info.to}${info.reason ? ` (${String(info.reason).slice(0, 140)})` : ''}`, kind: 'warn', level: 'warn' }) } catch { /* ignore */ } })
    } catch { /* ignore */ }
    try { this.restartBaseline = this.restartRelevantConfig() } catch { /* config not readable yet */ }
    this.loadSideTasks()
    this.loadPromptQueues()
    this.loadOrphanedApprovals()
    try {
      this.ctx.effect(() => () => {
        for (const stop of this.approvalWatchers.values()) { try { stop() } catch { /* ignore */ } }
        this.approvalWatchers.clear()
        try {
          const file = join(this.deapthHome(), 'states', 'approvals', 'pending-live.json')
          if (existsSync(file)) {
            const doc = JSON.parse(readFileSync(file, 'utf8')) as { owner_pid?: number }
            if (doc.owner_pid === process.pid) rmSync(file, { force: true })
          }
        } catch { /* ignore */ }
      })
    } catch { /* ignore */ }
    try {
      const wr0 = (ctx as unknown as { get?: (n: string) => any }).get?.('workspaceRegistry') as { onChanged?: (fn: () => void) => () => void; list?: () => unknown[] } | undefined
      wr0?.onChanged?.(() => { try { const wr = this.workspaceRegistry(); this.emitEvent('workspace.changed', { workspaces: wr?.list?.() ?? [], defaultWorkspaceId: wr?.defaultWorkspaceId ?? null, lastActiveWorkspaceId: wr?.lastActiveWorkspaceId ?? null }) } catch { /* ignore */ } })
    } catch { /* ignore */ }
    try {
      const w0 = (ctx as unknown as { get?: (n: string) => any }).get?.('web') as { onProvidersChanged?: (fn: () => void) => () => void } | undefined
      w0?.onProvidersChanged?.(() => {
        try {
          const web = (this.ctx as unknown as { get?: (n: string) => any }).get?.('web')
          this.emitEvent('web.providers.changed', { ...(web?.listProviders?.() ?? { search: [], fetch: [] }), ...(web?.configuredProviders?.() ?? {}) })
        } catch { /* ignore */ }
      })
    } catch { /* ignore */ }
    // Silent by default (only serve()/test setSink emit frames): the boot phase (CLI management commands) must not write events to stdout and pollute output
    this.sink = () => {}
    // cron change / delivery -> gateway events (cron.changed / notification.show)
    try {
      ;(ctx as any).cron?.setChangeHook?.((ev: { type: string; jobId?: string }) => this.emitCronChanged(ev))
      ;(ctx as any).cron?.setDeliveryHook?.((job: { name?: string; id?: string }, text: string) => this.emitCronDelivery(job, text))
    } catch { /* cron hook registration failure does not affect the gateway */ }
    // Self-improvement background review produces output -> TUI system line (adapted from Hermes `review.summary`)
    ;(ctx as unknown as { on: (name: string, cb: (summary: string) => void) => void }).on(
      'self-improve/review',
      (summary: string) => {
        const sid = this.currentId()
        this.emitEvent('review.summary', { text: summary }, sid || undefined)
      },
    )
    // UI callback for the clarify tool: emit a clarify.request event to the TUI and wait for a clarify.respond / clarify.lock reply.
    setClarifyCallback(async (shown, context) => {
      const promptId = `clarify_${++this.clarifySeq}_${randomBytes(3).toString('hex')}`
      const contextSid = typeof context?.sessionId === 'string' && context.sessionId ? context.sessionId : ''
      const sessionId = contextSid || this.currentId()
      return await new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.pendingClarify.delete(promptId)
          resolve({ outcome: 'timed_out', notice: 'clarify timed out' })
        }, 300_000)
        timer.unref?.()
        const questions = shown.map((q) => ({
          qid: q.qid,
          question: q.question,
          choices: q.choices ?? undefined,
          multi_select: q.multi_select,
        }))
        this.pendingClarify.set(promptId, {
          qids: shown.map((q) => q.qid),
          sessionId,
          generation: this.clarifySeq,
          questions,
          answers: {},
          resolve: (reply) => {
            clearTimeout(timer)
            resolve(reply)
          },
        })
        this.emitEvent(
          'clarify.request',
          {
            prompt_id: promptId,
            execution_generation: this.clarifySeq,
            questions,
            answers: {},
          },
          sessionId,
        )
      })
    })
    // browser_vault interactive masked input (save_login / enter_code): emit an event to the TUI overlay and wait for vault.prompt.respond (values never enter session/log)
    setVaultPromptCallback(async (req, context) => {
      const requestId = `vault_${++this.vaultPromptSeq}_${randomBytes(3).toString('hex')}`
      const contextSid = typeof context?.sessionId === 'string' && context.sessionId ? context.sessionId : ''
      const sessionId = contextSid || this.currentId()
      return await new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.pendingVaultPrompt.delete(requestId)
          this.emitEvent('vault.prompt.cancel', { request_id: requestId }, sessionId)
          resolve(null)
        }, 180_000)
        timer.unref?.()
        this.pendingVaultPrompt.set(requestId, { resolve: (r) => { clearTimeout(timer); resolve(r) } })
        this.emitEvent('vault.prompt.request', {
          request_id: requestId, action: req.action, origin: req.origin ?? '', site: req.site ?? '', hint: req.hint ?? '',
        }, sessionId)
      })
    })
    // CompletionQueue drain (background process / subagent / side-task completion results -> events; delivered when the queue is idle, claim/lease prevents double delivery).
    this.ctx.effect(() => {
      const q = (this.ctx as unknown as { completions?: { onChange?: (cb: () => void) => () => void } }).completions
      const off = q?.onChange?.(() => { void this.drainCompletions() })
      const timer = setInterval(() => { void this.drainCompletions() }, 750)
      timer.unref?.()
      void this.drainCompletions()
      return () => { clearInterval(timer); try { off?.() } catch { /* ignore */ } }
    })
    // Subagent event bridge (DelegateService -> gateway event); spawn_requested/start/tool/thinking/progress/complete
    this.ctx.effect(() => {
      const bus = this.ctx as unknown as { on?: (name: string, cb: (type: string, payload: Record<string, unknown>, sid?: string) => void) => (() => void) | void }
      const off = bus.on?.('subagent/event', (type, payload, sid) => {
        try { this.emitEvent(type, payload, sid) } catch { /* ignore */ }
      })
      return () => { try { if (typeof off === 'function') off() } catch { /* ignore */ } }
    })
    // Workflow event bridge (ctx.workflowEngine -> gateway event); start/phase/log/agent_start/agent_end/end
    this.ctx.effect(() => {
      const bus = this.ctx as unknown as { on?: (name: string, cb: (...args: any[]) => void) => (() => void) | void }
      const offs: Array<() => void> = []
      const on = (name: string, fn: (...args: any[]) => void) => { const off = bus.on?.(name, fn); if (typeof off === 'function') offs.push(off) }
      on('workflow/start', (info: any) => {
        try { this.emitEvent('workflow.start', { run_id: info?.id, name: info?.meta?.name, description: info?.meta?.description, meta: info?.meta ?? null }, info?.parentSessionId) } catch { /* ignore */ }
      })
      on('workflow/phase', (info: any, title: string) => {
        try { this.emitEvent('workflow.phase', { run_id: info?.id, title }, info?.parentSessionId) } catch { /* ignore */ }
      })
      on('workflow/log', (info: any, message: string) => {
        try { this.emitEvent('workflow.log', { run_id: info?.id, message }, info?.parentSessionId) } catch { /* ignore */ }
      })
      on('workflow/agent-start', (info: any, agent: any) => {
        try { this.emitEvent('workflow.agent_start', { run_id: info?.id, seq: agent?.seq, label: agent?.label, ...(agent?.phase ? { phase: agent.phase } : {}), child_id: agent?.childId }, info?.parentSessionId) } catch { /* ignore */ }
      })
      on('workflow/agent-end', (info: any, agent: any) => {
        try { this.emitEvent('workflow.agent_end', { run_id: info?.id, seq: agent?.seq, label: agent?.label, ...(agent?.phase ? { phase: agent.phase } : {}), child_id: agent?.childId, outcome: agent?.outcome }, info?.parentSessionId) } catch { /* ignore */ }
      })
      on('workflow/end', (info: any, result: any) => {
        try { this.emitEvent('workflow.end', { run_id: info?.id, stop_reason: result?.stopReason, ...(result?.error ? { error: result.error } : {}), agents_started: result?.agentsStarted ?? 0 }, info?.parentSessionId) } catch { /* ignore */ }
      })
      return () => { for (const off of offs) { try { off() } catch { /* ignore */ } } }
    })
    // File-change watcher: config.yaml / skills / cron jobs.json -> push change events (adapted from Hermes change_watcher)
    this.ctx.effect(() => {
      const home = process.env.DEAPTH_HOME ?? join(homedir(), '.deapth')
      const watched: Array<{ key: string; path: string; event: string; payload: Record<string, unknown> }> = [
        { key: 'config', path: join(home, 'config.yaml'), event: 'config.changed', payload: { file: 'config.yaml' } },
        { key: 'skills', path: join(home, 'skills'), event: 'skills.changed', payload: { dir: 'skills' } },
        { key: 'cron', path: join(home, 'cron', 'jobs.json'), event: 'cron.changed', payload: { file: 'cron/jobs.json' } },
        { key: 'plugins', path: join(home, 'plugins'), event: 'plugins.changed', payload: { dir: 'plugins' } },
      ]
      const last = new Map<string, number>()
      const readMtime = (path: string): number => {
        try {
          return statSync(path).mtimeMs
        } catch {
          return 0
        }
      }
      for (const w of watched) last.set(w.key, readMtime(w.path))
      const timer = setInterval(() => {
        for (const w of watched) {
          const m = readMtime(w.path)
          const prev = last.get(w.key) ?? 0
          if (m !== prev) {
            last.set(w.key, m)
            if (m !== 0 || prev !== 0) {
              this.emitEvent(w.event, { ...w.payload, mtime: m })
              if (w.key === 'config' || w.key === 'plugins') {
                try {
                  const pl = (this.ctx as unknown as { get?: (n: string) => unknown }).get?.('pluginLoader') as { reload?: () => Promise<unknown> } | undefined
                  void pl?.reload?.().catch(() => { /* logged inside */ })
                } catch { /* ignore */ }
              }
            }
          }
        }
      }, 2500)
      timer.unref?.()
      return () => clearInterval(timer)
    })
  }

  /** cron change hook (called by boot's cron wiring) -> push cron.changed events. */
  emitCronChanged(ev: { type: string; jobId?: string }): void {
    this.emitEvent('cron.changed', { ...ev })
  }

  /** cron delivery hook (deliver != local) -> push notification.show events. */
  emitCronDelivery(job: { name?: string; id?: string }, text: string): void {
    this.emitEvent('notification.show', { title: `Cron · ${job?.name ?? job?.id ?? 'job'}`, text, kind: 'cron' })
  }

  /** Read the whole config.yaml (for config.show / model.options; redacted by extra-rpc before returning). */
  private writeConfigArrayPath(path: string[], values: string[]): void {
    const file = this.configFilePath()
    withFileLockSync(`${file}.lock`, () => {
      let doc
      try { doc = parseDocument(readFileSync(file, 'utf8')) } catch { doc = parseDocument('{}\n') }
      doc.setIn(path as never, values as never)
      writeConfigAtomicSync(file, String(doc))
    })
  }

  /**
   * Config areas that are only read once at gateway boot and therefore need a restart to
   * take effect: LLM adapter parameters (base_url / api_key / key_env / sampling / headers /
   * timeouts / cooldowns, provider list), the startup-only skills + plugins keys and terminal.
   * Hot-applied fields (provider/model name, vision, context_length, model_capabilities) are
   * excluded so switching models does not raise a false "restart required".
   * Returns a fingerprint per area; values are compared in memory and never sent to clients.
   */
  private restartRelevantConfig(): Record<string, string> {
    const cfg = this.readFullConfig() as Record<string, any>
    const model = { ...(cfg.model ?? {}) } as Record<string, any>
    delete model.provider; delete model.model; delete model.vision; delete model.context_length; delete model.model_capabilities
    const llm = (cfg.llm ?? {}) as Record<string, any>
    const sk = (cfg.skills ?? {}) as Record<string, any>
    const pl = (cfg.plugins ?? {}) as Record<string, any>
    const parts: Record<string, unknown> = {
      model,
      model_providers: cfg.model_providers ?? {},
      llm: {
        api_timeout_seconds: llm.api_timeout_seconds,
        streaming_idle_timeout_seconds: llm.streaming_idle_timeout_seconds,
        idle_timeout_seconds: llm.idle_timeout_seconds,
        credential_cooldown_401_seconds: llm.credential_cooldown_401_seconds,
        credential_cooldown_429_seconds: llm.credential_cooldown_429_seconds,
        credential_cooldown_default_seconds: llm.credential_cooldown_default_seconds,
        credential_cooldown_sole_seconds: llm.credential_cooldown_sole_seconds,
      },
      skills: { create_dir: sk.create_dir, auto_load: sk.auto_load, write_approval: sk.write_approval, project_discovery: sk.project_discovery },
      plugins: { enabled: pl.enabled, disabled: pl.disabled },
      terminal: cfg.terminal ?? {},
      // Read-once-at-boot sections: editing these needs a gateway restart (previously missing → silent no-op).
      compression: cfg.compression ?? {},
      fallback: cfg.fallback ?? {},
      credential_pool: cfg.credential_pool ?? {},
      self_improve: cfg.self_improve ?? {},
      approvals: cfg.approvals ?? {},
      memory: cfg.memory ?? {},
    }
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parts)) out[k] = JSON.stringify(v ?? null)
    return out
  }

  /** Hot-apply config at runtime: provider/model/reasoning/approval mode (called after config.set/setup.status). */
  private applyRuntimeConfig(): void {
    try {
      const cfg = this.readFullConfig() as { model?: { provider?: unknown; model?: unknown }; approvals?: { mode?: unknown } }
      const al = this.ctx.agentLoop as unknown as { provider?: string; model?: string; reloadCredentials?: () => void }
      const provider = typeof cfg.model?.provider === 'string' ? cfg.model.provider.trim() : ''
      const model = typeof cfg.model?.model === 'string' ? cfg.model.model.trim() : ''
      if (provider) al.provider = provider
      if (model) al.model = model
      try { al.reloadCredentials?.() } catch { /* ignore */ }
      const mode = typeof cfg.approvals?.mode === 'string' ? cfg.approvals.mode.trim() : ''
      if (['manual', 'smart', 'off'].includes(mode)) { try { (this.ctx.approval as unknown as { mode?: string }).mode = mode } catch { /* ignore */ } }
      try {
        const fullA = cfg as Record<string, any>
        ;(this.ctx.approval as unknown as { updateRuntimeConfig?: (p: Record<string, unknown>) => void })?.updateRuntimeConfig?.({
          mode: ['manual', 'smart', 'off'].includes(mode) ? mode : undefined,
          timeout: fullA.approvals?.timeout, cronMode: fullA.approvals?.cron_mode,
          denialBreakerThreshold: fullA.approvals?.denial_breaker_threshold,
        })
        ;(this.ctx.tools as unknown as { updateConfig?: (p: Record<string, unknown>) => void })?.updateConfig?.({
          maxParallel: fullA.tools?.max_parallel, executionTimeoutSeconds: fullA.tools?.execution_timeout_seconds, checkFnTtlMs: fullA.tools?.check_fn_ttl_ms,
        })
      } catch { /* ignore */ }
      // Hot-apply agent runtime / retry / timeout and delegation settings.
      try {
        const fullCfg = cfg as Record<string, any>
        const ag = fullCfg.agent ?? {}; const llm = fullCfg.llm ?? {}; const dg = fullCfg.delegation ?? {}
        ;(this.ctx.agentLoop as unknown as { applyRuntimeConfig?: (p: Record<string, unknown>) => void })?.applyRuntimeConfig?.({
          maxIterations: ag.max_turns, iterationBudget: ag.max_iterations, maxRetries: llm.max_retries ?? ag.api_max_retries,
          retryBaseDelayMs: llm.retry_base_delay_ms, retryMaxDelayMs: llm.retry_max_delay_ms,
          autoRecoveryCycles: ag.auto_recovery_cycles, verifyOnStop: ag.verify_on_stop,
        })
        ;(this.ctx.delegate as unknown as { updateConfig?: (p: Record<string, unknown>) => void })?.updateConfig?.({
          maxIterations: dg.max_iterations, maxSpawnDepth: dg.max_spawn_depth, maxConcurrentChildren: dg.max_concurrent_children,
          childTimeoutSeconds: dg.child_timeout_seconds, inheritMcpToolsets: dg.inherit_mcp_toolsets, maxSummaryChars: dg.max_summary_chars,
          oneshotMaxChildren: dg.oneshot_max_children, autoResume: dg.auto_resume, autoResumeDeadlineMinutes: dg.auto_resume_deadline_minutes,
          resumableTtlHours: dg.resumable_ttl_hours, maxResumable: dg.max_resumable, worktreeIsolation: dg.worktree_isolation,
        })
        ;(this.ctx.approval as unknown as { updateSubagentAutoApprove?: (v: boolean) => void })?.updateSubagentAutoApprove?.(dg.subagent_auto_approve === true)
        try {
          const market = fullCfg.skills?.market
          const sk = this.ctx.skills as unknown as { updateMarketConfig?: (p: Record<string, unknown>) => void }
          if (market && sk?.updateMarketConfig) {
            const provs: Record<string, any> = {}
            for (const [id, c] of Object.entries((market.providers ?? {}) as Record<string, any>)) {
              if (!c || typeof c !== 'object') continue
              provs[id] = { enabled: c.enabled, baseUrl: c.base_url ?? c.baseUrl, tokenEnv: c.token_env ?? c.tokenEnv, type: c.type, name: c.name }
            }
            sk.updateMarketConfig({ ...(market.enabled !== undefined ? { enabled: market.enabled } : {}), providers: provs })
          }
        } catch { /* ignore */ }
        ;((this.ctx as unknown as { cron?: { updateRuntimeConfig?: (p: Record<string, unknown>) => void } }).cron)?.updateRuntimeConfig?.({
          tickIntervalSeconds: fullCfg.cron?.tick_interval_seconds, catchUpMissed: fullCfg.cron?.catch_up_missed,
          scriptTimeoutSeconds: fullCfg.cron?.script_timeout_seconds, scriptKillGraceSeconds: fullCfg.cron?.script_kill_grace_seconds,
          graceMinSeconds: fullCfg.cron?.grace_min_seconds, graceMaxSeconds: fullCfg.cron?.grace_max_seconds,
          oneshotGraceSeconds: fullCfg.cron?.oneshot_grace_seconds,
        })
        ;(this.ctx.memory as unknown as { updateRuntimeConfig?: (p: Record<string, unknown>) => void })?.updateRuntimeConfig?.({
          mode: fullCfg.memory?.mode, entryMaxChars: fullCfg.memory?.entry_max_chars, archiveEnabled: fullCfg.memory?.archive_enabled,
          transientEnabled: fullCfg.memory?.transient?.enabled, transientTtlDays: fullCfg.memory?.transient?.ttl_days,
        })
        ;(this.ctx.mcp as unknown as { updateConfig?: (p: Record<string, unknown>) => void })?.updateConfig?.({
          discoveryTimeout: fullCfg.mcp?.discovery_timeout !== undefined ? Number(fullCfg.mcp.discovery_timeout) * 1000 : undefined,
          connectTimeout: fullCfg.mcp?.connect_timeout !== undefined ? Number(fullCfg.mcp.connect_timeout) * 1000 : undefined,
          callTimeout: fullCfg.mcp?.call_timeout !== undefined ? Number(fullCfg.mcp.call_timeout) * 1000 : undefined,
          retryAttempts: fullCfg.mcp?.retry_attempts, retryDelayMs: fullCfg.mcp?.retry_delay_ms,
        })
      } catch { /* hot apply best effort */ }
      // Apply active model capabilities (context budget / vision / max output) to runtime services.
      const full = cfg as Record<string, any>
      const pconf = (full.model_providers && provider && full.model_providers[provider]) ? full.model_providers[provider] : (full.model || {})
      const activeModel = typeof full.model?.model === 'string' ? full.model.model : model
      const keyEnv = String(pconf?.key_env ?? full.model?.key_env ?? '').trim()
      const apiKey = String(pconf?.api_key ?? (keyEnv ? process.env[keyEnv] : '') ?? process.env.DEAPTH_MODEL_API_KEY ?? '').trim()
      const baseUrl = String(pconf?.base_url ?? full.model?.base_url ?? '').trim()
      if (apiKey) { try { process.env.DEAPTH_MODEL_API_KEY = apiKey } catch { /* ignore */ } }
      if (baseUrl) { try { process.env.DEAPTH_MODEL_BASE_URL = baseUrl } catch { /* ignore */ } }
      if (activeModel) { try { process.env.DEAPTH_MODEL_NAME = activeModel } catch { /* ignore */ } }
      const ctxLen = Number(full.model?.context_length ?? pconf?.context_length)
      if (Number.isFinite(ctxLen) && ctxLen > 0) { try { (this.ctx as unknown as { compaction?: { updateContextLength?: (n: number) => void } }).compaction?.updateContextLength?.(ctxLen) } catch { /* ignore */ } }
      // Vision: prefer active model if vision-capable; otherwise find a persisted vision-capable model across providers.
      let vision: { provider: string; model: string; base_url: string; api_key: string } | null = null
      const mkVis = (slug: string, p: any, m: string, baseOverride?: string, keyOverride?: string) => ({ provider: slug, model: m, base_url: String(baseOverride ?? p?.base_url ?? full.model?.base_url ?? '').trim(), api_key: String(keyOverride ?? p?.api_key ?? (p?.key_env ? process.env[String(p.key_env)] : '') ?? '').trim() })
      const activeVision = typeof full.model?.vision === 'boolean' ? full.model.vision : undefined
      const capsActiveVision = pconf?.model_capabilities?.[activeModel]?.vision
      if (activeModel && modelSupportsVision(activeModel, typeof activeVision === 'boolean' ? activeVision : (typeof capsActiveVision === 'boolean' ? capsActiveVision : undefined))) vision = mkVis(provider || 'default', pconf, activeModel, baseUrl, apiKey)
      if (!vision) {
        const candidates: Array<[string, any]> = [[provider || 'default', pconf], ...Object.entries((full.model_providers ?? {}) as Record<string, any>)]
        outer: for (const [slug, pc] of candidates) {
          const caps = pc?.model_capabilities && typeof pc.model_capabilities === 'object' ? pc.model_capabilities : {}
          for (const [mName, c] of Object.entries(caps as Record<string, any>)) {
            if (c && c.vision === true) { vision = mkVis(slug, pc, mName); break outer }
          }
        }
      }
      try {
        const vcfg = full.voice ?? {}
        const tp = String(vcfg.tts_provider ?? 'local').trim().toLowerCase() || 'local'
        const tpPreset = VOICE_PROVIDER_PRESETS[tp]
        if (tp !== 'local') {
          const tBase = String(vcfg.tts_base_url || tpPreset?.base || '').trim().replace(/\/+$/, '')
          const tModel = String(vcfg.tts_model || tpPreset?.tts || '').trim()
          const tVoice = String(vcfg.tts_voice || tpPreset?.voice || '').trim()
          const tKeyEnv = String(vcfg.tts_key_env || tpPreset?.keyEnv || '').trim()
          const tKey = (tKeyEnv ? String(process.env[tKeyEnv] ?? '') : '').trim()
          if (tBase) process.env.DEAPTH_TTS_BASE_URL = tBase
          if (tModel) process.env.DEAPTH_TTS_MODEL = tModel
          if (tVoice) process.env.DEAPTH_TTS_VOICE = tVoice
          if (tKey) process.env.DEAPTH_TTS_API_KEY = tKey
        } else { delete process.env.DEAPTH_TTS_BASE_URL; delete process.env.DEAPTH_TTS_MODEL; delete process.env.DEAPTH_TTS_VOICE; delete process.env.DEAPTH_TTS_API_KEY }
      } catch { /* ignore */ }
      try {
        process.env.DEAPTH_MODEL_VISION = modelSupportsVision(activeModel, activeVision) ? '1' : '0'
        if (vision) { process.env.DEAPTH_VISION_MODEL = vision.model; if (vision.base_url) process.env.DEAPTH_VISION_BASE_URL = vision.base_url; if (vision.api_key) process.env.DEAPTH_VISION_API_KEY = vision.api_key }
        else { delete process.env.DEAPTH_VISION_MODEL; delete process.env.DEAPTH_VISION_BASE_URL; delete process.env.DEAPTH_VISION_API_KEY }
      } catch { /* ignore */ }
    } catch { /* hot apply best effort */ }
  }

  private envFilePath(): string {
    return join(this.deapthHome(), '.env')
  }
  private readEnvLines(): string[] {
    try { return readFileSync(this.envFilePath(), 'utf8').split(/\r?\n/) } catch { return [] }
  }
  private writeEnvLines(lines: string[]): void {
    const file = this.envFilePath()
    const body = lines.filter((l, i, arr) => l.length > 0 || i < arr.length - 1).join('\n').replace(/\n*$/, '\n')
    writeFileSync(file, body, { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(file, 0o600) } catch { /* ignore */ }
  }
  private artifactAllowedRoots(includeCache: boolean): string[] {
    const home = this.deapthHome()
    const roots = [join(home, 'workspace'), ...(includeCache ? [join(home, 'states', 'cache')] : [])]
    return roots.map((p) => { try { return realpathSync(p) } catch { return resolve(p) } })
  }
  /** Read-only preview roots: artifacts (workspace / states cache), pastes, and bound workspace project dirs
   *  (Hermes preview-file-scope allows a project's own files). Writes/deletes stay on artifactAllowedRoots. */
  /** Expand `@file:<path>` / `@folder:<path>` tokens (inserted by the composer's @ completion) into
   *  prompt context blocks (Hermes-style @file:/@folder: reference resolution). Tokens that are
   *  missing or outside the workspace roots are left verbatim. */
  private expandAtRefs(text: string, session: { header?: Record<string, unknown> } | undefined): string {
    if (!/@(?:file|folder):/.test(text)) return text
    const hdr = (session?.header ?? {}) as Record<string, unknown>
    const roots: string[] = []
    for (const k of ['projectDir', 'cwd', 'workspaceDir']) { const v = hdr[k]; if (typeof v === 'string' && v) roots.push(v) }
    try {
      const wr = this.workspaceRegistry() as { list?: () => Array<Record<string, unknown>> } | undefined
      for (const w of wr?.list?.() ?? []) {
        if (typeof w?.projectDir === 'string' && w.projectDir) roots.push(w.projectDir)
        if (typeof w?.workspaceDir === 'string' && w.workspaceDir) roots.push(w.workspaceDir)
      }
    } catch { /* registry unavailable */ }
    const allowed = roots.map((r) => { try { return realpathSync(r) } catch { return resolve(r) } })
    const inside = (p: string) => allowed.some((r) => p === r || p.startsWith(r + '/'))
    const baseDir = typeof hdr.cwd === 'string' && hdr.cwd ? hdr.cwd : (typeof hdr.projectDir === 'string' && hdr.projectDir ? hdr.projectDir : (allowed[0] ?? process.cwd()))
    const blocks: string[] = []
    const cleaned = text.replace(/@(file|folder):([^\s`]+)/g, (match, kind: string, rel: string) => {
      try {
        const real = realpathSync(resolve(baseDir, rel))
        if (!inside(real)) return match
        const st = statSync(real)
        if (kind === 'file' && st.isFile()) {
          if (st.size > 262_144) { blocks.push(`<file path="${real}">\n[file too large to inline: ${st.size} bytes — read it with your file tools]\n</file>`); return '' }
          const buf = readFileSync(real)
          if (buf.subarray(0, 8192).includes(0)) { blocks.push(`<file path="${real}">\n[binary file — ${st.size} bytes]\n</file>`); return '' }
          blocks.push(`<file path="${real}">\n${buf.toString('utf8')}\n</file>`); return ''
        }
        if (kind === 'folder' && st.isDirectory()) {
          const ents = readdirSync(real, { withFileTypes: true }).slice(0, 200).map((e) => `${e.name}${e.isDirectory() ? '/' : ''}`)
          blocks.push(`<folder path="${real}">\n${ents.join('\n')}\n</folder>`); return ''
        }
      } catch { /* not found */ }
      return match
    })
    return blocks.length ? `${cleaned.trimEnd()}\n\n${blocks.join('\n\n')}` : cleaned
  }

  // ---- Sidebar organization (pins / custom groups / assignments), synced across devices ----
  private sidebarOrgFile(): string { return join(this.deapthHome(), 'states', 'sidebar-org.json') }

  private sidebarOrgDefault(): Record<string, unknown> {
    return { version: 1, rev: 0, updated_at: 0, groups: [], assignments: {}, pinned: [], collapsed: { pinned: false, conversations: false } }
  }

  /** Validate + prune an org doc: known group ids/names/colors only, assignments & pins only for existing sessions. */
  private normalizeSidebarOrg(input: unknown, existingSessionIds: Set<string> | null): { doc: Record<string, unknown>; changed: boolean } {
    const d = (input && typeof input === 'object' ? input : {}) as Record<string, any>
    const out = this.sidebarOrgDefault()
    out.rev = Number.isFinite(Number(d.rev)) ? Math.max(0, Math.trunc(Number(d.rev))) : 0
    out.updated_at = Number.isFinite(Number(d.updated_at)) ? Math.trunc(Number(d.updated_at)) : 0
    const seenGroupIds = new Set<string>()
    const groups: Array<Record<string, unknown>> = []
    if (Array.isArray(d.groups)) {
      for (const raw of d.groups.slice(0, 200)) {
        if (!raw || typeof raw !== 'object') continue
        const g = raw as Record<string, any>
        const id = String(g.id ?? '').trim()
        if (!/^[A-Za-z0-9_-]{1,40}$/.test(id) || seenGroupIds.has(id)) continue
        const name = String(g.name ?? '').trim().slice(0, 40)
        if (!name) continue
        const color = /^#[0-9a-fA-F]{6}$/.test(String(g.color ?? '')) ? String(g.color) : 'blue'
        seenGroupIds.add(id)
        groups.push({ id, name, color, order: Number.isFinite(Number(g.order)) ? Number(g.order) : groups.length, collapsed: g.collapsed === true })
      }
    }
    groups.sort((a, b) => Number(a.order) - Number(b.order))
    groups.forEach((g, i) => { g.order = i })
    out.groups = groups
    const assignments: Record<string, string> = {}
    if (d.assignments && typeof d.assignments === 'object' && !Array.isArray(d.assignments)) {
      for (const [sid, gid] of Object.entries(d.assignments as Record<string, unknown>)) {
        if (!seenGroupIds.has(String(gid))) continue
        if (existingSessionIds && !existingSessionIds.has(sid)) continue
        assignments[sid] = String(gid)
      }
    }
    out.assignments = assignments
    const pinned: string[] = []
    if (Array.isArray(d.pinned)) {
      for (const raw of d.pinned) {
        const sid = String(raw)
        if (!sid || pinned.includes(sid)) continue
        if (existingSessionIds && !existingSessionIds.has(sid)) continue
        pinned.push(sid)
      }
    }
    out.pinned = pinned
    const c = (d.collapsed && typeof d.collapsed === 'object') ? d.collapsed as Record<string, unknown> : {}
    out.collapsed = { pinned: c.pinned === true, conversations: c.conversations === true }
    const changed = JSON.stringify(out) !== JSON.stringify({
      version: d.version, rev: d.rev, updated_at: d.updated_at, groups: d.groups, assignments: d.assignments, pinned: d.pinned, collapsed: d.collapsed,
    })
    return { doc: out, changed }
  }

  private writeSidebarOrg(doc: Record<string, unknown>): void {
    const file = this.sidebarOrgFile()
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(tmp, 0o600) } catch { /* ignore */ }
    renameSync(tmp, file)
  }

  private async sidebarExistingSessionIds(): Promise<Set<string>> {
    const ids = new Set<string>()
    try { for (const s of await this.ctx.sessionPersistence.list()) ids.add(String((s.header as { id: string }).id)) } catch { /* ignore */ }
    try { for (const s of this.ctx.sessions.list()) ids.add(String((s as unknown as { id: string }).id)) } catch { /* ignore */ }
    return ids
  }

  private async readSidebarOrgRaw(): Promise<Record<string, unknown>> {
    try { return JSON.parse(readFileSync(this.sidebarOrgFile(), 'utf8')) as Record<string, unknown> } catch { return this.sidebarOrgDefault() }
  }

  // ---- Preview bridge: loopback reach for a REMOTE gateway (browser-origin preview) ----
  // A preview URL like http://localhost:5173 names the gateway host's loopback, not the viewer's. The client asks
  // for a short-lived lease, then tunnels raw TCP (HTTP + WebSocket/HMR) through CONNECT /preview-proxy/<lease>/.
  private previewLeases = new Map<string, { port: number; expiresAt: number; createdAt: number; scheme: 'http' | 'https' }>()
  private previewLeaseByTarget = new Map<string, string>()

  private prunePreviewLeases(now = Date.now()): void {
    for (const [token, lease] of this.previewLeases) {
      if (lease.expiresAt <= now) {
        this.previewLeases.delete(token)
        for (const [k, v] of this.previewLeaseByTarget) if (v === token) this.previewLeaseByTarget.delete(k)
      }
    }
  }

  /** Parse a loopback http(s) URL for the preview bridge; null for non-loopback / bad schemes. */
  private previewLoopbackTarget(rawUrl: string): { port: number; scheme: 'http' | 'https'; path: string } | null {
    try {
      const u = new URL(String(rawUrl))
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
      const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
      if (!['127.0.0.1', 'localhost', '::1', '0.0.0.0'].includes(host)) return null
      const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80))
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null
      return { port, scheme: u.protocol === 'https:' ? 'https' : 'http', path: `${u.pathname || '/'}${u.search}` }
    } catch { return null }
  }

  /** Raw TCP tunnel: CONNECT /preview-proxy/<lease>/ → 127.0.0.1:<lease.port> (carries HTTP, WebSocket/HMR, anything). */
  private handlePreviewConnect(req: IncomingMessage, socket: Socket, head: Buffer): boolean {
    const pathname = (req.url ?? '').split('?')[0] ?? ''
    const m = pathname.match(/^\/preview-proxy\/([A-Za-z0-9_-]+)(?:\/|$)/)
    if (!m) return false
    const lease = this.previewLeases.get(m[1]!)
    if (!lease || lease.expiresAt <= Date.now()) {
      try { socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n') } catch { /* ignore */ }
      socket.destroy()
      return true
    }
    const upstream = netConnect({ port: lease.port, host: '127.0.0.1' })
    let ready = false
    upstream.once('connect', () => {
      ready = true
      try { socket.write('HTTP/1.1 200 Connection Established\r\n\r\n') } catch { upstream.destroy(); socket.destroy(); return }
      if (head && head.length) upstream.write(head)
      socket.pipe(upstream)
      upstream.pipe(socket)
    })
    const fail = () => {
      try { if (!ready) socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n') } catch { /* ignore */ }
      try { socket.destroy() } catch { /* ignore */ }
      try { upstream.destroy() } catch { /* ignore */ }
    }
    upstream.on('error', fail)
    socket.on('error', () => { try { upstream.destroy() } catch { /* ignore */ } })
    socket.on('close', () => { try { upstream.destroy() } catch { /* ignore */ } })
    return true
  }

  /** Plain HTTP proxy for the same lease (curl/debug + direct http preview clients). */
  private handlePreviewProxyHttp(req: IncomingMessage, res: ServerResponse, u: URL): boolean {
    const m = u.pathname.match(/^\/preview-proxy\/([A-Za-z0-9_-]+)(\/.*)?$/)
    if (!m) return false
    const token = m[1]!
    const lease = this.previewLeases.get(token)
    if (!lease || lease.expiresAt <= Date.now()) {
      res.writeHead(401, { 'Content-Type': 'text/plain' })
      res.end('preview lease expired or invalid')
      return true
    }
    const targetPath = `${m[2] || '/'}${u.search}`
    const headers: Record<string, unknown> = { ...req.headers }
    delete headers.host
    headers.host = `127.0.0.1:${lease.port}`
    const mod = lease.scheme === 'https' ? httpsRequest : httpRequest
    const upstream = mod({ host: '127.0.0.1', port: lease.port, path: targetPath, method: req.method, headers: headers as never, ...(lease.scheme === 'https' ? { rejectUnauthorized: false } as never : {}) }, (ur) => {
      const outHeaders = { ...ur.headers }
      if (typeof outHeaders.location === 'string') {
        outHeaders.location = outHeaders.location.replace(new RegExp(`^https?://(?:localhost|127\\.0\\.0\\.1|\\[::1\\]):${lease.port}`), `/preview-proxy/${token}`)
      }
      res.writeHead(ur.statusCode ?? 502, outHeaders)
      ur.pipe(res)
    })
    upstream.on('error', () => { try { res.writeHead(502, { 'Content-Type': 'text/plain' }); res.end(`preview target unreachable (127.0.0.1:${lease.port})`) } catch { /* ignore */ } })
    req.on('aborted', () => upstream.destroy())
    req.pipe(upstream)
    return true
  }

  private previewAllowedRoots(includeCache: boolean): string[] {
    const home = this.deapthHome()
    const raw = [...this.artifactAllowedRoots(includeCache), join(home, 'pastes')]
    try {
      const wr = this.workspaceRegistry() as { list?: () => Array<Record<string, unknown>> } | undefined
      for (const w of wr?.list?.() ?? []) {
        const dir = typeof w?.projectDir === 'string' && w.projectDir.trim() ? w.projectDir.trim() : ''
        if (dir) raw.push(dir)
      }
    } catch { /* registry unavailable */ }
    return raw.map((p) => { try { return realpathSync(p) } catch { return resolve(p) } })
  }
  private artifactPathAllowed(requested: string, includeCache: boolean): { ok: true; real: string } | { ok: false; code: number; error: string } {
    const raw = String(requested ?? '').trim()
    if (!raw || raw.includes('\0')) return { ok: false, code: -32602, error: 'path is required' }
    let real: string
    try { real = realpathSync(resolve(raw)) } catch { return { ok: false, code: -32604, error: 'artifact not found' } }
    const roots = includeCache ? this.previewAllowedRoots(true) : this.artifactAllowedRoots(false)
    if (!roots.some((root) => real === root || real.startsWith(root + '/'))) return { ok: false, code: -32602, error: 'artifact path outside allowed roots' }
    return { ok: true, real }
  }
  private artifactMime(path: string): string {
    const ext = path.toLowerCase().split('.').pop() ?? ''
    const mime: Record<string, string> = {
      png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
      pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', md: 'text/markdown; charset=utf-8',
      json: 'application/json', jsonl: 'application/json', csv: 'text/csv; charset=utf-8', tsv: 'text/tab-separated-values; charset=utf-8',
      yaml: 'text/yaml; charset=utf-8', yml: 'text/yaml; charset=utf-8', toml: 'text/plain; charset=utf-8', ini: 'text/plain; charset=utf-8',
      log: 'text/plain; charset=utf-8', xml: 'application/xml', html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8',
      css: 'text/css; charset=utf-8', scss: 'text/plain; charset=utf-8', less: 'text/plain; charset=utf-8',
      js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', cjs: 'text/javascript; charset=utf-8',
      ts: 'text/typescript; charset=utf-8', tsx: 'text/typescript; charset=utf-8', jsx: 'text/javascript; charset=utf-8',
      py: 'text/x-python; charset=utf-8', rb: 'text/plain; charset=utf-8', go: 'text/plain; charset=utf-8', rs: 'text/plain; charset=utf-8',
      java: 'text/plain; charset=utf-8', kt: 'text/plain; charset=utf-8', swift: 'text/plain; charset=utf-8', c: 'text/plain; charset=utf-8',
      h: 'text/plain; charset=utf-8', cc: 'text/plain; charset=utf-8', cpp: 'text/plain; charset=utf-8', hpp: 'text/plain; charset=utf-8',
      cs: 'text/plain; charset=utf-8', php: 'text/plain; charset=utf-8', sh: 'text/x-shellscript; charset=utf-8', bash: 'text/x-shellscript; charset=utf-8',
      zsh: 'text/x-shellscript; charset=utf-8', sql: 'text/plain; charset=utf-8', vue: 'text/plain; charset=utf-8', svelte: 'text/plain; charset=utf-8',
      diff: 'text/plain; charset=utf-8', patch: 'text/plain; charset=utf-8', env: 'text/plain; charset=utf-8', lock: 'text/plain; charset=utf-8',
      mp3: 'audio/mpeg', wav: 'audio/wav', mp4: 'video/mp4', svg: 'image/svg+xml',
    }
    return mime[ext] ?? 'application/octet-stream'
  }
  private artifactEntry(full: string, name?: string): Record<string, unknown> {
    let st
    try { st = statSync(full) } catch { st = null }
    return { name: name ?? full.split('/').pop() ?? '', path: full, is_dir: Boolean(st?.isDirectory()), size: st?.isFile() ? st.size : 0, mtime: st ? Math.floor(st.mtimeMs) : 0, mime: st?.isFile() ? this.artifactMime(full) : null }
  }

  /** config.yaml mtime + MCP config revision (TUI config.get mtime/mcp_rev polling). */
  private configFileMtime(): { mtime: number; mcp_rev: string } {
    try {
      const home = process.env.DEAPTH_HOME ?? join(homedir(), '.deapth')
      const file = join(home, 'config.yaml')
      const mtime = statSync(file).mtimeMs
      const raw = this.readFullConfig()
      const mcp = JSON.stringify(raw.mcp ?? {})
      let servers = ''
      try { const st = statSync(join(home, 'mcp', 'servers.json')); servers = `${st.mtimeMs}:${st.size}` } catch { /* no file */ }
      const digest = createHash('sha256').update(`${mcp}|${servers}`).digest('hex').slice(0, 16)
      return { mtime: Math.floor(mtime), mcp_rev: digest }
    } catch { return { mtime: 0, mcp_rev: '' } }
  }

  readFullConfig(): Record<string, unknown> {
    try {
      const home = process.env.DEAPTH_HOME ?? join(homedir(), '.deapth')
      const raw = (parseYaml(readFileSync(join(home, 'config.yaml'), 'utf8')) ?? {}) as Record<string, unknown>
      return normalizeGatewayConfig(raw)
    } catch {
      return {}
    }
  }

  // ---- Output layer ----

  private writeStdout(line: string): void {
    try {
      process.stdout.write(line)
    } catch (error) {
      // On client disconnect (EPIPE), exit silently instead of throwing an uncaught exception (mirrors the stdio debug client convention)
      if ((error as NodeJS.ErrnoException).code === 'EPIPE') process.exit(0)
      throw error
    }
  }

  /** Replace the output sink (for tests; stdout by default). */
  setSink(fn: (line: string) => void): void {
    this.sink = fn
  }

  private resolveDynamicToken(fullTicket: string): { token: string; client_id: string; scopes: string[]; created_at: number; expires_at: number; revoked: boolean } | null {
    const t = this.clientTokens.get(fullTicket)
    if (!t || t.revoked) return null
    if (t.expires_at > 0 && Date.now() >= t.expires_at) { t.revoked = true; return null }
    return t
  }

  private sendFrame(obj: unknown, target?: WsSocket): void {
    const line = JSON.stringify(obj)
    if (target) {
      try { target.send(line) } catch { /* socket closed */ }
      return
    }
    if (this.wsSockets.size > 0) {
      const ev = obj as { method?: string; params?: { session_id?: string } }
      const evSid = ev.method === 'event' ? ev.params?.session_id : undefined
      for (const sock of this.wsSockets) {
        if (evSid) {
          const subs = this.wsSubscriptions.get(sock)
          if (subs && !subs.has(evSid)) continue
        }
        try { sock.send(line) } catch { /* socket closed */ }
      }
      return
    }
    this.sink(line + '\n')
  }

  /** Explicitly subscribing clients may only operate on sessions they subscribe to; legacy clients without an explicit subscription get null (allowed). */
  private clientSubscriptionDenied(req: RpcRequest, sessionId: string): string | null {
    if (!sessionId) return null
    const sock = (req as unknown as { __wsSocket?: WsSocket }).__wsSocket
    if (!sock) return null
    const subs = this.wsSubscriptions.get(sock)
    if (!subs) return null
    return subs.has(sessionId) ? null : `forbidden: client is not subscribed to session '${sessionId}'`
  }

  private respond(req: RpcRequest, result: unknown): void {
    if ((req as unknown as { __internal?: boolean } | null)?.__internal === true) return
    if (req && typeof req === 'object') {
      if (this.respondedReqs.has(req)) return
      this.respondedReqs.add(req)
    }
    const sock = (req as unknown as { __wsSocket?: WsSocket }).__wsSocket
    this.sendFrame({ jsonrpc: '2.0', id: req.id ?? null, result }, sock)
  }

  private respondError(req: RpcRequest | null, code: number, message: string): void {
    if ((req as unknown as { __internal?: boolean } | null)?.__internal === true) return
    if (req && typeof req === 'object') {
      if (this.respondedReqs.has(req)) return
      this.respondedReqs.add(req)
    }
    const sock = (req as unknown as { __wsSocket?: WsSocket } | null)?.__wsSocket
    try { this.appLog.warn('gateway.rpc_error', { component: 'gateway.rpc', method: req?.method, code, message }) } catch { /* ignore */ }
    this.sendFrame({ jsonrpc: '2.0', id: req?.id ?? null, error: { code, message } }, sock)
  }

  /** Send a server->client event frame (Hermes envelope: nested payload, stamped with session_id/seq/replay_epoch). */
  /** CompletionQueue drain: deliver completion results when the parent session is idle (claim/lease prevents double delivery; drop if the parent session no longer exists).
   *  unified: process/subagent/background -> notify event + re-enter the model as a new turn; btw -> btw.complete event (side answer, not a turn). */
  private async drainCompletions(): Promise<void> {
    if (this.completionDraining) return
    this.completionDraining = true
    try {
      const q = (this.ctx as unknown as {
        completions?: {
          pending: () => Array<Record<string, unknown>>
          claim: (id: string) => Record<string, unknown> | undefined
          markDelivered: (id: string) => boolean
          markFailed: (id: string, error: string) => boolean
          suppress: (id: string, reason?: string) => boolean
        }
      }).completions
      if (!q) return
      const home = process.env.DEAPTH_HOME ?? join(homedir(), '.deapth')
      for (const entry of q.pending()) {
        if (!entry || entry.status !== 'queued' || typeof entry.id !== 'string') continue
        const owner = typeof entry.ownerSessionId === 'string' ? entry.ownerSessionId : ''
        const kind = String(entry.kind ?? 'generic')
        if (!owner) {
          const claimed = q.claim(entry.id)
          if (!claimed) continue
          try {
            this.emitCompletionNotice(claimed)
            q.markDelivered(String(entry.id))
          } catch (e) { q.markFailed(String(entry.id), String((e as Error)?.message ?? e)) }
          continue
        }
        if (this.activeTurnSessions.has(owner)) continue
        const live = this.ctx.sessions.get(SessionId(owner))
        const persisted = existsSync(join(home, 'sessions', owner, 'header.json'))
        if (!live && !persisted) {
          q.suppress(entry.id, 'owner session not found')
          continue
        }
        const claimed = q.claim(entry.id)
        if (!claimed) continue
        const payload = (claimed.payload as Record<string, unknown> | undefined) ?? {}
        const status = String(payload.status ?? 'completed')
        this.emitCompletionNotice(claimed)
        const shouldTurn = kind !== 'btw' && status !== 'cancelled' && kind !== 'generic'
        if (!shouldTurn) {
          q.markDelivered(String(entry.id))
          continue
        }
        // Unified delivery as a new turn (when the parent session is idle; claimSessionTurn immediately reserves the slot to prevent same-session concurrency)
        const completionToken = this.claimSessionTurn(owner)
        if (!completionToken) continue
        const prompt = this.buildCompletionPrompt(kind, claimed)
        void (async () => {
          try {
            this.completionTurnToken = { owner, token: completionToken }
            await this.deliverCompletionTurn(owner, prompt, claimed)
            q.markDelivered(String(entry.id))
          } catch (e) {
            q.markFailed(String(entry.id), String((e as Error)?.message ?? e))
          } finally {
            this.completionTurnToken = null
            this.releaseSessionTurn(owner, completionToken)
            void this.drainCompletions()
          }
        })()
      }
    } finally {
      this.completionDraining = false
    }
  }

  private emitCompletionNotice(entry: Record<string, unknown>): void {
    const owner = typeof entry.ownerSessionId === 'string' ? entry.ownerSessionId : undefined
    const payload = (entry.payload as Record<string, unknown> | undefined) ?? {}
    const kind = String(entry.kind ?? 'generic')
    const taskId: string = typeof payload.task_id === 'string' ? payload.task_id : String(entry.sourceId ?? entry.id ?? '')
    const status = String(payload.status ?? 'completed')
    if (kind === 'btw') {
      this.emitEvent('btw.complete', {
        task_id: String(taskId),
        kind: 'btw',
        status,
        text: String(entry.text ?? ''),
        ...(typeof payload.question === 'string' ? { question: payload.question } : typeof entry.title === 'string' && entry.title ? { question: entry.title } : {}),
        ...(typeof owner === 'string' ? { session_id: owner } : {}),
      }, owner)
      return
    }
    if (kind === 'process' || kind === 'background' || kind === 'side' || kind === 'generic') {
      this.emitEvent('background.complete', {
        ...payload,
        task_id: String(taskId),
        kind,
        status,
        text: String(entry.text ?? ''),
        ...(typeof entry.title === 'string' && entry.title ? { title: entry.title } : {}),
        ...(typeof owner === 'string' ? { session_id: owner } : {}),
        completion_id: entry.id,
      }, owner)
    }
    // kind === 'subagent': subagent.complete is already emitted by Delegate, so don't duplicate the background notification here
  }

  private buildCompletionPrompt(kind: string, entry: Record<string, unknown>): string {
    const payload = (entry.payload as Record<string, unknown> | undefined) ?? {}
    const text = String(entry.text ?? '')
    if (kind === 'subagent') {
      return [
        '[background subagent finished]',
        `subagent_id: ${String(payload.subagent_id ?? entry.sourceId ?? '')}`,
        `goal: ${String(payload.goal ?? entry.title ?? '')}`,
        `status: ${String(payload.status ?? 'completed')}`,
        'result:',
        text,
      ].join('\n')
    }
    if (kind === 'process') {
      return [
        '[background process finished]',
        `task_id: ${String(payload.task_id ?? entry.sourceId ?? '')}`,
        `status: ${String(payload.status ?? 'completed')}`,
        'output:',
        text,
      ].join('\n')
    }
    return [
      '[background task finished]',
      `task_id: ${String(payload.task_id ?? entry.sourceId ?? '')}`,
      `kind: ${kind}`,
      `status: ${String(payload.status ?? 'completed')}`,
      'result:',
      text,
    ].join('\n')
  }

  /** Re-enter the parent session as a new turn (reuses the full prompt.submit pipeline: event stream/usage/approval/tools; does not change the user's currently pointed-to session). */
  private async deliverCompletionTurn(owner: string, prompt: string, entry: Record<string, unknown>): Promise<void> {
    const prev = this.current
    try {
      this.emitEvent('user/message', { content: prompt }, owner)
      await this.dispatch({
        jsonrpc: '2.0',
        id: `completion_${String(entry.id ?? 'x')}`,
        method: 'prompt.submit',
        params: { session_id: owner, text: prompt, source: 'completion', completion_kind: entry.kind },
      })
    } finally {
      this.current = prev
    }
  }

  // ── Side background tasks (prompt.background / prompt.btw): inherit full session context, persist, cancellable, CompletionQueue unified delivery ──
  private sideTasksFile(): string {
    const home = process.env.DEAPTH_HOME ?? join(homedir(), '.deapth')
    return join(home, 'states', 'side-tasks.json')
  }

  private loadSideTasks(): void {
    try {
      const file = this.sideTasksFile()
      if (!existsSync(file)) return
      const raw = JSON.parse(readFileSync(file, 'utf8')) as { tasks?: Record<string, any>[] } | Record<string, any>[]
      const rows = Array.isArray(raw) ? raw : Array.isArray(raw?.tasks) ? raw.tasks : []
      for (const row of rows) {
        if (!row || typeof row.task_id !== 'string') continue
        if (row.status === 'running') {
          row.status = 'interrupted'
          row.finished_at = Date.now()
          row.error = 'gateway restarted before task completed'
        }
        this.sideTasks.set(String(row.task_id), row)
      }
      this.persistSideTasks()
    } catch { /* corrupt side-tasks best-effort */ }
  }

  private persistSideTasks(): void {
    try {
      const file = this.sideTasksFile()
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      const tmp = join(dirname(file), '.side-tasks.json.tmp')
      writeFileSync(tmp, JSON.stringify({ version: 1, tasks: [...this.sideTasks.values()] }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, file)
    } catch { /* ignore */ }
  }

  listSideTasks(): Record<string, unknown>[] {
    return [...this.sideTasks.values()].map((t) => ({ ...t }))
  }

  private parentSnapshotText(parent: SessionInterface, maxEvents = 24, maxChars = 12000): string {
    const parts: string[] = []
    try {
      for (const ev of parent.events()) {
        const data = (ev as { data?: Record<string, unknown> }).data ?? {}
        const type = (ev as { type?: string }).type ?? ''
        if (type === 'user/message') {
          const t = String(data.content ?? data.text ?? '').trim()
          if (t) parts.push(`User: ${t}`)
        } else if (type === 'assistant/message') {
          const t = String(data.content ?? data.text ?? '').trim()
          if (t) parts.push(`Assistant: ${t}`)
        }
      }
    } catch { /* ignore */ }
    if (!parts.length) return ''
    let out = parts.slice(-maxEvents).join('\n\n')
    if (out.length > maxChars) out = out.slice(-maxChars)
    return out
  }

  private enqueueSideTaskCompletion(task: Record<string, any>, text: string): void {
    try {
      const kind = task.kind === 'btw' ? 'btw' : 'background'
      this.ctx.completions?.enqueue({
        kind,
        sourceId: String(task.task_id),
        ...(task.session_id ? { ownerSessionId: String(task.session_id) } : {}),
        ...(task.kind === 'btw' && task.question ? { title: String(task.question).slice(0, 120) } : {}),
        text,
        payload: {
          task_id: task.task_id,
          kind,
          status: task.status,
          ...(task.question ? { question: task.question } : {}),
          ...(task.session_id ? { session_id: task.session_id } : {}),
          ...(task.side_session_id ? { side_session_id: task.side_session_id } : {}),
          ...(task.error ? { error: task.error } : {}),
        },
      })
    } catch { /* ignore */ }
  }

  async startSideTask(kind: 'background' | 'btw', prompt: string, parentSessionId?: string): Promise<Record<string, unknown>> {
    let parent: SessionInterface | undefined
    try {
      if (parentSessionId) parent = this.ctx.sessions.get(SessionId(parentSessionId)) ?? await this.resumeFromDisk(SessionId(parentSessionId))
      else parent = this.current
    } catch { parent = undefined }
    if (!parent) return { error: 'parent session not found' }
    const parentId = String(parent.id)
    const taskId = `bg-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
    const ph = parent.header as SessionHeader & { workspaceId?: string; profileId?: string }
    const side = new Session(SessionId(taskId), {
      version: SESSION_FORMAT_VERSION,
      id: SessionId(taskId),
      createdAt: Date.now(),
      isSeeded: false,
      origin: 'side',
      parentSession: SessionId(parentId),
      ...(ph.cwd ? { cwd: ph.cwd } : {}),
      ...(ph.projectDir ? { projectDir: ph.projectDir } : {}),
      ...(ph.artifactDir ? { artifactDir: ph.artifactDir } : {}),
      ...(ph.profileId ? { profileId: ph.profileId } : {}),
      ...(ph.workspaceId ? { workspaceId: ph.workspaceId } : {}),
      ...(ph.agentPreset ? { agentPreset: ph.agentPreset } : {}),
      ...(ph.delegationDepth ? { delegationDepth: ph.delegationDepth } : {}),
    })
    const snapshot = kind === 'btw' ? this.parentSnapshotText(parent) : ''
    const runPrompt = kind === 'btw' && snapshot
      ? `[Conversation snapshot for /btw side question — answer based only on this conversation]\n${snapshot}\n[/Conversation snapshot]\n\n[Side question]\n${prompt}`
      : prompt
    const task: Record<string, any> = {
      task_id: taskId,
      kind,
      status: 'running',
      started_at: Date.now(),
      session_id: parentId,
      side_session_id: taskId,
      prompt: prompt.slice(0, 200),
      ...(kind === 'btw' ? { question: prompt.slice(0, 2000) } : {}),
    }
    this.sideTasks.set(taskId, task)
    this.persistSideTasks()
    const controller = new AbortController()
    this.sideTaskControllers.set(taskId, controller)
    let leave: (() => void) | undefined
    try {
      leave = this.ctx.sessions.enter(side)
      this.ctx.sessions.announce(side)
      this.persistSessionHeader(side)
    } catch { /* keep trying to run even if enter fails (take live if the session already exists) */ }
    void (async () => {
      try {
        const text = await this.ctx.agentLoop.run(side, runPrompt, { review: false, signal: controller.signal })
        if (task.status === 'cancelled') return
        task.status = 'completed'
        task.result = text.slice(0, 4000)
        task.finished_at = Date.now()
        this.persistSideTasks()
        this.enqueueSideTaskCompletion(task, text)
      } catch (e) {
        if (task.status === 'cancelled') return
        task.status = 'failed'
        task.error = String((e as Error)?.message ?? e)
        task.finished_at = Date.now()
        this.persistSideTasks()
        this.enqueueSideTaskCompletion(task, this.tr('gw.side.failed', { error: task.error }))
      } finally {
        try { await this.ctx.sessions.flush?.(side) } catch { /* ignore */ }
        try { leave?.() } catch { /* ignore */ }
        this.sideTaskControllers.delete(taskId)
      }
    })()
    return { task_id: taskId, taskId, status: 'started', kind, session_id: parentId, side_session_id: taskId }
  }

  async cancelSideTask(taskId: string): Promise<Record<string, unknown>> {
    const task = this.sideTasks.get(String(taskId))
    if (!task) return { task_id: taskId, status: 'not_found', error: `unknown side task '${taskId}'` }
    if (task.status !== 'running') return { task_id: taskId, status: task.status }
    task.status = 'cancelled'
    task.finished_at = Date.now()
    task.result = this.tr('gw.side.cancelled')
    try { this.sideTaskControllers.get(String(taskId))?.abort() } catch { /* ignore */ }
    this.persistSideTasks()
    this.enqueueSideTaskCompletion(task, this.tr('gw.side.cancelled'))
    return { task_id: taskId, status: 'cancelled' }
  }

  /** Try to claim the session turn lock; returns the token or null (a turn is already running). */
  private activeTurnStartedAt = new Map<string, number>()
  private activeTurnUser = new Map<string, string>()
  private claimSessionTurn(sessionId: string): symbol | null {
    if (this.activeTurnSessions.has(sessionId)) return null
    const token = Symbol(sessionId)
    this.activeTurnSessions.set(sessionId, token)
    this.activeTurnStartedAt.set(sessionId, Date.now())
    return token
  }

  private releaseSessionTurn(sessionId: string, token: symbol): void {
    if (this.activeTurnSessions.get(sessionId) === token) {
      this.activeTurnSessions.delete(sessionId)
      this.activeTurnStartedAt.delete(sessionId)
      this.activeTurnUser.delete(sessionId)
    }
  }

  /** Record events used only for session-trail replay (not broadcast to connected clients; avoids duplicate TUI bubbles). */
  private recordTraceOnly(type: string, payload: Record<string, unknown>, sessionId: string): void {
    try {
      const seq = (this.sessionSeq.get(sessionId) ?? -1) + 1
      this.sessionSeq.set(sessionId, seq)
      const params: Record<string, unknown> = { type, session_id: sessionId, seq }
      if (this.replayEpoch) params.replay_epoch = this.replayEpoch
      params.payload = payload
      const log = this.eventLog.get(sessionId) ?? []
      log.push(params)
      if (log.length > this.eventRingLimit) log.splice(0, log.length - this.eventRingLimit)
      this.eventLog.set(sessionId, log)
      this.persistDurableEvent(sessionId, params)
    } catch { /* trace best effort */ }
  }

  private emitEvent(type: string, payload: Record<string, unknown>, sessionId?: string): void {
    const params: Record<string, unknown> = { type }
    if (sessionId) {
      params.session_id = sessionId
      const seq = (this.sessionSeq.get(sessionId) ?? -1) + 1
      this.sessionSeq.set(sessionId, seq)
      params.seq = seq
    }
    if (this.replayEpoch) params.replay_epoch = this.replayEpoch
    params.payload = payload
    if (sessionId) {
      const log = this.eventLog.get(sessionId) ?? []
      log.push(params)
      if (log.length > this.eventRingLimit) log.splice(0, log.length - this.eventRingLimit)
      this.eventLog.set(sessionId, log)
      this.persistDurableEvent(sessionId, params)
    }
    this.sendFrame({ jsonrpc: '2.0', method: 'event', params })
    try {
      const pl = (this.ctx as unknown as { get?: (n: string) => unknown }).get?.('pluginLoader') as { emitObservability?: (t: string, p: Record<string, unknown>, sid?: string) => Promise<void> } | undefined
      if (pl?.emitObservability) void pl.emitObservability(type, payload, sessionId).catch(() => { /* observability never breaks core */ })
    } catch { /* ignore */ }
  }

  private durableEventFile(sessionId: string): string {
    const safe = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120)
    return join(this.deapthHome(), 'states', 'event-log', `${safe}.jsonl`)
  }

  private readonly durableEventPending = new Map<string, string[]>()
  private flushDurableEvents(sessionId: string): void {
    const pending = this.durableEventPending.get(sessionId)
    if (!pending || pending.length === 0) return
    this.durableEventPending.delete(sessionId)
    try {
      const file = this.durableEventFile(sessionId)
      mkdirSync(join(this.deapthHome(), 'states', 'event-log'), { recursive: true })
      appendFileSync(file, pending.join(''), { encoding: 'utf8', mode: 0o600 })
      this.maybeCompactDurableEventLog(sessionId)
    } catch { /* best effort */ }
  }
  /** When the event log grows too large, keep the most recent N lines and atomically replace (DEAPTH_EVENT_LOG_MAX_BYTES / DEAPTH_EVENT_LOG_MAX_LINES). */
  private maybeCompactDurableEventLog(sessionId: string): void {
    try {
      const file = this.durableEventFile(sessionId)
      const maxBytes = Math.max(1024 * 256, Number(process.env.DEAPTH_EVENT_LOG_MAX_BYTES ?? 8 * 1024 * 1024) || 8 * 1024 * 1024)
      if (statSync(file).size <= maxBytes) return
      const maxLines = Math.max(100, Number(process.env.DEAPTH_EVENT_LOG_MAX_LINES ?? 5000) || 5000)
      const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-maxLines)
      const tmp = `${file}.${process.pid}.tmp`
      writeFileSync(tmp, lines.join('\n') + (lines.length ? '\n' : ''), { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, file)
    } catch { /* best effort */ }
  }
  private persistDurableEvent(sessionId: string, params: Record<string, unknown>): void {
    try {
      const line = JSON.stringify(params) + '\n'
      const isDelta = String(params.type ?? '').endsWith('.delta')
      if (!isDelta) {
        // Flush pending deltas together before persisting non-delta events (keeps a turn's event order intact)
        const pending = this.durableEventPending.get(sessionId)
        const file = this.durableEventFile(sessionId)
        mkdirSync(join(this.deapthHome(), 'states', 'event-log'), { recursive: true })
        const chunk = (pending?.length ? pending.join('') : '') + line
        this.durableEventPending.delete(sessionId)
        appendFileSync(file, chunk, { encoding: 'utf8', mode: 0o600 })
        const c = (this.durableWriteCounts.get(sessionId) ?? 0) + 1
        this.durableWriteCounts.set(sessionId, c)
        if (c % 200 === 0) this.maybeCompactDurableEventLog(sessionId)
      } else {
        const list = this.durableEventPending.get(sessionId) ?? []
        list.push(line)
        this.durableEventPending.set(sessionId, list)
        if (list.length >= 100) this.flushDurableEvents(sessionId)
      }
    } catch { /* durable replay is best effort */ }
  }

  private readDurableEvents(sessionId: string): Array<Record<string, unknown>> {
    try {
      const file = this.durableEventFile(sessionId)
      if (!existsSync(file)) return []
      const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-this.eventRingLimit)
      const out: Array<Record<string, unknown>> = []
      for (const line of lines) { try { out.push(JSON.parse(line) as Record<string, unknown>) } catch { /* skip corrupt */ } }
      return out
    } catch { return [] }
  }

  /**
   * Send a legacy-named event (deapth's early custom surface, flattened fields).
   * transitional compatibility shim: apps/deapth-cli legacy clients still subscribe to the old names (token/thinking/tool_start/…);
   * the TUI (Hermes contract) only recognizes Hermes names. Delete this helper and its call sites once the CLI migrates to Hermes names.
   */
  private emitLegacy(type: string, params: Record<string, unknown>): void {
    this.sendFrame({ jsonrpc: '2.0', method: 'event', params: { type, ...params } })
  }

  /** Read the display / approvals sections of ~/.deapth/config.yaml (for TUI config sync; defaults show_reasoning=true). */
  private readDisplayConfig(): { display: Record<string, unknown>; theme: Record<string, unknown>; approvals: Record<string, unknown>; reasoningEffort: string | null; reasoningEffortWire: string | null; contextLength: number | null; llm: Record<string, unknown> } {
    const defaults: Record<string, unknown> = {
      show_reasoning: true,
      tui_compact: false,
      inline_diffs: true,
      timestamps: false,
      streaming: true,
    }
    try {
      const home = process.env.DEAPTH_HOME ?? join(homedir(), '.deapth')
      const rawParsed = (parseYaml(readFileSync(join(home, 'config.yaml'), 'utf8')) ?? {}) as Record<string, unknown>
      const parsed = normalizeGatewayConfig(rawParsed)
      const display = { ...defaults, ...((parsed.display as Record<string, unknown> | undefined) ?? {}) }
      const rawTheme = (parsed.theme as Record<string, unknown> | undefined) ?? {}
      const theme: Record<string, unknown> = {
        mode: (() => {
          const v = String(rawTheme.mode ?? (parsed.display as Record<string, unknown> | undefined)?.tui_theme ?? 'auto').trim().toLowerCase()
          return v === 'dark' || v === 'light' ? v : 'auto'
        })(),
        preset: String(rawTheme.preset ?? rawTheme.skin ?? display.tui_skin ?? 'deapth-aurora').trim().toLowerCase() || 'deapth-aurora',
        code_theme: String(rawTheme.code_theme ?? rawTheme.codeTheme ?? 'dracula').trim().toLowerCase() || 'dracula',
        ...(rawTheme.overrides && typeof rawTheme.overrides === 'object' ? { overrides: rawTheme.overrides } : {})
      }
      const approvals = (parsed.approvals as Record<string, unknown> | undefined) ?? {}
      const agent = (parsed.agent as Record<string, unknown> | undefined) ?? {}
      const modelCfg = (parsed.model as Record<string, unknown> | undefined) ?? {}
      // Reasoning effort: model.reasoning_effort (new location) > agent.reasoning_effort (legacy location) > default medium (adapted from Hermes)
      const rawEffort = [modelCfg.reasoning_effort, agent.reasoning_effort].find((v): v is string => typeof v === 'string' && v.trim() !== '')
      const effort = rawEffort ? rawEffort.trim() : 'medium'
      const modelId = typeof modelCfg.model === 'string' && modelCfg.model.trim() ? modelCfg.model.trim() : typeof modelCfg.default === 'string' ? modelCfg.default : ''
      const providerName = typeof modelCfg.provider === 'string' ? modelCfg.provider : ''
      const baseURL = typeof modelCfg.base_url === 'string' ? modelCfg.base_url : ''
      const overrides = (modelCfg.reasoning_overrides && typeof modelCfg.reasoning_overrides === 'object'
        ? (modelCfg.reasoning_overrides as Record<string, string>)
        : undefined)
      const wireInfo = modelId ? wireReasoningEffort({ provider: providerName, baseURL, model: modelId, effort, overrides }) : null
      const effortWire = wireInfo ? wireInfo.wire ?? 'off' : effort
      const ctxRaw = modelCfg.context_length
      const contextLength = typeof ctxRaw === 'number' && ctxRaw > 0 ? ctxRaw : null
      const llmCfg = (parsed.llm as Record<string, unknown> | undefined) ?? {}
      const llm: Record<string, unknown> = {}
      if (typeof llmCfg.api_timeout_seconds === 'number') llm.api_timeout_seconds = llmCfg.api_timeout_seconds
      const idleRaw = llmCfg.streaming_idle_timeout_seconds ?? llmCfg.idle_timeout_seconds
      if (typeof idleRaw === 'number') llm.streaming_idle_timeout_seconds = idleRaw
      return { display, theme, approvals, reasoningEffort: effort, reasoningEffortWire: effortWire, contextLength, llm }
    } catch {
      return { display: defaults, theme: { mode: 'auto', preset: 'deapth-aurora', code_theme: 'dracula' }, approvals: {}, reasoningEffort: 'medium', reasoningEffortWire: null, contextLength: null, llm: {} }
    }
  }

  /** Path to ~/.deapth/config.yaml (for TUI config read/write). */
  private configFilePath(): string {
    const home = process.env.DEAPTH_HOME ?? join(homedir(), '.deapth')
    return join(home, 'config.yaml')
  }

  /** Read a dot path from config.yaml (after v2 group normalization; also accepts a canonical path directly). */
  private readConfigPath(path: string[]): unknown {
    try {
      const raw = (parseYaml(readFileSync(this.configFilePath(), 'utf8')) ?? {}) as Record<string, unknown>
      const normalized = normalizeGatewayConfig(raw)
      const fromNormalized = getConfigAt(normalized, path)
      if (fromNormalized !== undefined) return fromNormalized ?? null
      const fromRaw = getConfigAt(raw, path)
      if (fromRaw !== undefined) return fromRaw ?? null
      const mapped = mapConfigPathToV2(raw, path)
      const fromMapped = getConfigAt(raw, mapped)
      return fromMapped === undefined ? null : fromMapped
    } catch {
      return null
    }
  }

  /** Write a dot path in config.yaml (preserves comments via yaml Document.setIn), returns the normalized value. */
  private writeConfigPath(path: string[], kind: 'bool' | 'string', raw: unknown): unknown {
    const file = this.configFilePath()
    return withFileLockSync(`${file}.lock`, () => {
      let doc
      try {
        doc = parseDocument(readFileSync(file, 'utf8'))
      } catch {
        doc = parseDocument('{}\n')
      }
    const rawYaml = (parseYaml(readFileSync(file, 'utf8')) ?? {}) as Record<string, unknown>
    const targetPath = mapConfigPathToV2(rawYaml, path)
    const current = doc.getIn(targetPath as never)
    let next: unknown
    if (kind === 'bool') {
      if (raw === undefined || raw === null || raw === '') {
        next = !Boolean(current)
      } else if (typeof raw === 'boolean') {
        next = raw
      } else {
        const s = String(raw).trim().toLowerCase()
        next = ['on', 'true', '1', 'yes'].includes(s) ? true : ['off', 'false', '0', 'no'].includes(s) ? false : !Boolean(current)
      }
    } else {
      next = raw === undefined || raw === null ? '' : String(raw)
    }
      doc.setIn(targetPath as never, next as never)
      writeConfigAtomicSync(file, String(doc))
      return next
    })
  }

  /** Type-safe write to any non-secret config.yaml path (objects/arrays/booleans/numbers written as-is). */
  private writeConfigValue(path: string[], value: unknown): unknown {
    const file = this.configFilePath()
    return withFileLockSync(`${file}.lock`, () => {
      let doc: any; let rawYaml: Record<string, unknown> = {}
      try { const text = readFileSync(file, 'utf8'); rawYaml = (parseYaml(text) ?? {}) as Record<string, unknown>; doc = parseDocument(text) } catch { doc = parseDocument('{}\n') }
      const targetPath = mapConfigPathToV2(rawYaml, path)
      if (value === null || value === undefined) doc.deleteIn(targetPath as never)
      else doc.setIn(targetPath as never, value as never)
      writeConfigAtomicSync(file, String(doc))
      return value
    })
  }

  /** Payload for `gateway.ready` (first frame of the handshake; clients send client.capabilities based on it). */
  private readyPayload(): Record<string, unknown> {
    return {
      skin: null,
      change_events: true,
      replay_epoch: this.replayEpoch,
      heartbeat: false,
      session_authority: false,
      resumed_handshake: false,
    }
  }

  /** Default voice mode (config voice.mode; used when the session doesn't override it). */
  private voiceDefaultMode(): string {
    try { const m = String(((this.readFullConfig() as Record<string, any>).voice?.mode) ?? 'off').trim(); return ['off', 'on', 'all', 'voice_only'].includes(m) ? m : 'off' } catch { return 'off' }
  }

  /** Send `gateway.ready` (idempotent): first frame of the connection handshake; clients send client.capabilities based on it. */
  emitReady(): void {
    if (this.readySent) return
    this.readySent = true
    this.emitEvent('gateway.ready', this.readyPayload())
    this.scheduleQueueDrainAll()
  }

  // ---- Session management ----

  private currentId(): string {
    return this.current ? String(this.current.id) : ''
  }

  private workspaceRegistry(): {
    get: (id: string) => any
    list: () => any[]
    create?: (input: { id: string; title?: string; projectDir?: string }) => any
    rename?: (id: string, title: string) => any
    remove?: (id: string) => { removed: string; ungroupedSessions: string[] }
    bindProject?: (id: string, projectDir: string) => any
    updateApproval?: (id: string, patch: Record<string, unknown>) => any
    health?: () => Array<{ id: string; problems: string[] }>
    setLastActive?: (id: string) => void
    defaultWorkspaceId: string
    lastActiveWorkspaceId: string
    defaultWorkspace: any
    profileId?: string
    associateSession: (w: string, s: string) => void
    detachSession: (s: string) => void
  } | undefined {
    try { return (this.ctx as unknown as { get?: (n: string) => any }).get?.('workspaceRegistry') as never } catch { return undefined }
  }

  /** Current profile id (injected by boot as ctx.deapthProfileId). */
  private currentProfileId(): string {
    try { return String((this.ctx as unknown as { get?: (n: string) => any }).get?.('deapthProfileId') ?? 'default') } catch { return 'default' }
  }

  /** Current profile home. */
  private deapthHome(): string {
    try {
      return String((this.ctx as unknown as { get?: (n: string) => any }).get?.('deapthHomePath') ?? process.env.DEAPTH_HOME?.trim() ?? join(homedir(), '.deapth'))
    } catch { return process.env.DEAPTH_HOME?.trim() ?? join(homedir(), '.deapth') }
  }

  private gatewayLockRelease?: () => void

  /** One gateway per profile: file lock `<home>/gateway/gateway.lock` (pid on the first line); conflicts error out clearly. */
  private acquireGatewayLock(): void {
    if (this.gatewayLockRelease) return
    const home = this.deapthHome()
    const dir = join(home, 'gateway')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const lockFile = join(dir, 'gateway.lock')
    const pidAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const fd = openSync(lockFile, 'wx', 0o600)
        try { writeFileSync(fd, `${process.pid}\n${this.currentProfileId()}\n${new Date().toISOString()}\n`) } finally { closeSync(fd) }
        const release = () => {
          try {
            const first = readFileSync(lockFile, 'utf8').split('\n')[0]?.trim()
            if (first === String(process.pid)) rmSync(lockFile, { force: true })
          } catch { /* ignore */ }
        }
        this.gatewayLockRelease = release
        process.once('exit', release)
        return
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') throw new Error(`GATEWAY_LOCK_ERROR: cannot acquire gateway lock for profile '${this.currentProfileId()}': ${(e as Error)?.message ?? e}`)
        let otherPid = 0
        try { otherPid = Number.parseInt((readFileSync(lockFile, 'utf8').split('\n')[0] ?? '').trim(), 10) || 0 } catch { /* ignore */ }
        if (otherPid > 1 && otherPid !== process.pid && pidAlive(otherPid)) {
          throw new Error(`GATEWAY_BUSY: profile '${this.currentProfileId()}' already has a running gateway (pid ${otherPid}); stop it first or attach to it`)
        }
        // Stale lock: clear it and retry
        try { rmSync(lockFile, { force: true }) } catch { /* ignore */ }
      }
    }
    throw new Error(`GATEWAY_BUSY: profile '${this.currentProfileId()}' gateway lock is busy; retry later`)
  }

  /** Per-reply persisted metadata (sources / file_changes), independent of the event ring buffer. */
  private sessionMetaFile(sessionId: string): string {
    return join(this.deapthHome(), 'sessions', String(sessionId), 'message-meta.jsonl')
  }

  private appendMessageMeta(sessionId: string, meta: Record<string, unknown>): void {
    try {
      const file = this.sessionMetaFile(sessionId)
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      appendFileSync(file, JSON.stringify(meta) + '\n', { encoding: 'utf8', mode: 0o600 })
    } catch { /* meta best effort */ }
  }

  private readMessageMeta(sessionId: string): Array<Record<string, unknown>> {
    try {
      const file = this.sessionMetaFile(sessionId)
      if (!existsSync(file)) return []
      return readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(l => { try { return JSON.parse(l) as Record<string, unknown> } catch { return null } }).filter((x): x is Record<string, unknown> => Boolean(x))
    } catch { return [] }
  }

  /** Atomically write back the session header.json (persist after header changes such as a workspace switch; throw on failure so callers can roll back). */
  private persistSessionHeader(session: SessionInterface): void {
    const base = (this.ctx as unknown as { get?: (n: string) => any }).get?.('deapthHomePath')
      ?? process.env.DEAPTH_HOME?.trim() ?? join(homedir(), '.deapth')
    const dir = join(String(base), 'sessions', String(session.id))
    if (!existsSync(dir)) return
    const hp = join(dir, 'header.json')
    const tmp = `${hp}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, JSON.stringify(session.header, null, 2), 'utf8')
    renameSync(tmp, hp)
  }

  /** Switch the session's workspace: update header + write workspace/switch event + persist + sync associations/sandbox. Roll back the in-memory header on failure. */
  private switchSessionWorkspace(session: SessionInterface, ws: any): Record<string, unknown> {
    const sid = String(session.id)
    const oldHeader = session.header as SessionHeader & { workspaceId?: string }
    const oldWs = oldHeader.workspaceId
    const nextHeader = {
      ...oldHeader,
      workspaceId: String(ws.id),
      profileId: this.currentProfileId(),
      cwd: String(ws.projectDir),
      projectDir: String(ws.projectDir),
      artifactDir: String(ws.artifactsDir),
    }
    ;(session as unknown as { header: unknown }).header = nextHeader
    try {
      session.append('workspace/switch' as never, {
        workspaceId: String(ws.id),
        profileId: this.currentProfileId(),
        projectDir: String(ws.projectDir),
        workspaceDir: String(ws.workspaceDir),
        artifactsDir: String(ws.artifactsDir),
        cwd: String(ws.projectDir),
      } as never)
      this.persistSessionHeader(session)
      try { this.ctx.sandboxPolicy.syncFromEvents(sid, session.events()) } catch { /* ignore */ }
    } catch (e) {
      ;(session as unknown as { header: unknown }).header = oldHeader
      throw e
    }
    const wr = this.workspaceRegistry()
    if (oldWs && oldWs !== ws.id) { try { wr?.detachSession?.(sid) } catch { /* ignore */ } }
    wr?.associateSession?.(String(ws.id), sid)
    return nextHeader as unknown as Record<string, unknown>
  }

  /** The `/workspace ...` slash command (gateway side): list/switch/create/bind project/approval policy/remove/health. */
  private async workspaceSlash(session: SessionInterface, argText: string): Promise<string> {
    const wr = this.workspaceRegistry()
    if (!wr) return 'workspaceRegistry service is not available in this runtime.'
    const parts = argText.trim().split(/\s+/).filter(Boolean)
    const sub = (parts[0] ?? 'list').toLowerCase()
    const rest = parts.slice(1)
    const curWsId = (session.header as { workspaceId?: string }).workspaceId
    const fmtApproval = (a: any) => {
      const p = a ?? {}
      const bits = [`mode=${p.mode ?? 'ask'}`]
      if (p.commandAllowlist?.length) bits.push(`allow=[${p.commandAllowlist.join(', ')}]`)
      if (p.commandDenylist?.length) bits.push(`deny=[${p.commandDenylist.join(', ')}]`)
      if (p.autoApproveTools?.length) bits.push(`tools=[${p.autoApproveTools.join(', ')}]`)
      if (p.autoApproveEscalations) bits.push('escalations=auto')
      return bits.join(' ')
    }
    const help = [
      'Usage: /workspace [list | show <id> | use <id> | new <id> [--project <dir>] [--title <t>] | bind-project <id> <dir> | approval <id> [--mode ask|workspace-auto] [--allow-commands a,b] [--deny-commands a,b] [--auto-tools a,b] [--auto-escalations true|false] | rename <id> <title> | remove <id>]',
    ].join('\n')
    if (sub === 'help' || sub === '?') return help
    if (sub === 'list' || sub === 'ls') {
      const lines = wr.list().map((w: any) => {
        const marks = [w.id === wr.defaultWorkspaceId ? '[default]' : '', w.id === curWsId ? '[current]' : ''].filter(Boolean).join('')
        return `  ${w.id}${marks ? ` ${marks}` : ''}  ${w.title}  →  ${w.projectDir}  sessions=${(w.sessionIds ?? []).length}  approval=${w.approval?.mode ?? 'ask'}`
      })
      return `Workspaces (profile: ${this.currentProfileId()}):\n${lines.join('\n')}`
    }
    if (sub === 'use' || sub === 'switch') {
      const id = rest[0] ?? ''
      if (!id) return help
      const ws = wr.get(id)
      if (!ws) return `WORKSPACE_NOT_FOUND: workspace '${id}' not found (available: ${wr.list().map((w: any) => w.id).join(', ')})`
      try {
        this.switchSessionWorkspace(session, ws)
        try { await this.ctx.sessions.flush(session) } catch { /* ignore */ }
        const info = await this.sessionInfo(session)
        this.emitEvent('session.info', info, String(session.id))
        this.emitEvent('workspace.changed', { workspaces: wr.list(), defaultWorkspaceId: wr.defaultWorkspaceId, lastActiveWorkspaceId: wr.lastActiveWorkspaceId, reason: 'switched', session_id: String(session.id), workspaceId: String(ws.id) })
        return `Switched this session to workspace '${ws.id}' (${ws.title}) — cwd: ${ws.projectDir}\nArtifacts: ${ws.artifactsDir}`
      } catch (e) { return `Failed to switch workspace: ${(e as Error)?.message ?? e}` }
    }
    if (sub === 'new' || sub === 'create') {
      const id = rest[0] ?? ''
      if (!id) return help
      let projectDir: string | undefined
      let title: string | undefined
      for (let i = 1; i < rest.length; i++) {
        if (rest[i] === '--project' && rest[i + 1]) projectDir = rest[++i]
        else if (rest[i]?.startsWith('--project=')) projectDir = rest[i]!.slice(10)
        else if (rest[i] === '--title' && rest[i + 1]) title = rest[++i]
        else if (rest[i]?.startsWith('--title=')) title = rest[i]!.slice(8)
      }
      try {
        const ws = wr.create!({ id, ...(title ? { title } : {}), ...(projectDir ? { projectDir } : {}) })
        return `Created workspace '${ws.id}' (projectDir=${ws.projectDir})${projectDir ? '' : ` — bind a project later with /workspace bind-project ${ws.id} <dir>`}\nSwitch with: /workspace use ${ws.id}`
      } catch (e) { return String((e as Error)?.message ?? e) }
    }
    if (sub === 'bind-project' || sub === 'bind_project') {
      const [id, ...dirParts] = rest
      const dir = dirParts.join(' ')
      if (!id || !dir) return 'Usage: /workspace bind-project <id> <dir>'
      try { const ws = wr.bindProject!(id, dir); return `Workspace '${id}' projectDir → ${ws.projectDir}` }
      catch (e) { return String((e as Error)?.message ?? e) }
    }
    if (sub === 'rename') {
      const [id, ...t] = rest
      if (!id || !t.length) return 'Usage: /workspace rename <id> <title>'
      try { const ws = wr.rename!(id, t.join(' ')); return `Renamed workspace ${id} → ${ws.title}` }
      catch (e) { return String((e as Error)?.message ?? e) }
    }
    if (sub === 'approval') {
      const id = rest[0] ?? curWsId ?? ''
      if (!id) return 'Usage: /workspace approval <id> [--mode ask|workspace-auto] ...'
      const cur = wr.get(id)
      if (!cur) return `WORKSPACE_NOT_FOUND: workspace '${id}' not found`
      const val = (flag: string) => { const i = rest.indexOf(flag); return i >= 0 ? rest[i + 1] : undefined }
      const list = (flag: string) => { const v = val(flag); return v !== undefined ? v.split(',').map((x) => x.trim()).filter(Boolean) : undefined }
      const patch: Record<string, unknown> = {}
      const mode = val('--mode'); if (mode) patch.mode = mode
      const ac = list('--allow-commands'); if (ac) patch.commandAllowlist = ac
      const dc = list('--deny-commands'); if (dc) patch.commandDenylist = dc
      const at = list('--auto-tools'); if (at) patch.autoApproveTools = at
      const ae = val('--auto-escalations'); if (ae !== undefined) patch.autoApproveEscalations = /^(true|1|yes|on)$/i.test(ae)
      if (!Object.keys(patch).length) return `Workspace '${id}' approval: ${fmtApproval(cur.approval)}`
      try {
        const ws = wr.updateApproval!(id, patch)
        this.emitEvent('workspace.changed', { workspaces: wr.list(), defaultWorkspaceId: wr.defaultWorkspaceId, lastActiveWorkspaceId: wr.lastActiveWorkspaceId, reason: 'updated', workspaceId: id })
        return `Workspace '${id}' approval updated: ${fmtApproval(ws.approval)}`
      } catch (e) { return String((e as Error)?.message ?? e) }
    }
    if (sub === 'show' || sub === 'info') {
      const id = rest[0] ?? curWsId ?? wr.defaultWorkspaceId
      const w = wr.get(id)
      if (!w) return `WORKSPACE_NOT_FOUND: workspace '${id}' not found`
      const h = (wr.health?.() ?? []).find((x) => x.id === id)
      return [`${w.id} (${w.title})${id === wr.defaultWorkspaceId ? ' [default]' : ''}${id === curWsId ? ' [current]' : ''}`,
        `  workspaceDir: ${w.workspaceDir}`, `  projectDir:  ${w.projectDir}`, `  artifacts:   ${w.artifactsDir}`,
        `  sessions:    ${(w.sessionIds ?? []).length}`, `  approval:    ${fmtApproval(w.approval)}`,
        ...(h ? [`  health:      ${h.problems.join('; ')}`] : [])].join('\n')
    }
    if (sub === 'remove' || sub === 'rm' || sub === 'delete') {
      const id = rest[0] ?? ''
      if (!id) return 'Usage: /workspace remove <id>'
      try { const r = wr.remove!(id); return `Removed workspace '${id}' from registry (files/sessions preserved; ${r.ungroupedSessions.length} session(s) ungrouped)` }
      catch (e) { return String((e as Error)?.message ?? e) }
    }
    if (sub === 'doctor' || sub === 'health') {
      const issues = wr.health?.() ?? []
      if (!issues.length) return 'All workspaces healthy.'
      return issues.map((h) => `workspace ${h.id}: ${h.problems.join('; ')}`).join('\n')
    }
    return `Unknown /workspace subcommand '${sub}'.\n${help}`
  }

  /** The `/profile ...` slash command (current profile info/list; switching requires a restart with `deapth --profile <name>`). */
  private profileSlash(argText: string): string {
    const home = String((this.ctx as unknown as { get?: (n: string) => any }).get?.('deapthHomePath') ?? process.env.DEAPTH_HOME ?? join(homedir(), '.deapth'))
    const current = this.currentProfileId()
    const parts = argText.trim().split(/\s+/).filter(Boolean)
    const sub = (parts[0] ?? 'show').toLowerCase()
    const base = current === 'default' ? home : dirname(dirname(home))
    const profileDir = join(base, 'profiles')
    const names: string[] = []
    try {
      for (const e of readdirSync(profileDir, { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith('.')) names.push(e.name)
    } catch { /* none */ }
    names.sort()
    if (sub === 'list' || sub === 'ls') {
      const rows = ['default', ...names].map((n) => `${n === current ? '*' : ' '} ${n}${n === current ? '  (current)' : ''}`)
      return `Profiles:\n${rows.join('\n')}\nSwitch requires restart: deapth --profile <name> [tui]`
    }
    if (sub === 'switch' || sub === 'use') {
      const target = parts[1] ?? ''
      if (!target) return 'Usage: /profile switch <name>'
      if (target === current) return `Already on profile '${current}'.`
      if (target !== 'default' && !names.includes(target)) return `PROFILE_NOT_FOUND: profile '${target}' not found (available: ${['default', ...names].join(', ')})`
      return `Profile switching needs a restart (each profile has its own gateway). Run: deapth --profile ${target} tui (or \`deapth profile use ${target}\` for sticky default)`
    }
    if (sub === 'new' || sub === 'create') {
      const target = parts[1] ?? ''
      if (!target) return 'Usage: /profile new <name>'
      return `Create a profile from the CLI: deapth profile new ${target} [--clone-from <src>]`
    }
    const wsCount = (() => { try { return this.workspaceRegistry()?.list().length ?? 0 } catch { return 0 } })()
    return `profile: ${current}\n  home:      ${home}\n  workspaces: ${wsCount}\n  available: ${['default', ...names].join(', ')}\nSwitch: deapth --profile <name> (requires restart)`
  }

  /** Create a session and enter + announce (announce triggers session/created -> bridge persists a prebuilt handle). */
  private newSession(id?: SessionId, headerMeta?: Partial<SessionHeader>): SessionInterface {
    // Session id adapted from Hermes: local-<64 hex> (crypto.randomBytes(32) = 64 hex). Legacy session-* can still be resumed.
    const sid = id ?? SessionId(`local-${randomBytes(32).toString('hex')}`)
    const wr = this.workspaceRegistry()
    const requestedWs = (headerMeta as Partial<SessionHeader> & { workspaceId?: string })?.workspaceId
    let ws: any
    if (requestedWs) {
      ws = wr?.get(requestedWs)
      if (!ws && wr) { try { this.ctx.logger?.warn?.('session.create: unknown workspace %s, fallback default', requestedWs) } catch { /* ignore */ } }
    }
    if (!ws && wr) ws = wr.get(wr.defaultWorkspaceId) ?? wr.defaultWorkspace
    const wsDir = ws?.workspaceDir ?? join(String((this.ctx as unknown as { get?: (n: string) => any }).get?.('deapthHomePath') ?? process.env.DEAPTH_HOME ?? join(homedir(), '.deapth')), 'workspace', 'default')
    const artifactsDir = ws?.artifactsDir ?? join(wsDir, 'artifacts')
    const projectDir = ws?.projectDir ? resolve(String(ws.projectDir)) : resolve(String(headerMeta?.projectDir ?? process.cwd()))
    const workspaceRoot = projectDir
    try { mkdirSync(wsDir, { recursive: true }); mkdirSync(artifactsDir, { recursive: true }) } catch { /* let tools/sandbox report a clear error */ }
    const header: SessionHeader = {
      version: SESSION_FORMAT_VERSION,
      id: sid,
      createdAt: Date.now(),
      isSeeded: false,
      // Tool/file/sandbox cwd = workspace.projectDir (or workspaceDir when no project is bound); session.create explicit cwd overrides
      cwd: typeof headerMeta?.cwd === 'string' && headerMeta.cwd.trim() ? resolve(headerMeta.cwd.trim()) : workspaceRoot,
      // Project dir / memory: workspace.projectDir
      projectDir,
      // Artifacts dir: workspaceDir/artifacts (shared across sessions in the same workspace)
      artifactDir: artifactsDir,
      profileId: wr?.profileId ?? this.currentProfileId(),
      ...(ws ? { workspaceId: String(ws.id) } : {}),
      ...(typeof (headerMeta as unknown as { model?: unknown })?.model === 'string' ? { model: String((headerMeta as unknown as { model: string }).model) } : {}),
      ...(typeof (headerMeta as unknown as { provider?: unknown })?.provider === 'string' ? { provider: String((headerMeta as unknown as { provider: string }).provider) } : {}),
      ...(headerMeta?.parentSession ? { parentSession: headerMeta.parentSession } : {}),
      ...(headerMeta?.origin ? { origin: headerMeta.origin } : {}),
      ...(headerMeta?.delegationDepth !== undefined ? { delegationDepth: headerMeta.delegationDepth } : {}),
    }
    const session = new Session(sid, header)
    this.detachers.set(String(sid), this.ctx.sessions.enter(session))
    this.ctx.sessions.announce(session)
    this.ensureApprovalWatcher(String(sid))
    this.ctx.sandboxPolicy.syncFromEvents(String(sid), session.events())
    if (ws?.id) { try { wr?.associateSession(String(ws.id), String(sid)) } catch { /* ignore */ } }
    this.current = session
    return session
  }

  /** Public: delete a session (including descendants) + clean up associated artifacts (reused by CLI sessions delete/prune). */
  async deleteSessionWithArtifacts(id: string): Promise<{ deleted: string[]; artifacts: string[] }> {
    return await this.deleteSessionsWithArtifacts(id)
  }

  /** Delete a session (including descendant sessions such as subagents) and clean up artifacts bound to the session tag in the workspace. */
  private async deleteSessionsWithArtifacts(rootId: string): Promise<{ deleted: string[]; artifacts: string[] }> {
    const snaps = await this.ctx.sessionPersistence.list().catch(() => [])
    const byId = new Map<string, { header: any }>()
    for (const sn of snaps) byId.set(String(sn.header.id), sn as { header: any })
    const parentOf = (h: any): string => String(h?.parentSession ?? h?.parent_session ?? '')
    const toDelete = new Set<string>([rootId])
    let changed = true
    while (changed) {
      changed = false
      for (const [id, snap] of byId) {
        if (toDelete.has(id)) continue
        if (toDelete.has(parentOf(snap.header))) { toDelete.add(id); changed = true }
      }
    }
    for (const id of toDelete) {
      if (this.activeTurnSessions.has(id)) throw new Error(`SESSION_BUSY: session ${id} has a running turn; stop it before deleting`)
    }
    const deleted: string[] = []
    const artifacts: string[] = []
    const defaultArtifacts = join(process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth'), 'workspace', 'default', 'artifacts')
    const dirs = new Set<string>()
    for (const id of toDelete) {
      const live = this.ctx.sessions.get(SessionId(id))
      const header: any = live?.header ?? byId.get(id)?.header
      if (header?.artifactDir) dirs.add(resolve(String(header.artifactDir)))
      else {
        const wid = header?.workspaceId ? String(header.workspaceId) : ''
        const wsDir = wid ? this.workspaceRegistry()?.get(wid)?.artifactsDir : undefined
        dirs.add(wsDir ? resolve(String(wsDir)) : resolve(defaultArtifacts))
      }
      if (live) {
        this.detachers.get(id)?.()
        this.detachers.delete(id)
        this.sessionSeq.delete(id)
        this.eventLog.delete(id)
        this.execGen.delete(id)
        if (this.current && String(this.current.id) === id) this.current = undefined
      }
      try { this.ctx.approval.clearSession(id) } catch { /* ignore */ }
      this.stopApprovalWatcher(id)
      try { await this.ctx.sessionPersistence.delete(SessionId(id)) } catch { /* may only be disk leftovers */ }
      try { this.workspaceRegistry()?.detachSession(id) } catch { /* ignore */ }
      // Session-isolated worktree / browser temp dir
      try {
        const wt = join(process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth'), 'states', 'cache', 'delegation', 'worktrees', id)
        if (existsSync(wt)) { rmSync(wt, { recursive: true, force: true }); artifacts.push(wt) }
      } catch { /* ignore */ }
      deleted.push(id)
    }
    // Clean up artifacts: files whose name carries the sessionTag prefix + the artifacts/browser/<sessionId|tag> directory
    for (const id of toDelete) {
      const tag = sessionTag(id)
      for (const root of dirs) {
        try {
          if (!existsSync(root)) continue
          for (const sub of readdirSync(root, { withFileTypes: true })) {
            const subPath = join(root, sub.name)
            if (!sub.isDirectory()) {
              if (sub.name === id || sub.name.startsWith(`${tag}-`) || sub.name.startsWith(`${tag}_`)) {
                rmSync(subPath, { recursive: true, force: true }); artifacts.push(subPath)
              }
              continue
            }
            if (sub.name === 'browser') {
              for (const b of readdirSync(subPath, { withFileTypes: true })) {
                if (b.name === id || b.name === tag || b.name.startsWith(`${tag}-`) || b.name.startsWith(`${tag}_`)) {
                  const bp = join(subPath, b.name)
                  rmSync(bp, { recursive: true, force: true }); artifacts.push(bp)
                }
              }
              continue
            }
            for (const f of readdirSync(subPath, { withFileTypes: true })) {
              if (f.name.startsWith(`${tag}-`) || f.name.startsWith(`${tag}_`) || f.name === id) {
                const fp = join(subPath, f.name)
                rmSync(fp, { recursive: true, force: true }); artifacts.push(fp)
              }
            }
          }
        } catch { /* artifact cleanup is best-effort; does not affect session deletion */ }
      }
    }
    try { this.emitEvent('sessions.changed', { reason: 'removed', session_id: rootId }) } catch { /* ignore */ }
    try { this.appLog.info('gateway.session_deleted', { component: 'session.delete', session_id: rootId, deleted_sessions: deleted.length, deleted_artifacts: artifacts.length }) } catch { /* ignore */ }
    return { deleted, artifacts }
  }

  /** Restore a session from the jsonl truth layer (returns undefined if it doesn't exist). */
  private async resumeFromDisk(id: SessionId): Promise<SessionInterface | undefined> {
    let handle
    try {
      handle = await this.ctx.sessionPersistence.open(id, 'read')
    } catch {
      return undefined
    }
    try {
      const inspection = await handle.read()
      const wr = this.workspaceRegistry()
      const rawHeader = inspection.header as SessionHeader & { workspaceId?: string }
      const events = ((inspection.events ?? []) as unknown) as Array<{ type?: string; data?: unknown }>
      let header: SessionHeader = { ...rawHeader, profileId: rawHeader.profileId ?? this.currentProfileId() }
      const declaredWsId = rawHeader.workspaceId
      if (declaredWsId) {
        // Known workspace: keep header as-is and maintain associations; removed (unknown) workspace: session stays ungrouped, original cwd/artifactDir untouched
        const ws = wr?.get(declaredWsId)
        if (ws) {
          if (!rawHeader.artifactDir) header = { ...header, artifactDir: String(ws.artifactsDir) }
          try { wr?.associateSession(String(ws.id), String(id)) } catch { /* ignore */ }
        }
      } else if (wr) {
        // Sessions with legacy/missing workspaceId: assign to the current profile's default workspace, keep the original cwd/projectDir/artifactDir
        const ws = wr.get(wr.defaultWorkspaceId) ?? wr.defaultWorkspace
        if (ws) {
          header = {
            ...header,
            workspaceId: String(ws.id),
            profileId: rawHeader.profileId ?? wr.profileId ?? this.currentProfileId(),
            artifactDir: rawHeader.artifactDir ?? String(ws.artifactsDir),
          }
          try { wr.associateSession(String(ws.id), String(id)) } catch { /* ignore */ }
        }
      }
      // Event replay: keep only the last workspace/switch; if the target workspace was removed, keep the workspaceId/cwd/artifactDir in the event (ungrouped, don't silently change paths)
      let lastSwitch: Record<string, unknown> | undefined
      for (const ev of events) {
        if (ev.type !== 'workspace/switch' || !ev.data || typeof ev.data !== 'object') continue
        const d = ev.data as Record<string, unknown>
        if (typeof d.workspaceId === 'string' && d.workspaceId) lastSwitch = d
      }
      if (lastSwitch && typeof lastSwitch.workspaceId === 'string') {
        const wid = lastSwitch.workspaceId
        const ws = wr?.get(wid)
        header = {
          ...header,
          workspaceId: wid,
          profileId: rawHeader.profileId ?? wr?.profileId ?? this.currentProfileId(),
          ...(typeof lastSwitch.projectDir === 'string' ? { projectDir: lastSwitch.projectDir } : {}),
          ...(typeof lastSwitch.cwd === 'string' ? { cwd: lastSwitch.cwd } : {}),
          ...(typeof lastSwitch.artifactsDir === 'string' ? { artifactDir: lastSwitch.artifactsDir } : {}),
        }
        if (ws) { try { wr?.associateSession(wid, String(id)) } catch { /* ignore */ } }
      }
      const session = new Session(id, header, inspection.events)
      if (!this.sessionSeq.has(String(id))) this.sessionSeq.set(String(id), Math.max(-1, session.seq - 1))
      if (header !== rawHeader) {
        try { this.persistSessionHeader(session) } catch { /* header persistence failure does not affect the in-memory session */ }
      }
      this.ctx.sandboxPolicy.syncFromEvents(String(id), session.events())
      this.detachers.set(String(id), this.ctx.sessions.enter(session))
      this.ctx.sessions.announce(session)
      return session
    } finally {
      await handle.close().catch(() => {})
    }
  }

  /** Resolve a session: explicit id -> live session / disk restore / create; default -> current session / create. */
  private async ensureSession(sessionId?: string, headerMeta?: Partial<SessionHeader>): Promise<SessionInterface> {
    if (sessionId) {
      const id = SessionId(sessionId)
      const live = this.ctx.sessions.get(id)
      if (live) {
        this.current = live
        return live
      }
      const resumed = await this.resumeFromDisk(id)
      if (resumed) {
        this.current = resumed
        return resumed
      }
      return this.newSession(id, headerMeta)
    }
    if (this.current) return this.current
    return this.newSession(undefined, headerMeta)
  }

  /** Session-level SessionLiveInfo (`session.info` event / the `info` field of create/resume/activate). */
  private async sessionInfo(session: SessionInterface): Promise<Record<string, unknown>> {
    const header = session.header
    const al = this.ctx.agentLoop as { provider?: string; model?: string }
    // Available Tools: grouped by toolset base category (Record<toolset, string[]>, the shape TUI branding expects).
    const tools: Record<string, string[]> = {}
    const registered = new Set(this.ctx.tools.list().map(t => t.name))
    const combo = new Set(['debugging', 'safe', 'coding', 'deapth-cli', 'deapth-cron'])
    for (const [name, def] of Object.entries(TOOLSETS)) {
      if (combo.has(name)) continue
      const list = def.tools.filter(t => registered.has(t))
      if (list.length) tools[name] = list
    }
    const grouped = new Set(Object.values(tools).flat())
    const rest = [...registered].filter(t => !grouped.has(t))
    if (rest.length) tools['other'] = rest
    // Available Skills: build Record<category, string[]> by category.
    const skills: Record<string, string[]> = {}
    try {
      for (const m of await this.ctx.skills.listMeta()) {
        const cat = m.category || 'general'
        ;(skills[cat] ??= []).push(m.id)
      }
    } catch { /* ignore when the skills service is unavailable */ }
    return {
      id: String(session.id),
      stored_session_id: String(session.id),
      execution_generation: this.execGen.get(String(session.id)) ?? 0,
      model: typeof (header as unknown as Record<string, unknown>).model === 'string' ? ((header as unknown as Record<string, unknown>).model as string) : al?.model ?? null,
      provider: al?.provider ?? null,
      reasoning_effort: this.readDisplayConfig().reasoningEffort,
      reasoning_effort_wire: this.readDisplayConfig().reasoningEffortWire,
      cwd: header.cwd ?? process.cwd(),
      project_dir: header.projectDir ?? header.cwd ?? process.cwd(),
      artifact_dir: header.artifactDir ?? null,
      workspace_root: header.cwd ?? process.cwd(),
      workspace_id: (header as { workspaceId?: string }).workspaceId ?? null,
      workspace_title: (() => {
        try { const wid = (header as { workspaceId?: string }).workspaceId; return wid ? this.workspaceRegistry()?.get(wid)?.title ?? null : null } catch { return null }
      })(),
      workspace_dir: (() => {
        try { const wid = (header as { workspaceId?: string }).workspaceId; return wid ? this.workspaceRegistry()?.get(wid)?.workspaceDir ?? null : null } catch { return null }
      })(),
      profile_id: this.currentProfileId(),
      profile_name: this.currentProfileId(),
      workspace_missing: (() => {
        try {
          const wid = (header as { workspaceId?: string }).workspaceId
          if (!wid) return true
          const ws = this.workspaceRegistry()?.get(wid)
          if (!ws) return true
          return !existsSync(String(ws.workspaceDir)) || !existsSync(String(ws.projectDir))
        } catch { return false }
      })(),
      sandbox_mode: this.ctx.sandboxPolicy.resolve({ ...(String(session.id) ? { sessionId: String(session.id) } : {}), ...(header.cwd ? { workspaceRoot: header.cwd } : {}), ...(header.artifactDir ? { artifactDir: header.artifactDir } : {}) }).mode,
      branch: null,
      version: DEAPTH_APP_VERSION,
      running: this.activeTurnSessions.has(String(session.id)),
      title: typeof (header as unknown as Record<string, unknown>).title === 'string' ? (header as unknown as Record<string, unknown>).title : null,
      updatedAt: typeof (header as unknown as Record<string, unknown>).updatedAt === 'number' ? (header as unknown as Record<string, unknown>).updatedAt : header.createdAt,
      usage: this.usagePayloadFromEvents(session),
      tools,
      skills,
      mcp_servers: (() => {
        try {
          const list = this.ctx.mcp.list()
          const counts = (this.ctx.mcp as unknown as { registeredToolCounts?: () => Record<string, number> }).registeredToolCounts?.() ?? {}
          return Object.keys(list).map((name) => ({
            name,
            enabled: list[name]?.enabled !== false && list[name]?.disabled !== true,
            tools: counts[name] ?? 0,
          }))
        } catch {
          return []
        }
      })(),
      lazy: false,
    }
  }

  /** Accumulate usage from session events (camelCase `Usage` shape, for message.complete.usage / session.info.usage). */
  private usagePayloadFromEvents(session: SessionInterface): Record<string, unknown> {
    const acc = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
    for (const ev of session.events()) {
      const u = ev.usage
      if (!u) continue
      acc.input += u.inputTokens ?? 0
      acc.output += u.outputTokens ?? 0
      acc.reasoning += u.reasoningTokens ?? 0
      acc.cacheRead += u.cacheReadTokens ?? 0
      acc.cacheWrite += u.cacheWriteTokens ?? 0
    }
    return {
      input: acc.input,
      output: acc.output,
      reasoning: acc.reasoning,
      prompt: acc.input,
      completion: acc.output,
      total: acc.input + acc.output + acc.reasoning,
      cache_read: acc.cacheRead,
      cache_write: acc.cacheWrite,
      active_subagents: Number((this.ctx.delegate as unknown as { activeCount?: number })?.activeCount ?? 0),
    }
  }

  /** Session id -> stored session row (the `SessionListRow` of `session.list`). */
  private toSessionRow(s: { header: SessionHeader; sizeBytes?: number; eventCount?: number }): Record<string, unknown> {
    const h = s.header as SessionHeader & { workspaceId?: string; profileId?: string; origin?: string; parentSession?: string; delegationDepth?: number }
    return {
      id: String(s.header.id),
      started_at: s.header.createdAt,
      ...(typeof (s.header as unknown as Record<string, unknown>).title === 'string' ? { title: (s.header as unknown as Record<string, unknown>).title } : {}),
      updated_at: typeof (s.header as unknown as Record<string, unknown>).updatedAt === 'number' ? (s.header as unknown as Record<string, unknown>).updatedAt : s.header.createdAt,
      ...(typeof (s.header as unknown as Record<string, unknown>).model === 'string' ? { model: (s.header as unknown as Record<string, unknown>).model } : {}),
      ...(s.header.cwd !== undefined ? { cwd: s.header.cwd } : {}),
      ...(h.workspaceId ? { workspaceId: h.workspaceId, workspace_id: h.workspaceId } : {}),
      ...(h.profileId ? { profileId: h.profileId, profile_id: h.profileId } : {}),
      ...(h.origin === 'subagent' ? { origin: 'subagent', hidden: true, child: true } : h.origin ? { origin: h.origin } : {}),
      ...(h.parentSession ? { parentSession: String(h.parentSession) } : {}),
      ...(h.delegationDepth !== undefined ? { delegationDepth: h.delegationDepth } : {}),
      ...(s.sizeBytes !== undefined ? { sizeBytes: s.sizeBytes } : {}),
      ...(s.eventCount !== undefined ? { message_count: s.eventCount, eventCount: s.eventCount } : {}),
      ...(s.eventCount !== undefined && s.eventCount === 0 ? { empty: true } : {}),
    }
  }

  // ---- Approval transport ----

  /** Poll the approval pending queue during prompt.submit; emit an `approval.request` event for each new pending item. Returns a stop function. */
  private promptQueueFile(): string {
    return join(this.deapthHome(), 'states', 'prompt-queue.json')
  }
  private loadPromptQueues(): void {
    try {
      const file = this.promptQueueFile()
      if (!existsSync(file)) return
      const doc = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
      for (const [sid, entries] of Object.entries(doc ?? {})) {
        if (Array.isArray(entries)) this.promptQueues.set(sid, entries.filter((e) => e && typeof e === 'object') as Array<Record<string, unknown>>)
      }
    } catch { /* best effort */ }
  }
  private persistPromptQueues(): void {
    try {
      const dir = join(this.deapthHome(), 'states')
      mkdirSync(dir, { recursive: true })
      const obj: Record<string, unknown> = {}
      for (const [sid, q] of this.promptQueues) if (q.length) obj[sid] = q
      const file = this.promptQueueFile()
      const tmp = `${file}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(obj, null, 2), { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, file)
    } catch { /* queue persistence best effort */ }
  }
  private enqueuePrompt(sessionId: string, params: Record<string, unknown>, admissionId: string): boolean {
    const q = this.promptQueues.get(sessionId) ?? []
    if (q.length >= 20) return false
    q.push({ admission_id: admissionId, queued_at: Date.now(), retry: 0, params })
    this.promptQueues.set(sessionId, q)
    this.persistPromptQueues()
    return true
  }
  /** On startup/first connection, resume unprocessed prompts from the persisted queue in order (failures are reported by each turn's events). */
  private scheduleQueueDrainAll(): void {
    if (this.queueDrainScheduled) return
    if ([...this.promptQueues.values()].every((q) => !q || q.length === 0)) return
    this.queueDrainScheduled = true
    queueMicrotask(() => {
      this.queueDrainScheduled = false
      for (const sid of [...this.promptQueues.keys()]) {
        if (!this.activeTurnSessions.has(sid)) this.drainPromptQueue(sid)
      }
    })
  }
  private drainPromptQueue(sessionId: string): void {
    if (this.activeTurnSessions.has(sessionId)) return
    const q = this.promptQueues.get(sessionId)
    if (!q || q.length === 0) return
    const next = q.shift()!
    if (q.length === 0) this.promptQueues.delete(sessionId)
    else this.promptQueues.set(sessionId, q)
    this.persistPromptQueues()
    queueMicrotask(() => {
      const nextRetry = Number(next.retry ?? (next.params as Record<string, unknown>)?.__queue_retry ?? 0) || 0
      const internal = {
        jsonrpc: '2.0',
        id: `internal-queue-${randomBytes(6).toString('hex')}`,
        method: 'prompt.submit',
        params: { ...(next.params as Record<string, unknown>), early_admission: true, queued: false, queue: false, __queue_retry: nextRetry },
        __internal: true,
      }
      void this.dispatch(internal as unknown as RpcRequest).catch(() => { /* internal */ })
    })
  }

  /** Each session keeps a resident approval watcher (not just during prompt.submit); approvals triggered directly by agentLoop/ACP/cron can also emit approval.request. */
  private ensureApprovalWatcher(sessionId: string): void {
    if (!sessionId || this.approvalWatchers.has(sessionId)) return
    try { this.approvalWatchers.set(sessionId, this.watchApprovals(sessionId)) } catch { /* ignore */ }
  }
  private stopApprovalWatcher(sessionId: string): void {
    const stop = this.approvalWatchers.get(sessionId)
    if (stop) { try { stop() } catch { /* ignore */ } }
    this.approvalWatchers.delete(sessionId)
  }

  private pendingApprovalsSnapshotPath(): string {
    return join(this.deapthHome(), 'states', 'approvals', 'pending-live.json')
  }
  private loadOrphanedApprovals(): void {
    try {
      const file = this.pendingApprovalsSnapshotPath()
      if (!existsSync(file)) return
      const doc = JSON.parse(readFileSync(file, 'utf8')) as { owner_pid?: number; instance_id?: string; approvals?: Array<{ session_id?: string; payload?: Record<string, unknown> }> }
      if (typeof doc.owner_pid === 'number' && doc.owner_pid !== process.pid) {
        for (const item of doc.approvals ?? []) {
          const pidVal = item?.payload?.prompt_id ?? item?.payload?.request_id
          if (typeof pidVal === 'string' && pidVal) {
            this.orphanedApprovals.set(pidVal, { session_id: String(item.session_id ?? ''), payload: item.payload ?? {} })
          }
        }
      }
      rmSync(file, { force: true })
    } catch { /* best effort */ }
  }
  private persistLivePendingApprovals(): void {
    try {
      const live: Array<{ session_id: string; payload: Record<string, unknown> }> = []
      const sids = new Set<string>(this.approvalWatchers.keys())
      try { for (const sess of this.ctx.sessions.list()) sids.add(String(sess.id)) } catch { /* ignore */ }
      for (const sid of sids) {
        for (const a of this.ctx.approval.pendingApprovals(sid)) live.push({ session_id: sid, payload: this.approvalRequestPayload(a, sid) })
      }
      const file = this.pendingApprovalsSnapshotPath()
      if (!live.length) {
        if (this.pendingSnapshotSig) { try { rmSync(file, { force: true }) } catch { /* ignore */ } }
        this.pendingSnapshotSig = ''
        return
      }
      const doc = { version: 1, owner_pid: process.pid, instance_id: this.replayEpoch, updated_at: Date.now(), approvals: live }
      const sig = JSON.stringify({ sessions: live.map((x) => [x.session_id, x.payload.prompt_id, x.payload.execution_generation]) })
      if (sig === this.pendingSnapshotSig) return
      mkdirSync(join(this.deapthHome(), 'states', 'approvals'), { recursive: true })
      const tmp = `${file}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(doc, null, 2), { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, file)
      this.pendingSnapshotSig = sig
    } catch { /* best effort */ }
  }

  /** Unified approval.request event payload (shared by the watcher and the reconnect snapshot). */
  private approvalRequestPayload(req: { requestId: string; command: string; description: string; allowSession: boolean; allowPermanent: boolean; smartDenied: boolean; profile?: string; workspace?: string; workspaceTitle?: string; cwd?: string; noun?: string; patternKey?: string }, sessionId: string): Record<string, unknown> {
    return {
      prompt_id: req.requestId,
      request_id: req.requestId,
      kind: 'approval',
      execution_generation: this.execGen.get(sessionId) ?? 0,
      noun: req.noun,
      command: req.command,
      description: req.description,
      pattern_key: req.patternKey,
      choices: ['once', ...(req.allowSession && !req.smartDenied ? ['session'] : []), ...(req.allowPermanent && !req.smartDenied ? ['always'] : []), 'deny'],
      allow_session: req.allowSession,
      allow_permanent: req.allowPermanent,
      ...(req.profile ? { profile: req.profile } : {}),
      ...(req.workspace ? { workspace: req.workspace } : {}),
      ...(req.workspaceTitle ? { workspace_title: req.workspaceTitle } : {}),
      ...(req.cwd ? { cwd: req.cwd } : {}),
      ...(req.profile || req.workspace ? { context: [req.profile, req.workspaceTitle ?? req.workspace, req.cwd].filter(Boolean).join(' · ') } : {}),
      ...(req.smartDenied ? { smart_denied: true } : {}),
    }
  }

  /** Reconnect snapshot for a new WS connection: re-deliver current pending approval/clarify events to that connection. */
  private sendPendingSnapshotTo(socket: WsSocket): void {
    try {
      const sids = new Set<string>()
      try { for (const sess of this.ctx.sessions.list()) sids.add(String(sess.id)) } catch { /* ignore */ }
      for (const p of this.pendingClarify.values()) if (p.sessionId) sids.add(p.sessionId)
      for (const sid of sids) {
        for (const a of this.ctx.approval.pendingApprovals(sid)) {
          const payload = this.approvalRequestPayload(a, sid)
          this.sendFrame({ jsonrpc: '2.0', method: 'event', params: { type: 'approval.request', session_id: sid, replay_epoch: this.replayEpoch, payload } }, socket)
        }
      }
      for (const [promptId, p] of this.pendingClarify) {
        if (!p.sessionId) continue
        this.sendFrame({ jsonrpc: '2.0', method: 'event', params: { type: 'clarify.request', session_id: p.sessionId, replay_epoch: this.replayEpoch, payload: { prompt_id: promptId, execution_generation: p.generation, questions: p.questions, answers: { ...p.answers } } } }, socket)
      }
    } catch { /* snapshot best effort */ }
  }

  private watchApprovals(sessionId: string): () => void {
    const seen = new Set<string>()
    const timer = setInterval(() => {
      let current: ReturnType<typeof this.ctx.approval.pendingApprovals>
      try { current = this.ctx.approval.pendingApprovals(sessionId) } catch { clearInterval(timer); this.approvalWatchers.delete(sessionId); return }
      const pendingIds = new Set(current.map((req) => req.requestId))
      // Pending items that disappeared (user answered / timed out / denied) -> emit approval.settled so the TUI closes its dialog
      for (const id of [...seen]) {
        if (!pendingIds.has(id)) {
          seen.delete(id)
          this.emitEvent('approval.settled', { prompt_id: id, execution_generation: this.execGen.get(sessionId) ?? 0 }, sessionId)
        }
      }
      for (const req of current) {
        if (seen.has(req.requestId)) continue
        seen.add(req.requestId)
        this.emitEvent('approval.request', this.approvalRequestPayload(req, sessionId), sessionId)
        // legacy shim (apps/deapth-cli legacy clients subscribe to approval_required)
        this.emitLegacy('approval_required', {
          sessionId,
          requestId: req.requestId,
          command: req.command,
          description: req.description,
          patternKey: req.patternKey,
          allowSession: req.allowSession,
          allowPermanent: req.allowPermanent,
        })
      }
      this.persistLivePendingApprovals()
    }, 50)
    // Don't block process exit (stops once the turn ends)
    timer.unref?.()
    return () => clearInterval(timer)
  }

  // ---- RPC dispatch ----

  /** Handle a single JSON-RPC request (shared by the serve loop / direct test drives). */
  async dispatch(req: RpcRequest): Promise<void> {
    const method = req.method
    const params = req.params ?? {}

    // Fine-grained client scopes: restrict only when client.hello explicitly declares scopes (legacy/undeclared clients = full access).
    try {
      const sock = (req as unknown as { __wsSocket?: WsSocket }).__wsSocket
      const info = sock ? this.wsClientInfo.get(sock) : undefined
      const scopes = Array.isArray(info?.scopes) ? (info!.scopes as string[]) : null
      if (scopes && !scopes.includes('*')) {
        const rule: string[] | null = typeof method === 'string' && (
          method === 'gateway.revoke_ticket' || method === 'gateway.issue_client_token' || method === 'gateway.revoke_client_token' || method === 'config.set' || method === 'tools.configure' || method.startsWith('secret.') ? ['admin']
            : method === 'artifact.delete' ? ['admin', 'artifact']
              : method === 'artifact.upload.begin' || method === 'artifact.upload.chunk' || method === 'artifact.upload.complete' || method === 'artifact.upload.abort' ? ['prompt', 'artifact']
                : method === 'artifact.list' || method === 'artifact.stat' || method === 'artifact.thumbnail' || method === 'config.schema' ? ['read', 'artifact']
                  : method === 'approval.respond' ? ['approvals']
              : method === 'approval.pending' ? ['read', 'approvals']
                : method === 'clarify.respond' ? ['clarify']
                  : method === 'tool.result' ? ['read', 'artifact']
                    : method === 'prompt.submit' || method === 'session.interrupt' || method === 'session.steer' || method === 'session.redirect' || method === 'session.cancel' || method === 'session.undo' || method === 'session.mutate' || method === 'session.delete' || method === 'session.close' || method === 'session.detach' || method === 'spawn_tree.save' ? ['prompt']
                      : method === 'session.subscribe' || method === 'session.attach' ? ['read', 'prompt']
                        : method.startsWith('voice.') ? ['read', 'prompt']
                        : GW_READ_SCOPE_METHODS.has(method) ? ['read']
                          : null
        ) || null
        if (rule && !rule.some((r) => scopes.includes(r))) {
          this.respondError(req, -32003, `forbidden: client scope '${rule.join('|')}' is required for ${method}`)
          return
        }
      }
    } catch { /* scope enforcement best effort */ }

    switch (method) {
      // ── Handshake / keep-alive ──
      case 'ping':
      case 'gateway.ping':
        this.respond(req, { pong: true })
        return

      case 'gateway.capabilities':
        this.respond(req, {
          methods: [...GATEWAY_SUPPORTED_METHODS],
          supported_methods: [...GATEWAY_SUPPORTED_METHODS],
          unsupported_methods: (RPC_METHODS as readonly string[]).filter((m) => !(GATEWAY_SUPPORTED_METHODS as readonly string[]).includes(m)),
          contract_source: 'deapth',
          contract_version: 1,
          events: [...GATEWAY_SUPPORTED_EVENTS],
          client_scopes: ['read', 'prompt', 'approvals', 'clarify', 'admin', 'artifact'],
          protocol: GATEWAY_WS_PROTOCOL,
          protocol_version: 1,
          app_version: DEAPTH_APP_VERSION,
          profile_id: this.currentProfileId(),
          instance_id: this.replayEpoch || null,
        })
        return

      case 'client.capabilities':
        // Capability handshake empty reply (legacy clients/TUI contract assert {})
        this.respond(req, {})
        return
      case 'client.hello': {
        // Client declares identity/capabilities: recorded per-socket, used by approval/audit/multi-client panels.
        const sock = (req as unknown as { __wsSocket?: WsSocket }).__wsSocket
        const clientRaw = params.client && typeof params.client === 'object' ? params.client as Record<string, unknown> : (params.client_info && typeof params.client_info === 'object' ? params.client_info as Record<string, unknown> : undefined)
        if (sock && clientRaw) {
          const info: Record<string, unknown> = {
            client_id: typeof clientRaw.client_id === 'string' ? clientRaw.client_id : (typeof clientRaw.id === 'string' ? clientRaw.id : `client-${randomBytes(4).toString('hex')}`),
            name: typeof clientRaw.name === 'string' ? clientRaw.name : undefined,
            version: typeof clientRaw.version === 'string' ? clientRaw.version : undefined,
            scopes: Array.isArray(clientRaw.scopes) ? clientRaw.scopes.map(String) : undefined,
            connected_at: Date.now(),
          }
          this.wsClientInfo.set(sock, info)
        }
        this.respond(req, { ok: true, client: sock ? this.wsClientInfo.get(sock) ?? null : null, protocol_version: 1 })
        return
      }
      case 'gateway.clients': {
        this.respond(req, { count: this.wsSockets.size, clients: [...this.wsClientInfo.values()] })
        return
      }
      case 'gateway.revoke_ticket': {
        const count = this.wsSockets.size
        this.wsTicketRevoked = true
        // Reply to the client that initiated the revocation first, then close all connections (including itself)
        this.respond(req, { revoked: true, closed_connections: count })
        for (const sock of this.wsSockets) { try { sock.close(1008, 'ticket revoked') } catch { /* ignore */ } }
        return
      }
      case 'gateway.issue_client_token': {
        const allowed = ['read', 'prompt', 'approvals', 'clarify', 'artifact', 'admin']
        const requestedScopes = Array.isArray(params.scopes) ? params.scopes.map(String) : ['read']
        const scopes = requestedScopes.filter((s) => s === '*' || allowed.includes(s))
        if (!scopes.length) { this.respondError(req, -32602, `invalid scopes (allowed: ${allowed.join('|')})`); return }
        const ttlRaw = Number(params.ttl_seconds ?? 3600)
        const ttl = Number.isFinite(ttlRaw) && ttlRaw > 0 ? Math.min(ttlRaw, 30 * 24 * 3600) : 3600
        const token = GATEWAY_WS_TICKET_PREFIX + randomBytes(24).toString('base64url')
        const clientId = typeof params.client_id === 'string' && params.client_id.trim() ? params.client_id.trim() : `client-${randomBytes(4).toString('hex')}`
        const now = Date.now()
        this.clientTokens.set(token, { token, client_id: clientId, scopes, created_at: now, expires_at: now + ttl * 1000, revoked: false })
        this.respond(req, { ok: true, token, client_id: clientId, scopes, expires_at: now + ttl * 1000, protocols: [GATEWAY_WS_PROTOCOL, token] })
        return
      }
      case 'gateway.revoke_client_token': {
        const token = typeof params.token === 'string' && params.token ? params.token : ''
        const clientId = typeof params.client_id === 'string' ? params.client_id : ''
        let count = 0
        for (const t of this.clientTokens.values()) {
          if ((token && t.token === token) || (!token && clientId && t.client_id === clientId)) {
            if (!t.revoked) { t.revoked = true; count++ }
            for (const sock of this.wsSockets) {
              if (this.wsClientInfo.get(sock)?.client_id === t.client_id) { try { sock.close(1008, 'client token revoked') } catch { /* ignore */ } }
            }
          }
        }
        this.respond(req, { ok: true, revoked: count })
        return
      }

      case 'runtime.describe':
        this.respond(req, {
          capabilities: ['events', 'sessions', 'tools', 'approvals', 'clarify', 'workspace', 'profiles', 'mcp', 'cron', 'skills', 'ptc', 'structured_tool_values', 'artifacts'],
          session_create: { sources: ['tui', 'desktop', 'cli', 'acp'], parameters: ['request_id', 'source', 'cwd', 'projectDir', 'client_env', 'client', 'model', 'provider', 'toolsets', 'skills', 'max_turns', 'yolo', 'ignore_rules', 'safe_mode', 'ignore_user_config', 'checkpoints', 'pass_session_id', 'accept_hooks'] },
          skin: null,
          protocol_version: 1,
          app_version: DEAPTH_APP_VERSION,
          profile_id: this.currentProfileId(),
        })
        return

      case 'workspace.list': {
        const wr = this.workspaceRegistry()
        if (!wr) { this.respondError(req, -32603, 'workspaceRegistry service is not available'); return }
        this.respond(req, {
          defaultWorkspaceId: wr.defaultWorkspaceId,
          lastActiveWorkspaceId: wr.lastActiveWorkspaceId,
          workspaces: wr.list(),
        })
        return
      }
      case 'workspace.create': {
        const wr = this.workspaceRegistry() as { create?: (x: Record<string, unknown>) => unknown } | undefined
        if (!wr?.create) { this.respondError(req, -32603, 'workspaceRegistry service is not available'); return }
        const p = (params ?? {}) as Record<string, unknown>
        try {
          const w = wr.create({
            id: String(p.id ?? '').trim(),
            ...(typeof p.title === 'string' && p.title.trim() ? { title: p.title.trim() } : {}),
            ...(typeof p.projectDir === 'string' && p.projectDir.trim() ? { projectDir: p.projectDir.trim() } : {}),
          })
          this.respond(req, { ok: true, workspace: w })
        } catch (e) { this.respondError(req, -32602, String((e as Error)?.message ?? e)) }
        return
      }
      case 'workspace.rename': {
        const wr = this.workspaceRegistry() as { rename?: (id: string, title: string) => unknown } | undefined
        const p = (params ?? {}) as Record<string, unknown>
        try { if (!wr?.rename) throw new Error('workspaceRegistry unavailable'); const w = wr.rename(String(p.id ?? ''), String(p.title ?? '')); this.respond(req, { ok: true, workspace: w }) }
        catch (e) { this.respondError(req, -32602, String((e as Error)?.message ?? e)) }
        return
      }
      case 'workspace.bindProject':
      case 'workspace.bind_project': {
        const wr = this.workspaceRegistry() as { bindProject?: (id: string, d: string) => unknown } | undefined
        const p = (params ?? {}) as Record<string, unknown>
        try { if (!wr?.bindProject) throw new Error('workspaceRegistry unavailable'); const w = wr.bindProject(String(p.id ?? p.workspace_id ?? ''), String(p.projectDir ?? p.project_dir ?? p.cwd ?? '')); this.respond(req, { ok: true, workspace: w }) }
        catch (e) { this.respondError(req, -32602, String((e as Error)?.message ?? e)) }
        return
      }
      case 'workspace.setActive':
      case 'workspace.use': {
        const wr = this.workspaceRegistry() as { setLastActive?: (id: string) => void } | undefined
        const p = (params ?? {}) as Record<string, unknown>
        try { if (!wr?.setLastActive) throw new Error('workspaceRegistry unavailable'); const id = String(p.id ?? p.workspace_id ?? '').trim(); if (!id) throw new Error('id is required'); wr.setLastActive(id); this.respond(req, { ok: true, lastActiveWorkspaceId: id }) }
        catch (e) { this.respondError(req, -32602, String((e as Error)?.message ?? e)) }
        return
      }
      case 'workspace.remove':
      case 'workspace.delete': {
        const wr = this.workspaceRegistry() as { remove?: (id: string) => unknown } | undefined
        const p = (params ?? {}) as Record<string, unknown>
        try { if (!wr?.remove) throw new Error('workspaceRegistry unavailable'); const r = wr.remove(String(p.id ?? '')); this.respond(req, { ok: true, ...(r as object) }) }
        catch (e) { this.respondError(req, -32602, String((e as Error)?.message ?? e)) }
        return
      }
      case 'workspace.updateApproval':
      case 'workspace.update_approval': {
        const wr = this.workspaceRegistry() as { updateApproval?: (id: string, patch: Record<string, unknown>) => unknown } | undefined
        const p = (params ?? {}) as Record<string, unknown>
        try { if (!wr?.updateApproval) throw new Error('workspaceRegistry unavailable'); const id = String(p.id ?? p.workspace_id ?? ''); const patch = (p.approval && typeof p.approval === 'object' ? p.approval : p) as Record<string, unknown>; const w = wr.updateApproval(id, patch as never); this.respond(req, { ok: true, workspace: w }) }
        catch (e) { this.respondError(req, -32602, String((e as Error)?.message ?? e)) }
        return
      }
      case 'workspace.doctor':
      case 'workspace.health': {
        const wr = this.workspaceRegistry() as { health?: () => unknown } | undefined
        if (!wr?.health) { this.respondError(req, -32603, 'workspaceRegistry service is not available'); return }
        this.respond(req, { ok: true, issues: wr.health() })
        return
      }
      case 'session.set_workspace': {
        const wr = this.workspaceRegistry()
        const p = (params ?? {}) as Record<string, unknown>
        const rawSid = String(p.session_id ?? p.sessionId ?? '').trim()
        const wid = String(p.workspace_id ?? p.workspaceId ?? '').trim()
        if (!rawSid || !wid) { this.respondError(req, -32602, 'session_id and workspace_id are required'); return }
        const sid = SessionId(rawSid)
        const ws = wr?.get?.(wid)
        if (!ws) { this.respondError(req, -32602, `WORKSPACE_NOT_FOUND: workspace '${wid}' not found`); return }
        const session = this.ctx.sessions.get(sid)
        if (!session) { this.respondError(req, -32602, `session '${rawSid}' is not live; resume it first`); return }
        try {
          const header = this.switchSessionWorkspace(session, ws)
          void header
          try { await this.ctx.sessions.flush(session) } catch { /* persistence failure does not block the switch (memory updated, events already in the log) */ }
          this.emitEvent('session.info', await this.sessionInfo(session), String(sid))
          this.respond(req, { ok: true, session_id: String(sid), workspaceId: String(ws.id), cwd: ws.projectDir, projectDir: ws.projectDir, artifactDir: ws.artifactsDir, info: await this.sessionInfo(session) })
        } catch (e) { this.respondError(req, -32603, String((e as Error)?.message ?? e)) }
        return
      }
      case 'web.listProviders': {
        const web = (this.ctx as unknown as { get?: (n: string) => any }).get?.('web') ?? (this.ctx as unknown as { web?: any }).web
        if (!web) { this.respond(req, { search: [], fetch: [], searchProvider: null, fetchProvider: null }); return }
        const list = web.listProviders?.() ?? { search: [], fetch: [] }
        const cfg = web.configuredProviders?.() ?? {}
        this.respond(req, {
          search: list.search ?? [], fetch: list.fetch ?? [],
          searchProvider: cfg.searchProvider ?? null, fetchProvider: cfg.fetchProvider ?? null,
          selected: { search: web.selectedProvider?.('search') ?? null, fetch: web.selectedProvider?.('fetch') ?? null },
        })
        return
      }
      case 'web.setProvider': {
        const web = (this.ctx as unknown as { get?: (n: string) => any }).get?.('web') ?? (this.ctx as unknown as { web?: any }).web
        const p = (params ?? {}) as Record<string, unknown>
        const kind = p.kind === 'search' || p.kind === 'fetch' ? p.kind : null
        if (!kind) { this.respondError(req, -32602, "web.setProvider requires kind 'search' or 'fetch'"); return }
        if (!web?.setConfiguredProvider) { this.respondError(req, -32603, 'web service is not available'); return }
        const id = typeof p.id === 'string' && p.id.trim() ? p.id.trim() : null
        if (id) {
          const known = (web.listProviders?.()[kind] ?? []).some((x: { id: string }) => x.id === id)
          if (!known) { this.respondError(req, -32602, `unknown web ${kind} provider '${id}'`); return }
        }
        web.setConfiguredProvider(kind, id)
        try { this.writeConfigPath(['web', kind === 'search' ? 'searchProvider' : 'fetchProvider'], 'string', id ?? '') } catch { /* runtime update still applied */ }
        const cfg = web.configuredProviders?.() ?? {}
        this.respond(req, { ok: true, kind, id, searchProvider: cfg.searchProvider ?? null, fetchProvider: cfg.fetchProvider ?? null })
        return
      }

      // ── Tools ──
      // ── Sessions ──
      case 'session.list': {
        const includeChildren = params.include_children === true
        const includeHidden = params.include_hidden === true
        const snaps = await this.ctx.sessionPersistence.list()
        // Subagent sessions don't appear separately in the session list by default (hidden/child markers), but remain queryable in logs (visible with include_children=true)
        const rows0 = snaps.filter((s) => includeChildren || (s.header as { origin?: string }).origin !== 'subagent')
        // Hidden / archived sessions set via session.set_hidden / session.archive live in sessions/meta.json.
        let hiddenMeta: Record<string, { hidden?: boolean; archived?: boolean }> = {}
        if (!includeHidden) { try { hiddenMeta = JSON.parse(readFileSync(join(this.deapthHome(), 'sessions', 'meta.json'), 'utf8')) as typeof hiddenMeta } catch { hiddenMeta = {} } }
        const rows = includeHidden ? rows0 : rows0.filter((s) => { const m = hiddenMeta[String(s.header.id)]; return !(m && (m.hidden || m.archived)) })
        const mapped = rows.map((s) => this.toSessionRow(s))
        mapped.sort((a, b) => Number(b.updated_at ?? 0) - Number(a.updated_at ?? 0))
        const lim = Number(params.limit ?? 0)
        const out = Number.isFinite(lim) && lim > 0 ? mapped.slice(0, Math.min(2000, Math.floor(lim))) : mapped
        this.respond(req, { sessions: out })
        return
      }

      case 'session.active_list': {
        const currentId = this.currentId()
        const currentKey = String(params.current_session_id ?? '')
        this.respond(req, {
          sessions: this.ctx.sessions.list().map((s) => ({
            id: String(s.id),
            current: currentKey ? String(s.id) === currentKey : String(s.id) === currentId,
            ...(s.header.cwd !== undefined ? { cwd: s.header.cwd } : {}),
          })),
        })
        return
      }

      case 'session.most_recent': {
        const snaps = await this.ctx.sessionPersistence.list()
        const latest = snaps
          .slice()
          .sort((a, b) => b.header.createdAt - a.header.createdAt)
          [0]
        this.respond(req, latest
          ? {
              session_id: String(latest.header.id),
              started_at: latest.header.createdAt,
              ...(typeof latest.sizeBytes === 'number' ? { size_bytes: latest.sizeBytes, empty: latest.sizeBytes === 0 } : {}),
            }
          : { session_id: null })
        return
      }

      case 'session.create': {
        const requestedWs = typeof params.workspaceId === 'string' && params.workspaceId.trim() ? params.workspaceId.trim() : undefined
        if (requestedWs) {
          const wr = this.workspaceRegistry()
          if (wr && !wr.get(requestedWs)) {
            const avail = wr.list().map((w: any) => String(w?.id ?? '')).filter(Boolean).join(', ')
            this.respondError(req, -32602, `WORKSPACE_NOT_FOUND: workspace '${requestedWs}' not found${avail ? ` (available: ${avail})` : ''}`)
            return
          }
        }
        const launch: Record<string, unknown> = {}
        for (const key of ['model', 'provider'] as const) {
          const v = params[key]
          if (typeof v === 'string' && v.trim()) launch[key] = v.trim()
        }
        for (const key of ['toolsets', 'skills'] as const) {
          const v = params[key]
          if (Array.isArray(v)) { const arr = v.map(String).map((x) => x.trim()).filter(Boolean); if (arr.length) launch[key] = arr }
          else if (typeof v === 'string' && v.trim()) { const arr = v.split(/[,\n]/).map((x) => x.trim()).filter(Boolean); if (arr.length) launch[key] = arr }
        }
        if (params.max_turns !== undefined && params.max_turns !== null && params.max_turns !== '') launch.max_turns = params.max_turns
        for (const key of ['yolo', 'ignore_rules', 'safe_mode', 'ignore_user_config', 'checkpoints', 'pass_session_id', 'accept_hooks'] as const) {
          if (params[key] === true || params[key] === false) launch[key] = params[key]
        }
        const session = this.newSession(undefined, {
          cwd: params.cwd as string | undefined,
          ...(typeof params.projectDir === 'string' && params.projectDir.trim() ? { projectDir: params.projectDir.trim() } : {}),
          ...(requestedWs ? { workspaceId: requestedWs } : {}),
          ...(typeof launch.model === 'string' ? { model: launch.model } : {}),
          ...(typeof launch.provider === 'string' ? { provider: launch.provider } : {}),
        } as Partial<SessionHeader>)
        if (Object.keys(launch).length) {
          ;(session.header as unknown as Record<string, unknown>).launch = launch
          try { this.persistSessionHeader(session); await this.ctx.sessions.flush(session) } catch { /* header best effort */ }
        }
        if (launch.yolo === true) { try { this.ctx.approval.enableSessionYolo(String(session.id)) } catch { /* ignore */ } }
        if (launch.safe_mode === true) {
          try { this.ctx.sandboxPolicy.setSessionMode(String(session.id), 'read-only'); session.append('sandbox/mode', { mode: 'read-only' }) } catch { /* ignore */ }
        }
        this.emitEvent('sessions.changed', { reason: 'created', session_id: String(session.id) })
        this.respond(req, {
          session_id: String(session.id),
          stored_session_id: String(session.id),
          message_count: 0,
          messages: [],
          info: await this.sessionInfo(session),
        })
        return
      }

      case 'session.resume':
      case 'session.activate': {
        const id = String(params.session_id ?? '')
        if (!id) {
          this.respondError(req, -32602, 'session_id is required')
          return
        }
        const session = await this.ensureSession(id)
        if (!this.activeTurnSessions.has(String(session.id)) && (this.promptQueues.get(String(session.id))?.length ?? 0) > 0) this.drainPromptQueue(String(session.id))
        const messages: Array<Record<string, unknown>> = transcriptFromEvents(session.events()).map((m) => ({ ...(m as unknown as Record<string, unknown>) }))
        const messageMeta = this.readMessageMeta(String(session.id))
        if (messageMeta.length) {
          // Merge the message-meta sidecar (sources / file_changes / review) into the transcript so every client
          // (TUI and GUI) restores them, not only the GUI.
          const aiIdxs = messages.map((m, i) => (m as { role?: string }).role === 'assistant' ? i : -1).filter((i) => i >= 0)
          for (let ci = messageMeta.length - 1, mi = aiIdxs.length - 1; ci >= 0 && mi >= 0; ci -= 1, mi -= 1) {
            const cp = messageMeta[ci] ?? {}
            const idx = aiIdxs[mi]!
            const srcs = Array.isArray(cp.sources) ? cp.sources.map(String).filter(Boolean) : []
            const fcs = Array.isArray(cp.file_changes) ? cp.file_changes.filter((c) => c && typeof c === 'object') : []
            if (srcs.length || fcs.length) messages[idx] = { ...messages[idx]!, ...(srcs.length ? { sources: srcs } : {}), ...(fcs.length ? { file_changes: fcs } : {}) }
          }
        }
        const running = this.activeTurnSessions.has(String(session.id))
        const startedAt = this.activeTurnStartedAt.get(String(session.id)) ?? null
        const queuedCount = this.promptQueues.get(String(session.id))?.length ?? 0
        this.respond(req, {
          session_id: String(session.id),
          resumed: String(session.id),
          session_key: String(session.id),
          stored_session_id: String(session.id),
          message_count: messages.length,
          messages,
          message_meta: messageMeta,
          info: await this.sessionInfo(session),
          revision: session.seq + 2,
          execution_generation: this.execGen.get(String(session.id)) ?? 0,
          running,
          status: running ? 'streaming' : 'idle',
          started_at: startedAt,
          inflight: running ? { user: this.activeTurnUser.get(String(session.id)) ?? '', streaming: true, started_at: startedAt, tools: [] } : null,
          queued: queuedCount,
          pending_approval: this.ctx.approval.pendingApprovals(String(session.id)).length > 0,
          replay_epoch: this.replayEpoch,
          last_seq: this.sessionSeq.get(String(session.id)) ?? session.seq,
        })
        return
      }

      case 'session.display_snapshot': {
        const sid = String(params.session_id ?? this.currentId() ?? '')
        if (!sid) { this.respondError(req, -32602, 'session_id is required'); return }
        const session = await this.ensureSession(sid)
        const messages = Array.isArray(params.messages) ? params.messages : []
        session.append('display/snapshot', { v: 1, messages, ts: Date.now() })
        try { await this.ctx.sessions.flush(session) } catch { /* persistence failure does not block the UI */ }
        this.respond(req, { ok: true, seq: session.seq })
        return
      }

      case 'session.info': {
        const id = String(params.session_id ?? this.currentId())
        const session = await this.ensureSession(id)
        this.respond(req, await this.sessionInfo(session))
        return
      }

      case 'session.stats': {
        const id = String(params.session_id ?? this.currentId())
        const session = await this.ensureSession(id)
        const usage = this.usagePayloadFromEvents(session) as Record<string, number>
        let apiCalls = 0
        let lastPrompt = 0
        for (const ev of session.events()) {
          if (ev.usage) {
            apiCalls += 1
            lastPrompt = ev.usage.inputTokens ?? lastPrompt
          }
        }
        const contextLength = this.readDisplayConfig().contextLength ?? 200000
        this.respond(req, {
          ...zeroSessionStats(),
          model: (this.ctx.agentLoop as { model?: string }).model ?? '',
          input_tokens: usage.input ?? 0,
          output_tokens: usage.output ?? 0,
          prompt_tokens: usage.prompt ?? 0,
          completion_tokens: usage.completion ?? 0,
          total_tokens: usage.total ?? 0,
          reasoning_tokens: usage.reasoning ?? 0,
          cache_read_tokens: usage.cache_read ?? 0,
          cache_write_tokens: usage.cache_write ?? 0,
          api_calls: apiCalls,
          last_prompt_tokens: lastPrompt,
          context_length: contextLength,
        })
        return
      }

      case 'session.events.since': {
        const sid = String(params.session_id ?? '') || this.currentId()
        const rawCursor = params.after_seq ?? params.since_seq ?? params.last_seen ?? -1
        const afterSeq = Number(rawCursor)
        let log = this.eventLog.get(sid) ?? []
        if (!log.length) log = this.readDurableEvents(sid)
        const lastSeqInLog = log.length ? Number(log[log.length - 1]?.seq ?? -1) : -1
        const latestSeq = Math.max(this.sessionSeq.get(sid) ?? -1, Number.isFinite(lastSeqInLog) ? lastSeqInLog : -1)
        const earliestSeq = typeof log[0]?.seq === 'number' ? (log[0].seq as number) : 0
        const clientEpoch = typeof params.replay_epoch === 'string' ? params.replay_epoch : undefined
        const epochMismatch = Boolean(clientEpoch && clientEpoch !== this.replayEpoch)
        // Cross-process epoch change: window continuity can't be guaranteed, so require the client to resume a fresh snapshot.
        if (epochMismatch) {
          const pendingSession = (() => { try { return this.ctx.sessions.get(SessionId(sid)) } catch { return undefined } })()
          const approvals = pendingSession ? this.ctx.approval.pendingApprovals(sid) : []
          const openRequests = [
            ...approvals.map((a) => ({ kind: 'approval', prompt_id: a.requestId, request_id: a.requestId })),
            ...[...this.pendingClarify.entries()].filter(([, p]) => p.qids.length > 0 && (!sid || p.sessionId === sid)).map(([id, p]) => ({ kind: 'clarify', prompt_id: id, session_id: p.sessionId })),
          ]
          this.respond(req, {
            events: [], latest_seq: latestSeq, watermark: latestSeq, latest_seen: latestSeq,
            epoch: this.replayEpoch, replay_epoch: this.replayEpoch,
            truncated: true, snapshot_required: true, epoch_changed: true, open_requests: openRequests,
          })
          return
        }
        // Full pulls without a cursor are not flagged truncated; only when a cursor falls outside the available window do we require a snapshot
        const truncated = Number.isFinite(afterSeq) && afterSeq >= 0 && latestSeq >= 0 && afterSeq < earliestSeq - 1
        const events = truncated ? [] : log.filter((p) => typeof p.seq === 'number' && (p.seq as number) > afterSeq)
        const pendingSession = (() => { try { return this.ctx.sessions.get(SessionId(sid)) } catch { return undefined } })()
        const approvals = pendingSession ? this.ctx.approval.pendingApprovals(sid) : []
        const openRequests = [
          ...approvals.map((a) => ({ kind: 'approval', prompt_id: a.requestId, request_id: a.requestId })),
          ...[...this.pendingClarify.entries()].filter(([, p]) => p.qids.length > 0 && (!sid || p.sessionId === sid)).map(([id, p]) => ({ kind: 'clarify', prompt_id: id, session_id: p.sessionId })),
        ]
        this.respond(req, {
          events,
          latest_seq: latestSeq,
          watermark: latestSeq,
          latest_seen: latestSeq,
          epoch: this.replayEpoch,
          replay_epoch: this.replayEpoch,
          truncated,
          snapshot_required: truncated,
          open_requests: openRequests,
        })
        return
      }

      case 'session.interrupt': {
        // Interrupt: only a soft interrupt of the target session's agent-loop (does not disturb other clients/sessions).
        const message = params.message != null ? String(params.message) : undefined
        const sid = String(params.session_id ?? '') || this.currentId() || ''
        const deniedInterrupt = this.clientSubscriptionDenied(req, sid)
        if (deniedInterrupt) { this.respondError(req, -32003, deniedInterrupt); return }
        if (params.hard === true) this.ctx.agentLoop.hardInterrupt(message, sid || undefined)
        else this.ctx.agentLoop.interrupt(message, sid || undefined)
        this.respond(req, { interrupted: true, status: 'interrupted', hard: params.hard === true })
        return
      }

      case 'session.mutate': {
        const op = String(params.operation ?? '')
        const id = String(params.session_id ?? '') || this.currentId()
        if (id) {
          const deniedMutate = this.clientSubscriptionDenied(req, id)
          if (deniedMutate) { this.respondError(req, -32003, deniedMutate); return }
        }
        if (op === 'delete') {
          const targetId = id || this.currentId()
          if (!targetId) { this.respondError(req, -32602, 'session_id is required'); return }
          if (this.activeTurnSessions.has(targetId)) {
            this.respondError(req, -32000, 'session_busy: stop the running turn before deleting this session')
            return
          }
          try {
            const res = await this.deleteSessionsWithArtifacts(targetId)
            this.respond(req, { result: { status: 'deleted', operation: 'delete', session_id: targetId, deleted_sessions: res.deleted, deleted_artifacts: res.artifacts }, revision: 0, execution_generation: 0 })
          } catch (e) {
            this.respondError(req, -32603, `session delete failed: ${String((e as Error)?.message ?? e)}`)
          }
          return
        }
        const session = await this.ensureSession(id || undefined)
        if (op === 'rewind') {
          // /undo and /retry: truncate to the last user message (remove that turn and all events after it)
          const events = session.events()
          let cutIdx = -1
          const wantedId = typeof params.payload === 'object' && params.payload !== null
            ? (params.payload as { target_message_id?: unknown }).target_message_id
            : undefined
          if (typeof wantedId === 'number') {
            cutIdx = events.findIndex((e) => e.type === 'user/message' && e.seq === wantedId)
          }
          if (cutIdx < 0) {
            for (let i = events.length - 1; i >= 0; i--) {
              if (events[i]!.type === 'user/message') {
                cutIdx = i
                break
              }
            }
          }
          if (cutIdx < 0) {
            this.respond(req, { status: 'noop', rewound_count: 0 })
            return
          }
          const target = events[cutIdx]!
          const targetContent = String((target.data as { content?: unknown } | undefined)?.content ?? '')
          const removed = session.truncate?.(target.seq) ?? 0
          try {
            await (this.ctx as unknown as { sessionBridge?: { rewrite?: (s: unknown) => Promise<void> } }).sessionBridge?.rewrite?.(session)
          } catch { /* disk rewrite failure does not block the in-memory rollback */ }
          const gen = (this.execGen.get(String(session.id)) ?? 0) + 1
          this.execGen.set(String(session.id), gen)
          this.respond(req, {
            status: 'rewound',
            rewound_count: 1,
            removed,
            target_message: { id: target.seq, content: targetContent, timestamp: target.startedAt ?? null },
            execution_generation: gen,
            revision: session.seq + 2,
          })
          return
        }
        if (op === 'compress') {
          const before = session.seq
          const res = await this.ctx.slash.resolve('/compress')
          const out = res ? await this.ctx.slash.execute(res, session as never) : null
          const report = String(out ?? '')
          const lines = report.split('\n')
          const didCompact = session.seq !== before
          this.respond(req, {
            status: didCompact ? 'compacted' : 'noop',
            summary: didCompact
              ? { headline: lines[0] ?? '', token_line: lines[1] ?? '' }
              : { headline: 'No changes from compression', noop: true },
            // Compaction is not an execution change: keep execution_generation unchanged (the TUI uses it for CAS checks)
            execution_generation: this.execGen.get(String(session.id)) ?? 0,
            revision: session.seq + 2,
          })
          return
        }
        if (op === 'model') {
          const payload = (params.payload ?? {}) as { model?: string }
          const model = String(payload.model ?? '').trim()
          if (!model) {
            this.respond(req, { status: 'refused', reason: 'model is required' })
            return
          }
          ;(session.header as unknown as Record<string, unknown>).model = model
          ;(session.header as unknown as Record<string, unknown>).updatedAt = Date.now()
          try { this.persistSessionHeader(session) } catch { /* ignore */ }
          ;(this.ctx.agentLoop as unknown as { setModel?: (m: string) => void }).setModel?.(model)
          const gen = (this.execGen.get(String(session.id)) ?? 0) + 1
          this.execGen.set(String(session.id), gen)
          this.emitEvent('session.info', await this.sessionInfo(session), String(session.id))
          this.respond(req, {
            status: 'applied',
            model,
            result: { status: 'applied', operation: 'model', model },
            execution_generation: gen,
            revision: session.seq + 2,
          })
          return
        }
        if (op === 'rename') {
          const payload = (params.payload ?? {}) as { title?: unknown }
          const title = String(payload.title ?? params.title ?? '').trim().slice(0, 200)
          if (!title) { this.respondError(req, -32602, 'title is required'); return }
          ;(session.header as unknown as Record<string, unknown>).title = title
          ;(session.header as unknown as Record<string, unknown>).updatedAt = Date.now()
          try { this.persistSessionHeader(session) } catch { /* ignore */ }
          this.emitEvent('session.title', { title }, String(session.id))
          this.emitEvent('sessions.changed', { reason: 'renamed', session_id: String(session.id) }, String(session.id))
          this.respond(req, { status: 'applied', title, result: { status: 'applied', operation: 'rename', title }, revision: session.seq + 2, execution_generation: this.execGen.get(String(session.id)) ?? 0 })
          return
        }
        if (op === 'reasoning') {
          const payload = (params.payload ?? {}) as { effort?: unknown; value?: unknown }
          const effort = String(payload.effort ?? payload.value ?? '').trim().toLowerCase()
          if (!['off', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(effort)) {
            this.respondError(req, -32602, `invalid reasoning effort: ${effort}`)
            return
          }
          ;(session.header as unknown as Record<string, unknown>).reasoningEffort = effort
          ;(session.header as unknown as Record<string, unknown>).updatedAt = Date.now()
          try { this.persistSessionHeader(session) } catch { /* ignore */ }
          const gen = (this.execGen.get(String(session.id)) ?? 0) + 1
          this.execGen.set(String(session.id), gen)
          this.respond(req, { status: 'applied', effort, reasoning_effort: effort, result: { status: 'applied', operation: 'reasoning', effort }, execution_generation: gen, revision: session.seq + 2 })
          return
        }
        if (op === 'branch') {
          const payload = (params.payload ?? {}) as { title?: unknown }
          const h = session.header as unknown as Record<string, unknown>
          const child = this.newSession(undefined, {
            ...(typeof h.projectDir === 'string' ? { projectDir: h.projectDir } : {}),
            ...(typeof h.workspaceId === 'string' ? { workspaceId: h.workspaceId } : {}),
            parentSession: String(session.id),
          } as Partial<SessionHeader> & { workspaceId?: string })
          for (const ev of session.events()) {
            child.append(ev.type, ev.data, { ...(ev.startedAt !== undefined ? { startedAt: ev.startedAt } : {}), ...(ev.finishedAt !== undefined ? { finishedAt: ev.finishedAt } : {}), ...(ev.usage ? { usage: ev.usage } : {}) })
          }
          const title = String(payload.title ?? '').trim().slice(0, 200) || (typeof h.title === 'string' && h.title ? `${h.title} (branch)` : '')
          if (title) (child.header as unknown as Record<string, unknown>).title = title
          try { this.persistSessionHeader(child); await this.ctx.sessions.flush(child) } catch { /* ignore */ }
          this.emitEvent('sessions.changed', { reason: 'created', session_id: String(child.id) }, String(child.id))
          this.respond(req, {
            status: 'applied',
            branched_session_id: String(child.id),
            session_id: String(child.id),
            title: title || null,
            result: { status: 'applied', operation: 'branch', branched_session_id: String(child.id), title: title || null },
            revision: child.seq + 2,
            execution_generation: this.execGen.get(String(session.id)) ?? 0,
          })
          return
        }
        this.respondError(req, -32602, `unsupported session.mutate operation: ${op}`)
        return
      }

      case 'session.undo': {
        // legacy /undo (non-canonical path): truncate the last user message and everything after it
        const session = await this.ensureSession(String(params.session_id ?? '') || undefined)
        const events = session.events()
        let cutIdx = -1
        for (let i = events.length - 1; i >= 0; i--) {
          if (events[i]!.type === 'user/message') {
            cutIdx = i
            break
          }
        }
        if (cutIdx < 0) {
          this.respond(req, { removed: 0 })
          return
        }
        const target = events[cutIdx]!
        const removed = session.truncate?.(target.seq) ?? 0
        try {
          await (this.ctx as unknown as { sessionBridge?: { rewrite?: (s: unknown) => Promise<void> } }).sessionBridge?.rewrite?.(session)
        } catch { /* disk rewrite failure does not block the in-memory rollback */ }
        const gen = (this.execGen.get(String(session.id)) ?? 0) + 1
        this.execGen.set(String(session.id), gen)
        this.respond(req, { removed: 1, events_removed: removed })
        return
      }

      case 'skills.reload': {
        // Skills are scanned from the directory on demand each time (listMeta does a live readdir); here we just confirm and return the result
        const metas = await this.ctx.skills.listMeta().catch(() => [])
        this.respond(req, { output: `Skills rescanned (${metas.length}).`, skills: metas.length })
        return
      }

      case 'reload.mcp': {
        const res = await (this.ctx.mcp as unknown as { reloadAll?: () => Promise<Record<string, unknown>> }).reloadAll?.()
        this.respond(req, res ?? { ok: false })
        return
      }

      case 'artifact.list': {
        const rawBase = typeof params.path === 'string' && params.path.trim() ? params.path.trim() : join(this.deapthHome(), 'workspace')
        const checked = this.artifactPathAllowed(rawBase, true)
        if (!checked.ok) { this.respondError(req, checked.code, checked.error); return }
        let st
        try { st = statSync(checked.real) } catch { this.respondError(req, -32604, 'artifact path not found'); return }
        if (!st.isDirectory()) { this.respondError(req, -32602, 'artifact.list path must be a directory'); return }
        const entries: Array<Record<string, unknown>> = []
        try {
          for (const e of readdirSync(checked.real, { withFileTypes: true })) {
            if (e.name.startsWith('.') && params.include_hidden !== true) continue
            entries.push(this.artifactEntry(join(checked.real, e.name), e.name))
            if (entries.length >= 1000) break
          }
        } catch (e) { this.respondError(req, -32603, `artifact.list failed: ${String((e as Error)?.message ?? e)}`); return }
        entries.sort((a, b) => Number(b.is_dir) - Number(a.is_dir) || String(a.name).localeCompare(String(b.name)))
        this.respond(req, { path: checked.real, entries, total: entries.length })
        return
      }
      case 'artifact.stat': {
        const checked = this.artifactPathAllowed(String(params.path ?? ''), true)
        if (!checked.ok) { this.respondError(req, checked.code, checked.error); return }
        const entry = this.artifactEntry(checked.real)
        this.respond(req, { ...entry, exists: true })
        return
      }
      case 'artifact.thumbnail': {
        const checked = this.artifactPathAllowed(String(params.path ?? ''), true)
        if (!checked.ok) { this.respondError(req, checked.code, checked.error); return }
        const mime = this.artifactMime(checked.real)
        if (!mime.startsWith('image/')) { this.respondError(req, -32602, 'artifact.thumbnail requires an image file'); return }
        const maxDim = Math.max(16, Math.min(2048, Math.trunc(Number(params.max_dim ?? params.size ?? 256) || 256)))
        const st = statSync(checked.real)
        const key = createHash('sha256').update(`${checked.real}|${st.size}|${st.mtimeMs}|${maxDim}`).digest('hex').slice(0, 16)
        const outDir = join(this.deapthHome(), 'states', 'cache', 'thumbnails')
        mkdirSync(outDir, { recursive: true, mode: 0o700 })
        const outFile = join(outDir, `${key}.png`)
        if (!existsSync(outFile)) {
          let made = false
          const attempts: Array<{ cmd: string; args: string[] }> = []
          if (process.platform === 'darwin') attempts.push({ cmd: 'sips', args: ['-Z', String(maxDim), '-s', 'format', 'png', checked.real, '--out', outFile] })
          attempts.push({ cmd: 'magick', args: [checked.real, '-thumbnail', `${maxDim}x${maxDim}>`, outFile] })
          attempts.push({ cmd: 'convert', args: [checked.real, '-thumbnail', `${maxDim}x${maxDim}>`, outFile] })
          for (const at of attempts) {
            try {
              const r = spawnSync(at.cmd, at.args, { encoding: 'utf8', timeout: 15_000 })
              if (r.status === 0 && existsSync(outFile)) { made = true; break }
            } catch { /* try next */ }
          }
          if (!made) { this.respondError(req, -32601, 'artifact.thumbnail requires sips (macOS) or ImageMagick (magick/convert) on PATH'); return }
        }
        this.respond(req, { ok: true, path: outFile, mime: 'image/png', max_dim: maxDim, cache_key: key })
        return
      }
      case 'artifact.delete': {
        const checked = this.artifactPathAllowed(String(params.path ?? ''), false)
        if (!checked.ok) { this.respondError(req, checked.code, checked.error); return }
        const roots = this.artifactAllowedRoots(false)
        if (roots.some((r) => checked.real === r)) { this.respondError(req, -32602, 'refusing to delete an allowed root directory'); return }
        let st
        try { st = statSync(checked.real) } catch { this.respondError(req, -32604, 'artifact not found'); return }
        if (st.isDirectory()) {
          if (params.recursive !== true && readdirSync(checked.real).length > 0) { this.respondError(req, -32602, 'directory not empty (pass recursive:true)'); return }
          rmSync(checked.real, { recursive: params.recursive === true, force: true })
        } else {
          unlinkSync(checked.real)
        }
        this.respond(req, { ok: true, deleted: true, path: checked.real })
        return
      }
      case 'artifact.upload.begin': {
        const sessionId = String(params.session_id ?? this.currentId() ?? '')
        const rawName = String(params.name ?? '').trim()
        if (!rawName) { this.respondError(req, -32602, 'name is required'); return }
        const safeName = rawName.replace(/[^\w.\-]+/g, '_').slice(0, 180) || `upload_${Date.now()}`
        const maxBytesRaw = Number(params.max_bytes ?? 100 * 1024 * 1024)
        const maxBytes = Number.isFinite(maxBytesRaw) && maxBytesRaw > 0 ? Math.min(maxBytesRaw, 200 * 1024 * 1024) : 100 * 1024 * 1024
        const declaredSize = typeof params.size === 'number' && params.size > maxBytes
        if (declaredSize) { this.respondError(req, -32602, `file too large (max ${maxBytes} bytes)`); return }
        let targetDir: string
        const sess = sessionId ? (() => { try { return this.ctx.sessions.get(SessionId(sessionId)) } catch { return undefined } })() : undefined
        if (sess?.header?.artifactDir) targetDir = join(sess.header.artifactDir, 'uploads')
        else targetDir = join(this.deapthHome(), 'workspace', 'artifacts', 'uploads')
        mkdirSync(targetDir, { recursive: true })
        const uploadId = `upl_${randomBytes(12).toString('hex')}`
        const tmpDir = join(this.deapthHome(), 'states', 'cache', 'uploads')
        mkdirSync(tmpDir, { recursive: true })
        const temp = join(tmpDir, `${uploadId}.part`)
        writeFileSync(temp, '', { flag: 'wx', mode: 0o600 })
        this.artifactUploads.set(uploadId, { sessionId, name: safeName, mime: String(params.mime ?? params.mime_type ?? this.artifactMime(safeName)), dir: targetDir, temp, received: 0, maxBytes })
        const uploadSock = (req as unknown as { __wsSocket?: WsSocket }).__wsSocket
        if (uploadSock) this.wsUploadBySocket.set(uploadSock, uploadId)
        this.respond(req, { ok: true, upload_id: uploadId, next_offset: 0, name: safeName, mime: this.artifactUploads.get(uploadId)!.mime, max_bytes: maxBytes })
        return
      }
      case 'artifact.upload.chunk': {
        const uploadId = String(params.upload_id ?? '')
        const up = this.artifactUploads.get(uploadId)
        if (!up) { this.respondError(req, -32604, 'upload_id not found or expired'); return }
        const offset = typeof params.offset === 'number' && Number.isFinite(params.offset) ? params.offset : up.received
        if (offset !== up.received) { this.respondError(req, -32602, `offset mismatch: expected ${up.received}`); return }
        const b64 = typeof params.data_base64 === 'string' ? params.data_base64 : (typeof params.data === 'string' ? params.data : '')
        if (!b64) { this.respondError(req, -32602, 'data_base64 is required'); return }
        let buf: Buffer
        try { buf = Buffer.from(b64, 'base64') } catch { this.respondError(req, -32602, 'invalid base64 data'); return }
        if (up.received + buf.length > up.maxBytes) { this.respondError(req, -32602, `upload exceeds max_bytes (${up.maxBytes})`); return }
        appendFileSync(up.temp, buf)
        up.received += buf.length
        this.respond(req, { ok: true, upload_id: uploadId, received: up.received, next_offset: up.received })
        return
      }
      case 'artifact.upload.complete': {
        const uploadId = String(params.upload_id ?? '')
        const up = this.artifactUploads.get(uploadId)
        if (!up) { this.respondError(req, -32604, 'upload_id not found or expired'); return }
        this.artifactUploads.delete(uploadId)
        for (const [sockKey, uid] of this.wsUploadBySocket) if (uid === uploadId) this.wsUploadBySocket.delete(sockKey)
        try {
          const dot = up.name.lastIndexOf('.')
          const stem = dot > 0 ? up.name.slice(0, dot) : up.name
          const ext = dot > 0 ? up.name.slice(dot) : ''
          let target = join(up.dir, up.name)
          for (let i = 2; existsSync(target); i++) target = join(up.dir, `${stem}-${i}${ext}`)
          renameSync(up.temp, target)
          this.respond(req, { ok: true, path: target, name: target.split('/').pop(), size: up.received, mime: up.mime, session_id: up.sessionId || null })
        } catch (e) { try { rmSync(up.temp, { force: true }) } catch { /* ignore */ }; this.respondError(req, -32603, `upload complete failed: ${String((e as Error)?.message ?? e)}`) }
        return
      }
      case 'artifact.upload.abort': {
        const uploadId = String(params.upload_id ?? '')
        const up = this.artifactUploads.get(uploadId)
        if (up) { this.artifactUploads.delete(uploadId); for (const [sockKey, uid] of this.wsUploadBySocket) if (uid === uploadId) this.wsUploadBySocket.delete(sockKey); try { rmSync(up.temp, { force: true }) } catch { /* ignore */ } }
        this.respond(req, { ok: true, aborted: Boolean(up), upload_id: uploadId })
        return
      }

      case 'tool.result': {
        try {
          const requestedPath = typeof params.path === 'string' ? params.path : ''
          if (requestedPath) {
            const home = this.deapthHome()
            const roots = [join(home, 'states', 'cache'), join(home, 'workspace')]
              .map((p) => { try { return realpathSync(p) } catch { return resolve(p) } })
            const real = realpathSync(resolve(requestedPath))
            if (!roots.some((root) => real === root || real.startsWith(root + '/'))) {
              this.respondError(req, -32602, 'tool.result path outside allowed artifact roots')
              return
            }
            const full = readFileSync(real)
            const maxBytes = 5 * 1024 * 1024
            const text = full.subarray(0, maxBytes).toString('utf8')
            this.respond(req, { path: real, content: text, text, size: full.length, truncated: full.length > maxBytes })
            return
          }
          const sid = String(params.session_id ?? this.currentId() ?? '')
          const toolId = String(params.tool_id ?? params.id ?? '')
          if (!sid) { this.respondError(req, -32602, 'path or session_id is required'); return }
          const session = await this.ensureSession(sid)
          const ev = session.events().find((e) => e.type === 'tool/result' && (!toolId || String((e.data as Record<string, unknown> | undefined)?.id ?? '') === toolId))
          if (!ev) { this.respondError(req, -32604, 'tool result not found'); return }
          const data = (ev.data ?? {}) as Record<string, unknown>
          this.respond(req, { session_id: sid, tool_id: data.id ?? (toolId || null), name: data.name ?? null, content: String(data.content ?? ''), is_error: data.isError === true, images: data.images ?? [], seq: ev.seq })
        } catch (e) { this.respondError(req, -32603, `tool.result failed: ${String((e as Error)?.message ?? e)}`) }
        return
      }

      case 'tools.configure': {
        const action = String(params.action ?? '')
        const names = Array.isArray(params.names) ? params.names.map((n) => String(n)) : []
        const registered = new Map(this.ctx.tools.list().map((t) => [t.name, t]))
        const targets: string[] = []
        const unknown: string[] = []
        for (const name of names) {
          const def = (TOOLSETS as Record<string, { tools: readonly string[] } | undefined>)[name]
          if (def) {
            targets.push(...def.tools.filter((t) => registered.has(t)))
          } else if (registered.has(name)) {
            targets.push(name)
          } else if (!name.endsWith(':')) {
            unknown.push(name)
          }
        }
        const changed = this.ctx.tools.setToolsDisabled(targets, action === 'disable')
        const disabledSets = new Set<string>()
        for (const [setName, def] of Object.entries(TOOLSETS)) {
          const list = def.tools.filter((t) => registered.has(t))
          if (list.length && list.every((t) => this.ctx.tools.isAvailable(t) === false)) disabledSets.add(setName)
        }
        const enabledToolsets = Object.keys(TOOLSETS).filter((k) => !disabledSets.has(k))
        try {
          const disabledList = typeof (this.ctx.tools as unknown as { listDisabled?: () => string[] }).listDisabled === 'function' ? (this.ctx.tools as unknown as { listDisabled: () => string[] }).listDisabled() : []
          this.writeConfigArrayPath(['agent', 'disabled_tools'], disabledList)
        } catch { /* persistence best effort */ }
        let computerUseInstall: string | undefined
        const enablingCu = action !== 'disable' && names.some((n) => /^(computer[_-]?use|cua-driver|mcp__cua)/i.test(n) || n === 'computer_use')
        if (enablingCu) {
          try {
            const st = getCuaDriverStatus()
            if ((!st.installed || !st.ready) && !st.skipped) {
              computerUseInstall = 'started'
              setImmediate(() => {
                try {
                  const r = installCuaDriverFromRepo({ timeoutMs: 300000 })
                  try { this.emitEvent('computer_use.changed', { installed: r.ok, ok: r.ok, output: r.output.slice(-800) }) } catch { /* best effort */ }
                } catch { /* best effort */ }
              })
            } else if (st.skipped) computerUseInstall = 'skipped_by_preference'
          } catch { /* optional */ }
        }
        this.respond(req, { changed, enabled_toolsets: enabledToolsets, missing_servers: [], reset: false, unknown, ...(computerUseInstall ? { computer_use_install: computerUseInstall } : {}) })
        return
      }

      case 'process.stop': {
        const sid = params.session_id != null ? String(params.session_id) : undefined
        const reg = (this.ctx as unknown as { processes?: { stopAll?: (id?: string) => Promise<number> | number } }).processes
        const killed = reg?.stopAll ? await reg.stopAll(sid) : 0
        this.respond(req, { killed })
        return
      }

      case 'delegation.pause': {
        const paused = params.paused === true
        this.ctx.delegate.setPaused(paused)
        this.respond(req, { paused })
        return
      }

      case 'session.subscribe':
      case 'session.attach': {
        const sid = String(params.session_id ?? this.currentId() ?? '')
        if (!sid) { this.respondError(req, -32602, 'session_id is required'); return }
        const sock = (req as unknown as { __wsSocket?: WsSocket }).__wsSocket
        if (sock) {
          const subs = this.wsSubscriptions.get(sock) ?? new Set<string>()
          subs.add(sid)
          this.wsSubscriptions.set(sock, subs)
        }
        this.respond(req, { subscribed: true, session_id: sid, subscription_id: sock ? `${sock ? 'sub' : ''}:${sid}` : '' })
        return
      }
      case 'session.unsubscribe': {
        const sid = String(params.session_id ?? '')
        const sock = (req as unknown as { __wsSocket?: WsSocket }).__wsSocket
        if (sock && sid) { const subs = this.wsSubscriptions.get(sock); subs?.delete(sid) }
        this.respond(req, { unsubscribed: true, session_id: sid })
        return
      }
      case 'session.detach': {
        const id = String(params.session_id ?? '')
        const detachSock = (req as unknown as { __wsSocket?: WsSocket }).__wsSocket
        const hadSubscriptions = Boolean(detachSock && this.wsSubscriptions.has(detachSock))
        if (detachSock && id) {
          const subs = this.wsSubscriptions.get(detachSock)
          if (subs) subs.delete(id)
        }
        if (detachSock && hadSubscriptions) {
          // Multi-client subscription semantics: a client that explicitly subscribed only unsubscribes itself on detach
          this.respond(req, { detached: Boolean(id), session_id: id, subscription_id: '' })
          return
        }
        if (id && this.activeTurnSessions.has(id)) {
          this.respondError(req, -32000, 'session_busy: stop the running turn before detaching this session')
          return
        }
        if (id) {
          const live = this.ctx.sessions.get(SessionId(id))
          if (live) {
            this.detachers.get(id)?.()
            this.detachers.delete(id)
            this.sessionSeq.delete(id)
            if (this.current && String(this.current.id) === id) this.current = undefined
          }
        }
        this.respond(req, { detached: Boolean(id), session_id: id, subscription_id: '' })
        return
      }

      case 'session.close': {
        const id = String(params.session_id ?? '')
        const deniedClose = this.clientSubscriptionDenied(req, id)
        if (deniedClose) { this.respondError(req, -32003, deniedClose); return }
        if (id && this.activeTurnSessions.has(id)) {
          this.respondError(req, -32000, 'session_busy: stop the running turn before closing this session')
          return
        }
        if (id) {
          this.detachers.get(id)?.()
          this.detachers.delete(id)
          this.sessionSeq.delete(id)
          if (this.current && String(this.current.id) === id) this.current = undefined
        }
        this.respond(req, { messages: [] })
        return
      }

      case 'session.delete': {
        const id = String(params.session_id ?? '')
        if (!id) { this.respondError(req, -32602, 'session_id is required'); return }
        const deniedDelete = this.clientSubscriptionDenied(req, id)
        if (deniedDelete) { this.respondError(req, -32003, deniedDelete); return }
        if (this.activeTurnSessions.has(id)) {
          this.respondError(req, -32000, 'session_busy: stop the running turn before deleting this session')
          return
        }
        try {
          const res = await this.deleteSessionsWithArtifacts(id)
          this.respond(req, { deleted: id, deleted_sessions: res.deleted, deleted_artifacts: res.artifacts })
        } catch (e) {
          this.respondError(req, -32603, `session delete failed: ${String((e as Error)?.message ?? e)}`)
        }
        return
      }

      case 'paste.collapse': {
        // Long-text paste is persisted to the shared artifacts area of the session's workspace: <workspaceDir>/artifacts/pastes/<tag>-paste-N.txt
        const text = String(params.text ?? '')
        if (!text) {
          this.respondError(req, -32602, 'text is required')
          return
        }
        const sessionId = String(params.session_id ?? this.currentId() ?? 'default')
        const liveSession = (() => { try { return this.ctx.sessions.get(SessionId(sessionId)) } catch { return undefined } })()
        const artifactDir = liveSession?.header?.artifactDir ?? this.current?.header?.artifactDir
        try {
          const record = await this.ctx.paste.savePaste(sessionId, text, artifactDir)
          this.respond(req, {
            placeholder: record.placeholder,
            path: record.path,
            lines: record.lines,
          })
        } catch (e) {
          this.respondError(req, -32603, `PASTE_WRITE_FAILED: ${(e as Error)?.message ?? e}`)
        }
        return
      }

      case 'paste.read': {
        const filePath = String(params.path ?? '')
        if (!filePath) {
          this.respondError(req, -32602, 'path is required')
          return
        }
        try {
          const text = await this.ctx.paste.readPaste(filePath)
          this.respond(req, { text })
        } catch (error) {
          this.respondError(req, -32602, String((error as Error)?.message ?? error))
        }
        return
      }

      case 'session.title': {
        const title = String(params.title ?? '').trim().slice(0, 200)
        const sid = String(params.session_id ?? '') || this.currentId()
        if (!sid) { this.respondError(req, -32602, 'session_id is required'); return }
        const session = await this.ensureSession(sid)
        ;(session.header as unknown as Record<string, unknown>).title = title || null
        ;(session.header as unknown as Record<string, unknown>).updatedAt = Date.now()
        try { this.persistSessionHeader(session) } catch { /* header write is best effort */ }
        this.emitEvent('session.title', { title }, sid)
        this.emitEvent('sessions.changed', { reason: 'renamed', session_id: sid }, sid)
        this.respond(req, { title })
        return
      }

      // ── Conversation ──
      case 'prompt.submit': {
        try {
          if (existsSync(join(process.env.DEAPTH_HOME ?? join(homedir(), '.deapth'), 'states', 'paused.json'))) {
            this.respondError(req, -32000, 'deapth is paused (emergency stop). Run `deapth resume` to accept new turns.')
            return
          }
        } catch { /* ignore */ }
        const rawText = String(params.text ?? params.content ?? '')
        const attachCount = (Array.isArray(params.attachments) ? params.attachments.length : 0) + (Array.isArray(params.images) ? params.images.length : 0)
        // Attachments alone are a valid payload (Hermes: text OR attachments).
        if (!rawText && attachCount === 0) {
          this.respondError(req, -32602, 'text is required')
          return
        }
        const session = await this.ensureSession(
          params.session_id as string | undefined,
          {
            ...(typeof params.projectDir === 'string' && params.projectDir.trim() ? { projectDir: params.projectDir.trim() } : {}),
            ...(typeof params.cwd === 'string' && params.cwd.trim() ? { cwd: params.cwd.trim() } : {}),
          },
        )
        // Auto-title untitled sessions from the first user message (Hermes-like first-line title).
        try {
          const hdr = session.header as unknown as { id: string; title?: string | null }
          if (!hdr.title || !String(hdr.title).trim()) {
            const attTitle = Array.isArray(params.attachments) ? params.attachments.map((p) => String(p).split(/[\\/]/).pop() || '').filter(Boolean).join(', ').slice(0, 60) : ''
            const firstLine = rawText.replace(/\[Pasted text #\d+: \d+ lines → [^\]]+\]/g, ' ').replace(/\[Pasted #\d+\]/g, ' ').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || attTitle
            if (firstLine) {
              hdr.title = firstLine
              ;(session.header as unknown as Record<string, unknown>).updatedAt = Date.now()
              try { this.persistSessionHeader(session) } catch { /* best effort */ }
              this.emitEvent('session.title', { title: firstLine }, String(hdr.id))
              this.emitEvent('sessions.changed', { reason: 'titled', session_id: String(hdr.id) }, String(hdr.id))
            }
          }
        } catch { /* auto-title best effort */ }
        this.recordTraceOnly('user/message', { content: rawText }, String(session.id))
        const admissionKey = typeof params.input_id === 'string' && params.input_id ? params.input_id
          : typeof params.submission_id === 'string' && params.submission_id ? params.submission_id
            : undefined
        const isInternalRequest = (req as unknown as { __internal?: boolean }).__internal === true
        if (admissionKey && !isInternalRequest) {
          const cached = this.admissionCache.get(admissionKey)
          if (cached && Date.now() - cached.ts < 600_000) {
            this.respond(req, cached.response)
            return
          }
        }
        // Per-run model/reasoning/toolset/skills/approval overrides (CLI chat/run flags)
        const launch = ((session.header as unknown as { launch?: Record<string, unknown> }).launch) ?? {}
        const runProvider = (typeof params.provider === 'string' && params.provider.trim() ? params.provider.trim() : undefined)
          ?? (typeof launch.provider === 'string' && launch.provider.trim() ? launch.provider.trim() : undefined)
        const runModel = (typeof params.model === 'string' && params.model.trim() ? params.model.trim() : undefined)
          ?? (typeof launch.model === 'string' && launch.model.trim() ? launch.model.trim() : undefined)
        // P1-10 attachments/images: validate path/type/size; images become multimodal inputs,
        // other files (md/txt/code/pdf/…) are passed to the model as attached-file blocks.
        const pendingImages: string[] = []
        const fileAttachments: Array<{ path: string; name: string; size: number }> = []
        {
          const rawAtts: unknown[] = []
          if (Array.isArray(params.attachments)) rawAtts.push(...params.attachments)
          if (Array.isArray(params.images)) rawAtts.push(...params.images)
          const imageExt = /^(?:png|jpe?g|gif|webp)$/i
          for (const att of rawAtts) {
            if (pendingImages.length + fileAttachments.length >= 8) { this.respondError(req, -32602, 'too many attachments (max 8)'); return }
            const obj = att && typeof att === 'object' ? att as Record<string, unknown> : undefined
            let rawPath = typeof att === 'string' ? att : (typeof obj?.path === 'string' ? obj.path : '')
            if (rawPath.startsWith('~/')) rawPath = join(homedir(), rawPath.slice(2))
            if (!rawPath || !isAbsolute(rawPath)) { this.respondError(req, -32602, `attachment path must be absolute: ${rawPath || '(empty)'}`); return }
            if (!existsSync(rawPath)) { this.respondError(req, -32602, `attachment not found: ${rawPath}`); return }
            let st
            try { st = statSync(rawPath) } catch { this.respondError(req, -32602, `attachment unreadable: ${rawPath}`); return }
            if (!st.isFile()) { this.respondError(req, -32602, `attachment is not a file: ${rawPath}`); return }
            if (st.size > 20 * 1024 * 1024) { this.respondError(req, -32602, `attachment too large (max 20MB): ${rawPath}`); return }
            const mime = String(obj?.mime ?? obj?.mime_type ?? '').toLowerCase()
            const ext = rawPath.split('.').pop() ?? ''
            const isImage = imageExt.test(ext) || mime.startsWith('image/')
            if (isImage) pendingImages.push(resolve(rawPath))
            else fileAttachments.push({ path: resolve(rawPath), name: rawPath.split(/[\\/]/).filter(Boolean).pop() ?? 'attachment', size: st.size })
          }
        }
        const runReasoning = typeof (params.reasoning ?? params.reasoning_effort) === 'string' && String(params.reasoning ?? params.reasoning_effort).trim()
          ? String(params.reasoning ?? params.reasoning_effort).trim()
          : undefined
        const rawToolsets = params.toolsets ?? launch.toolsets
        const toolsetNames = Array.isArray(rawToolsets)
          ? rawToolsets.map(String)
          : typeof rawToolsets === 'string' && rawToolsets.trim()
            ? rawToolsets.split(',').map((x) => x.trim()).filter(Boolean)
            : undefined
        let runTools: string[] | undefined
        if (toolsetNames && toolsetNames.length) {
          try {
            const selected = selectToolNames(toolsetNames as never, [])
            // Dynamic provider tool ownership: the computer_use toolset automatically includes tool patterns declared by the current computer-use provider
            if (toolsetNames.includes('computer_use')) {
              try {
                const cu = (this.ctx as unknown as { get?: (n: string) => unknown; computerUse?: { toolPatterns?: readonly string[] } }).get?.('computerUse') as { toolPatterns?: readonly string[] } | undefined
                const pats = cu?.toolPatterns ?? (this.ctx as unknown as { computerUse?: { toolPatterns?: readonly string[] } }).computerUse?.toolPatterns ?? []
                for (const p of pats) selected.add(p)
              } catch { /* ignore */ }
            }
            runTools = [...selected]
          } catch { runTools = undefined }
        }
        let initialText = rawText
        const rawSkills = params.skills ?? launch.skills
        const skillNames = Array.isArray(rawSkills)
          ? rawSkills.map(String)
          : typeof rawSkills === 'string' && rawSkills.trim()
            ? rawSkills.split(',').map((x) => x.trim()).filter(Boolean)
            : undefined
        if (skillNames && skillNames.length) {
          const parts: string[] = []
          // Skill preloading: supports a single skill name, and also ~/.deapth/bundles/<name>.json skill bundles (expands member skills)
          const namesToLoad: string[] = []
          for (const name of skillNames) {
            namesToLoad.push(name)
            try {
              const bundleFile = join(process.env.DEAPTH_HOME ?? join(homedir(), '.deapth'), 'bundles', `${name}.json`)
              if (existsSync(bundleFile)) {
                const doc = JSON.parse(readFileSync(bundleFile, 'utf8')) as { skills?: string[] }
                for (const member of doc.skills ?? []) if (typeof member === 'string' && !namesToLoad.includes(member)) namesToLoad.push(member)
              }
            } catch { /* ignore bad bundle */ }
          }
          for (const name of namesToLoad) {
            try {
              const content = await this.ctx.skills.load(name)
              if (content) parts.push(`[IMPORTANT: The user has preloaded the "${name}" skill; follow its instructions.]\n\n${content.trim()}`)
            } catch { /* ignore unknown skills */ }
          }
          if (parts.length) initialText = `${parts.join('\n\n---\n\n')}\n\n${initialText}`
        }
        // Non-image attachments: copy each file into the session workspace artifacts (`uploads/`) so the
        // reference is persistent (the source path may move/be deleted), then pass a compact reference
        // line — the GUI renders it as a chip and the model can read the file by path (Hermes-style).
        if (fileAttachments.length) {
          const artifactDir = (session.header as unknown as { artifactDir?: string }).artifactDir
          const refs: string[] = []
          const uploadsDir = resolve(String(this.ctx.paste.artifactsDir(artifactDir)), 'uploads')
          for (const f of fileAttachments) {
            try {
              // Already staged in this workspace's uploads (GUI stages on attach via file.attach) — reference in place.
              if (f.path === uploadsDir || f.path.startsWith(uploadsDir + sep)) {
                refs.push(`[Attached file: ${f.name} → ${f.path}]`)
                continue
              }
              const buf = readFileSync(f.path)
              const stored = await this.ctx.paste.saveArtifact(String(session.id), 'uploads', f.name, buf, artifactDir)
              refs.push(`[Attached file: ${f.name} → ${stored}]`)
            } catch (e) {
              this.respondError(req, -32603, `attachment copy failed: ${String((e as Error)?.message ?? e)}`)
              return
            }
          }
          initialText = `${initialText}\n${refs.join('\n')}`
        }
        initialText = this.expandAtRefs(initialText, session as unknown as { header?: Record<string, unknown> })
        if (params.yolo === true || launch.yolo === true) { try { this.ctx.approval.enableSessionYolo(String(session.id)) } catch { /* ignore */ } }
        const sessionReasoning = (session.header as unknown as { reasoningEffort?: unknown }).reasoningEffort
        const effectiveReasoning = runReasoning ?? (typeof sessionReasoning === 'string' && sessionReasoning.trim() ? sessionReasoning.trim() : undefined)
        const parseMaxTurns = (v: unknown): number | undefined => {
          if (typeof v === 'number' && Number.isFinite(v)) return v <= 0 ? Infinity : Math.floor(v)
          if (typeof v === 'string') {
            const s = v.trim().toLowerCase()
            if (['none', 'unlimited', 'infinite', 'off'].includes(s)) return Infinity
            const n = Number(s)
            if (Number.isFinite(n)) return n <= 0 ? Infinity : Math.floor(n)
          }
          return undefined
        }
        const maxTurns = parseMaxTurns(params.max_turns ?? launch.max_turns)
        const runOverride = {
          ...(runProvider ? { provider: runProvider } : {}),
          ...(runModel ? { model: runModel } : {}),
          ...(effectiveReasoning ? { reasoningEffort: effectiveReasoning } : {}),
          ...(runTools ? { tools: runTools } : {}),
          ...(maxTurns !== undefined ? { maxIterations: maxTurns } : {}),
        }
        const sessionId = String(session.id)
        let turnToken: symbol | null
        if (this.completionTurnToken && this.completionTurnToken.owner === sessionId) {
          turnToken = this.completionTurnToken.token
          this.completionTurnToken = null
        } else {
          turnToken = this.claimSessionTurn(sessionId)
        }
        if (turnToken) this.activeTurnUser.set(sessionId, rawText.slice(0, 400))
        if (!turnToken) {
          const explicitQueue = params.queued === true || params.queue === true
          const configured = String((this.readDisplayConfig().display as Record<string, unknown> | undefined)?.busy_input_mode ?? 'steer').toLowerCase()
          // Attachments cannot ride a steer, so they always queue.
          const busyMode = explicitQueue ? 'queue' : attachCount > 0 ? 'queue' : configured
          if (busyMode === 'steer' && rawText.trim()) {
            const steerQ = this.steerQueues.get(sessionId) ?? []
            steerQ.push(rawText)
            this.steerQueues.set(sessionId, steerQ)
            this.respond(req, { status: 'steered', steered: true, session_id: sessionId, target_session_id: sessionId, target_profile_home: canonicalProfileHome() })
            return
          }
          if (busyMode === 'interrupt') {
            try { (this.ctx.agentLoop as unknown as { interrupt?: (m?: string, sid?: string) => void })?.interrupt?.(rawText, sessionId) } catch { /* ignore */ }
            this.respond(req, { status: 'interrupted', steered: false, session_id: sessionId, target_session_id: sessionId, target_profile_home: canonicalProfileHome() })
            return
          }
          if (busyMode === 'queue') {
            const queuedId = admissionKey ?? `adm_${randomBytes(8).toString('hex')}`
            const existing = (this.promptQueues.get(sessionId) ?? []).find((e) => e.admission_id === queuedId)
            if (!existing && !this.enqueuePrompt(sessionId, params, queuedId)) {
              this.respondError(req, -32000, 'session_queue_full: too many queued prompts for this session')
              return
            }
            this.respond(req, {
              status: 'queued', queued: true, admission_id: queuedId, input_id: queuedId,
              session_id: sessionId, target_session_id: sessionId, target_profile_home: canonicalProfileHome(),
            })
            return
          }
          this.respondError(req, -32000, 'session_busy: a turn is already running for this session')
          return
        }
        this.ensureApprovalWatcher(sessionId)
        // WS clients get early admission by default (TUI/GUI are event-driven; explicit early_admission:false restores blocking); stdio/in-process calls stay blocking for CLI compatibility.
        const fromWs = Boolean((req as unknown as { __wsSocket?: WsSocket }).__wsSocket)
        const earlyAdmission = params.early_admission === true || params.async === true || params.background === true || (params.early_admission !== false && fromWs)
        const admissionId = admissionKey ?? `adm_${randomBytes(8).toString('hex')}`
        if (earlyAdmission) {
          const admission = {
            status: 'started',
            admission_id: admissionId,
            input_id: admissionId,
            session_id: sessionId,
            target_session_id: sessionId,
            target_profile_home: canonicalProfileHome(),
          }
          if (admissionKey && !isInternalRequest) {
            this.admissionCache.set(admissionKey, { ts: Date.now(), response: admission })
            if (this.admissionCache.size > 500) {
              const oldest = [...this.admissionCache.entries()].sort((a, b) => a[1].ts - b[1].ts).slice(0, 100)
              for (const [k] of oldest) this.admissionCache.delete(k)
            }
          }
          this.respond(req, admission)
        }
        const acc = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, calls: 0 }
        // This turn's display: only the file-writing tools' change list (with +added/-deleted line counts) + web/browser source URLs, attached to the payload on message.complete.
        const fileStats = new Map<string, { before: string | null; after: string; added: number; deleted: number }>()
        const sources: string[] = []
        const seenSources = new Set<string>()
        const toolStarted = new Map<string, number>()
        const toolPaths = new Map<string, { path: string; writeTool: boolean }>()
        const toolArgs = new Map<string, Record<string, unknown>>()
        this.ctx.logger?.info?.('[gateway] turn start session=%s chars=%d', sessionId, rawText.length)

        // Single-turn executor: message.start -> agentLoop.run (streaming callbacks) -> return result + this turn's usage delta.
        // Interrupt chain: after run() soft-interrupts, the gateway consumes `_interrupt_message` as the next turn's user input (adapted from Hermes interrupt reordering).
        const runOneTurn = async (text: string, turnId: string): Promise<{ result: string; usage: Record<string, number> }> => {
          const before = { input: acc.input, output: acc.output, reasoning: acc.reasoning, cacheRead: acc.cacheRead, cacheWrite: acc.cacheWrite, calls: acc.calls }
          const startedAt = Date.now()
          let toolCalls = 0
          let lastPromptTokens = 0
          const contextLength = this.readDisplayConfig().contextLength ?? 200000
          let firstTokenMs: number | undefined
          let clearedRetryNotice = false
          const imagesForTurn = pendingImages.splice(0, pendingImages.length)
          this.emitEvent('message.start', { turn_id: turnId }, sessionId)
          const result = await this.ctx.agentLoop.run(session, text, {
            ...runOverride,
            takeSteer: () => {
              const q = this.steerQueues.get(sessionId)
              const next = q && q.length ? q.shift() : undefined
              const t = (next ?? '').trim()
              if (!t) return undefined
              this.emitEvent('user/message', { content: t }, sessionId)
              return t
            },
            ...(imagesForTurn.length ? { images: imagesForTurn } : {}),
            onToken: (t) => {
              if (!clearedRetryNotice) {
                clearedRetryNotice = true
                this.emitEvent('notification.clear', { key: 'llm.retry' }, sessionId)
              }
              this.emitEvent('message.delta', { text: t }, sessionId)
              this.emitLegacy('token', { sessionId, turnId, text: t })
            },
            onThinking: (t) => {
              this.emitEvent('reasoning.delta', { text: t }, sessionId)
              this.emitLegacy('thinking', { sessionId, turnId, text: t })
            },
            onStreamState: (open) => {
              this.emitEvent('model.stream', { open }, sessionId)
            },
            onRetry: ({ attempt, maxAttempts, delayMs, message, autoRecovery }) => {
              const modelName = (this.ctx.agentLoop as { model?: string }).model ?? 'model'
              const reason = message.replace(/\s+/g, ' ').trim().slice(0, 140)
              const waitS = Math.max(1, Math.round(delayMs / 1000))
              const text = autoRecovery
                ? `⏳ Provider temporarily unavailable — retrying automatically in ${waitS}s (cycle ${autoRecovery.cycle}/${autoRecovery.total}); press Ctrl+C to stop`
                : `⏳ waiting on ${modelName} — attempt ${attempt + 1}/${maxAttempts} failed (${reason}); reconnecting in ${waitS}s`
              this.emitEvent('notification.show', { key: 'llm.retry', kind: 'sticky', level: 'warn', text }, sessionId)
            },
            onUsage: (u) => {
              if (firstTokenMs === undefined && u.firstTokenMs !== undefined) firstTokenMs = u.firstTokenMs
              lastPromptTokens = u.inputTokens ?? lastPromptTokens
              acc.calls += 1
              acc.input += u.inputTokens ?? 0
              acc.output += u.outputTokens ?? 0
              acc.reasoning += u.reasoningTokens ?? 0
              acc.cacheRead += u.cacheReadTokens ?? 0
              acc.cacheWrite += u.cacheWriteTokens ?? 0
              this.emitEvent(
                'session.usage',
                {
                  input_tokens: acc.input,
                  output_tokens: acc.output,
                  cache_read_tokens: acc.cacheRead,
                  cache_write_tokens: acc.cacheWrite,
                  reasoning_tokens: acc.reasoning,
                  prompt_tokens: acc.input,
                  completion_tokens: acc.output,
                  total_tokens: acc.input + acc.output + acc.reasoning,
                  api_calls: acc.calls,
                  last_prompt_tokens: lastPromptTokens,
                  context_length: contextLength,
                  active_subagents: Number((this.ctx.delegate as unknown as { activeCount?: number })?.activeCount ?? 0),
                },
                sessionId,
              )
              this.emitLegacy('usage', {
                sessionId,
                turnId,
                usage: {
                  inputTokens: u.inputTokens ?? 0,
                  outputTokens: u.outputTokens ?? 0,
                  reasoningTokens: u.reasoningTokens ?? 0,
                },
              })
            },
            onToolStart: ({ id, name, args, parallel, batchSize, batchIndex }) => {
              toolCalls += 1
              if (args && typeof args === 'object') toolArgs.set(id, args as Record<string, unknown>)
              const path = filePathFromArgs(args)
              const writeTool = WRITE_TOOL_NAMES.has(name)
              if (path) toolPaths.set(id, { path, writeTool })
              if (path && writeTool && !fileStats.has(path)) {
                let before: string | null = null
                try { const st = statSync(path); if (st.isFile() && st.size <= 2 * 1024 * 1024) before = readFileSync(path, 'utf8') } catch { /* new file */ }
                fileStats.set(path, { before, after: before ?? '', added: 0, deleted: 0 })
              }
              toolStarted.set(id, Date.now())
              const argsText = args === undefined ? undefined : JSON.stringify(args).slice(0, 2000)
              this.emitEvent('tool.start', { tool_id: id, name, context: '', ...(argsText ? { args_text: argsText } : {}), ...(parallel ? { parallel: true } : {}), ...(batchSize !== undefined && batchSize > 1 ? { batch_size: batchSize, batch_index: batchIndex ?? 0 } : {}) }, sessionId)
              this.emitLegacy('tool_start', { sessionId, turnId, toolCallId: id, name })
            },
            onToolProgress: (p) => {
              this.emitEvent('tool.progress', {
                tool_id: p.tool_id ?? null,
                ...(p.tool_name ? { name: p.tool_name } : {}),
                ...(p.text !== undefined ? { text: String(p.text).slice(0, 2000) } : {}),
                ...(typeof p.percent === 'number' ? { percent: p.percent } : {}),
              }, sessionId)
            },
            onToolEnd: ({ id, name, isError, content, spilledTo, images, value, startedAt, finishedAt }) => {
              if (SOURCE_TOOL_RE.test(name)) {
                for (const url of urlsFromText(content)) {
                  if (!seenSources.has(url)) {
                    seenSources.add(url)
                    sources.push(url)
                  }
                }
              }
              const tracked = toolPaths.get(id)
              toolPaths.delete(id)
              if (tracked?.writeTool && !isError) {
                let after: string | null = null
                try { const st = statSync(tracked.path); if (st.isFile() && st.size <= 4 * 1024 * 1024) after = readFileSync(tracked.path, 'utf8') } catch { /* deleted/unreadable */ }
                if (after !== null) {
                  const entry = fileStats.get(tracked.path) ?? { before: null, after: '', added: 0, deleted: 0 }
                  const d = lineDiffStats(entry.before ?? '', after)
                  fileStats.set(tracked.path, { before: entry.before, after, added: d.added, deleted: d.deleted })
                }
              }
              const started = toolStarted.get(id)
              toolStarted.delete(id)
              const durationS = started !== undefined ? Math.round((Date.now() - started) / 100) / 10 : undefined
              const resultLimit = name === 'execute_code' ? 12_000 : 4000
              const fullText = typeof content === 'string' ? content : ''
              const resultText = fullText ? fullText.slice(0, resultLimit) : undefined
              const resultTruncated = fullText.length > resultLimit
              const executeSummary = name === 'execute_code' ? summarizeExecuteCodeResult(content) : undefined
              const summary = isError ? (executeSummary ? `${executeSummary} · failed` : 'failed') : executeSummary
              const args = toolArgs.get(id)
              toolArgs.delete(id)
              let argsProjected: unknown
              if (args) {
                try {
                  const rawArgs = JSON.stringify(args)
                  const redactSvc = (this.ctx as unknown as { get?: (n: string) => { redact?: (s: string) => string } | undefined }).get?.('redact')
                  const red = redactSvc?.redact ? redactSvc.redact(rawArgs) : rawArgs
                  argsProjected = red.length > 4000 ? `${red.slice(0, 4000)}…[truncated]` : JSON.parse(red)
                } catch { argsProjected = undefined }
              }
              let valueProjected: unknown
              let valueTruncated = false
              if (value !== undefined) {
                try {
                  const rawValue = typeof value === 'string' ? value : JSON.stringify(value)
                  const redactSvc = (this.ctx as unknown as { get?: (n: string) => { redact?: (s: string) => string } | undefined }).get?.('redact')
                  const red = redactSvc?.redact ? redactSvc.redact(rawValue) : rawValue
                  if (red.length <= 8000) { try { valueProjected = JSON.parse(red) } catch { valueProjected = red } }
                  else { valueProjected = `${red.slice(0, 8000)}…[truncated]`; valueTruncated = true }
                } catch { valueProjected = undefined }
              }
              const fileStat = tracked ? fileStats.get(tracked.path) : undefined
              if (isError) this.ctx.logger?.warn?.('[gateway] tool failed session=%s tool=%s', sessionId, name)
              this.emitEvent(
                'tool.complete',
                {
                  tool_id: id,
                  name,
                  is_error: isError,
                  ...(durationS !== undefined ? { duration_s: durationS } : {}),
                  ...(startedAt !== undefined ? { started_at: startedAt } : {}),
                  ...(finishedAt !== undefined ? { finished_at: finishedAt } : {}),
                  ...(resultText ? { result_text: resultText } : {}),
                  ...(resultTruncated ? { result_truncated: true, result_chars: fullText.length, result_limit: resultLimit } : {}),
                  ...(summary ? { summary } : {}),
                  ...(argsProjected !== undefined ? { args: argsProjected } : {}),
                  ...(valueProjected !== undefined ? { value: valueProjected } : {}),
                  ...(valueTruncated ? { value_truncated: true } : {}),
                  ...(spilledTo ? { spilled_to: spilledTo, spill_path: spilledTo } : {}),
                  ...(images?.length ? { images } : {}),
                  ...(fileStat ? { diff_stat: { path: tracked?.path, added: fileStat.added, deleted: fileStat.deleted } } : {}),
                },
                sessionId,
              )
              this.emitLegacy('tool_end', { sessionId, turnId, toolCallId: id, name, isError })
            },
          })
          return {
            result,
            usage: {
              input: acc.input - before.input,
              output: acc.output - before.output,
              reasoning: acc.reasoning - before.reasoning,
              prompt: acc.input - before.input,
              completion: acc.output - before.output,
              total: (acc.input - before.input) + (acc.output - before.output) + (acc.reasoning - before.reasoning),
              calls: acc.calls - before.calls,
              cache_read: acc.cacheRead - before.cacheRead,
              cache_write: acc.cacheWrite - before.cacheWrite,
              ...(firstTokenMs !== undefined ? { first_token_ms: firstTokenMs } : {}),
              duration_ms: Date.now() - startedAt,
              tool_calls: toolCalls,
            },
          }
        }

        try {
          let text = initialText
          let lastResult = ''
          let lastTurnId = ''
          // Loop: after a soft interrupt, consume _interrupt_message as a new user message to open a new turn (adapted from Hermes interrupt requeue)
          while (true) {
            const turnId = `turn_${Date.now()}_${randomBytes(3).toString('hex')}`
            lastTurnId = turnId
            const { result, usage } = await runOneTurn(text, turnId)
            if (isInternalRequest && /^\[turn failed\]/.test(result.trimStart())) throw new Error(result.trim())
            lastResult = result
            const next = this.ctx.agentLoop.takeInterruptMessage(sessionId)
            this.ctx.logger?.info?.('[gateway] turn complete session=%s chars=%d tools=%d', sessionId, result.length, (usage as { tool_calls?: number }).tool_calls ?? 0)
            const fileChanges = fileStats.size ? [...fileStats.entries()].map(([path, s]) => ({ path, added: s.added, deleted: s.deleted, ...(s.before === null ? { created: true } : {}) })) : []
            this.emitEvent('message.complete', {
              text: result,
              usage,
              ...(fileChanges.length ? { files: [...fileStats.keys()], file_changes: fileChanges } : {}),
              ...(sources.length ? { sources } : {}),
              ...(next ? { status: 'interrupted' } : {}),
            }, sessionId)
            this.appendMessageMeta(sessionId, { ts: Date.now(), ...(sources.length ? { sources } : {}), ...(fileChanges.length ? { file_changes: fileChanges } : {}) })
            this.emitLegacy('turn_end', { sessionId, turnId, content: result })
            if (!next) break
            // Interrupt: after the previous turn's message.complete/turn_end, before the next turn's message.start
            // Send the interrupt content to the client as a user message event, ensuring the transcript order is
            // user(original) -> assistant(interrupted turn) -> user(interrupt) -> assistant(new turn), so the layout doesn't scramble.
            this.emitEvent('user/message', { content: next }, sessionId)
            text = next
          }
          const inputId = String(params.input_id ?? params.submission_id ?? lastTurnId)
          this.respond(req, {
            status: 'started',
            input_id: inputId,
            admission_id: inputId,
            target_session_id: sessionId,
            target_profile_home: canonicalProfileHome(),
            session_id: sessionId,
            turn_id: lastTurnId,
            // Compatible with the legacy CLI (runTurn reads result.content); the TUI goes through the message.complete event
            content: lastResult,
          })
        } catch (error) {
          const message = String((error as Error)?.message ?? error)
          const queueRetry = Number(params.__queue_retry ?? 0)
          const canRetryQueued = isInternalRequest && Number.isFinite(queueRetry) && queueRetry < 2
          this.ctx.logger?.error?.('[gateway] turn failed session=%s: %s', sessionId, message)
          if (canRetryQueued) {
            const retryEntry = {
              admission_id: admissionKey ?? `adm_${randomBytes(8).toString('hex')}`,
              queued_at: Date.now(),
              retry: queueRetry + 1,
              params: { ...params, __queue_retry: queueRetry + 1 },
            }
            const q = this.promptQueues.get(sessionId) ?? []
            q.unshift(retryEntry)
            this.promptQueues.set(sessionId, q)
            this.persistPromptQueues()
            this.emitEvent('notification.show', { key: 'prompt.queue_retry', level: 'warn', text: `Queued prompt failed (${message}); retry ${queueRetry + 1}/2` }, sessionId)
          } else {
            this.emitEvent('message.complete', { text: '', status: 'error', failure_reason: message }, sessionId)
            this.emitEvent('error', { message }, sessionId)
            this.respondError(req, -32603, message)
          }
        } finally {
          // Persistence failures must not be silent: surface a warning (Hermes unsaved-cause warning on message.complete).
          try { await this.ctx.sessions.flush(session) } catch (e) {
            const msg = `Reply was not persisted: ${String((e as Error)?.message ?? e)}`
            try { this.emitEvent('notification.show', { key: 'persist-warn', text: msg, kind: 'warn', level: 'warn' }) } catch { /* ignore */ }
          }
          // Activity advances updated_at so "Most recent" sorting reflects running sessions.
          try {
            const hdr = session.header as unknown as { updatedAt?: number }
            hdr.updatedAt = Date.now()
            this.persistSessionHeader(session)
          } catch { /* ignore */ }
          // Steers that arrived after the turn's last checkpoint must not leak into an unrelated future turn:
          // move them to the prompt queue so drainPromptQueue runs them as the next turn.
          const leftoverSteer = this.steerQueues.get(sessionId)
          if (leftoverSteer && leftoverSteer.length) {
            this.steerQueues.delete(sessionId)
            for (const txt of leftoverSteer) this.enqueuePrompt(sessionId, { text: txt }, `adm_${randomBytes(8).toString('hex')}`)
          }
          this.releaseSessionTurn(sessionId, turnToken)
          this.drainPromptQueue(sessionId)
          void this.drainCompletions()
        }
        return
      }

      // ── Slash / commands ──
      case 'complete.slash': {
        const text = String(params.text ?? '')
        if (!text.startsWith('/')) {
          this.respond(req, { items: [], replace_from: 1 })
          return
        }
        const hasSpace = text.includes(' ')
        const query = text.slice(1).split(' ')[0].toLowerCase()

        type CItem = { text: string; display: string; meta: string; kind: string; search?: string }
        const catalog: CItem[] = []
        const CMDS: Array<[string, string]> = [
          ['learn', 'Learn a reusable skill from this session'],
          ['compress', 'Compact the session context'],
          ['skills', 'List installed skills'],
          ['sessions', 'List sessions'],
          ['memory', 'Show or append memory'],
          ['model', 'Show current provider and model'],
          ['usage', 'Session token usage'],
          ['cron', 'List cron jobs'],
          ['approve', 'Approve a pending approval'],
          ['deny', 'Deny a pending approval'],
          ['help', 'List slash commands'],
        ]
        for (const [name, desc] of CMDS) {
          catalog.push({ text: `/${name}`, display: `/${name}`, meta: desc, kind: 'command' })
        }
        const oneLine = (v: string) => v.replace(/\s+/g, ' ').trim()
        const trimDesc = (v: string, n = 88) => {
          const t = oneLine(v)
          return t.length > n ? `${t.slice(0, n - 1)}…` : t
        }
        try {
          for (const m of await this.ctx.skills.listMeta()) {
            catalog.push({
              text: `/${m.id}`,
              display: `/${m.id}`,
              meta: `⚡ ${trimDesc(m.description || 'Skill command')}`,
              kind: 'skill',
              search: m.description || 'Skill command',
            })
          }
        } catch { /* ignore when skills are unavailable */ }
        try {
          const servers = this.ctx.mcp.list() as unknown as Record<string, Record<string, unknown>>
          for (const [name, sc] of Object.entries(servers ?? {})) {
            const enabled = sc?.enabled !== false && sc?.disabled !== true
            const transport = typeof sc?.url === 'string' && sc.url ? 'http' : 'stdio'
            catalog.push({ text: `/mcp ${name}`, display: `/mcp ${name}`, meta: trimDesc(`MCP server · ${transport} · ${enabled ? 'enabled' : 'disabled'}`), kind: 'mcp', search: `${name} mcp server ${transport}` })
          }
        } catch { /* ignore when MCP is unavailable */ }
        try {
          for (const tool of this.ctx.tools.list()) {
            catalog.push({ text: `/tools ${tool.name}`, display: `/tools ${tool.name}`, meta: trimDesc(tool.description || 'Tool'), kind: 'tool', search: `${tool.name} ${tool.description || ''}` })
          }
        } catch { /* ignore when tools are unavailable */ }
        const kindRank = (k: string) => k === 'command' ? 0 : k === 'skill' ? 1 : k === 'mcp' ? 2 : k === 'tool' ? 3 : 4

        // Fuzzy scoring (adapted from Hermes tui_gateway/slash_fuzzy.py): exact/prefix/contains name = 0/1/2; description words = 3/4/5.
        const tokenize = (value: string): string[] => {
          const normalized = value.toLowerCase()
          return [normalized, ...normalized.split(/[^a-z0-9]+/).filter(Boolean)]
        }
        const scoreFields = (fields: string[], q: string, offset: number): number => {
          if (fields.some((f) => f === q || f === `/${q}`)) return offset
          if (fields.some((f) => f.startsWith(q) || `/${f}`.startsWith(q))) return offset + 1
          if (fields.some((f) => f.includes(q))) return offset + 2
          return Number.POSITIVE_INFINITY
        }
        const scoreItem = (item: CItem, q: string): number => {
          const name = item.text.trim().replace(/^\//, '')
          return Math.min(scoreFields(tokenize(name), q, 0), scoreFields(tokenize(item.search ?? item.meta), q, 3))
        }

        let items: CItem[]
        if (hasSpace) {
          // Argument-level completion (/tools enable <toolset>, /mcp <server>, /reasoning <level>)
          const trailingSpace = /\s$/.test(text)
          const tokens = text.trim().split(/\s+/).filter(Boolean)
          const head = (tokens[0] ?? '').replace(/^\//, '').toLowerCase()
          const given = trailingSpace ? tokens.slice(1) : tokens.slice(1, -1)
          const partial = trailingSpace ? '' : (tokens[tokens.length - 1] ?? '').toLowerCase()
          const cands: Array<[string, string]> = []
          if (head === 'tools') {
            if (given.length === 0) {
              cands.push(['list', 'list available tools'], ['enable', 'enable a toolset'], ['disable', 'disable a toolset'])
            } else if (given.length === 1 && (given[0] === 'enable' || given[0] === 'disable')) {
              for (const name of Object.keys(TOOLSETS)) cands.push([name, 'toolset'])
              try {
                for (const name of Object.keys(this.ctx.mcp.list())) cands.push([`${name}:`, `MCP server '${name}'`])
              } catch { /* ignore when the mcp service is unavailable */ }
            }
          } else if (head === 'mcp') {
            if (given.length === 0) {
              cands.push(['list', 'list MCP servers'], ['status', 'MCP server status'])
              try {
                for (const name of Object.keys(this.ctx.mcp.list())) cands.push([name, 'MCP server'])
              } catch { /* ignore */ }
            }
          } else if (head === 'skills') {
            if (given.length === 0) cands.push(['list', 'list installed skills'])
          } else if (head === 'reasoning') {
            if (given.length === 0) for (const lvl of ['low', 'high', 'max']) cands.push([lvl, 'reasoning effort'])
          }
          items = cands
            .filter(([n]) => !partial || n.toLowerCase().startsWith(partial))
            .map(([n, meta]) => ({ text: n, display: n, meta, kind: 'arg' }))
          this.respond(req, { items, replace_from: trailingSpace ? text.length : text.length - partial.length })
          return
        } else if (query.length === 0) {
          items = [...catalog].sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || a.text.localeCompare(b.text))
        } else {
          items = catalog
            .map((it) => ({ it, s: scoreItem(it, query) }))
            .filter((x) => Number.isFinite(x.s))
            .sort((a, b) => a.s - b.s || kindRank(a.it.kind) - kindRank(b.it.kind) || a.it.text.localeCompare(b.it.text))
            .map((x) => x.it)
        }
        this.respond(req, { items, replace_from: 1 })
        return
      }

      case 'complete.path': {
        const word = String(params.word ?? '')
        const requestedCwd = String(params.cwd ?? process.cwd())
        const slash = word.lastIndexOf('/')
        const dirPart = slash >= 0 ? word.slice(0, slash + 1) : ''
        const prefix = word.slice(slash + 1)
        const session = this.current
        const home = this.deapthHome()
        const allowedRoots = [session?.header?.cwd, session?.header?.projectDir, session?.header?.artifactDir, join(home, 'workspace')]
          .filter((p): p is string => typeof p === 'string' && p.length > 0)
          .map((p) => { try { return realpathSync(p) } catch { return resolve(p) } })
        const inside = (candidate: string): boolean => {
          let real: string
          try { real = realpathSync(candidate) } catch { real = resolve(candidate) }
          return allowedRoots.some((root) => real === root || real.startsWith(root + '/'))
        }
        let cwd = resolve(requestedCwd)
        if (!inside(cwd)) {
          // Client cwd is not within the allowed root for this session/workspace: don't return arbitrary directory contents
          this.respond(req, { items: [], denied: true })
          return
        }
        const target = resolve(cwd, dirPart)
        if (!inside(target)) { this.respond(req, { items: [], denied: true }); return }
        cwd = target
        let entries: Array<{ name: string; isDirectory: () => boolean }> = []
        try {
          const ents = await readdir(cwd, { withFileTypes: true })
          entries = ents.map((e) => ({ name: String(e.name), isDirectory: () => e.isDirectory() }))
        } catch { /* directory doesn't exist, etc. */ }
        const items = entries
          .filter((e) => e.name.startsWith(prefix) && !e.name.startsWith('.') === !prefix.startsWith('.'))
          .slice(0, 30)
          .map((e) => ({
            text: `${dirPart}${e.name}${e.isDirectory() ? '/' : ''}`,
            display: `${e.name}${e.isDirectory() ? '/' : ''}`,
            meta: e.isDirectory() ? 'dir' : 'file',
          }))
        this.respond(req, { items })
        return
      }

      case 'slash.exec': {
        const raw = String(params.command ?? params.content ?? '').trim()
        // The TUI's slash.exec passes the command name with the leading '/' stripped (cmd.slice(1)); add it back uniformly
        const command = raw.startsWith('/') ? raw : `/${raw}`
        const session = await this.ensureSession(params.session_id as string | undefined)
        const name = command.replace(/^\//, '').split(/\s+/)[0]?.toLowerCase() ?? ''
        if (name === 'workspace' || name === 'workspaces') {
          const arg = command.replace(/^\/workspaces?\b/i, '').trim()
          this.respond(req, { output: await this.workspaceSlash(session, arg), type: null })
          return
        }
        if (name === 'profile') {
          const arg = command.replace(/^\/profile\b/i, '').trim()
          this.respond(req, { output: this.profileSlash(arg), type: null })
          return
        }
        if (name === 'voice') {
          const arg = command.replace(/^\/voice\b/i, '').trim().toLowerCase() || 'status'
          const sid = String(session.id)
          const current = this.voiceModes.get(sid) ?? this.voiceDefaultMode()
          if (arg === 'on' || arg === 'enable') this.voiceModes.set(sid, 'all')
          else if (arg === 'off' || arg === 'disable') this.voiceModes.set(sid, 'off')
          else if (arg === 'tts') { this.respond(req, { output: 'Voice TTS is handled by the client audio surface.', type: null }); return }
          else if (arg !== 'status') { this.respond(req, { output: 'Usage: /voice [on|off|status|tts]', type: null }); return }
          const next = this.voiceModes.get(sid) ?? this.voiceDefaultMode()
          this.emitEvent('voice.mode', { session_id: sid, mode: next }, sid)
          this.respond(req, { output: `Voice mode: ${next} (was ${current})`, type: null })
          return
        }
        if (name === 'sandbox') {
          const arg = command.replace(/^\/sandbox\b/i, '').trim().toLowerCase()
          const sid = String(session.id)
          if (arg && arg !== 'status' && arg !== 'show') {
            if (arg === 'help') {
              this.respond(req, { output: this.tr('gw.sandbox.usage'), type: null })
              return
            }
            const mode = normalizeSandboxMode(arg)
            if (!mode) {
              this.respond(req, { output: `Unknown sandbox mode "${arg}". Use: read-only | workspace-write | danger-full-access`, type: null })
              return
            }
            this.ctx.sandboxPolicy.setSessionMode(sid, mode)
            session.append('sandbox/mode', { mode })
            try { await this.ctx.sessions.flush(session) } catch { /* persistence failure does not block the switch */ }
            this.emitEvent('status.update', { text: `sandbox mode → ${mode}`, kind: 'sandbox' }, sid)
            this.respond(req, { output: `Sandbox mode set to ${mode} for this session.`, type: null })
            return
          }
          const st = this.ctx.sandboxPolicy.status({ sessionId: sid, ...(session.header?.cwd ? { workspaceRoot: session.header.cwd } : {}), ...(session.header?.artifactDir ? { artifactDir: session.header.artifactDir } : {}) })
          const lines = [
            `Sandbox mode: ${String(st.mode)}`,
            `Workspace root: ${String(st.workspace_root)}`,
            ...(st.artifact_dir ? [`Artifact dir: ${String(st.artifact_dir)}`] : []),
            ...(Array.isArray(st.writable_roots) && (st.writable_roots as string[]).length ? [`Writable roots: ${(st.writable_roots as string[]).join(', ')}`] : []),
            `Reads: ${st.restrict_reads ? 'restricted' : 'unrestricted'}`,
            `Shell confinement: ${st.sandbox && typeof st.sandbox === 'object' ? JSON.stringify(st.sandbox) : 'n/a'}`,
          ]
          this.respond(req, { output: lines.join('\n'), type: null })
          return
        }
        if (name === 'plugins') {
          const plugins =
            ((this.ctx as unknown as { pluginLoader?: { plugins?: Array<Record<string, unknown>> } }).pluginLoader?.plugins ??
              []) as Array<Record<string, unknown>>
          if (!plugins.length) {
            this.respond(req, { output: 'No plugins installed (~/.deapth/plugins).', type: null })
            return
          }
          const lines = plugins.map((p) => {
            const key = String(p.key ?? p.name ?? '')
            const kind = String(p.kind ?? 'standalone')
            const state = p.enabled ? 'enabled' : 'disabled'
            const dir = String(p.dir ?? '')
            return `- ${key} [${kind}] ${state}${dir ? `  ${dir}` : ''}`
          })
          this.respond(req, { output: [`Plugins (${plugins.length}):`, '', ...lines].join('\n'), type: null })
          return
        }
        // Slash commands registered by plugins (PluginContext.registerSlashCommand)
        const pluginArg = command.replace(/^\/[^\s]+\s*/, '')
        const pluginLoaderSvc = (this.ctx as unknown as { get?: (n: string) => unknown }).get?.('pluginLoader') as { runPluginCommand?: (n: string, a: string, c?: unknown) => Promise<{ handled: boolean; output?: string }> } | undefined
        const pluginRes = await pluginLoaderSvc?.runPluginCommand?.(name, pluginArg, this)
        if (pluginRes?.handled) {
          this.respond(req, { output: pluginRes.output ?? '', type: null })
          return
        }
        const resolution = await this.ctx.slash.resolve(command)
        let output: string | null = null
        if (resolution) output = await this.ctx.slash.execute(resolution, session)
        this.respond(req, { output: output ?? `Unknown command: /${name}. Type /help for available commands.`, type: null })
        return
      }

      // ── Approval ──
      case 'voice.tts':
      case 'voice.speak': {
        if (params.stop === true) { this.respond(req, { ok: true, speaking: false, stopped: true }); return }
        const text = String(params.text ?? params.message ?? '').trim()
        if (!text) { this.respondError(req, -32602, 'text is required (or pass stop:true)'); return }
        const vcfg = ((this.readFullConfig() as Record<string, any>).voice ?? {}) as Record<string, any>
        const provider = String(vcfg.tts_provider ?? 'local').trim().toLowerCase() || 'local'
        const preset = VOICE_PROVIDER_PRESETS[provider]
        const voice = typeof params.voice === 'string' && params.voice.trim() ? params.voice.trim() : String(vcfg.tts_voice || preset?.voice || '')
        const key = createHash('sha256').update(`${provider}|${voice}|${text.slice(0, 5000)}`).digest('hex').slice(0, 20)
        const dir = join(this.deapthHome(), 'states', 'cache', 'voice')
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        if (provider !== 'local') {
          const base = String(vcfg.tts_base_url || preset?.base || '').trim().replace(/\/+$/, '')
          const model = String(vcfg.tts_model || preset?.tts || '').trim()
          const keyEnv = String(vcfg.tts_key_env || preset?.keyEnv || '').trim()
          const apiKey = (keyEnv ? String(process.env[keyEnv] ?? '') : '').trim() || String(process.env.DEAPTH_TTS_API_KEY ?? '').trim()
          if (!base || !model) { this.respondError(req, -32602, `voice.tts provider '${provider}' requires base_url and model (configure in Voice settings)`); return }
          if (!apiKey) { this.respondError(req, -32601, `voice.tts provider '${provider}' key missing: add ${keyEnv || 'API key'} in Secrets & Env`); return }
          const outPath = join(dir, `tts-${key}.mp3`)
          try {
            if (!existsSync(outPath)) {
              const res = await fetch(`${base}/audio/speech`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` }, body: JSON.stringify({ model, voice: voice || preset?.voice || 'alloy', input: text.slice(0, 5000) }), signal: AbortSignal.timeout(60_000) })
              if (!res.ok) { const errTxt = await res.text().catch(() => ''); this.respondError(req, -32603, `voice TTS HTTP ${res.status}: ${errTxt.slice(0, 300)}`); return }
              const buf = Buffer.from(await res.arrayBuffer()); if (!buf.length) { this.respondError(req, -32603, 'voice TTS returned empty audio'); return }
              writeFileSync(outPath, buf, { mode: 0o600 })
            }
            this.respond(req, { ok: true, speaking: false, path: outPath, mime: 'audio/mpeg', bytes: statSync(outPath).size, chars: text.length, voice: voice || null, provider, model })
          } catch (e) { this.respondError(req, -32603, `voice TTS failed: ${String((e as Error)?.message ?? e)}`) }
          return
        }
        const macOut = join(dir, `tts-${key}.aiff`)
        const wavOut = join(dir, `tts-${key}.wav`)
        let outPath = ''
        let mime = ''
        if (process.platform === 'darwin') {
          if (!existsSync(macOut)) {
            const r = spawnSync('say', [...(voice ? ['-v', voice] : []), '-o', macOut, text.slice(0, 5000)], { encoding: 'utf8', timeout: 30_000 })
            if (r.status !== 0 || !existsSync(macOut)) { this.respondError(req, -32601, `voice TTS backend failed: ${String(r.stderr ?? r.error ?? 'say unavailable').trim()}`); return }
          }
          outPath = macOut; mime = 'audio/aiff'
        } else {
          const cmds: Array<{ cmd: string; args: string[] }> = [
            { cmd: 'espeak-ng', args: ['-w', wavOut, text.slice(0, 5000)] },
            { cmd: 'espeak', args: ['-w', wavOut, text.slice(0, 5000)] },
          ]
          let made = existsSync(wavOut)
          for (const c of cmds) {
            if (made) break
            const r = spawnSync(c.cmd, c.args, { encoding: 'utf8', timeout: 30_000 })
            if (r.status === 0 && existsSync(wavOut)) made = true
          }
          if (!made) { this.respondError(req, -32601, 'voice TTS requires say (macOS) or espeak/espeak-ng on PATH'); return }
          outPath = wavOut; mime = 'audio/wav'
        }
        this.respond(req, { ok: true, speaking: false, path: outPath, mime, bytes: statSync(outPath).size, chars: text.length, voice: voice || null, provider: 'local' })
        return
      }
      case 'voice.transcribe':
      case 'voice.stt': {
        const vcfg = ((this.readFullConfig() as Record<string, any>).voice ?? {}) as Record<string, any>
        const provider = String(vcfg.stt_provider ?? 'local').trim().toLowerCase() || 'local'
        const preset = VOICE_PROVIDER_PRESETS[provider]
        const model = String(params.model ?? vcfg.stt_model ?? preset?.stt ?? process.env.DEAPTH_VOICE_STT_MODEL ?? 'tiny')
        const dir = join(this.deapthHome(), 'states', 'cache', 'voice')
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        let inputPath = ''
        let tempInput = false
        if (typeof params.path === 'string' && params.path.trim()) {
          const checked = this.artifactPathAllowed(params.path, true)
          if (!checked.ok) { this.respondError(req, checked.code, checked.error); return }
          inputPath = checked.real
        } else {
          const b64 = typeof params.audio_base64 === 'string' ? params.audio_base64 : (typeof params.data_base64 === 'string' ? params.data_base64 : (typeof params.data === 'string' ? params.data : ''))
          if (!b64) { this.respondError(req, -32602, 'path or audio_base64 is required'); return }
          let buf: Buffer
          try { buf = Buffer.from(b64, 'base64') } catch { this.respondError(req, -32602, 'invalid base64 audio'); return }
          if (!buf.length) { this.respondError(req, -32602, 'audio is empty'); return }
          inputPath = join(dir, `stt-in-${randomBytes(6).toString('hex')}.${typeof params.format === 'string' && /^[a-z0-9]+$/i.test(params.format) ? params.format : 'aiff'}`)
          writeFileSync(inputPath, buf, { mode: 0o600 })
          tempInput = true
        }
        try {
          if (provider !== 'local') {
            const base = String(vcfg.stt_base_url || preset?.base || '').trim().replace(/\/+$/, '')
            const keyEnv = String(vcfg.stt_key_env || preset?.keyEnv || '').trim()
            const apiKey = (keyEnv ? String(process.env[keyEnv] ?? '') : '').trim() || String(process.env.DEAPTH_STT_API_KEY ?? '').trim()
            if (!base) { this.respondError(req, -32602, `voice.stt provider '${provider}' requires base_url (configure in Voice settings)`); return }
            if (!apiKey) { this.respondError(req, -32601, `voice.stt provider '${provider}' key missing: add ${keyEnv || 'API key'} in Secrets & Env`); return }
            try {
              const fileBuf = readFileSync(inputPath)
              const form = new FormData()
              const filename = inputPath.split(/[\\/]/).pop() || 'audio.webm'
              form.append('file', new Blob([fileBuf]), filename)
              form.append('model', model)
              const lang = String(params.language ?? vcfg.stt_language ?? '').trim()
              if (lang && lang !== 'auto') form.append('language', lang)
              const res = await fetch(`${base}/audio/transcriptions`, { method: 'POST', headers: { authorization: `Bearer ${apiKey}` }, body: form, signal: AbortSignal.timeout(120_000) })
              const bodyText = await res.text().catch(() => '')
              if (!res.ok) { this.respondError(req, -32603, `voice STT HTTP ${res.status}: ${bodyText.slice(0, 300)}`); return }
              let parsed: any = null; try { parsed = JSON.parse(bodyText) } catch { /* text */ }
              const text = String(parsed?.text ?? parsed?.transcript ?? bodyText ?? '').trim()
              this.respond(req, { ok: true, text, model, provider, chars: text.length })
            } catch (e) { this.respondError(req, -32603, `voice STT failed: ${String((e as Error)?.message ?? e)}`) }
            return
          }
          const outDir = join(dir, `stt-${randomBytes(5).toString('hex')}`)
          mkdirSync(outDir, { recursive: true, mode: 0o700 })
          const r = spawnSync('whisper', [inputPath, '--model', model, '--output_format', 'txt', '--output_dir', outDir, '--fp16', 'False', '--verbose', 'False'], { encoding: 'utf8', timeout: 180_000 })
          if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') { this.respondError(req, -32601, 'voice STT requires the `whisper` CLI on PATH (or configure an OpenAI-compatible STT provider in Voice settings)'); return }
          if (r.status !== 0) { this.respondError(req, -32601, `voice STT failed: ${String(r.stderr || r.stdout || r.error || '').trim().slice(0, 400)}`); return }
          const baseName = inputPath.split(/[\\/]/).pop()!.replace(/\.[^.]+$/, '')
          const txtFile = join(outDir, `${baseName}.txt`)
          const text = existsSync(txtFile) ? readFileSync(txtFile, 'utf8').trim() : ''
          this.respond(req, { ok: true, text, model, provider: 'local', chars: text.length, path: inputPath })
        } finally {
          if (tempInput) { try { unlinkSync(inputPath) } catch { /* ignore */ } }
        }
        return
      }
      case 'voice.status': {
        const sid = String(params.session_id ?? this.currentId() ?? '')
        const mode = (sid && this.voiceModes.get(sid)) || this.voiceDefaultMode()
        const vcfg = ((this.readFullConfig() as Record<string, any>).voice ?? {}) as Record<string, any>
        const sttProvider = String(vcfg.stt_provider ?? 'local').trim().toLowerCase() || 'local'
        const ttsProvider = String(vcfg.tts_provider ?? 'local').trim().toLowerCase() || 'local'
        const presetS = VOICE_PROVIDER_PRESETS[sttProvider]; const presetT = VOICE_PROVIDER_PRESETS[ttsProvider]
        const sttKeyEnv = String(vcfg.stt_key_env || presetS?.keyEnv || '')
        const ttsKeyEnv = String(vcfg.tts_key_env || presetT?.keyEnv || '')
        this.respond(req, { ok: true, enabled: mode !== 'off', mode, stt: sttProvider !== 'local', tts: ttsProvider !== 'local', audio: 'client-side',
          config: { stt_provider: sttProvider, stt_model: String(vcfg.stt_model || presetS?.stt || 'tiny'), stt_base_url: String(vcfg.stt_base_url || presetS?.base || ''), stt_key_env: sttKeyEnv, stt_key_present: sttKeyEnv ? Boolean(process.env[sttKeyEnv]) : true, stt_language: String(vcfg.stt_language || ''),
          tts_provider: ttsProvider, tts_model: String(vcfg.tts_model || presetT?.tts || ''), tts_voice: String(vcfg.tts_voice || presetT?.voice || ''), tts_base_url: String(vcfg.tts_base_url || presetT?.base || ''), tts_key_env: ttsKeyEnv, tts_key_present: ttsKeyEnv ? Boolean(process.env[ttsKeyEnv]) : true },
          local: { whisper: voiceOnPath('whisper'), say: process.platform === 'darwin' ? voiceOnPath('say') : false, espeak: voiceOnPath('espeak-ng') || voiceOnPath('espeak') } })
        return
      }
      case 'voice.toggle':
      case 'voice.set': {
        const sid = String(params.session_id ?? this.currentId() ?? '')
        if (!sid) { this.respondError(req, -32602, 'session_id is required'); return }
        const mode = String(params.mode ?? params.action ?? 'off').toLowerCase()
        const next = mode === 'on' ? 'all' : mode === 'off' ? 'off' : ['all', 'voice_only'].includes(mode) ? mode : 'off'
        this.voiceModes.set(sid, next)
        this.emitEvent('voice.mode', { session_id: sid, mode: next }, sid)
        this.respond(req, { ok: true, session_id: sid, mode: next, enabled: next !== 'off' })
        return
      }
      case 'approval.respond': {
        let sessionKey = String(params.session_id ?? this.currentId())
        const promptId = String(params.prompt_id ?? params.request_id ?? '')
        const choice = String(params.choice ?? 'once')
        // Cross-session lookup: when the request has no session_id or that session lacks this item, search all pending approval queues by requestId
        if (promptId) {
          const has = this.ctx.approval.pendingApprovals(sessionKey).some((a) => a.requestId === promptId)
          if (!has) {
            const pendingMap = (this.ctx.approval as unknown as { pending?: Map<string, Array<{ requestId: string }>> }).pending
            if (pendingMap) {
              for (const [key, queue] of pendingMap) {
                if (queue.some((e) => e.requestId === promptId)) { sessionKey = key; break }
              }
            }
          }
        }
        const deniedApproval = this.clientSubscriptionDenied(req, sessionKey)
        if (deniedApproval) { this.respondError(req, -32003, deniedApproval); return }
        const requesterSock = (req as unknown as { __wsSocket?: WsSocket }).__wsSocket
        const requesterClient = requesterSock ? this.wsClientInfo.get(requesterSock) : undefined
        const approverRaw = params.approver ?? params.user_id ?? params.user ?? params.actor
          ?? requesterClient?.client_id ?? requesterClient?.name
        const resolved = this.ctx.approval.resolveApproval(sessionKey, choice, {
          requestId: promptId || undefined,
          resolveAll: params.all === true || params.resolve_all === true,
          ...(approverRaw ? { approver: String(approverRaw) } : {}),
        })
        if (resolved === 0 && promptId) {
          const orphan = this.orphanedApprovals.get(promptId)
          if (orphan) {
            this.orphanedApprovals.delete(promptId)
            this.emitEvent('approval.settled', { prompt_id: promptId, status: 'orphaned' }, orphan.session_id)
            this.respond(req, { prompt_id: promptId, status: 'stale', resolved: 0, code: 'orphaned', orphaned: true })
            return
          }
          this.respond(req, { prompt_id: promptId, status: 'stale', resolved: 0, code: 'already_resolved' })
          return
        }
        this.respond(req, { prompt_id: promptId || undefined, status: 'resolved', resolved })
        return
      }

      case 'approval.pending': {
        const sessionKey = String(params.session_id ?? this.currentId())
        const generation = this.execGen.get(sessionKey) ?? 0
        const liveApprovals = this.ctx.approval.pendingApprovals(sessionKey).map((a) => ({
            prompt_id: a.requestId,
            request_id: a.requestId,
            kind: 'approval',
            execution_generation: generation,
            noun: a.noun,
            command: a.command,
            description: a.description,
            pattern_key: a.patternKey,
            choices: ['once', ...(a.allowSession && !a.smartDenied ? ['session'] : []), ...(a.allowPermanent && !a.smartDenied ? ['always'] : []), 'deny'],
            ...(a.smartDenied ? { smart_denied: true } : {}),
            ...(a.allowSession ? { allow_session: true } : {}),
            ...(a.allowPermanent ? { allow_permanent: true } : {}),
            ...(a.profile ? { profile: a.profile } : {}),
            ...(a.workspace ? { workspace: a.workspace } : {}),
            ...(a.workspaceTitle ? { workspace_title: a.workspaceTitle } : {}),
            ...(a.cwd ? { cwd: a.cwd } : {}),
            ...(a.profile || a.workspace ? { context: [a.profile, a.workspaceTitle ?? a.workspace, a.cwd].filter(Boolean).join(' · ') } : {}),
          }))
        const orphans = [...this.orphanedApprovals.entries()].filter(([, o]) => !sessionKey || o.session_id === sessionKey).map(([id, o]) => ({ ...o.payload, prompt_id: id, request_id: id, orphaned: true, stale: true }))
        this.respond(req, {
          execution_generation: generation,
          approvals: [...liveApprovals, ...orphans],
        })
        return
      }

      case 'approval.received':
        this.respond(req, {})
        return

      // ── clarify (tools asking the user) ──
      case 'cron.wake': {
        const cron = (this.ctx as unknown as { cron?: { wake?: (refs?: string[]) => Promise<{ ok: boolean; count: number; errors: string[] }> } }).cron
        if (!cron?.wake) { this.respondError(req, -32601, 'cron service not available'); return }
        const refs = Array.isArray(params.job_ids) ? params.job_ids.map(String) : (params.job_id ? [String(params.job_id)] : undefined)
        try { this.respond(req, await cron.wake(refs)) } catch (e) { this.respondError(req, -32603, String((e as Error)?.message ?? e)) }
        return
      }

      case 'vault.prompt.respond': {
        const requestId = String(params.request_id ?? '')
        const pending = this.pendingVaultPrompt.get(requestId)
        if (pending) {
          this.pendingVaultPrompt.delete(requestId)
          pending.resolve({ ...(typeof params.value === 'string' && params.value ? { value: String(params.value) } : {}) })
        }
        this.respond(req, { ok: true, request_id: requestId })
        return
      }

      case 'clarify.respond': {
        const promptId = String(params.prompt_id ?? params.request_id ?? '')
        const pending = this.pendingClarify.get(promptId)
        if (pending) {
          const denied = this.clientSubscriptionDenied(req, pending.sessionId)
          if (denied) { this.respondError(req, -32003, denied); return }
          const answer = params.answer === null || params.answer === undefined ? '' : String(params.answer)
          const qidParam = params.question_id ?? params.qid
          const answersObj = params.answers && typeof params.answers === 'object' && !Array.isArray(params.answers) ? params.answers as Record<string, unknown> : null
          if (answersObj) {
            for (const qid of pending.qids) {
              if (qid in answersObj) pending.answers[qid] = answersObj[qid] === null || answersObj[qid] === undefined ? '' : String(answersObj[qid])
            }
            // If the caller only supplied answers without a qid, and the key isn't among the qids, accept it too: fill unanswered qids in order
            for (const [k, v] of Object.entries(answersObj)) if (!(k in pending.answers)) pending.answers[k] = v === null || v === undefined ? '' : String(v)
          } else {
            const target = typeof qidParam === 'string' && qidParam ? qidParam : (pending.qids.find((q) => !(q in pending.answers)) ?? pending.qids[0] ?? 'q1')
            pending.answers[target] = answer
          }
          const remaining = pending.qids.filter((q) => !(q in pending.answers))
          // Single question / explicit cancel or all questions answered -> resolve immediately; multiple questions still missing answers stay pending awaiting the rest
          const isCancel = params.cancelled === true || params.cancel === true || params.outcome === 'cancelled'
          if (isCancel || remaining.length === 0 || pending.qids.length <= 1) {
            this.pendingClarify.delete(promptId)
            pending.resolve({ answers: { ...pending.answers }, outcome: isCancel ? 'cancelled' : 'answered' })
          }
          this.respond(req, { ok: true, prompt_id: promptId, remaining: isCancel ? [] : remaining })
          return
        }
        this.respond(req, { ok: true, prompt_id: promptId })
        return
      }

      case 'clarify.lock': {
        const promptId = String(params.request_id ?? '')
        const qid = String(params.question_id ?? '')
        const answer = params.answer === null || params.answer === undefined ? '' : String(params.answer)
        const pending = this.pendingClarify.get(promptId)
        if (!pending) {
          this.respond(req, { status: 'expired', remaining: [] })
          return
        }
        pending.answers[qid] = answer
        const remaining = pending.qids.filter((q) => !(q in pending.answers))
        if (remaining.length === 0) {
          this.pendingClarify.delete(promptId)
          pending.resolve({ answers: { ...pending.answers }, outcome: 'answered' })
        }
        this.respond(req, { status: 'ok', remaining })
        return
      }

      // ── Config ──
      case 'config.schema': {
        this.respond(req, GW_CONFIG_SCHEMA)
        return
      }
      case 'secret.set': {
        const name = String(params.name ?? params.key ?? '').trim()
        const value = params.value === null || params.value === undefined ? '' : String(params.value)
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) { this.respondError(req, -32602, 'invalid secret name (use env-style identifier)'); return }
        if (/[\r\n]/.test(value)) { this.respondError(req, -32602, 'secret value must not contain newlines'); return }
        const lines = this.readEnvLines()
        const idx = lines.findIndex((l) => new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`).test(l))
        const line = `${name}=${JSON.stringify(value)}`
        if (idx >= 0) lines[idx] = line; else lines.push(line)
        this.writeEnvLines(lines)
        try { process.env[name] = value } catch { /* ignore */ }
        try { (this.ctx.agentLoop as unknown as { reloadCredentials?: () => void })?.reloadCredentials?.() } catch { /* ignore */ }
        this.respond(req, { ok: true, name, stored: 'env', redacted: true })
        return
      }
      case 'secret.has': {
        const name = String(params.name ?? params.key ?? '').trim()
        const lines = this.readEnvLines()
        const present = lines.some((l) => new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`).test(l)) || Boolean(process.env[name])
        this.respond(req, { name, present })
        return
      }
      case 'secret.get': {
        const name = String(params.name ?? params.key ?? '').trim()
        if (!name) { this.respondError(req, -32602, 'name is required'); return }
        let value = ''
        try {
          for (const l of this.readEnvLines()) {
            const m = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*(.*)$`).exec(l)
            if (m) { const raw = (m[1] ?? '').trim(); try { value = raw.startsWith('"') || raw.startsWith("'") ? String(JSON.parse(raw.startsWith("'") ? JSON.stringify(raw.slice(1, -1)) : raw)) : raw } catch { value = raw.replace(/^['"]|['"]$/g, '') } break }
          }
        } catch { /* ignore */ }
        let source = value ? 'file' : ''
        if (!value && process.env[name] != null) { value = String(process.env[name]); source = 'process' }
        this.respond(req, { name, value, present: Boolean(value), source })
        return
      }
      case 'secret.list': {
        const fileNames = new Set<string>()
        for (const l of this.readEnvLines()) {
          const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(l)
          if (m) fileNames.add(m[1]!)
        }
        // Collect referenced key_env names + provider bindings from config.
        const refs = new Map<string, string[]>()
        try {
          const cfg = this.readFullConfig() as Record<string, any>
          const addRef = (envName: any, by: string) => { const n = String(envName ?? '').trim(); if (!n) return; const arr = refs.get(n) ?? []; if (!arr.includes(by)) arr.push(by); refs.set(n, arr) }
          addRef(cfg.model?.key_env, `provider:${String(cfg.model?.provider ?? 'main')}`)
          for (const [slug, p] of Object.entries((cfg.model_providers ?? {}) as Record<string, any>)) addRef(p?.key_env, `provider:${slug}`)
        } catch { /* ignore */ }
        const procNames = Object.keys(process.env).filter(n => refs.has(n) || /(API_KEY|APIKEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|_KEY$)/i.test(n))
        const all = new Set<string>([...fileNames, ...procNames, ...refs.keys()])
        const entries = [...all].sort().map(name => ({ name, in_file: fileNames.has(name), in_process: process.env[name] != null && process.env[name] !== '', referenced_by: refs.get(name) ?? [] }))
        this.respond(req, { names: [...fileNames].sort(), entries, stored: 'env', file: this.envFilePath() })
        return
      }
      case 'secret.delete': {
        const name = String(params.name ?? params.key ?? '').trim()
        const lines = this.readEnvLines()
        const next = lines.filter((l) => !new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`).test(l))
        this.writeEnvLines(next)
        try { delete process.env[name] } catch { /* ignore */ }
        this.respond(req, { ok: true, name, removed: next.length !== lines.length })
        return
      }

      case 'config.get': {
        const key = String(params.key ?? '')
        if (key === 'busy') {
          this.respond(req, { value: null })
          return
        }
        if (key === 'full') {
          const { display, theme, approvals, llm } = this.readDisplayConfig()
          const full = this.readFullConfig()
          this.respond(req, {
            config: {
              paste: { max_inline_chars: this.ctx.paste.maxInlineChars },
              paste_collapse_threshold: this.ctx.paste.maxInlineChars,
              paste_collapse_char_threshold: this.ctx.paste.maxInlineChars,
              voice: (full.voice && typeof full.voice === 'object') ? full.voice : { mode: String(full.voice ?? 'off') },
              display,
              theme,
              approvals,
              llm,
              desktop: {
                keybinds: {
                  overrides: ((((full as Record<string, any>).desktop ?? {}) as Record<string, any>).keybinds?.overrides ?? {}),
                },
              },
              i18n: { locale: String((this.ctx as unknown as { i18n?: { locale?: string } }).i18n?.locale ?? 'en') },
            },
            ...(this.configFileMtime()),
            value: null,
          })
          return
        }
        if (key === 'mtime' || key === 'mcp_rev') {
          const m = this.configFileMtime()
          this.respond(req, { key, ...m, value: key === 'mtime' ? String(m.mtime) : m.mcp_rev })
          return
        }
        if (key === 'paste_collapse_threshold') {
          this.respond(req, { key, value: String(this.ctx.paste.maxInlineChars) })
          return
        }
        if (key === 'voice') {
          const sid = String(params.session_id ?? this.currentId() ?? '')
          if (sid && this.voiceModes.has(sid)) { this.respond(req, { key, value: this.voiceModes.get(sid) }); return }
          const full = this.readFullConfig()
          const v = full.voice
          const mode = typeof v === 'string' ? v : (v && typeof v === 'object' ? String((v as Record<string, unknown>).mode ?? ((v as Record<string, unknown>).enabled === true ? 'all' : 'off')) : 'off')
          this.respond(req, { key, value: mode })
          return
        }
        if (key === 'wake' || key === 'wake_mode') {
          this.respond(req, { key, value: 'off', supported: false })
          return
        }
        const tuiMapped = (() => {
          if (key.includes('.') && key.startsWith('details_mode.')) return { path: ['display', 'details_mode', ...key.split('.').slice(1)], kind: 'string' as const }
          return TUI_CONFIG_KEYS[key] ?? (key.includes('.') ? { path: key.split('.'), kind: 'string' as const } : null)
        })()
        const mapped = tuiMapped
        if (!mapped) {
          this.respond(req, { value: null })
          return
        }
        if (isSecretConfigPath(mapped.path)) {
          this.respond(req, { value: null, redacted: true })
          return
        }
        const v = this.readConfigPath(mapped.path)
        this.respond(req, { value: v === null || v === undefined ? null : (typeof v === 'object' ? v : String(v)) })
        return
      }

      case 'gateway.restartRequired': {
        try {
          const now = this.restartRelevantConfig()
          const areas = Object.keys(now).filter((k) => (this.restartBaseline[k] ?? '') !== now[k])
          this.respond(req, { required: areas.length > 0, areas })
        } catch (e) { this.respondError(req, -32603, `gateway.restartRequired failed: ${String((e as Error)?.message ?? e)}`) }
        return
      }
      case 'config.patch': {
        try {
          const rawPath = params.path
          const path = (Array.isArray(rawPath) ? rawPath.map(String) : String(rawPath ?? params.key ?? '').split('.')).map(x => x.trim()).filter(Boolean)
          if (!path.length || path.some(seg => !/^[A-Za-z0-9_-]+$/.test(seg))) { this.respondError(req, -32602, 'config.patch: invalid path'); return }
          if (isSecretConfigPath(path)) { this.respondError(req, -32602, `config.patch is not allowed for secret path '${path.join('.')}'; use secret.set`); return }
          const file = this.configFilePath()
          const value = params.value
          withFileLockSync(`${file}.lock`, () => {
            let doc
            let rawYaml: Record<string, unknown> = {}
            try { const text = readFileSync(file, 'utf8'); rawYaml = (parseYaml(text) ?? {}) as Record<string, unknown>; doc = parseDocument(text) } catch { doc = parseDocument('{}\n') }
            const targetPath = mapConfigPathToV2(rawYaml, path)
            if (value === null || value === undefined) { doc.deleteIn(targetPath as never) } else { doc.setIn(targetPath as never, value as never) }
            writeConfigAtomicSync(file, String(doc))
          })
          this.applyRuntimeConfig()
          this.respond(req, { ok: true, key: path.join('.'), path: path.join('.'), value: value ?? null })
        } catch (e) { this.respondError(req, -32603, `config.patch failed: ${String((e as Error)?.message ?? e)}`) }
        return
      }
      case 'config.set': {
        const key = String(params.key ?? '')
        if (key === 'yolo') {
          const sid = String(params.session_id ?? this.currentId() ?? '')
          if (!sid) { this.respondError(req, -32602, 'session_id is required for yolo toggle'); return }
          let enabled: boolean | undefined
          if (params.value !== undefined && params.value !== null && params.value !== '') {
            if (typeof params.value === 'boolean') enabled = params.value
            else if (typeof params.value === 'number') enabled = params.value !== 0
            else enabled = ['1', 'true', 'on', 'yes'].includes(String(params.value).trim().toLowerCase()) ? true : ['0', 'false', 'off', 'no'].includes(String(params.value).trim().toLowerCase()) ? false : undefined
            if (enabled === undefined) { this.respondError(req, -32602, `invalid yolo value: ${String(params.value)}`); return }
          }
          const next = this.ctx.approval.toggleSessionYolo(sid, enabled)
          this.respond(req, { key: 'yolo', value: next ? '1' : '0', enabled: next })
          return
        }
        const mapped = (() => {
          if (key.includes('.') && key.startsWith('details_mode.')) return { path: ['display', 'details_mode', ...key.split('.').slice(1)], kind: 'string' as const }
          return TUI_CONFIG_KEYS[key] ?? (key.includes('.') ? { path: key.split('.'), kind: 'string' as const } : null)
        })()
        if (!mapped) {
          this.respondError(req, -32602, `unknown config key: ${key}`)
          return
        }
        if (isSecretConfigPath(mapped.path)) {
          this.respondError(req, -32602, `config.set is not allowed for secret key '${key}'; use model.save_key or edit .env via CLI`)
          return
        }
        const written = this.writeConfigPath(mapped.path, mapped.kind, params.value)
        this.applyRuntimeConfig()
        this.respond(req, {
          key,
          value: mapped.kind === 'bool' ? (written ? 'on' : 'off') : String(written ?? ''),
        })
        return
      }

      case 'session.usage': {
        const session = await this.ensureSession(String(params.session_id ?? '') || undefined)
        const u = this.usagePayloadFromEvents(session) as Record<string, number>
        const al = this.ctx.agentLoop as { model?: string }
        let calls = 0
        let lastPrompt = 0
        for (const ev of session.events()) {
          if (ev.usage) {
            calls += 1
            lastPrompt = ev.usage.inputTokens ?? lastPrompt
          }
        }
        const contextMax = this.readDisplayConfig().contextLength ?? 200000
        this.respond(req, {
          calls,
          input: u.input ?? 0,
          output: u.output ?? 0,
          total: u.total ?? 0,
          model: al?.model ?? '',
          cache_read: u.cache_read ?? 0,
          cache_write: u.cache_write ?? 0,
          context_max: contextMax,
          context_used: lastPrompt,
          context_percent: contextMax > 0 ? Math.round((lastPrompt / contextMax) * 100) : 0,
          active_subagents: Number((this.ctx.delegate as unknown as { activeCount?: number })?.activeCount ?? 0),
        })
        return
      }

      case 'session.steer': {
        // Interrupt: inject into the currently running turn (no interruption, no new turn), consumed by agent-loop before the tool batch/final reply.
        const message = params.message != null ? String(params.message) : params.text != null ? String(params.text) : undefined
        const sid = String(params.session_id ?? '') || this.currentId() || ''
        const deniedSteer = this.clientSubscriptionDenied(req, sid)
        if (deniedSteer) { this.respondError(req, -32003, deniedSteer); return }
        const text = (message ?? '').trim()
        if (!text) { this.respond(req, { steered: false, status: 'rejected', error: 'empty message' }); return }
        if (!sid || !this.activeTurnSessions.has(sid)) { this.respond(req, { steered: false, status: 'idle' }); return }
        const queue = this.steerQueues.get(sid) ?? []
        queue.push(text)
        this.steerQueues.set(sid, queue)
        this.respond(req, { steered: true, status: 'steered' })
        return
      }

      case 'skills.manage': {
        const action = String(params.action ?? 'list')
        const metas = await this.ctx.skills.listMeta().catch(() => [])
        if (action === 'list') {
          const skills: Record<string, string[]> = {}
          for (const m of metas) {
            ;(skills[m.category || 'general'] ??= []).push(m.id)
          }
          this.respond(req, { skills, details: metas.map(m => ({ name: m.name, id: m.id, category: m.category, description: m.description ?? '', frontmatterName: m.frontmatterName ?? '', path: m.dir })) })
          return
        }
        if (action === 'upload_zip') {
          const b64 = String(params.zip_base64 ?? params.data_base64 ?? params.data ?? '').trim()
          if (!b64) { this.respondError(req, -32602, 'zip_base64 is required'); return }
          let buf: Buffer
          try { buf = Buffer.from(b64.replace(/^data:[^,]*,/, ''), 'base64') } catch { this.respondError(req, -32602, 'invalid base64 zip'); return }
          if (!buf.length) { this.respondError(req, -32602, 'empty zip'); return }
          if (buf.length > 25 * 1024 * 1024) { this.respondError(req, -32602, 'zip too large (max 25 MB)'); return }
          const passedCategory = String(params.category ?? '').trim()
          let categoryOverride = ''
          try { categoryOverride = sanitizeSkillCategory(passedCategory) } catch (e) { this.respondError(req, -32602, String((e as Error)?.message ?? e)); return }
          let files: Array<{ path: string; data: Uint8Array }>
          try { files = safeUnzip(buf, { ...DEFAULT_MARKET_LIMITS, maxPackageBytes: 25 * 1024 * 1024, maxUncompressedBytes: 60 * 1024 * 1024, maxFiles: 1200 }) } catch (e) { this.respondError(req, -32602, `zip validation failed: ${String((e as Error)?.message ?? e)}`); return }
          const groups = groupUploadedSkillFiles(files)
          if (!groups.length) { this.respondError(req, -32602, 'zip contains no SKILL.md (single skill, flat multiple skills or <category>/<skill>/SKILL.md)'); return }
          const existing = new Set<string>()
          for (const m of metas) { existing.add(String(m.name).toLowerCase()); existing.add(String(m.id).toLowerCase()); if (m.frontmatterName) existing.add(String(m.frontmatterName).toLowerCase()) }
          const planned: Array<{ name: string; category: string; qualified: string; files: Array<{ path: string; data: Uint8Array }>; description: string; root: string }> = []
          const errors: string[] = []
          const seen = new Set<string>()
          for (const g of groups) {
            const md = g.files.find(f => f.path === 'SKILL.md')
            if (!md) { errors.push(`missing SKILL.md at ${g.root || '(root)'}`); continue }
            const text = new TextDecoder().decode(md.data)
            const fm = parseSkillFrontmatterLite(text)
            if (!fm) { errors.push(`${g.root || '(root)'}/SKILL.md must start with YAML frontmatter (---)`); continue }
            const segs = g.root ? g.root.split('/').filter(Boolean) : []
            const dirBase = segs.length ? segs[segs.length - 1]! : ''
            const rawName = fm.name || dirBase || ''
            const name = sanitizeSkillName(rawName)
            if (!name || !SKILL_NAME_RE.test(name)) { errors.push(`invalid skill name '${rawName}' in ${g.root || '(root)'}`); continue }
            let category = categoryOverride
            if (segs.length >= 2) { try { category = sanitizeSkillCategory(segs.slice(0, -1).join('/')) } catch { category = categoryOverride } }
            const qualified = category ? `${category}/${name}` : name
            if (seen.has(qualified.toLowerCase())) { errors.push(`duplicate skill in zip: ${qualified}`); continue }
            if (existing.has(qualified.toLowerCase()) || existing.has(name.toLowerCase()) || existing.has(String(fm.name ?? '').toLowerCase())) { errors.push(`skill '${qualified}' already installed`); continue }
            seen.add(qualified.toLowerCase())
            planned.push({ name, category, qualified, files: g.files, description: fm.description || '', root: g.root })
          }
          if (errors.length) { this.respondError(req, -32000, `Upload rejected: ${errors.join('; ')}`); return }
          const rootDir = String(this.ctx.skills?.root ?? '')
          if (!rootDir) { this.respondError(req, -32603, 'skills directory unavailable'); return }
          const tmp = join(rootDir, `.upload-${process.pid}-${Date.now().toString(36)}`)
          const installed: Array<{ name: string; category: string; path: string; files: number; description: string }> = []
          try {
            mkdirSync(tmp, { recursive: true })
            for (const p of planned) {
              const targetTmp = join(tmp, 'files', p.qualified)
              for (const f of p.files) {
                const rel = String(f.path).replace(/\\/g, '/')
                if (!rel || rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.includes('\u0000') || rel.split('/').some(seg => seg === '..' || seg === '')) throw new Error(`unsafe path in zip: ${rel}`)
                const dest = join(targetTmp, rel)
                mkdirSync(join(dest, '..'), { recursive: true })
                writeFileSync(dest, Buffer.from(f.data))
              }
            }
            for (const p of planned) {
              const finalPath = join(rootDir, p.qualified)
              if (existsSync(finalPath)) throw new Error(`skill '${p.qualified}' already installed at ${finalPath}`)
              mkdirSync(join(finalPath, '..'), { recursive: true })
              renameSync(join(tmp, 'files', p.qualified), finalPath)
              installed.push({ name: p.name, category: p.category, path: finalPath, files: p.files.length, description: p.description })
            }
            try { await (this.ctx.skills as unknown as { reload?: () => Promise<void> | void }).reload?.() } catch { /* ignore */ }
            this.respond(req, { ok: true, installed, count: installed.length })
          } catch (e) {
            for (const ins of installed) { try { rmSync(ins.path, { recursive: true, force: true }) } catch { /* ignore */ } }
            this.respondError(req, -32603, `Upload failed: ${String((e as Error)?.message ?? e)}`)
          } finally { try { rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ } }
          return
        }
        if (action === 'market_search') {
          const query = String(params.query ?? params.q ?? '').trim()
          if (!query) { this.respondError(req, -32602, 'query is required'); return }
          try {
            const svc = this.ctx.skills as unknown as { marketSearch?: (q: string, o?: { sources?: string[]; limit?: number }) => Promise<{ hits: Array<Record<string, unknown>>; errors: Array<{ source: string; error: string }> }>; marketSources?: () => unknown[] }
            if (typeof svc.marketSearch !== 'function') { this.respondError(req, -32601, 'skills market search is not available in this gateway runtime'); return }
            const res = await svc.marketSearch(query, { sources: Array.isArray(params.sources) ? params.sources.map(String) : undefined, limit: Number(params.limit ?? 20) })
            const existing = new Set<string>()
            for (const m of metas) { existing.add(String(m.id).toLowerCase()); existing.add(String(m.name).toLowerCase()); if (m.frontmatterName) existing.add(String(m.frontmatterName).toLowerCase()) }
            const hits = (res.hits ?? []).map(h => {
              const id = String(h.id ?? ''); const name = String(h.name ?? '')
              const base = id.split(/[/:]/).filter(Boolean).pop() || id
              const installed = existing.has(id.toLowerCase()) || existing.has(name.toLowerCase()) || existing.has(base.toLowerCase())
              return { ...h, installed }
            })
            this.respond(req, { ok: true, query, hits, errors: res.errors ?? [], sources: svc.marketSources?.() ?? [] })
          } catch (e) { this.respondError(req, -32603, `market search failed: ${String((e as Error)?.message ?? e)}`) }
          return
        }
        if (action === 'market_install') {
          const source = String(params.source ?? '').trim()
          const id = String(params.id ?? params.spec ?? '').trim()
          if (!source || !id) { this.respondError(req, -32602, 'source and id are required'); return }
          let category = ''
          try { category = sanitizeSkillCategory(String(params.category ?? '')) } catch (e) { this.respondError(req, -32602, String((e as Error)?.message ?? e)); return }
          try {
            const svc = this.ctx.skills as unknown as { marketInstall: (spec: string, opts: Record<string, unknown>) => Promise<{ installed: Array<{ name: string; path: string; source?: string; id?: string; version?: string }>; provider: string; id: string; version?: string }>; marketSearch?: unknown }
            if (typeof svc.marketInstall !== 'function') { this.respondError(req, -32601, 'skills market install is not available in this gateway runtime'); return }
            const opts: Record<string, unknown> = { source, ...(params.version ? { version: String(params.version) } : {}) }
            if (params.skill) opts.skill = String(params.skill)
            else if (params.all === true) opts.all = true
            else {
              const guess = id.split(/[/:]/).filter(Boolean).pop() || ''
              if (guess) opts.skill = guess
            }
            let res
            try { res = await svc.marketInstall(id, opts) } catch (e) {
              const msg = String((e as Error)?.message ?? e)
              if (!params.skill && !params.all && /contains \d+ skills|specify --skill|not found in package/i.test(msg)) res = await svc.marketInstall(id, { ...opts, skill: undefined, all: true })
              else throw e
            }
            const rootDir = String(this.ctx.skills?.root ?? '')
            const moved: Array<{ name: string; category: string; path: string; source?: string; id?: string; version?: string }> = []
            for (const ins of res.installed ?? []) {
              let name = ins.name
              let path = ins.path
              if (category) {
                const target = join(rootDir, category, ins.name)
                if (existsSync(target)) { try { rmSync(ins.path, { recursive: true, force: true }) } catch { /* ignore */ } throw new Error(`skill '${category}/${ins.name}' already installed`) }
                mkdirSync(join(target, '..'), { recursive: true })
                renameSync(ins.path, target)
                name = `${category}/${ins.name}`; path = target
              }
              moved.push({ ...ins, name, path, category, ...(ins.source ? { source: ins.source } : {}), ...(ins.id ? { id: ins.id } : {}), ...(ins.version ? { version: ins.version } : {}) })
            }
            try { await (this.ctx.skills as unknown as { reload?: () => Promise<void> | void }).reload?.() } catch { /* ignore */ }
            this.respond(req, { ok: true, installed: moved, provider: res.provider, id: res.id, version: res.version, category })
          } catch (e) { this.respondError(req, -32603, `install failed: ${String((e as Error)?.message ?? e)}`) }
          return
        }
        if (action === 'market_source_add') {
          const id = String(params.id ?? params.name ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
          const type = String(params.type ?? '').trim()
          if (!/^[a-z0-9][a-z0-9_-]{1,31}$/.test(id)) { this.respondError(req, -32602, 'invalid source id (lowercase letters/digits/_/-, 2-32 chars)'); return }
          const allowedTypes = ['skillhub', 'modelscope', 'clawhub', 'qwenpaw', 'skills_sh']
          if (!allowedTypes.includes(type)) { this.respondError(req, -32602, `source type must be one of: ${allowedTypes.join(', ')}`); return }
          const baseUrl = String(params.base_url ?? params.baseUrl ?? '').trim().replace(/\/+$/, '')
          if (baseUrl && !/^https?:\/\//i.test(baseUrl)) { this.respondError(req, -32602, 'base_url must start with http:// or https://'); return }
          const tokenEnv = String(params.token_env ?? params.tokenEnv ?? '').trim()
          if (tokenEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenEnv)) { this.respondError(req, -32602, 'invalid token_env name'); return }
          const displayName = String(params.name ?? '').trim()
          try {
            const cfg = this.readFullConfig() as Record<string, any>
            const providers = (cfg.skills?.market?.providers ?? {}) as Record<string, any>
            const entry: Record<string, any> = { ...(providers[id] ?? {}), enabled: true, type, ...(baseUrl ? { base_url: baseUrl } : {}), ...(tokenEnv ? { token_env: tokenEnv } : {}), ...(displayName ? { name: displayName } : {}) }
            this.writeConfigValue(['skills', 'market', 'providers', id], entry); this.applyRuntimeConfig()
            const svc = this.ctx.skills as unknown as { marketSources?: () => unknown[] }
            this.respond(req, { ok: true, id, sources: svc?.marketSources?.() ?? [] })
          } catch (e) { this.respondError(req, -32603, `add source failed: ${String((e as Error)?.message ?? e)}`) }
          return
        }
        if (action === 'market_source_toggle') {
          const id = String(params.id ?? '').trim().toLowerCase()
          if (!id) { this.respondError(req, -32602, 'id is required'); return }
          const enabled = params.enabled === true
          try {
            const cfg = this.readFullConfig() as Record<string, any>
            const providers = (cfg.skills?.market?.providers ?? {}) as Record<string, any>
            const entry = { ...(providers[id] ?? {}), enabled }
            this.writeConfigValue(['skills', 'market', 'providers', id], entry); this.applyRuntimeConfig()
            const svc = this.ctx.skills as unknown as { marketSources?: () => unknown[] }
            this.respond(req, { ok: true, id, enabled, sources: svc?.marketSources?.() ?? [] })
          } catch (e) { this.respondError(req, -32603, `toggle source failed: ${String((e as Error)?.message ?? e)}`) }
          return
        }
        if (action === 'market_sources') {
          const svc = this.ctx.skills as unknown as { marketSources?: () => unknown[] }
          this.respond(req, { ok: true, sources: svc.marketSources?.() ?? [] })
          return
        }
        if (action === 'inspect') {
          const q = String(params.query ?? params.name ?? '')
          const m = metas.find((x) => x.id === q || x.name === q)
          this.respond(req, {
            info: m ? { name: m.id, description: m.description, category: m.category, path: m.dir } : {},
          })
          return
        }
        if (action === 'search') {
          const q = String(params.query ?? '').toLowerCase()
          const results = metas
            .filter((m) => m.id.toLowerCase().includes(q) || (m.description ?? '').toLowerCase().includes(q))
            .map((m) => ({ name: m.id, description: m.description ?? '' }))
          this.respond(req, { results })
          return
        }
        if (action === 'read') {
          const q = String(params.query ?? params.name ?? '')
          const m = metas.find((x) => x.id === q || x.name === q)
          if (!m) { this.respondError(req, -32000, `Skill '${q}' not found.`); return }
          const file = await this.ctx.skills.loadFile(m.name).catch(() => ({ ok: false, message: 'read failed' })) as { ok: boolean; content?: string; path?: string; message?: string }
          if (!file.ok) { this.respondError(req, -32603, file.message ?? 'read failed'); return }
          this.respond(req, { info: { name: m.id, full_name: m.name, description: m.description, category: m.category, path: m.dir }, content: file.content ?? '', path: file.path ?? m.dir })
          return
        }
        if (action === 'create') {
          const rawName = String(params.name ?? '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
          const content = String(params.content ?? '')
          if (!rawName || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(rawName)) { this.respondError(req, -32602, 'invalid skill name (use lowercase letters, digits, . _ -)'); return }
          if (!content.trim()) { this.respondError(req, -32602, 'skill content is required'); return }
          const root = this.ctx.skills.root
          const dir = join(root, rawName)
          if (existsSync(dir)) { this.respondError(req, -32000, `Skill '${rawName}' already exists.`); return }
          try {
            mkdirSync(dir, { recursive: true })
            let text = content
            if (!/^---\n/.test(text)) { const desc = String(params.description ?? rawName).replace(/["\n]/g, ' ').trim(); text = `---\nname: ${rawName}\ndescription: ${desc}\n---\n\n${text}` }
            writeFileSync(join(dir, 'SKILL.md'), text, { encoding: 'utf8', mode: 0o600 })
            this.respond(req, { ok: true, skill: { name: rawName, path: dir } })
          } catch (e) { this.respondError(req, -32603, String((e as Error)?.message ?? e)) }
          return
        }
        if (action === 'update') {
          const q = String(params.name ?? params.query ?? '')
          const m = metas.find((x) => x.id === q || x.name === q)
          if (!m) { this.respondError(req, -32000, `Skill '${q}' not found.`); return }
          const content = String(params.content ?? '')
          if (!content.trim()) { this.respondError(req, -32602, 'skill content is required'); return }
          try { writeFileSync(join(m.dir, 'SKILL.md'), content, { encoding: 'utf8', mode: 0o600 }); this.respond(req, { ok: true, skill: { name: m.name, path: m.dir } }) } catch (e) { this.respondError(req, -32603, String((e as Error)?.message ?? e)) }
          return
        }
        if (action === 'delete') {
          const q = String(params.name ?? params.query ?? '')
          const m = metas.find((x) => x.id === q || x.name === q)
          if (!m) { this.respondError(req, -32000, `Skill '${q}' not found.`); return }
          try { rmSync(m.dir, { recursive: true, force: true }); this.respond(req, { ok: true, deleted: m.name }) } catch (e) { this.respondError(req, -32603, String((e as Error)?.message ?? e)) }
          return
        }
        if (action === 'install' || action === 'browse' || action === 'market') {
          this.respondError(req, -32601, `skills.manage action '${action}' is not supported by this gateway runtime; use the Skills Market / CLI instead.`)
          return
        }
        this.respondError(req, -32602, `unsupported skills.manage action: ${action}`)
        return
      }

      case 'session.compress': {
        // Manual compaction: use the kernel SlashService's compact report (same source as /compress).
        const session = await this.ensureSession(String(params.session_id ?? '') || undefined)
        const res = await this.ctx.slash.resolve('/compress')
        const out = res ? await this.ctx.slash.execute(res, session as never) : null
        const lines = String(out ?? '').split('\n')
        this.respond(req, { summary: { headline: lines[0] ?? '', token_line: lines[1] ?? '' }, removed: 0 })
        return
      }

      case 'reload.env': {
        this.respond(req, { status: 'reloaded' })
        return
      }

      // ── shell (safe commands, `!cmd` / inline substitution) ──
      case 'shell.exec': {
        const command = String(params.command ?? '')
        if (!command) {
          this.respondError(req, -32602, 'command is required')
          return
        }
        try {
          const { stdout, stderr } = await execAsync(command, { timeout: 30_000, maxBuffer: 10 * 1024 * 1024 })
          this.respond(req, { stdout, stderr, code: 0 })
        } catch (error) {
          const e = error as { stdout?: string; stderr?: string; code?: number; message?: string }
          this.respond(req, { stdout: e.stdout ?? '', stderr: e.stderr ?? e.message ?? '', code: typeof e.code === 'number' ? e.code : 1 })
        }
        return
      }

      // ── Legacy names (deapth's early custom surface, kept as aliases for apps/deapth-cli legacy clients) ──
      case 'chat':
        req.method = 'prompt.submit'
        // legacy CLI chat depends on the content in the blocking response; does not use WS default early admission
        req.params = { ...(req.params ?? {}), early_admission: false }
        return this.dispatch(req)
      case 'list_tools':
        req.method = 'tools.show'
        return this.dispatch(req)
      case 'list_sessions':
        req.method = 'session.list'
        return this.dispatch(req)
      case 'resume_session':
        req.method = 'session.resume'
        return this.dispatch(req)
      case 'slash':
        req.method = 'slash.exec'
        return this.dispatch(req)
      case 'approve':
        req.method = 'approval.respond'
        req.params = { ...params, choice: params.choice ?? 'once' }
        return this.dispatch(req)
      case 'deny':
        req.method = 'approval.respond'
        req.params = { ...params, choice: 'deny' }
        return this.dispatch(req)
      case 'commands.catalog': {
        let skillCount = 0
        try {
          skillCount = (await this.ctx.skills.listMeta()).length
        } catch { /* ignore */ }
        // Gateway-side slash commands (the TUI's local registry has its own commands too; both are merged in TUI completion/help)
        const GW_CMDS: Array<[string, string]> = [
          ['learn', 'Learn a reusable skill from this session'],
          ['compress', 'Compact the session context'],
          ['skills', 'List installed skills'],
          ['sessions', 'List sessions'],
          ['memory', 'Show or append memory'],
          ['model', 'Switch model (session-scoped)'],
          ['usage', 'Session token usage'],
          ['cron', 'List cron jobs'],
          ['tools', 'List tools / enable or disable toolsets'],
          ['mcp', 'List MCP servers'],
          ['plugins', 'List installed plugins'],
          ['workspace', 'List/switch/create workspaces, bind project, approval policy'],
          ['profile', 'Show/list profiles (switch requires restart)'],
          ['approve', 'Approve a pending approval'],
          ['deny', 'Deny a pending approval'],
          ['help', 'List slash commands'],
        ]
        const pairs: [string, string][] = GW_CMDS.map(([n, d]) => [`/${n}`, d])
        const commands: Record<string, { slash_exec?: boolean }> = {}
        for (const [n] of GW_CMDS) commands[`/${n}`] = { slash_exec: true }
        this.respond(req, {
          pairs,
          sub: {
            tools: ['list', 'enable', 'disable'],
            mcp: ['list', 'status'],
            reasoning: ['low', 'high', 'max'],
            workspace: ['list', 'show', 'use', 'new', 'bind-project', 'approval', 'rename', 'remove', 'doctor'],
            profile: ['show', 'list', 'switch', 'new'],
          },
          canon: {},
          categories: [{ name: 'Commands', pairs }],
          commands,
          retired: {},
          skill_count: skillCount,
        })
        return
      }

      case 'tools.show': {
        const registered = this.ctx.tools.list()
        const bySet: Record<string, Array<{ name: string; description: string }>> = {}
        const known = new Set<string>()
        const combo = new Set(['debugging', 'safe', 'coding', 'deapth-cli', 'deapth-cron'])
        for (const [name, def] of Object.entries(TOOLSETS)) {
          if (combo.has(name)) continue
          const list = registered.filter((t) => def.tools.includes(t.name))
          if (!list.length) continue
          bySet[name] = list.map((t) => ({ name: t.name, description: t.description ?? '' }))
          for (const t of list) known.add(t.name)
        }
        const rest = registered.filter((t) => !known.has(t.name))
        if (rest.length) bySet['other'] = rest.map((t) => ({ name: t.name, description: t.description ?? '' }))
        this.respond(req, {
          sections: Object.entries(bySet).map(([name, tools]) => ({ name, tools })),
          total: registered.length,
        })
        return
      }

      case 'spawn_tree.save': {
        try {
          const dir = join(this.deapthHome(), 'states', 'spawn-trees')
          mkdirSync(dir, { recursive: true })
          const sid = String(params.session_id ?? this.currentId() ?? 'default').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80)
          const file = join(dir, `${sid}-${Date.now()}-${randomBytes(3).toString('hex')}.json`)
          const doc = {
            version: 1,
            session_id: String(params.session_id ?? 'default'),
            label: String(params.label ?? '').slice(0, 200),
            started_at: params.started_at ?? null,
            finished_at: params.finished_at ?? null,
            subagents: Array.isArray(params.subagents) ? params.subagents : [],
            created_at: Date.now(),
          }
          writeFileSync(file, JSON.stringify(doc, null, 2), { encoding: 'utf8', mode: 0o600 })
          this.respond(req, { ok: true, path: file, id: file.split('/').pop() })
        } catch (e) { this.respondError(req, -32603, `spawn_tree.save failed: ${String((e as Error)?.message ?? e)}`) }
        return
      }
      case 'spawn_tree.list': {
        try {
          const dir = join(this.deapthHome(), 'states', 'spawn-trees')
          const entries: Array<Record<string, unknown>> = []
          if (existsSync(dir)) {
            for (const f of readdirSync(dir)) {
              if (!f.endsWith('.json')) continue
              const full = join(dir, f)
              try {
                const doc = JSON.parse(readFileSync(full, 'utf8')) as Record<string, unknown>
                const sidFilter = typeof params.session_id === 'string' && params.session_id && params.session_id !== 'default' ? params.session_id : undefined
                if (sidFilter && String(doc.session_id ?? '') !== sidFilter) continue
                entries.push({
                  id: f.replace(/\.json$/, ''), path: full, session_id: doc.session_id ?? null, label: doc.label ?? '',
                  count: Array.isArray(doc.subagents) ? doc.subagents.length : 0,
                  started_at: doc.started_at ?? null, finished_at: doc.finished_at ?? null,
                  created_at: doc.created_at ?? 0,
                })
              } catch { /* skip corrupt */ }
            }
          }
          entries.sort((a, b) => Number(b.finished_at ?? b.created_at ?? 0) - Number(a.finished_at ?? a.created_at ?? 0))
          const limit = Math.max(1, Math.min(200, Number(params.limit ?? 30) || 30))
          this.respond(req, { entries: entries.slice(0, limit) })
        } catch (e) { this.respondError(req, -32603, `spawn_tree.list failed: ${String((e as Error)?.message ?? e)}`) }
        return
      }
      case 'spawn_tree.load': {
        try {
          const requested = String(params.path ?? '').trim()
          if (!requested) { this.respondError(req, -32602, 'path is required'); return }
          const dir = join(this.deapthHome(), 'states', 'spawn-trees')
          const realDir = existsSync(dir) ? realpathSync(dir) : resolve(dir)
          const real = realpathSync(resolve(requested))
          if (!(real === realDir || real.startsWith(realDir + '/'))) { this.respondError(req, -32602, 'spawn_tree path outside states/spawn-trees'); return }
          const doc = JSON.parse(readFileSync(real, 'utf8')) as Record<string, unknown>
          this.respond(req, { path: real, ...doc, subagents: Array.isArray(doc.subagents) ? doc.subagents : [] })
        } catch (e) { this.respondError(req, -32603, `spawn_tree.load failed: ${String((e as Error)?.message ?? e)}`) }
        return
      }

      case 'setup.status': {
        const cfg = this.readFullConfig()
        const main = (cfg.model && typeof cfg.model === 'object' ? cfg.model : {}) as { provider?: unknown; model?: unknown }
        let provider = typeof main.provider === 'string' ? main.provider.trim() : ''
        let model = typeof main.model === 'string' ? main.model.trim() : ''
        if (!provider) {
          const providers = (cfg.model_providers && typeof cfg.model_providers === 'object' ? cfg.model_providers : {}) as Record<string, { model?: unknown }>
          const first = Object.keys(providers)[0]
          if (first) { provider = first; if (!model && typeof providers[first]?.model === 'string') model = String(providers[first].model).trim() }
        }
        const configured = Boolean(provider && model)
        const al = this.ctx.agentLoop as unknown as { provider?: string; model?: string; reloadCredentials?: () => void }
        if (configured) {
          if (al.model !== model) al.model = model
          if (al.provider !== provider) al.provider = provider
          try { al.reloadCredentials?.() } catch { /* ignore */ }
          this.applyRuntimeConfig()
        }
        this.respond(req, { provider_configured: configured, provider: provider || null, model: model || null })
        return
      }

      case 'preview.reach': {
        const t = this.previewLoopbackTarget(String(params.url ?? ''))
        if (!t) { this.respondError(req, -32602, 'only loopback http(s) urls can be bridged'); return }
        this.prunePreviewLeases()
        const targetKey = `${t.scheme}://127.0.0.1:${t.port}`
        let token = this.previewLeaseByTarget.get(targetKey)
        let lease = token ? this.previewLeases.get(token) : undefined
        if (!token || !lease) {
          token = randomBytes(24).toString('base64url')
          lease = { port: t.port, expiresAt: 0, createdAt: Date.now(), scheme: t.scheme }
          this.previewLeases.set(token, lease)
          if (this.previewLeaseByTarget.size > 64) { const [firstKey] = this.previewLeaseByTarget.keys(); if (firstKey) this.previewLeaseByTarget.delete(firstKey) }
          this.previewLeaseByTarget.set(targetKey, token)
        }
        // 30-minute lease, refreshed whenever the client asks again for the same target.
        lease.expiresAt = Date.now() + 30 * 60 * 1000
        this.respond(req, { ok: true, lease: token, port: t.port, scheme: t.scheme, base_path: `/preview-proxy/${token}/`, expires_at: lease.expiresAt })
        return
      }
      case 'preview.probe': {
        const t = this.previewLoopbackTarget(String(params.url ?? ''))
        if (!t) { this.respond(req, { ok: false, error: 'only loopback http(s) urls are probeable' }); return }
        const ok = await new Promise<boolean>((resolveProbe) => {
          let done = false
          const fin = (v: boolean) => { if (!done) { done = true; resolveProbe(v) } }
          const mod = t.scheme === 'https' ? httpsRequest : httpRequest
          const pr = mod({ host: '127.0.0.1', port: t.port, path: t.path, method: 'GET', timeout: 1500, ...(t.scheme === 'https' ? { rejectUnauthorized: false } as never : {}) }, (resp) => { resp.resume(); fin(true); try { pr.destroy() } catch { /* ignore */ } })
          pr.on('timeout', () => { try { pr.destroy() } catch { /* ignore */ } fin(false) })
          pr.on('error', () => fin(false))
          pr.end()
        })
        this.respond(req, { ok })
        return
      }

      case 'sidebar.org.get': {
        const existingIds = await this.sidebarExistingSessionIds()
        const { doc, changed } = this.normalizeSidebarOrg(await this.readSidebarOrgRaw(), existingIds)
        if (changed) {
          doc.rev = Number(doc.rev ?? 0) + 1
          doc.updated_at = Date.now()
          try { this.writeSidebarOrg(doc) } catch { /* ignore */ }
        }
        this.respond(req, { ok: true, doc })
        return
      }
      case 'sidebar.org.set': {
        const incoming = params.doc && typeof params.doc === 'object' ? params.doc : params
        const existingIds = await this.sidebarExistingSessionIds()
        const current = this.normalizeSidebarOrg(await this.readSidebarOrgRaw(), existingIds).doc
        const currentRev = Number(current.rev ?? 0)
        const baseRevRaw = params.base_rev === undefined || params.base_rev === null ? undefined : Number(params.base_rev)
        if (baseRevRaw !== undefined && Number.isFinite(baseRevRaw) && baseRevRaw !== currentRev) {
          this.respond(req, { ok: false, conflict: true, rev: currentRev, doc: current })
          return
        }
        const { doc } = this.normalizeSidebarOrg(incoming, existingIds)
        doc.rev = currentRev + 1
        doc.updated_at = Date.now()
        try { this.writeSidebarOrg(doc) } catch (e) { this.respondError(req, -32603, `sidebar.org.set failed: ${String((e as Error)?.message ?? e)}`); return }
        this.emitEvent('sidebar.org.changed', { doc })
        this.respond(req, { ok: true, rev: doc.rev, doc })
        return
      }

      default: {
        const extra = await handleExtraRpc(
          {
            ctx: this.ctx,
            home: process.env.DEAPTH_HOME ?? join(homedir(), '.deapth'),
            currentSession: () => this.current,
            ensureSession: (id?: string, meta?: Record<string, unknown>) => this.ensureSession(id, meta as Partial<SessionHeader> | undefined),
            emitEvent: (type, payload, sid) => this.emitEvent(type, payload, sid),
            setConfigValue: (path, value) => this.writeConfigPath(path, 'string', value),
            patchConfig: (path: string[], value: unknown) => { const r = this.writeConfigValue(path, value); this.applyRuntimeConfig(); return r },
            readConfig: () => this.readFullConfig(),
            startSideTask: (kind, prompt, parentId) => this.startSideTask(kind, prompt, parentId),
            listSideTasks: () => this.listSideTasks(),
            cancelSideTask: (taskId) => this.cancelSideTask(taskId),
          },
          method ?? '',
          params,
        )
        if (extra.handled) {
          if (extra.error) this.respondError(req, extra.error.code, extra.error.message)
          else this.respond(req, extra.result)
          return
        }
        this.respondError(req, -32601, `unsupported method: ${method}`)
      }
    }
  }

  // ---- stdio main loop ----

  /** Read stdin lines -> dispatch JSON-RPC (newline-delimited), until EOF. Emit the gateway.ready handshake at startup. */
  async serve(): Promise<void> {
    this.acquireGatewayLock()
    this.appLog.info('gateway.serve_start', { component: 'gateway', transport: 'stdio' })
    this.sink = (line) => this.writeStdout(line)
    this.emitReady()
    const rl = createInterface({ input: process.stdin })
    for await (const line of rl) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let req: RpcRequest | null = null
      try {
        req = JSON.parse(trimmed) as RpcRequest
      } catch {
        req = null
      }
      if (!req || typeof req.method !== 'string') {
        this.respondError(req, -32600, 'invalid request: expected a JSON-RPC method call')
        continue
      }
      // Concurrent dispatch: don't block the read loop — interrupts (session.interrupt) must be handled promptly during a streaming prompt.submit.
      // JSON-RPC responses are correlated by id, out-of-order is harmless; request handling errors still return a single error frame.
      void this.dispatch(req).catch((error) => {
        this.respondError(req, -32603, String((error as Error)?.message ?? error))
      })
    }
    this.appLog.info('gateway.serve_end', { component: 'gateway', transport: 'stdio' })
  }

  // ---- WebSocket main loop (for the TUI) ----

  /**
   * WebSocket transport: besides stdio, start a local `ws://127.0.0.1:<port>/ws` service,
   * one-shot ticket subprotocol handshake, JSON-RPC frames and event frames sent/received exactly as in stdio mode (text frames).
   *
   * After startup, atomically write the grant (url + protocols + profile_id + instance_id) to `grantFile`
   * (read by bootstrap polling), and print a `DEAPTH_GATEWAY_GRANT <json>` line to stdout for observability.
   * The server listener keeps the process alive; the returned handle can be closed (for tests).
   */
  async serveWs(options: { host?: string; port?: number; grantFile?: string; tls?: { cert: string | Buffer; key: string | Buffer } } = {}): Promise<{ port: number; url: string; close: () => Promise<void> }> {
    const wsHost = options.host ?? '127.0.0.1'
    let tls = options.tls
    if (!tls && process.env.DEAPTH_WS_TLS_CERT && process.env.DEAPTH_WS_TLS_KEY) {
      try { tls = { cert: readFileSync(process.env.DEAPTH_WS_TLS_CERT), key: readFileSync(process.env.DEAPTH_WS_TLS_KEY) } } catch { /* fallthrough */ }
    }
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(wsHost) && !tls) {
      throw new Error('non-loopback gateway WebSocket requires TLS/WSS (set DEAPTH_WS_TLS_CERT/DEAPTH_WS_TLS_KEY or pass tls)')
    }
    this.acquireGatewayLock()
    this.appLog.info('gateway.serve_ws_start', { component: 'gateway', transport: 'ws', host: options.host ?? '127.0.0.1' })
    const ticket = randomBytes(32).toString('base64url')
    const protocol = GATEWAY_WS_PROTOCOL
    const ticketSubprotocol = GATEWAY_WS_TICKET_PREFIX + ticket
    const ttlRaw = Number(process.env.DEAPTH_WS_TICKET_TTL_SECONDS ?? 0)
    const ttlSeconds = Number.isFinite(ttlRaw) && ttlRaw > 0 ? ttlRaw : 0
    this.wsTicketRevoked = false
    this.wsTicketExpiresAt = ttlSeconds > 0 ? Date.now() + ttlSeconds * 1000 : 0
    const ticketActive = (): boolean => !this.wsTicketRevoked && (this.wsTicketExpiresAt === 0 || Date.now() < this.wsTicketExpiresAt)
    const instanceId = this.replayEpoch

    const handle = await startWsServer({
      host: options.host ?? '127.0.0.1',
      port: options.port ?? 0,
      path: '/ws',
      protocol,
      ticket: ticketSubprotocol,
      validateTicket: (requested) => {
        if (ticketActive() && requested.includes(ticketSubprotocol)) return true
        for (const t of requested) if (t.startsWith(GATEWAY_WS_TICKET_PREFIX) && this.resolveDynamicToken(t)) return true
        return false
      },
      ...(tls ? { tls } : {}),
      connectHandler: (req, socket, head) => this.handlePreviewConnect(req, socket, head),
      // P0-12 minimal media channel: GET /artifact?path=<abs>, ticket auth + only real files under workspace/states cache are allowed.
      httpHandler: (req, res) => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (u.pathname.startsWith('/preview-proxy/')) { if (this.handlePreviewProxyHttp(req, res, u)) return }
        if (u.pathname !== '/artifact') { res.statusCode = 404; res.end('not found'); return }
        if (req.method !== 'GET' && req.method !== 'HEAD') { res.statusCode = 405; res.end('method not allowed'); return }
        const provided = String(req.headers['x-deapth-ticket'] ?? u.searchParams.get('ticket') ?? '')
        const staticOk = ticketActive() && (provided === ticket || provided === ticketSubprotocol)
        const dyn = staticOk ? null : this.resolveDynamicToken(provided)
        if (!staticOk && !dyn) { res.statusCode = 401; res.end('unauthorized'); return }
        if (dyn && !dyn.scopes.includes('*') && !dyn.scopes.includes('artifact') && !dyn.scopes.includes('read')) { res.statusCode = 403; res.end('forbidden: client scope artifact|read is required'); return }
        const clientIdHeader = String(req.headers['x-deapth-client-id'] ?? '')
        if (clientIdHeader) {
          const info = [...this.wsClientInfo.values()].find((c) => String(c.client_id ?? '') === clientIdHeader)
          const scopes = Array.isArray(info?.scopes) ? info!.scopes as string[] : null
          if (scopes && !scopes.includes('*') && !scopes.includes('artifact') && !scopes.includes('read')) { res.statusCode = 403; res.end('forbidden: client scope artifact|read is required'); return }
        }
        const raw = u.searchParams.get('path') ?? ''
        if (!raw || raw.includes('\0')) { res.statusCode = 400; res.end('bad path'); return }
        let abs: string
        try { abs = realpathSync(raw) } catch { res.statusCode = 404; res.end('not found'); return }
        const roots = this.previewAllowedRoots(true)
        if (!roots.some((root) => abs === root || abs.startsWith(root + '/'))) { res.statusCode = 403; res.end('forbidden: path outside allowed preview roots'); return }
        let st
        try { st = statSync(abs) } catch { res.statusCode = 404; res.end('not found'); return }
        if (!st.isFile()) { res.statusCode = 400; res.end('not a file'); return }
        const ext = abs.toLowerCase().split('.').pop() ?? ''
        const mime2: Record<string, string> = {
      png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
      pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', md: 'text/markdown; charset=utf-8',
      json: 'application/json', jsonl: 'application/json', csv: 'text/csv; charset=utf-8', tsv: 'text/tab-separated-values; charset=utf-8',
      yaml: 'text/yaml; charset=utf-8', yml: 'text/yaml; charset=utf-8', toml: 'text/plain; charset=utf-8', ini: 'text/plain; charset=utf-8',
      log: 'text/plain; charset=utf-8', xml: 'application/xml', html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8',
      css: 'text/css; charset=utf-8', scss: 'text/plain; charset=utf-8', less: 'text/plain; charset=utf-8',
      js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', cjs: 'text/javascript; charset=utf-8',
      ts: 'text/typescript; charset=utf-8', tsx: 'text/typescript; charset=utf-8', jsx: 'text/javascript; charset=utf-8',
      py: 'text/x-python; charset=utf-8', rb: 'text/plain; charset=utf-8', go: 'text/plain; charset=utf-8', rs: 'text/plain; charset=utf-8',
      java: 'text/plain; charset=utf-8', kt: 'text/plain; charset=utf-8', swift: 'text/plain; charset=utf-8', c: 'text/plain; charset=utf-8',
      h: 'text/plain; charset=utf-8', cc: 'text/plain; charset=utf-8', cpp: 'text/plain; charset=utf-8', hpp: 'text/plain; charset=utf-8',
      cs: 'text/plain; charset=utf-8', php: 'text/plain; charset=utf-8', sh: 'text/x-shellscript; charset=utf-8', bash: 'text/x-shellscript; charset=utf-8',
      zsh: 'text/x-shellscript; charset=utf-8', sql: 'text/plain; charset=utf-8', vue: 'text/plain; charset=utf-8', svelte: 'text/plain; charset=utf-8',
      diff: 'text/plain; charset=utf-8', patch: 'text/plain; charset=utf-8', env: 'text/plain; charset=utf-8', lock: 'text/plain; charset=utf-8',
      mp3: 'audio/mpeg', wav: 'audio/wav', mp4: 'video/mp4', svg: 'image/svg+xml',
    }
        res.setHeader('Content-Type', mime2[ext] ?? 'application/octet-stream')
        res.setHeader('Content-Length', String(st.size))
        res.setHeader('Cache-Control', 'no-store')
        if (req.method === 'HEAD') { res.end(); return }
        const stream = createReadStream(abs)
        stream.on('error', () => { try { res.statusCode = 500; res.end('read error') } catch { /* ignore */ } })
        stream.pipe(res)
      },
      onConnection: (socket, meta) => {
        // Multi-client: add to the set; the first handshake frame sends gateway.ready only to the new connection (events broadcast to all connections).
        this.wsSocket = socket
        try {
          for (const tk of meta?.tickets ?? []) {
            const dyn = this.resolveDynamicToken(tk)
            if (dyn) {
              this.wsClientInfo.set(socket, { client_id: dyn.client_id, scopes: dyn.scopes, token: dyn.token, connected_at: Date.now() })
              break
            }
          }
        } catch { /* ignore */ }
        this.wsSockets.add(socket)
        this.appLog.info('gateway.ws_client_connected', { component: 'gateway.ws' })
        this.sink = () => {}
        try {
          socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { type: 'gateway.ready', replay_epoch: this.replayEpoch, payload: this.readyPayload() } }))
        } catch { /* peer already disconnected */ }
        this.sendPendingSnapshotTo(socket)
      },
      onFrame: (socket, text) => {
        let req: RpcRequest | null = null
        try {
          req = JSON.parse(text) as RpcRequest
        } catch {
          req = null
        }
        if (!req || typeof req.method !== 'string') {
          this.respondError(req, -32600, 'invalid request: expected a JSON-RPC method call')
          return
        }
        ;(req as unknown as { __wsSocket?: WsSocket }).__wsSocket = socket
        void this.dispatch(req).catch((error) => {
          this.respondError(req, -32603, String((error as Error)?.message ?? error))
        })
      },
      onBinary: (socket, data) => {
        const uploadId = this.wsUploadBySocket.get(socket)
        if (!uploadId) return
        const up = this.artifactUploads.get(uploadId)
        if (!up) { this.wsUploadBySocket.delete(socket); return }
        if (up.received + data.length > up.maxBytes) {
          try { socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { type: 'error', payload: { message: `upload exceeds max_bytes (${up.maxBytes})`, upload_id: uploadId } } })) } catch { /* ignore */ }
          return
        }
        try {
          appendFileSync(up.temp, data)
          up.received += data.length
          this.emitEvent('artifact.upload.progress', { upload_id: uploadId, received: up.received, total: up.maxBytes }, up.sessionId || undefined)
        } catch { /* ignore */ }
      },
      onClose: (socket) => {
        this.wsSockets.delete(socket)
        this.wsClientInfo.delete(socket)
        this.wsSubscriptions.delete(socket)
        const upId = this.wsUploadBySocket.get(socket)
        if (upId) { this.wsUploadBySocket.delete(socket); const up = this.artifactUploads.get(upId); if (up) { this.artifactUploads.delete(upId); try { rmSync(up.temp, { force: true }) } catch { /* ignore */ } } }
        if (this.wsSocket === socket) this.wsSocket = undefined
        if (this.wsSockets.size === 0) this.sink = () => {}
      }
    })

    const grant = {
      url: handle.url,
      protocols: [protocol, ticketSubprotocol],
      profile_id: this.currentProfileId(),
      instance_id: instanceId,
    }

    if (options.grantFile) {
      const tmp = `${options.grantFile}.tmp`
      writeFileSync(tmp, JSON.stringify(grant) + '\n')
      renameSync(tmp, options.grantFile)
    }
    // Registry of running gateways (for CLI `--gateway auto` / `deapth gateway attach|status` discovery; 0600 so only the owner can read)
    const runtimeFile = join(process.env.DEAPTH_HOME ?? join(homedir(), '.deapth'), 'gateway', 'runtime.json')
    try {
      mkdirSyncBoot(join(process.env.DEAPTH_HOME ?? join(homedir(), '.deapth'), 'gateway'))
      writeFileSync(runtimeFile, JSON.stringify({ ...grant, pid: process.pid, startedAt: Date.now(), app_version: DEAPTH_APP_VERSION }), { encoding: 'utf8', mode: 0o600 })
    } catch { /* registry failure does not affect the gateway */ }
    process.stdout.write(`DEAPTH_GATEWAY_GRANT ${JSON.stringify(grant)}\n`)
    this.scheduleQueueDrainAll()

    return {
      port: handle.port,
      url: handle.url,
      close: async () => {
        try {
          const doc = JSON.parse(readFileSync(runtimeFile, 'utf8')) as { pid?: number }
          if (doc.pid === process.pid) rmSyncSafe(runtimeFile)
        } catch { /* ignore */ }
        try { this.gatewayLockRelease?.() } catch { /* ignore */ }
        this.gatewayLockRelease = undefined
        await handle.close()
      },
    }
  }
}

export default GatewayService

declare module '@deapth/cordis' {
  interface Context {
    gateway: GatewayService
  }
}
