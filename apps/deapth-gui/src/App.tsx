import { Fragment, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import logoUrl from '../../../assets/logo.svg?url'
import { gw } from './gateway-client'
import type { GatewayEvent } from './gateway'
import type { ThemeId, SessionRow, WorkspaceRow, PendingApproval, PendingClarify, SlashItem, ChatMsg, TraceEv, Activity } from './model'
import { fmtTime, fmtDur, fmtSize, fmtDateTime, fmtTok, fmtSessionTime, fmtTokShort } from './lib/format'
import { MdText, LinkChip, FileChip, pathLabel } from './components/MdText'
import { normalizeTrace, traceKindLabel } from './lib/trace'
import { IconSettings, IconCopy, IconTrace, IconPreview, IconFilter, IconThink, IconTool, IconRefresh, IconAgent, IconExport, IconSend, IconStop, ToolIcon } from './components/Icons'
import { ComposerMenus, REASONING_LEVELS, type ComposerMenu } from './components/ComposerMenus'
import { SettingsForm, type SettingField } from './components/SettingsForm'
import { t, WORKING_PHRASES, type Lang } from './i18n'
import { useShortcuts, type ShortcutHandlers } from './shortcuts/useShortcuts'
import { ShortcutSettings } from './shortcuts/ShortcutSettings'
import { detectOs, formatCombo, type OsKind } from './shortcuts/combos'
import { SHORTCUT_ACTIONS } from './shortcuts/registry'
import { combosForAction, loadKeybindOverrides, sanitizeOverrides, saveKeybindOverrides, type KeybindOverrides } from './shortcuts/store'



const ChatIcon = ({ size = 12 }: { size?: number }) => (
  <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" /></svg>
)
const CODE_LANG_BY_EXT: Record<string, string> = { ts: 'ts', tsx: 'tsx', js: 'js', jsx: 'jsx', mjs: 'js', cjs: 'js', py: 'python', rb: 'ruby', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', swift: 'swift', c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', hpp: 'cpp', cs: 'csharp', php: 'php', sh: 'bash', bash: 'bash', zsh: 'zsh', sql: 'sql', css: 'css', scss: 'scss', less: 'less', vue: 'vue', svelte: 'svelte', yml: 'yaml', yaml: 'yaml', toml: 'toml', json: 'json', jsonl: 'json', xml: 'xml', html: 'html', htm: 'html', diff: 'diff', patch: 'diff' }
function codeFence(name: string, content: string): string {
  if (/truncated:/.test(content)) return ''
  const m = name.toLowerCase().match(/\.([a-z0-9]+)$/)
  const lang = m ? CODE_LANG_BY_EXT[m[1]] ?? '' : ''
  if (!lang) return ''
  const fence = '`'.repeat(3)
  return `${fence}${lang}\n${content}\n${fence}`
}
function buildRestoredMessages(raw: any[]): ChatMsg[] {
  const out: ChatMsg[] = []
  let pendingTools: Array<{ name: string; status: string; output?: string; durationMs?: number; parallel?: boolean }> = []
  let pendingThinking = ''
  let pendingThinkingMs = 0
  let pendingInterims: string[] = []
  let pendingSteps: Array<{ kind: string; name?: string; text?: string; output?: string; status?: string; durationMs?: number; parallel?: boolean }> = []
  let turnStartTs: number | undefined
  const normTs = (v: any): number | undefined => { const n = Number(v); if (!Number.isFinite(n) || n <= 0) return undefined; return n < 1e12 ? n * 1000 : n }
  const textOf = (m: any) => typeof m?.text === 'string' ? m.text : typeof m?.content === 'string' ? m.content : Array.isArray(m?.content) ? m.content.map((b: any) => b?.text ?? '').join('') : String(m?.text ?? m?.content ?? '')
  for (const row of Array.isArray(raw) ? raw : []) {
    let m: any = row
    if (m?.display_row === true) {
      // Rows persisted by the TUI display snapshot (Msg shape): normalise into the transcript shape handled below.
      if (m.kind === 'trail') {
        for (const line of (Array.isArray(m.tools) ? m.tools : [])) {
          const nm = String(line).replace(/^[^A-Za-z0-9_]+/, '').split(/[\s(:]/)[0] || 'tool'
          pendingTools.push({ name: nm, status: 'done', output: String(line) })
          pendingSteps.push({ kind: 'tool', name: nm, output: String(line), status: 'done' })
        }
        continue
      }
      if (m.kind === 'intro' || m.kind === 'panel' || m.kind === 'slash' || m.kind === 'event' || m.kind === 'image' || m.kind === 'diff') continue
      if (m.role === 'user') {
        const chips: string[] = []
        for (const pt of (Array.isArray(m.pastes) ? m.pastes : [])) {
          const lines = Number(pt?.lineCount ?? pt?.lines ?? 0)
          chips.push(`[Pasted text #${Number(pt?.index ?? 0)}: ${Number.isFinite(lines) ? lines : 0} lines → ${String(pt?.path ?? '')}]`)
        }
        const txt = [String(m.text ?? ''), ...chips].filter(Boolean).join('\n')
        const imgs = Array.isArray(m.images) ? m.images.map(String).filter(Boolean) : []
        out.push({ role: 'user', text: txt, ...(imgs.length ? { attachments: imgs } : {}) })
        turnStartTs = normTs(m.createdAt); pendingTools = []; pendingThinking = ''; pendingThinkingMs = 0; pendingInterims = []; pendingSteps = []
        continue
      }
      m = { role: m.role === 'assistant' ? 'assistant' : 'assistant',
        content: String(m.text ?? ''), timestamp: typeof m.createdAt === 'number' ? m.createdAt : undefined,
        ...(m.thinking ? { thinking: m.thinking } : {}), ...(m.interim === true ? { interim: true } : {}),
        ...(m.usage ? { usage: m.usage } : {}), ...(m.interim === true ? { tool_calls: [{}] } : {}) }
    }
    if (m?.role === 'tool') {
      const tOut = String(m.content ?? '').slice(0, 4000); const tName = String(m.name ?? 'tool'); const tStatus = m.is_error === true ? 'error' : 'done'; const tMs = typeof m.duration_ms === 'number' ? m.duration_ms : undefined; const tPar = m.parallel === true
      pendingTools.push({ name: tName, status: tStatus, output: tOut, ...(tMs != null ? { durationMs: tMs } : {}), ...(tPar ? { parallel: true } : {}) })
      pendingSteps.push({ kind: 'tool', name: tName, output: tOut, status: tStatus, ...(tMs != null ? { durationMs: tMs } : {}), ...(tPar ? { parallel: true } : {}) })
      continue
    }
    if (m?.role === 'assistant') {
      const text = textOf(m)
      const thinking = [pendingThinking, String(m.thinking ?? '')].filter(Boolean).join('\n').trim()
      const thoughtMs = pendingThinkingMs + (typeof m.thinking_ms === 'number' ? m.thinking_ms : 0)
      const isInterim = m.interim === true || (Array.isArray(m.tool_calls) && m.tool_calls.length > 0)
      if (isInterim) {
        if (thinking) pendingSteps.push({ kind: 'thinking', text: thinking, durationMs: thoughtMs })
        pendingThinking = ''; pendingThinkingMs = 0
        if (text.trim()) { pendingInterims.push(text.trim()); pendingSteps.push({ kind: 'interim', text: text.trim() }) }
        continue
      }
      if (!text.trim()) { if (thinking) { pendingThinking = thinking; pendingThinkingMs = thoughtMs } continue }
      if (thinking) pendingSteps.push({ kind: 'thinking', text: thinking, durationMs: thoughtMs })
      const ru = (m.usage && typeof m.usage === 'object') ? m.usage as Record<string, any> : {}
      const lastCallMs = typeof m.duration_ms === 'number' ? m.duration_ms : (typeof ru.duration_ms === 'number' ? ru.duration_ms : undefined)
      const finTs = normTs(m.timestamp)
      const sinceUser = turnStartTs && finTs ? (finTs + (lastCallMs ?? 0) - turnStartTs) : undefined
      const duration = sinceUser != null && sinceUser > 0 ? sinceUser : lastCallMs
      const toolList = pendingTools
      const totalTools = toolList.length || Number(ru.tool_calls ?? 0)
      const interims = pendingInterims.slice()
      const steps = pendingSteps.slice()
      const summary = (thinking || interims.length > 0 || steps.length > 0 || duration != null) ? { workedMs: duration ?? 0, thoughtMs, tools: totalTools, ...(thinking ? { thinking } : {}), ...(interims.length ? { interims } : {}), ...(steps.length ? { steps } : {}), ...(toolList.length ? { toolList } : {}) } : undefined
      const rawTs = typeof m.timestamp === 'number' ? m.timestamp : typeof m.createdAt === 'number' ? m.createdAt : undefined
      const ts = rawTs != null && rawTs < 1e12 ? rawTs * 1000 : rawTs
      out.push({ role: 'assistant', text, ...(ts != null ? { ts } : {}), ...(summary ? { summary } : {}), usage: { tookMs: duration, tools: totalTools, ...(ru.firstTokenMs != null || ru.first_token_ms != null ? { firstTokMs: Number(ru.firstTokenMs ?? ru.first_token_ms) } : {}), ...(ru.inputTokens != null || ru.input != null ? { input: Number(ru.inputTokens ?? ru.input) } : {}), ...(ru.outputTokens != null || ru.output != null ? { output: Number(ru.outputTokens ?? ru.output) } : {}), ...(ru.cacheReadTokens != null || ru.cache_read != null ? { cache: Number(ru.cacheReadTokens ?? ru.cache_read) } : {}) } })
      pendingTools = []; pendingThinking = ''; pendingThinkingMs = 0; pendingInterims = []; pendingSteps = []; turnStartTs = undefined
      continue
    }
    if (m?.role === 'user') {
      const text = textOf(m)
      if (text.trim() && (pendingTools.length > 0 || pendingSteps.length > 0 || pendingInterims.length > 0)) {
        pendingSteps.push({ kind: 'steer', name: 'You', text: text.trim() })
        continue
      }
      if (text.trim()) out.push({ role: 'user', text })
      turnStartTs = normTs(m.timestamp)
      pendingTools = []; pendingThinking = ''; pendingThinkingMs = 0; pendingInterims = []; pendingSteps = []
    }
  }
  return out
}

const interruptedText = (partial: string) => (partial ? `${partial}\n\n*[interrupted]*` : '*[interrupted]*')

/** Reference lines appended by the composer/gateway: `[Pasted text #N: X lines → path]` and `[Attached file: name → path]`. */
const PASTE_REF_RE = /\[Pasted text #(\d+): (\d+) lines → ([^\]\n]+)\]|\[Attached file: ([^\]\n]+?) → ([^\]\n]+)\]|\[Pasted #(\d+)\]/g
type UserMsgPart =
  | { kind: 'text'; text: string }
  | { kind: 'paste'; id: number; lines: number; path: string }
  | { kind: 'file'; name: string; path: string }
/** Split a user message into plain text + paste/attachment reference chips (Hermes-style). */
function parseUserMessage(text: string): UserMsgPart[] {
  if (!text.includes('[Pasted text #') && !text.includes('[Attached file:') && !/\[Pasted #\d+\]/.test(text)) return [{ kind: 'text', text }]
  const out: UserMsgPart[] = []
  let last = 0
  const re = new RegExp(PASTE_REF_RE.source, 'g')
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    const before = text.slice(last, m.index).replace(/\n+$/, '')
    if (before.trim()) out.push({ kind: 'text', text: before })
    if (m[1] !== undefined) out.push({ kind: 'paste', id: Number(m[1]), lines: Number(m[2]), path: String(m[3]).trim() })
    else if (m[6] !== undefined) out.push({ kind: 'paste', id: Number(m[6]), lines: 0, path: '' })
    else out.push({ kind: 'file', name: String(m[4]).trim(), path: String(m[5]).trim() })
    last = m.index + m[0].length
    while (text[last] === '\n') last += 1
  }
  const rest = text.slice(last)
  if (rest.trim()) out.push({ kind: 'text', text: rest })
  return out
}

/** User message bubble content: plain text + paste-reference / attachment chips. */
function UserBubble({ msg, onOpen }: { msg: ChatMsg; onOpen: (label: string, path: string) => void }) {
  const parts = parseUserMessage(msg.text)
  const attachments = msg.attachments ?? []
  if (parts.length === 1 && parts[0].kind === 'text' && attachments.length === 0) return <>{msg.text}</>
  return (
    <>
      {parts.map((p, j) => p.kind === 'text'
        ? <span key={j}>{p.text}</span>
        : p.kind === 'paste'
          ? <button type="button" className="msg-paste-chip" key={j} title={p.path || 'pasted text'} onClick={() => { if (p.path) onOpen(`Pasted text #${p.id}`, p.path) }}>📋 <span className="ellipsis">Pasted #{p.id}{p.lines ? ` · ${p.lines} lines` : ''}</span></button>
          : <button type="button" className="msg-paste-chip" key={j} title={p.path} onClick={() => onOpen(p.name, p.path)}>📎 <span className="ellipsis">{p.name}</span></button>)}
      {attachments.length > 0 && <span className="msg-att-row">{attachments.map((f, k) => <span key={k} className="msg-paste-chip att" title={f}>📎 <span className="ellipsis">{String(f).split('/').pop()}</span></span>)}</span>}
    </>
  )
}

type PreviewTab = 'trace' | 'browser' | 'files' | 'artifacts'
interface SessionPreviewState { inspectorOpen?: boolean; inspTab?: PreviewTab; browserUrl?: string; browserInput?: string; preview?: { name: string; path: string; mime?: string } }
interface WbBounds { x: number; y: number; w: number; h: number }
const clampWbBounds = (b: WbBounds): WbBounds => {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280; const vh = typeof window !== 'undefined' ? window.innerHeight : 900
  const w = Math.min(Math.max(700, b.w), Math.max(700, vw - 24)); const h = Math.min(Math.max(500, b.h), Math.max(500, vh - 24))
  const x = Math.min(Math.max(0, b.x), Math.max(0, vw - w)); const y = Math.min(Math.max(0, b.y), Math.max(0, vh - h))
  return { x, y, w, h }
}
const defaultWbBounds = (): WbBounds => { const vw = window.innerWidth, vh = window.innerHeight; const w = Math.min(1220, Math.max(700, vw - 64)); const h = Math.min(860, Math.max(520, vh - 64)); return { x: Math.max(0, (vw - w) / 2), y: Math.max(0, (vh - h) / 2), w, h } }
const loadWbBounds = (): WbBounds => { try { const raw = localStorage.getItem('deapth.wbBounds'); if (raw) { const b = JSON.parse(raw); if (b && ['x','y','w','h'].every(k => Number.isFinite(Number(b[k])))) return clampWbBounds({ x: Number(b.x), y: Number(b.y), w: Number(b.w), h: Number(b.h) }) } } catch { /* ignore */ } return defaultWbBounds() }
const PREVIEW_STORE_KEY = 'deapth.previewBySession'
const loadPreviewStore = (): Record<string, SessionPreviewState> => { try { const d = JSON.parse(localStorage.getItem(PREVIEW_STORE_KEY) || '{}'); return d && typeof d === 'object' ? d as Record<string, SessionPreviewState> : {} } catch { return {} } }
const savePreviewEntry = (sid: string, state: SessionPreviewState) => { try { const all = loadPreviewStore(); all[sid] = state; const keys = Object.keys(all); if (keys.length > 100) for (const k of keys.slice(0, keys.length - 100)) delete all[k]; localStorage.setItem(PREVIEW_STORE_KEY, JSON.stringify(all)) } catch { /* ignore */ } }


const VOICE_PROVIDER_PRESETS_FRONT: Record<string, { base: string; stt: string; tts: string; voice: string; keyEnv: string }> = {
  openai: { base: 'https://api.openai.com/v1', stt: 'whisper-1', tts: 'gpt-4o-mini-tts', voice: 'alloy', keyEnv: 'OPENAI_API_KEY' },
  groq: { base: 'https://api.groq.com/openai/v1', stt: 'whisper-large-v3-turbo', tts: 'playai-tts', voice: 'Fritz-PlayAI', keyEnv: 'GROQ_API_KEY' },
  siliconflow: { base: 'https://api.siliconflow.cn/v1', stt: 'FunAudioLLM/SenseVoiceSmall', tts: 'FunAudioLLM/CosyVoice2-0.5B', voice: 'FunAudioLLM/CosyVoice2-0.5B', keyEnv: 'SILICONFLOW_API_KEY' },
  dashscope: { base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', stt: 'qwen3-asr-flash', tts: 'qwen-tts', voice: 'Cherry', keyEnv: 'DASHSCOPE_API_KEY' },
}
const VOICE_PROVIDER_OPTIONS = [
  { value: 'local', label: 'Local CLI (whisper / say / espeak)' },
  { value: 'openai', label: 'OpenAI (Whisper / gpt-4o-mini-tts)' },
  { value: 'groq', label: 'Groq (whisper-large-v3-turbo / playai-tts)' },
  { value: 'siliconflow', label: 'SiliconFlow (SenseVoice / CosyVoice)' },
  { value: 'dashscope', label: 'DashScope / 阿里百炼 (qwen-asr / qwen-tts)' },
  { value: 'custom', label: 'Custom OpenAI-compatible endpoint' },
]
const VOICE_FIELDS: SettingField[] = [
  { path: 'voice.mode', label: 'Voice mode', help: 'Default voice interaction mode for new sessions', type: 'select', options: [{ value: 'off', label: 'off' }, { value: 'on', label: 'on' }, { value: 'all', label: 'all' }, { value: 'voice_only', label: 'voice_only' }], defaultValue: 'off' },
  { path: 'voice.stt_provider', label: 'Speech-to-text provider', help: 'Used by composer microphone / voice.transcribe', type: 'select', options: VOICE_PROVIDER_OPTIONS, defaultValue: 'local' },
  { path: 'voice.stt_model', label: 'STT model', help: 'e.g. tiny/base (whisper CLI) or whisper-1 / whisper-large-v3-turbo', type: 'text', placeholder: 'tiny' },
  { path: 'voice.stt_base_url', label: 'STT base URL', help: 'OpenAI-compatible endpoint for transcription', type: 'text', placeholder: 'https://api.openai.com/v1', wide: true },
  { path: 'voice.stt_key_env', label: 'STT key env var', help: 'Secret name in Secrets & Env holding the API key', type: 'text', placeholder: 'OPENAI_API_KEY' },
  { path: 'voice.stt_language', label: 'STT language', help: 'auto / zh / en …', type: 'text', placeholder: 'auto' },
  { path: 'voice.tts_provider', label: 'Text-to-speech provider', help: 'Used by voice.tts / speak', type: 'select', options: VOICE_PROVIDER_OPTIONS, defaultValue: 'local' },
  { path: 'voice.tts_model', label: 'TTS model', help: 'e.g. gpt-4o-mini-tts / playai-tts / qwen-tts', type: 'text' },
  { path: 'voice.tts_voice', label: 'TTS voice', help: 'Provider voice id, e.g. alloy / Cherry / Fritz-PlayAI', type: 'text' },
  { path: 'voice.tts_base_url', label: 'TTS base URL', help: 'OpenAI-compatible endpoint for /audio/speech', type: 'text', placeholder: 'https://api.openai.com/v1', wide: true },
  { path: 'voice.tts_key_env', label: 'TTS key env var', help: 'Secret name in Secrets & Env holding the API key', type: 'text', placeholder: 'OPENAI_API_KEY' },
]
const MODEL_FIELDS: SettingField[] = [
  { path: 'model.provider', label: 'Provider', help: 'Provider ID from config.yaml model.providers', type: 'text', placeholder: 'e.g. deepseek' },
  { path: 'model.model', label: 'Model', help: 'Model ID sent to the provider', type: 'text', placeholder: 'e.g. deepseek-flash' },
  { path: 'model.reasoning_effort', label: 'Reasoning effort', help: 'Default reasoning effort for new turns', type: 'select', options: REASONING_LEVELS.map(v => ({ value: v, label: v })), defaultValue: 'medium' },
  { path: 'model.base_url', label: 'Base URL', help: 'OpenAI-compatible endpoint for the main provider', type: 'text', placeholder: 'https://api.openai.com/v1', wide: true },
  { path: 'model.key_env', label: 'Key env var', help: 'Environment variable holding the API key', type: 'text', placeholder: 'e.g. DEEPSEEK_API_KEY' },
  { path: 'model.temperature', label: 'Temperature', help: 'Sampling temperature (empty = model default)', type: 'number', min: 0, max: 2, step: 0.1 },
  { path: 'model.top_p', label: 'Top P', help: 'Nucleus sampling (empty = model default)', type: 'number', min: 0, max: 1, step: 0.05 },
  { path: 'model.max_tokens', label: 'Max output tokens', help: 'Output token cap', type: 'number', min: 1, max: 200000, step: 256 },
  { path: 'model.context_length', label: 'Context length', help: 'Context window in tokens (used by status bar)', type: 'number', min: 1024, max: 10000000, step: 1024 },
]
const SKILLS_FIELDS: SettingField[] = [
  { path: 'skills.write_approval', label: 'Write approval', help: 'Ask before agent writes/patches skills', type: 'bool', defaultValue: false },
  { path: 'skills.ledger', label: 'Skill usage ledger', help: 'Record skill runs for recall', type: 'bool', defaultValue: true },
  { path: 'skills.project_discovery', label: 'Project discovery', help: 'Discover project-local skills', type: 'bool', defaultValue: true },
  { path: 'skills.create_dir', label: 'Create directory', help: 'Directory for newly created skills', type: 'text', placeholder: '~/.deapth/skills', wide: true },
  { path: 'skills.auto_load', label: 'Auto-load skills', help: 'Comma-separated skill IDs always loaded', type: 'csv', wide: true, placeholder: 'skill-a, skill-b' },
]
const MCP_FIELDS: SettingField[] = [
  { path: 'mcp.discovery_timeout', label: 'Discovery / probe timeout (s)', help: 'tools/list probe timeout (seconds, default 10)', type: 'number', min: 1, max: 120, defaultValue: 10 },
  { path: 'mcp.connect_timeout', label: 'Connection timeout (s)', help: 'initialize handshake timeout (seconds, default 30)', type: 'number', min: 1, max: 300, defaultValue: 30 },
  { path: 'mcp.call_timeout', label: 'Tool call timeout (s)', help: 'tools/call timeout (seconds; default follows connection timeout)', type: 'number', min: 1, max: 600 },
  { path: 'mcp.retry_attempts', label: 'Retry attempts', help: 'Retries on connect/probe failure (default 0)', type: 'number', min: 0, max: 10, defaultValue: 0 },
  { path: 'mcp.retry_delay_ms', label: 'Retry delay (ms)', help: 'Delay between retries (default 500)', type: 'number', min: 0, max: 60000, step: 100, defaultValue: 500 },
]
const MEMORY_FIELDS: SettingField[] = [
  { path: 'memory.mode', label: 'Memory mode', help: 'standard = deterministic summaries; advanced = richer extraction', type: 'select', options: [{ value: 'standard', label: 'standard' }, { value: 'simple', label: 'simple' }, { value: 'advanced', label: 'advanced' }], defaultValue: 'standard' },
  { path: 'memory.entry_max_chars', label: 'Entry max chars', help: 'Per-entry char limit (0 = unlimited)', type: 'number', min: 0, max: 10000, defaultValue: 1000 },
  { path: 'memory.archive_enabled', label: 'Archive on cleanup', help: 'Keep archived entries in memory-archive.jsonl', type: 'bool', defaultValue: true },
  { path: 'memory.transient.enabled', label: 'Transient memory', help: 'Allow short-lived memory layer', type: 'bool', defaultValue: true },
  { path: 'memory.transient.ttl_days', label: 'Transient TTL (days)', type: 'number', min: 1, max: 365, defaultValue: 7 },
]
const AGENT_CORE_FIELDS: SettingField[] = [
  { path: 'agent.max_turns', label: 'Max model calls per turn', help: 'Hard cap on LLM calls per user turn (500 default)', type: 'number', min: 1, max: 5000, defaultValue: 500 },
  { path: 'agent.max_iterations', label: 'Max tool iterations', help: 'Tool-round iteration budget per turn (optional; empty = unlimited)', type: 'number', min: 0, max: 5000 },
  { path: 'llm.max_retries', label: 'API retry attempts', help: 'Retries per model call (default 3)', type: 'number', min: 1, max: 20, defaultValue: 3 },
  { path: 'agent.auto_recovery_cycles', label: 'Reconnect recovery cycles', help: 'Automatic recovery cycles after repeated provider failures (default 5)', type: 'number', min: 0, max: 50, defaultValue: 5 },
  { path: 'llm.retry_base_delay_ms', label: 'Retry base delay (ms)', help: 'Exponential backoff base delay (default 2000)', type: 'number', min: 100, max: 60000, step: 100, defaultValue: 2000 },
  { path: 'llm.retry_max_delay_ms', label: 'Retry max delay (ms)', help: 'Exponential backoff cap (default 60000)', type: 'number', min: 1000, max: 600000, step: 1000, defaultValue: 60000 },
  { path: 'llm.streaming_idle_timeout_seconds', label: 'Idle timeout (s)', help: 'Wait for first token / stall timeout; 0 disables (default 120)', type: 'number', min: 0, max: 3600, defaultValue: 120 },
  { path: 'llm.api_timeout_seconds', label: 'Max request timeout (s)', help: 'Hard fallback total timeout per model request; 0 disables (default 300)', type: 'number', min: 0, max: 7200, defaultValue: 300 },
  { path: 'agent.verify_on_stop', label: 'Verify on stop', help: 'Run verification before finishing a turn', type: 'bool', defaultValue: false },
]
const AGENTS_FIELDS: SettingField[] = [
  { path: 'delegation.max_concurrent_children', label: 'Max concurrent subagents', type: 'number', min: 1, max: 50, defaultValue: 10 },
  { path: 'delegation.max_iterations', label: 'Max iterations per turn', help: '0 / empty = unlimited', type: 'number', min: 0, max: 1000, defaultValue: 0 },
  { path: 'delegation.child_timeout_seconds', label: 'Child timeout (seconds)', help: 'Inactivity timeout; 0 disables', type: 'number', min: 0, max: 7200, defaultValue: 1800 },
  { path: 'delegation.max_spawn_depth', label: 'Max spawn depth', help: '1 = children cannot delegate further', type: 'number', min: 1, max: 5, defaultValue: 1 },
  { path: 'delegation.oneshot_max_children', label: 'Max children per session', help: '0 = unlimited', type: 'number', min: 0, max: 100, defaultValue: 2 },
  { path: 'delegation.max_summary_chars', label: 'Summary max chars', type: 'number', min: 0, max: 100000, defaultValue: 24000 },
  { path: 'delegation.subagent_auto_approve', label: 'Auto-approve subagent tools', help: 'Non-interactive children default deny when off', type: 'bool', defaultValue: false },
  { path: 'delegation.auto_resume', label: 'Auto-resume interrupted children', type: 'bool', defaultValue: false },
]
const CRON_FIELDS: SettingField[] = [
  { path: 'cron.tick_interval_seconds', label: 'Tick interval (seconds)', type: 'number', min: 1, max: 600, defaultValue: 30 },
  { path: 'cron.catch_up_missed', label: 'Catch up missed jobs', type: 'bool', defaultValue: true },
  { path: 'cron.script_timeout_seconds', label: 'Script timeout (seconds)', type: 'number', min: 1, max: 86400, defaultValue: 300 },
  { path: 'cron.grace_min_seconds', label: 'Catch-up grace min (s)', type: 'number', min: 1, max: 3600, defaultValue: 120 },
  { path: 'cron.grace_max_seconds', label: 'Catch-up grace max (s)', type: 'number', min: 60, max: 86400, defaultValue: 7200 },
  { path: 'cron.oneshot_grace_seconds', label: 'One-shot grace (s)', type: 'number', min: 0, max: 3600, defaultValue: 120 },
]
const TOOLS_FIELDS: SettingField[] = [
  { path: 'tools.max_parallel', label: 'Max parallel tools', type: 'number', min: 1, max: 32, defaultValue: 8 },
  { path: 'tools.execution_timeout_seconds', label: 'Default tool timeout (s)', type: 'number', min: 1, max: 3600, defaultValue: 300 },
  { path: 'tools.check_fn_ttl_ms', label: 'Availability probe TTL (ms)', type: 'number', min: 1000, max: 600000, step: 1000, defaultValue: 30000 },
  { path: 'approvals.timeout', label: 'Approval timeout (s)', type: 'number', min: 5, max: 3600, defaultValue: 300 },
  { path: 'approvals.cron_mode', label: 'Unattended cron mode', type: 'select', options: [{ value: 'deny', label: 'deny' }, { value: 'approve', label: 'approve' }], defaultValue: 'deny' },
  { path: 'approvals.denial_breaker_threshold', label: 'Guardian denial breaker', help: '0 disables', type: 'number', min: 0, max: 20, defaultValue: 3 },
]
const PLUGIN_FIELDS: SettingField[] = [
  { path: 'plugins.enabled', label: 'Enabled plugins', help: 'Comma-separated plugin IDs', type: 'csv', wide: true },
  { path: 'plugins.disabled', label: 'Disabled plugins', help: 'Comma-separated plugin IDs', type: 'csv', wide: true },
  { path: 'plugins.clone_timeout_seconds', label: 'Clone timeout (s)', type: 'number', min: 5, max: 600, defaultValue: 120 },
]


/** Per-turn metrics: always shows date + took; details reveal on hover over the agent bubble,
 *  focus-within (keyboard) or when pinned via the ⋯ toggle; copy button copies the full line. */
function TurnMetrics({ ts, tools, firstTokMs, input, output, cache, onCopy }: {
  ts?: number; tools: number; firstTokMs?: number;
  input?: number; output?: number; cache?: number;
  onCopy: (text: string, label?: string) => void | Promise<void>;
}) {
  const [pinned, setPinned] = useState(false)
  const [copied, setCopied] = useState(false)
  const extra = `called ${tools} tools · first tok ${firstTokMs != null ? (firstTokMs / 1000).toFixed(1) : '—'}s · ↑ ${fmtTok(input)} · ↓ ${fmtTok(output)} · cache ${fmtTok(cache)}`
  const full = `⏱ ${fmtDateTime(ts)} · ${extra}`
  const copy = async (e: ReactMouseEvent) => {
    e.stopPropagation()
    await onCopy(full, 'Metrics copied')
    setCopied(true); setTimeout(() => setCopied(false), 1200)
  }
  return (
    <span className={`msg-metrics${pinned ? ' pinned' : ''}`}>
      <span className="msg-metrics-time">⏱ {fmtDateTime(ts)}</span>
      <button type="button" className="msg-metrics-toggle" title={pinned ? 'Unpin turn metrics' : 'Turn metrics — click to pin'} aria-label={pinned ? 'Unpin turn metrics' : 'Show turn metrics'} aria-expanded={pinned} onClick={() => setPinned(v => !v)}>
        <span aria-hidden="true">⋯</span>
      </button>
      <span className="msg-metrics-details" role="group" aria-label="Turn metrics">
        <span className="msg-metrics-extra">{extra}</span>
        <button type="button" className={`mini-action msg-metrics-copy${copied ? ' copied' : ''}`} title="Copy turn metrics" aria-label="Copy turn metrics" onClick={(e) => void copy(e)}>
          {copied ? <span aria-hidden="true" className="msg-metrics-copied">✓</span> : <IconCopy width={12} height={12} />}
        </button>
      </span>
    </span>
  )
}

export default function App() {
  const [lang, setLang] = useState<Lang>(() => (localStorage.getItem('deapth.lang') as Lang) || 'en')
  const [theme, setTheme] = useState<ThemeId>(() => (localStorage.getItem('deapth.theme') as ThemeId) || 'graphite')
  const [accent, setAccent] = useState(() => localStorage.getItem('deapth.accent') || '#ffb86b')
  const [density, setDensity] = useState<'comfortable' | 'compact'>(() => (localStorage.getItem('deapth.density') as 'comfortable' | 'compact') || 'comfortable')
  const [uiFontSize, setUiFontSize] = useState(() => Number(localStorage.getItem('deapth.uiFontSize')) || 14)
  const [chatFontSize, setChatFontSize] = useState(() => Number(localStorage.getItem('deapth.chatFontSize')) || 14)
  const [reduceMotion, setReduceMotion] = useState(() => localStorage.getItem('deapth.reduceMotion') === '1')
  const [glassEffect, setGlassEffect] = useState(() => localStorage.getItem('deapth.glass') === '1')
  const [glassBlur, setGlassBlur] = useState(() => { const n = Number(localStorage.getItem('deapth.glassBlur')); return Number.isFinite(n) && n >= 4 && n <= 32 ? n : 16 })
  const [chatBg, setChatBg] = useState<string>(() => { try { return localStorage.getItem('deapth.chatBg') || '' } catch { return '' } })
  const [chatBgMsg, setChatBgMsg] = useState('')
  const [chatBgOpacity, setChatBgOpacity] = useState(() => { const n = Number(localStorage.getItem('deapth.chatBgOpacity')); return Number.isFinite(n) && n >= 0.05 && n <= 0.95 ? n : 0.3 })
  const [reduceTransparency, setReduceTransparency] = useState(() => localStorage.getItem('deapth.reduceTransparency') === '1')
  useEffect(() => { document.documentElement.dataset.glass = glassEffect ? '1' : '0'; document.documentElement.style.setProperty('--glass-blur', `${glassBlur}px`); try { localStorage.setItem('deapth.glass', glassEffect ? '1' : '0'); localStorage.setItem('deapth.glassBlur', String(glassBlur)) } catch { /* ignore */ } }, [glassEffect, glassBlur])
  useEffect(() => { try { if (chatBg) localStorage.setItem('deapth.chatBg', chatBg); else localStorage.removeItem('deapth.chatBg'); localStorage.setItem('deapth.chatBgOpacity', String(chatBgOpacity)) } catch { /* ignore */ } }, [chatBg, chatBgOpacity])
  const chooseChatBg = async (file: File) => {
    setChatBgMsg('')
    if (!file.type.startsWith('image/')) { setChatBgMsg('Please choose an image file'); return }
    if (file.size > 8 * 1024 * 1024) { setChatBgMsg('Image too large (max 8 MB)'); return }
    try { const dataUrl = await new Promise<string>((resolve, reject) => { const fr = new FileReader(); fr.onload = () => resolve(String(fr.result || '')); fr.onerror = () => reject(new Error('failed to read image')); fr.readAsDataURL(file) }); setChatBg(dataUrl); setChatBgMsg(`Background applied: ${file.name}`) } catch (e) { setChatBgMsg(String((e as Error)?.message ?? e)) }
  }
  const [conn, setConn] = useState<'connecting' | 'connected' | 'error'>('connecting')
  const [notices, setNotices] = useState<Array<{ key: string; text: string; kind?: string; level?: string }>>([])
  const [dismissedReviews, setDismissedReviews] = useState<Set<string>>(() => { try { const a = JSON.parse(localStorage.getItem('deapth.dismissedReviews') || '[]'); return new Set(Array.isArray(a) ? a.map(String) : []) } catch { return new Set() } })
  const noticeTimersRef = useRef<Record<string, number>>({})
  const pushNotice = (key: string, text: string, extra?: { kind?: string; level?: string; ttlMs?: number }) => { if (!text) return; setNotices(prev => [...prev.filter(n => n.key !== key), { key, text, kind: extra?.kind, level: extra?.level }]); if (extra?.ttlMs) { const old = noticeTimersRef.current[key]; if (old) window.clearTimeout(old); noticeTimersRef.current[key] = window.setTimeout(() => { setNotices(prev => prev.filter(n => n.key !== key)); delete noticeTimersRef.current[key] }, extra.ttlMs) } }
  const reconnectTimerRef = useRef<number | null>(null)
  const reconnectAttemptRef = useRef(0)
  const [capNote, setCapNote] = useState('')
  const [unsupportedMethods, setUnsupportedMethods] = useState<string[]>([])
  const [configRev, setConfigRev] = useState(0)
  const [pluginsRev, setPluginsRev] = useState(0)
  const [skillsRev, setSkillsRev] = useState(0)
  const [skillsMap, setSkillsMap] = useState<Record<string, string[]>>({})
  const [skillsErr, setSkillsErr] = useState('')
  const [skillsQuery, setSkillsQuery] = useState('')
  const [skillInfo, setSkillInfo] = useState<{ name?: string; description?: string; category?: string; path?: string } | null>(null)
  const [skillEditor, setSkillEditor] = useState<{ name: string; content: string; isNew: boolean; description?: string } | null>(null)
  const [skillMsg, setSkillMsg] = useState('')
  const [skillDetails, setSkillDetails] = useState<Array<{ name: string; id: string; category: string; description?: string; frontmatterName?: string; path?: string }>>([])
  const [skillUploadCat, setSkillUploadCat] = useState('')
  const [skillUploading, setSkillUploading] = useState(false)
  const [skillMarketQuery, setSkillMarketQuery] = useState('')
  const [skillMarketLoading, setSkillMarketLoading] = useState(false)
  const [skillMarketHits, setSkillMarketHits] = useState<Array<any>>([])
  const [skillMarketErrors, setSkillMarketErrors] = useState<Array<{ source: string; error: string }>>([])
  const [skillMarketErr, setSkillMarketErr] = useState('')
  const [skillInstallKey, setSkillInstallKey] = useState('')
  const [skillInstallMode, setSkillInstallMode] = useState<'none' | 'existing' | 'new'>('none')
  const [skillInstallCat, setSkillInstallCat] = useState('')
  const [skillInstallNew, setSkillInstallNew] = useState('')
  const [skillInstallBusy, setSkillInstallBusy] = useState(false)
  const [skillInstallMsg, setSkillInstallMsg] = useState('')
  const [skillSources, setSkillSources] = useState<Array<any>>([])
  const [skillSourceErr, setSkillSourceErr] = useState('')
  const [skillSourceMsg, setSkillSourceMsg] = useState('')
  const [newSourceOpen, setNewSourceOpen] = useState(false)
  const [srcId, setSrcId] = useState('')
  const [srcName, setSrcName] = useState('')
  const [srcType, setSrcType] = useState('skillhub')
  const [srcBase, setSrcBase] = useState('')
  const [srcToken, setSrcToken] = useState('')
  const [memoryAddKind, setMemoryAddKind] = useState<'memory' | 'user' | 'transient'>('memory')
  const [memoryAddText, setMemoryAddText] = useState('')
  const [memoryEdit, setMemoryEdit] = useState<{ kind: string; oldText: string; text: string } | null>(null)
  const [memoryMsg, setMemoryMsg] = useState('')
  const [profileRename, setProfileRename] = useState<{ name: string; value: string } | null>(null)
  const [profileBusy, setProfileBusy] = useState('')
  const [wsRename, setWsRename] = useState<{ id: string; value: string } | null>(null)
  const [wsMsg, setWsMsg] = useState('')
  const [cronEditId, setCronEditId] = useState('')
  const [pluginMsg, setPluginMsg] = useState('')
  const [pluginUploading, setPluginUploading] = useState(false)
  const [pluginSearchQuery, setPluginSearchQuery] = useState('')
  const [pluginSearchLoading, setPluginSearchLoading] = useState(false)
  const [pluginSearchHits, setPluginSearchHits] = useState<Array<any>>([])
  const [pluginSearchErr, setPluginSearchErr] = useState('')
  const [pluginSearchMsg, setPluginSearchMsg] = useState('')
  const [pluginInstallingKey, setPluginInstallingKey] = useState('')
  const [modelProviders, setModelProviders] = useState<Array<any>>([])
  const [mcpServers, setMcpServers] = useState<Array<{ name: string; connected?: boolean; tools?: number; config?: any }>>([])
  const [mcpErr, setMcpErr] = useState('')
  const [mcpTest, setMcpTest] = useState<Record<string, string>>({})
  const [mcpRev, setMcpRev] = useState(0)
  const [skillsLoading, setSkillsLoading] = useState(false)
  const [agentsList, setAgentsList] = useState<any[]>([])
  const [agentsErr, setAgentsErr] = useState('')
  const [agentsRev, setAgentsRev] = useState(0)
  const coldLoggedRef = useRef(false)
  const switchStartRef = useRef<number | null>(null)
  const inputPerfLoggedRef = useRef(false)
  const [cronData, setCronData] = useState<any>(null)
  const [cronErr, setCronErr] = useState('')
  const [cronMsg, setCronMsg] = useState('')
  const [cfgRaw, setCfgRaw] = useState<any>(null)
  const [cfgErr, setCfgErr] = useState('')
  const [restartNeeded, setRestartNeeded] = useState<{ required: boolean; areas: string[] } | null>(null)
  const [mcpName, setMcpName] = useState('')
  const [mcpKind, setMcpKind] = useState<'stdio' | 'http'>('stdio')
  const [mcpTarget, setMcpTarget] = useState('')
  const [mcpArgs, setMcpArgs] = useState('')
  const [mcpStatus, setMcpStatus] = useState<Record<string, any>>({})
  const [mcpJson, setMcpJson] = useState('')
  const [mcpJsonPreview, setMcpJsonPreview] = useState<Array<{ name: string; kind: string; auth: string; endpoint: string }>>([])
  const [mcpJsonErr, setMcpJsonErr] = useState('')
  const [mcpImporting, setMcpImporting] = useState(false)
  const [mcpImportMsg, setMcpImportMsg] = useState('')
  const [mcpAddMsg, setMcpAddMsg] = useState('')
  const [cronName, setCronName] = useState('')
  const [cronSchedule, setCronSchedule] = useState('')
  const [cronPrompt, setCronPrompt] = useState('')
  const [cronDeliver, setCronDeliver] = useState('local')
  const [cronRepeat, setCronRepeat] = useState('')
  const [cronSkills, setCronSkills] = useState('')
  const [cronContextFrom, setCronContextFrom] = useState('')
  const [cronToolsets, setCronToolsets] = useState('')
  const [cronWorkdir, setCronWorkdir] = useState('')
  const [cronTimezone, setCronTimezone] = useState('')
  const [cronWrap, setCronWrap] = useState('')
  const [cronScript, setCronScript] = useState('')
  const [cronCatchUp, setCronCatchUp] = useState(false)
  const [cronContinuity, setCronContinuity] = useState(false)
  const [cronAttach, setCronAttach] = useState(false)
  const [cronPinned, setCronPinned] = useState(false)
  const [cronNoAgent, setCronNoAgent] = useState(false)
  const [cronExecView, setCronExecView] = useState<{ title: string; jobId: string; output: string; loading?: boolean } | null>(null)
  const [memoryData, setMemoryData] = useState<any>(null)
  const [memoryErr, setMemoryErr] = useState('')
  const [memoryQuery, setMemoryQuery] = useState('')
  const [memoryResults, setMemoryResults] = useState<any[]>([])
  const [atOpen, setAtOpen] = useState(false)
  const [atItems, setAtItems] = useState<Array<{ text: string; display?: string; meta?: string }>>([])
  const [atSel, setAtSel] = useState(0)
  const [atErr, setAtErr] = useState('')
  const [connError, setConnError] = useState('')
  const [version, setVersion] = useState('')
  const [gatewayVersion, setGatewayVersion] = useState('')
  const [sessions, setSessions] = useState<SessionRow[]>([])
  const [workspaces, setWorkspaces] = useState<WorkspaceRow[]>([{ id: 'default', title: 'default workspace' }])
  const [workspaceId, setWorkspaceId] = useState('default')
  const [wsOpen, setWsOpen] = useState(false)
  const [profileOpen, setProfileOpen] = useState(false)
  const [profiles, setProfiles] = useState<Array<{ name: string; active?: boolean; home?: string }>>([])
  const [profileName, setProfileName] = useState('default')
  const [newProfileName, setNewProfileName] = useState('')
  const [newProfilePersona, setNewProfilePersona] = useState({ identity: '', soul: '', rules: '', tools: '' })
  const [newProfileClone, setNewProfileClone] = useState('default')
  const [profileDetail, setProfileDetail] = useState<any>(null)
  const [profileCfgName, setProfileCfgName] = useState('')
  const [profileCfgSkills, setProfileCfgSkills] = useState<string[]>([])
  const [profileCfgMcp, setProfileCfgMcp] = useState<Record<string, boolean>>({})
  const [profileCfgPlugins, setProfileCfgPlugins] = useState<Record<string, boolean>>({})
  const [profileCfgMsg, setProfileCfgMsg] = useState('')
  const [profileErr, setProfileErr] = useState('')
  const loadProfiles = async () => { try { const r = await gw.rpc<{ current?: string; profiles?: Array<{ name: string; active?: boolean; home?: string }> }>('profile.list', {}); setProfiles(Array.isArray(r?.profiles) ? r.profiles : []); setProfileName(String(r?.current || 'default')); setProfileErr('') } catch (e) { setProfileErr(String((e as Error)?.message ?? e)) } }
  const [wsQuery, setWsQuery] = useState('')
  const [wsNewOpen, setWsNewOpen] = useState(false)
  const [onboarding, setOnboarding] = useState(false)
  const [showAllMessages, setShowAllMessages] = useState(false)
  const [approval, setApproval] = useState<PendingApproval | null>(null)
  const [clarify, setClarify] = useState<PendingClarify | null>(null)
  const [clarifyAns, setClarifyAns] = useState<Record<string, string>>({})
  const [sid, setSid] = useState<string | null>(null)
  const [messages, setMessages] = useState<ChatMsg[]>([])
  const [streamText, setStreamText] = useState('')
  const [busy, setBusy] = useState(false)
  const [activity, setActivity] = useState<Activity[]>([])
  const [tick, setTick] = useState(Date.now())
  const [workingPhrase, setWorkingPhrase] = useState('')
  const [usageStat, setUsageStat] = useState<{ prompt: number; context: number; cacheRead: number; input: number }>({ prompt: 0, context: 1000000, cacheRead: 0, input: 0 })
  const phraseHistoryRef = useRef<string[]>([])
  const pickWorkingPhrase = (l: Lang) => { const pool = WORKING_PHRASES[l]; const recent = phraseHistoryRef.current.filter(x => pool.includes(x)); let avail = pool.filter(x => !recent.includes(x)); if (!avail.length) { avail = pool; phraseHistoryRef.current = [] } const pick = avail[Math.floor(Math.random() * avail.length)] || pool[0] || 'Working…'; phraseHistoryRef.current = [...phraseHistoryRef.current.filter(x => pool.includes(x)), pick].slice(-Math.min(12, Math.max(1, pool.length - 1))); return pick }
  const activeSubagents = activity.filter(a => a.kind === 'subagent' && a.status === 'running').length
  const [trace, setTrace] = useState<TraceEv[]>([])
  const [input, setInput] = useState('')
  const [search, setSearch] = useState('')
  const [sortMode, setSortMode] = useState<'recent' | 'title'>('recent')
  // Client storage is scoped by profile + connection so pins and the last session don't leak across profiles/gateways.
  const scopeKey = (base: string) => { try { return `${base}:${encodeURIComponent(profileName || 'default')}@${encodeURIComponent(location.origin || 'app')}` } catch { return base } }
  // Sidebar organization (pinned / custom groups / assignments) synced through the gateway (sidebar.org.*).
  type SidebarGroup = { id: string; name: string; color: string; order: number; collapsed?: boolean }
  type SidebarOrg = { version: number; rev: number; updated_at: number; groups: SidebarGroup[]; assignments: Record<string, string>; pinned: string[]; collapsed: { pinned?: boolean; conversations?: boolean } }
  const emptyOrg = (): SidebarOrg => ({ version: 1, rev: 0, updated_at: 0, groups: [], assignments: {}, pinned: [], collapsed: { pinned: false, conversations: false } })
  const [org, setOrg] = useState<SidebarOrg>(() => emptyOrg())
  const orgRef = useRef<SidebarOrg>(org)
  const applyOrgDocRef = useRef<(doc: unknown) => void>(() => {})
  const reloadKeybindsRef = useRef<(() => void) | null>(null)
  const [creatingGroup, setCreatingGroup] = useState(false)
  const [newGroupName, setNewGroupName] = useState('')
  const [newGroupColor, setNewGroupColor] = useState('#5e8bff')
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null)
  const [editGroupName, setEditGroupName] = useState('')
  const [editGroupColor, setEditGroupColor] = useState('#5e8bff')
  const [dragSessionId, setDragSessionId] = useState<string | null>(null)
  const [dragGroupId, setDragGroupId] = useState<string | null>(null)
  const [dragOverZone, setDragOverZone] = useState<string | null>(null)
  const GROUP_COLORS = ['#ffb86b', '#5e8bff', '#8b7bf6', '#2dd4bf', '#f472b6']
  // Keyboard shortcuts (stored in config.yaml desktop.keybinds.overrides; multi-device synced).
  const [osKind, setOsKind] = useState<OsKind>(() => detectOs())
  const [keybindOverrides, setKeybindOverrides] = useState<KeybindOverrides>(() => { try { return sanitizeOverrides(JSON.parse(localStorage.getItem('deapth.keybinds.cache') || '{}')) } catch { return {} } })
  const [shortcutCapturing, setShortcutCapturing] = useState(false)
  const [sessionMenuId, setSessionMenuId] = useState<string | null>(null)
  const [sessionActivity, setSessionActivity] = useState<Record<string, 'working' | 'unread'>>({})
  const sessionMenuRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => { if (!sessionMenuId) return; const h = (e: PointerEvent) => { if (sessionMenuRef.current && !sessionMenuRef.current.contains(e.target as Node)) setSessionMenuId(null) }; document.addEventListener('pointerdown', h); return () => document.removeEventListener('pointerdown', h) }, [sessionMenuId])
  const [filterPinned, setFilterPinned] = useState(false)
  const [filterWorkspace, setFilterWorkspace] = useState(false)
  const [inspTab, setInspTab] = useState<'trace' | 'browser' | 'files' | 'artifacts'>('trace')
  const [fileItems, setFileItems] = useState<Array<{ name: string; dir: boolean }>>([])
  const [fileErr, setFileErr] = useState('')
  const [artifactItems, setArtifactItems] = useState<Array<{ name: string; is_dir?: boolean; size?: number; mime?: string; path?: string }>>([])
  const [artifactRev, setArtifactRev] = useState(0)
  const [artifactDir, setArtifactDir] = useState('')
  const [artifactRoot, setArtifactRoot] = useState('')
  const [artifactThumbs, setArtifactThumbs] = useState<Record<string, string>>({})
  const [artifactErr, setArtifactErr] = useState('')
  const [preview, setPreview] = useState<{ name: string; path: string; kind: 'text' | 'image' | 'html' | 'pdf' | 'svg' | 'none'; content: string; error?: string; mime?: string } | null>(null)
  const previewB64Ref = useRef<string>('')
  const gatewayInfoRef = useRef<{ remote: boolean; httpOrigin: string }>({ remote: false, httpOrigin: '' })
  const previewReachCacheRef = useRef<Record<string, string>>({})
  const previewBridgeBasesRef = useRef<Set<string>>(new Set())
  const [showSettings, setShowSettings] = useState(false)
  const [wbSearch, setWbSearch] = useState('')
  const [wbBounds, setWbBounds] = useState<WbBounds>(() => loadWbBounds())
  const [providerEditor, setProviderEditor] = useState<{ slug: string; isNew: boolean; isMain: boolean; base_url: string; key_env: string; api_key: string; model: string; models: string; temperature: string; top_p: string; max_tokens: string; context_length: string } | null>(null)
  const [providerMsg, setProviderMsg] = useState('')
  const [providerTests, setProviderTests] = useState<Record<string, any>>({})
  const [modelCaps, setModelCaps] = useState<any>(null)
  const [modelDraft, setModelDraft] = useState('')
  const [modelProviderDraft, setModelProviderDraft] = useState('')
  const [toolsQuery, setToolsQuery] = useState('')
  const [modelMsg, setModelMsg] = useState('')
  const [reasoning, setReasoning] = useState('medium')
  const [secretName, setSecretName] = useState('')
  const [secretValue, setSecretValue] = useState('')
  const [secretMsg, setSecretMsg] = useState('')
  const [secretEntries, setSecretEntries] = useState<Array<{ name: string; in_file?: boolean; in_process?: boolean; referenced_by?: string[] }>>([])
  const [secretNames, setSecretNames] = useState<string[]>([])
  const [secretUpdate, setSecretUpdate] = useState<{ name: string; value: string } | null>(null)
  const [secretErr, setSecretErr] = useState('')
  const [recording, setRecording] = useState(false)
  const [transcribing, setTranscribing] = useState(false)
  const [recordMs, setRecordMs] = useState(0)
  const [speaking, setSpeaking] = useState(false)
  const [voiceMode, setVoiceMode] = useState('off')
  const [voiceStatus, setVoiceStatus] = useState<any>(null)
  const [voiceTestMsg, setVoiceTestMsg] = useState('')
  const [voiceTtsSample, setVoiceTtsSample] = useState('你好，这是 Deapth 语音合成测试。Hello from Deapth.')
  const recorderRef = useRef<MediaRecorder | null>(null)
  const [modelTest, setModelTest] = useState('')
  const [approvalMode, setApprovalMode] = useState('smart')
  const [composerMenu, setComposerMenu] = useState<ComposerMenu>(null)
  const [modelOptions, setModelOptions] = useState<Array<{ provider: string; model: string }>>([])
  const composerWrapRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => { if (!composerMenu) return; const h = (e: PointerEvent) => { const t = e.target as Element | null; if (!t || typeof t.closest !== 'function') { setComposerMenu(null); return } if (t.closest('.composer-menu') || t.closest('.ct-pill')) return; setComposerMenu(null) }; window.addEventListener('pointerdown', h, true); return () => window.removeEventListener('pointerdown', h, true) }, [composerMenu])
  useEffect(() => { if (!composerMenu) return; const h = (e: KeyboardEvent) => { if (e.key === 'Escape') setComposerMenu(null) }; window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h) }, [composerMenu])
  useEffect(() => { if (!wsOpen) return; const h = (e: PointerEvent) => { const t = e.target as Element | null; if (!t || typeof t.closest !== 'function') { setWsOpen(false); return } if (t.closest('.ws-switcher') || t.closest('.ws-pop')) return; setWsOpen(false) }; window.addEventListener('pointerdown', h, true); return () => window.removeEventListener('pointerdown', h, true) }, [wsOpen])
  useEffect(() => { if (!profileOpen) return; const h = (e: PointerEvent) => { const t = e.target as Element | null; if (!t || typeof t.closest !== 'function') { setProfileOpen(false); return } if (t.closest('.sidebar-footer') || t.closest('.profile-pop')) return; setProfileOpen(false) }; window.addEventListener('pointerdown', h, true); return () => window.removeEventListener('pointerdown', h, true) }, [profileOpen])
  const [toolsMsg, setToolsMsg] = useState('')
  const [toolsList, setToolsList] = useState<Array<{ name: string; description?: string; available?: boolean }>>([])
  const [wbSection, setWbSection] = useState<'appearance' | 'shortcuts' | 'workspaces' | 'models' | 'tools' | 'skills' | 'mcp' | 'memory' | 'agents' | 'cron' | 'profiles' | 'plugins' | 'gateways' | 'diagnostics' | 'secrets' | 'voice' | 'about'>('appearance')
  const [cuStatus, setCuStatus] = useState<any>(null)
  const [cuMsg, setCuMsg] = useState('')
  const [cuBusy, setCuBusy] = useState(false)
  const [cuRev, setCuRev] = useState(0)
  const loadComputerUse = async () => { try { const r = await gw.rpc<any>('computer_use.status', {}); setCuStatus(r) } catch (e) { setCuStatus({ error: String((e as Error)?.message ?? e) }) } }
  useEffect(() => { if (!showSettings || wbSection !== 'agents' || conn !== 'connected') return; void loadComputerUse() }, [showSettings, wbSection, conn, cuRev])
  const cuAction = async (method: 'computer_use.install' | 'computer_use.grant', params: Record<string, unknown> = {}) => {
    setCuBusy(true); setCuMsg(method === 'computer_use.install' ? 'Installing cua-driver…' : 'Requesting macOS permissions…')
    try { const r = await gw.rpc<any>(method, params); setCuMsg(r?.ok === false ? String(r?.error || 'Failed') : method === 'computer_use.install' ? 'cua-driver installed' : 'Permission request completed'); setCuRev(v => v + 1) } catch (e) { setCuMsg(String((e as Error)?.message ?? e)) } finally { setCuBusy(false) }
  }
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [inspectorOpen, setInspectorOpen] = useState(false)
  const [sidebarW, setSidebarW] = useState(() => Number(localStorage.getItem('deapth.sidebarW')) || 240)
  const [inspectorW, setInspectorW] = useState(() => Number(localStorage.getItem('deapth.inspectorW')) || 360)
  const dragRef = useRef<{ which: 'side' | 'insp'; sx: number; base: number } | null>(null)
  const [modelInfo, setModelInfo] = useState<{ provider: string; model: string }>({ provider: '', model: '' })
  const [workspaceTitle, setWorkspaceTitle] = useState('')
  const [workspaceProject, setWorkspaceProject] = useState('')
  const [bindWs, setBindWs] = useState('')
  const [bindDir, setBindDir] = useState('')
  const [connections, setConnections] = useState<Array<{ id: string; name: string; kind: string; url: string; hasTicket: boolean }>>([])
  const [activeConnId, setActiveConnId] = useState<string | null>(null)
  const [connName, setConnName] = useState('')
  const [connUrl, setConnUrl] = useState('')
  const [connTicket, setConnTicket] = useState('')
  const [connMsg, setConnMsg] = useState('')
  const [connProbeMsg, setConnProbeMsg] = useState('')
  const [gatewayRestarting, setGatewayRestarting] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [paletteQuery, setPaletteQuery] = useState('')
  const [doctorOut, setDoctorOut] = useState('')
  const [doctorBusy, setDoctorBusy] = useState(false)
  const [updateRepo, setUpdateRepo] = useState(() => localStorage.getItem('deapth.updateRepo') || 'anyforge/deapth-agent')
  const [updateMsg, setUpdateMsg] = useState('')
  const [updateUrl, setUpdateUrl] = useState('')
  const [updateInfo, setUpdateInfo] = useState<{ hasUpdate?: boolean; latest?: string; behind?: number | null } | null>(null)
  const [updateBusy, setUpdateBusy] = useState(false)
  const [tip, setTip] = useState<{ text: string; x: number; y: number } | null>(null)
  const tipElRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    let pressTimer: number | null = null
    const showFor = (el: HTMLElement) => {
      const text = el.getAttribute('title') || el.dataset.tip || ''
      if (!text) return
      if (el.getAttribute('title')) { el.dataset.tip = text; el.removeAttribute('title') }
      tipElRef.current = el
      const r = el.getBoundingClientRect()
      setTip({ text, x: Math.min(window.innerWidth - 340, Math.max(8, r.left)), y: r.bottom + 6 + 70 > window.innerHeight ? Math.max(8, r.top - 64) : r.bottom + 6 })
    }
    const hide = () => {
      const el = tipElRef.current; if (el && el.dataset.tip) { el.setAttribute('title', el.dataset.tip); delete el.dataset.tip }
      tipElRef.current = null; setTip(null)
    }
    const onOver = (e: Event) => { const el = (e.target as Element | null)?.closest?.('[title], [data-tip]') as HTMLElement | null; if (el && el !== tipElRef.current) { hide(); showFor(el) } }
    const onOut = () => hide()
    const onFocus = (e: Event) => { const el = (e.target as Element | null)?.closest?.('[title], [data-tip]') as HTMLElement | null; if (el) showFor(el) }
    const onPointerDown = (e: PointerEvent) => { if (e.pointerType !== 'touch') return; const el = (e.target as Element | null)?.closest?.('[title], [data-tip]') as HTMLElement | null; if (!el) return; if (pressTimer) window.clearTimeout(pressTimer); pressTimer = window.setTimeout(() => showFor(el), 500) }
    const onPointerUp = () => { if (pressTimer) { window.clearTimeout(pressTimer); pressTimer = null } }
    document.addEventListener('mouseover', onOver); document.addEventListener('mouseout', onOut); document.addEventListener('focusin', onFocus); document.addEventListener('focusout', hide)
    document.addEventListener('pointerdown', onPointerDown); document.addEventListener('pointerup', onPointerUp); document.addEventListener('pointercancel', onPointerUp)
    return () => { hide(); document.removeEventListener('mouseover', onOver); document.removeEventListener('mouseout', onOut); document.removeEventListener('focusin', onFocus); document.removeEventListener('focusout', hide); document.removeEventListener('pointerdown', onPointerDown); document.removeEventListener('pointerup', onPointerUp); document.removeEventListener('pointercancel', onPointerUp) }
  }, [])
  const [plugins, setPlugins] = useState<Array<{ key: string; name?: string; version?: string; description?: string; path?: string; contributes?: Record<string, unknown> }>>([])
  const [pluginsLoading, setPluginsLoading] = useState(false)
  const [pluginsErr, setPluginsErr] = useState('')
  const [uiPlugins, setUiPlugins] = useState<Array<{ key: string; id: string; name: string; version?: string; description?: string; permissions?: string[]; contributes?: Record<string, unknown>; hasEntry?: boolean; path?: string }>>([])
  const [uiPluginsErr, setUiPluginsErr] = useState('')
  const [uiPluginPreview, setUiPluginPreview] = useState<{ name: string; html: string } | null>(null)
  const [uiPluginPreviewErr, setUiPluginPreviewErr] = useState('')
  const searchRef = useRef<HTMLInputElement | null>(null)
  const [slashOpen, setSlashOpen] = useState(false)
  const composingRef = useRef(false)
  const pasteSeqRef = useRef(0)
  const [filterOpen, setFilterOpen] = useState(false)
  const filterRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => { if (!filterOpen) return; const h = (e: PointerEvent) => { if (filterRef.current && !filterRef.current.contains(e.target as Node)) setFilterOpen(false) }; document.addEventListener('pointerdown', h); return () => document.removeEventListener('pointerdown', h) }, [filterOpen])
  const [ctxChars, setCtxChars] = useState(0)
  const [attachments, setAttachments] = useState<string[]>([])
  const [pasteLimits, setPasteLimits] = useState({ lines: 5, chars: 2000 })
  const dragDepthRef = useRef(0)
  const slashNamesRef = useRef<Set<string>>(new Set())
  const [pasteChips, setPasteChips] = useState<Array<{ id: number; lines: number; path: string }>>([])
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editTitle, setEditTitle] = useState('')
  const [expandedTrace, setExpandedTrace] = useState<number | null>(null)
  const [traceFilter, setTraceFilter] = useState<'all' | 'user' | 'think' | 'tools' | 'assistant' | 'agent'>('all')
  const [slashSel, setSlashSel] = useState(0)
  const slashOrderRef = useRef<SlashItem[]>([])
  const [slashItems, setSlashItems] = useState<SlashItem[]>([{ text: '/help', meta: 'List commands and shortcuts', kind: 'command' }, { text: '/compress', meta: 'Compact session context', kind: 'command' }, { text: '/usage', meta: 'Session token usage', kind: 'help' }])
  const [queueNote, setQueueNote] = useState('')
  const [browserUrl, setBrowserUrl] = useState('')
  const [browserInput, setBrowserInput] = useState('')
  const [browserTitle, setBrowserTitle] = useState('')
  const [browserLoading, setBrowserLoading] = useState(false)
  const [browserError, setBrowserError] = useState('')
  const [browserViewport, setBrowserViewport] = useState<'desktop' | 'tablet' | 'mobile'>('desktop')
  const browserHostRef = useRef<HTMLDivElement | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const turnStartRef = useRef<number>(0)
  const streamTextRef = useRef('')
  const busyRef = useRef(false)
  const activitySeqRef = useRef(0)
  const interruptedRef = useRef<{ partial: string; text: string; ts: number } | null>(null)
  const activityRef = useRef<Activity[]>([])
  useEffect(() => { activityRef.current = activity }, [activity])
  const [vault, setVault] = useState<{ request_id: string; action: string; site: string; hint: string } | null>(null)
  const [vaultValue, setVaultValue] = useState('')
  const [themeMsg, setThemeMsg] = useState('')
  const [themeEditorOpen, setThemeEditorOpen] = useState(false)
  const [themeJson, setThemeJson] = useState('{\n  "accent": "#ffb86b",\n  "bg-app": "#0e131a"\n}')
  const composerRef = useRef<HTMLTextAreaElement | null>(null)
  const sidRef = useRef<string | null>(null)
  const msgEndRef = useRef<HTMLDivElement | null>(null)
  const transcriptRef = useRef<HTMLDivElement | null>(null)
  const stickBottomRef = useRef(true)
  const [showJump, setShowJump] = useState(false)
  const T = (k: string) => t(lang, k)

  useEffect(() => { document.documentElement.dataset.theme = theme; document.documentElement.dataset.codeTheme = theme; localStorage.setItem('deapth.theme', theme) }, [theme])
  useEffect(() => { document.documentElement.style.setProperty('--accent', accent); document.documentElement.style.setProperty('--accent-soft', accent + '22'); localStorage.setItem('deapth.accent', accent) }, [accent])
  useEffect(() => {
    try { const raw = localStorage.getItem('deapth.customTheme'); if (!raw) return; const doc = JSON.parse(raw); for (const [k, v] of Object.entries(doc?.tokens ?? {})) document.documentElement.style.setProperty(`--${k}`, String(v)) } catch { /* ignore corrupt custom theme */ }
  }, [])
  const applyTheme = (id: ThemeId) => {
    for (const k of ['bg-base', 'bg-app', 'bg-raised', 'bg-sidebar', 'border-subtle', 'border-strong', 'text-primary', 'text-secondary', 'text-muted', 'accent', 'accent-soft', 'accent-2', 'accent-2-soft', 'success', 'warn', 'danger']) document.documentElement.style.removeProperty(`--${k}`)
    localStorage.removeItem('deapth.customTheme')
    setTheme(id)
  }
  useEffect(() => { localStorage.setItem('deapth.lang', lang) }, [lang])
  useEffect(() => {
    const enhance = () => {
      document.querySelectorAll<HTMLElement>('.session,.slash-item,.palette-row,.ws-opt,.insp-tab,.trace-item,.insp-row').forEach(el => {
        if (el.dataset.kbd === '1') return
        el.dataset.kbd = '1'; el.tabIndex = 0; if (!el.getAttribute('role')) el.setAttribute('role', 'button')
        if (!el.getAttribute('aria-label')) { const label = el.getAttribute('title') || el.textContent?.trim().slice(0, 80) || 'Action'; el.setAttribute('aria-label', label) }
        el.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.click() } })
      })
    }
    const obs = new MutationObserver(enhance); obs.observe(document.body, { childList: true, subtree: true }); enhance(); return () => obs.disconnect()
  }, [])
  useEffect(() => { if (sid) localStorage.setItem(scopeKey('deapth.lastSession'), sid) }, [sid])
  useEffect(() => {
    if (!recording) return
    const started = Date.now(); setRecordMs(0)
    const id = window.setInterval(() => setRecordMs(Date.now() - started), 200)
    return () => window.clearInterval(id)
  }, [recording])
  useEffect(() => { if (conn !== 'connected') return; gw.rpc<any>('voice.status', { ...(sid ? { session_id: sid } : {}) }).then(r => setVoiceMode(String(r?.mode ?? 'off'))).catch(() => { /* optional */ }) }, [conn, sid])
  const toggleVoiceMode = async () => {
    try { const r = await gw.rpc<any>('voice.toggle', { ...(sid ? { session_id: sid } : {}) }); const m = String(r?.mode ?? (voiceMode === 'off' ? 'on' : 'off')); setVoiceMode(m); if (r?.error) setConnError(String(r.error)) } catch (e) { setConnError(String((e as Error)?.message ?? e)) }
  }
  // Global shortcuts (⌘⇧V / ⌘F / ⌘K / …) are dispatched by useShortcuts from the rebindable registry.
  useEffect(() => { if (inspTab !== 'browser' && inspTab !== 'trace' && inspTab !== 'files' && inspTab !== 'artifacts') setInspTab('trace') }, [sid])
  useEffect(() => { document.documentElement.dataset.density = density; localStorage.setItem('deapth.density', density) }, [density])
  useEffect(() => { document.documentElement.style.setProperty('--ui-font-size', `${uiFontSize}px`); localStorage.setItem('deapth.uiFontSize', String(uiFontSize)) }, [uiFontSize])
  useEffect(() => { document.documentElement.style.setProperty('--chat-font-size', `${chatFontSize}px`); localStorage.setItem('deapth.chatFontSize', String(chatFontSize)) }, [chatFontSize])
  useEffect(() => { document.documentElement.dataset.reduceMotion = reduceMotion ? '1' : '0'; localStorage.setItem('deapth.reduceMotion', reduceMotion ? '1' : '0') }, [reduceMotion])
  useEffect(() => { document.documentElement.dataset.reduceTransparency = reduceTransparency ? '1' : '0'; localStorage.setItem('deapth.reduceTransparency', reduceTransparency ? '1' : '0') }, [reduceTransparency])
  useEffect(() => {
    if (conn !== 'connected' || !connError) return
    const shownKey = 'app-error:' + connError
    if (shownErrorRef.current === connError) return
    shownErrorRef.current = connError
    pushNotice(shownKey, connError, { kind: 'error', level: 'error', ttlMs: 8000 })
  }, [conn, connError])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (paletteOpen) { setPaletteOpen(false); return }
      if (uiPluginPreview) { setUiPluginPreview(null); return }
      if (cronExecView) { setCronExecView(null); return }
      if (showSettings) { setShowSettings(false); return }
      if (slashOpen) { setSlashOpen(false); return }
      if (atOpen) { setAtOpen(false); return }
      if (preview) { setPreview(null); return }
      if (connError) { setConnError(''); return }
    }
    window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey)
  }, [paletteOpen, uiPluginPreview, showSettings, slashOpen, atOpen, preview, connError])
  useEffect(() => { localStorage.setItem('deapth.sidebarW', String(sidebarW)); localStorage.setItem('deapth.inspectorW', String(inspectorW)) }, [sidebarW, inspectorW])
  useEffect(() => {
    const move = (e: MouseEvent) => { const d = dragRef.current; if (!d) return; const dx = e.clientX - d.sx; const next = d.which === 'side' ? Math.max(170, Math.min(420, d.base + dx)) : Math.max(240, Math.min(640, d.base - dx)); if (d.which === 'side') setSidebarW(next); else setInspectorW(next) }
    const up = () => { dragRef.current = null; document.body.style.cursor = ''; document.body.style.userSelect = '' }
    window.addEventListener('mousemove', move); window.addEventListener('mouseup', up); return () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up) }
  }, [])
  useEffect(() => {
    if (!showSettings || wbSection !== 'plugins' || conn !== 'connected') return
    setPluginsLoading(true); setPluginsErr('')
    void window.deapthDesktop?.listUiPlugins().then(r => { if (r?.ok) { setUiPlugins(r.plugins); setUiPluginsErr('') } else setUiPluginsErr(r?.error || 'failed to list UI plugins') }).catch(e => setUiPluginsErr(String((e as Error)?.message ?? e)))
    gw.rpc<{ ok?: boolean; plugins?: any[] }>('plugins.list', { action: 'list' }).then(r => { setPlugins(Array.isArray(r.plugins) ? r.plugins : []) }).catch(e => setPluginsErr(String((e as Error)?.message ?? e))).finally(() => setPluginsLoading(false))
  }, [showSettings, wbSection, conn, configRev, pluginsRev])
  const openSkillEditor = async (name?: string) => {
    setSkillMsg('')
    if (!name) { setSkillEditor({ name: '', content: '---\nname: my-skill\ndescription: Short description\n---\n\n# My Skill\n\nInstructions...\n', isNew: true }); return }
    try { const r = await gw.rpc<any>('skills.manage', { action: 'read', name }); const info = r?.info ?? {}; setSkillEditor({ name: String(info.name || name), content: String(r?.content ?? ''), isNew: false, description: String(info.description || '') }) } catch (e) { setSkillMsg(String((e as Error)?.message ?? e)) }
  }
  const saveSkillEditor = async () => {
    if (!skillEditor) return
    setSkillMsg('')
    try {
      if (skillEditor.isNew) await gw.rpc('skills.manage', { action: 'create', name: skillEditor.name.trim(), content: skillEditor.content, description: skillEditor.description || '' })
      else await gw.rpc('skills.manage', { action: 'update', name: skillEditor.name, content: skillEditor.content })
      setSkillEditor(null); setSkillMsg('Skill saved'); setSkillsRev(v => v + 1)
    } catch (e) { setSkillMsg(String((e as Error)?.message ?? e)) }
  }
  const deleteSkill = async (name: string) => {
    if (!window.confirm(`Delete skill '${name}'? This removes its folder.`)) return
    try { await gw.rpc('skills.manage', { action: 'delete', name }); setSkillEditor(null); setSkillMsg(`Deleted skill: ${name}`); setSkillsRev(v => v + 1) } catch (e) { setSkillMsg(String((e as Error)?.message ?? e)) }
  }
  const loadSkills = async () => {
    setSkillsLoading(true); setSkillsErr('')
    try {
      if (skillsQuery.trim()) {
        const r = await gw.rpc<{ results?: Array<{ name: string; description?: string }> }>('skills.manage', { action: 'search', query: skillsQuery.trim() })
        const map: Record<string, string[]> = {}
        const det: Array<{ name: string; id: string; category: string; description?: string }> = []
        for (const x of r.results ?? []) { (map['search'] ??= []).push(x.name); det.push({ name: x.name, id: x.name, category: 'search', description: x.description ?? '' }) }
        setSkillsMap(map); setSkillDetails(det)
      } else {
        const r = await gw.rpc<{ skills?: Record<string, string[]>; details?: any[] }>('skills.manage', { action: 'list' })
        setSkillsMap(r.skills ?? {})
        if (Array.isArray(r.details)) setSkillDetails(r.details)
        else { const det: any[] = []; for (const [c, ns] of Object.entries(r.skills ?? {})) for (const n of ns) det.push({ name: c && c !== 'general' ? `${c}/${n}` : n, id: n, category: c === 'general' ? '' : c }); setSkillDetails(det) }
      }
    } catch (e) { setSkillsErr(String((e as Error)?.message ?? e)) } finally { setSkillsLoading(false) }
  }
  const loadSkillSources = async () => { try { const r = await gw.rpc<any>('skills.manage', { action: 'market_sources' }); setSkillSources(Array.isArray(r?.sources) ? r.sources : []); setSkillSourceErr('') } catch { /* optional */ } }
  const toggleSkillSource = async (id: string, enabled: boolean) => {
    setSkillSourceErr(''); setSkillSourceMsg('')
    try { const r = await gw.rpc<any>('skills.manage', { action: 'market_source_toggle', id, enabled }); if (Array.isArray(r?.sources)) setSkillSources(r.sources); setSkillSourceMsg(`${id} ${enabled ? 'enabled' : 'disabled'}`) } catch (e) { setSkillSourceErr(String((e as Error)?.message ?? e)) }
  }
  const addSkillSource = async () => {
    setSkillSourceErr(''); setSkillSourceMsg('')
    const id = srcId.trim().toLowerCase(); if (!id) { setSkillSourceErr('Source ID is required'); return }
    if (!srcBase.trim()) { setSkillSourceErr('Base URL is required for a new source'); return }
    try { const r = await gw.rpc<any>('skills.manage', { action: 'market_source_add', id, name: srcName.trim(), type: srcType, base_url: srcBase.trim(), ...(srcToken.trim() ? { token_env: srcToken.trim() } : {}) }); setSkillSources(Array.isArray(r?.sources) ? r.sources : []); setNewSourceOpen(false); setSrcId(''); setSrcName(''); setSrcBase(''); setSrcToken(''); setSkillSourceMsg(`Added source: ${id} (${srcType})`) } catch (e) { setSkillSourceErr(String((e as Error)?.message ?? e)) }
  }
  const sourceNameOf = (id: string) => { const hit = skillSources.find((x: any) => x.id === id); return String(hit?.name || id) }
  const uploadSkillZip = async (file: File) => {
    setSkillMsg(''); setSkillsErr('')
    if (file.size > 25 * 1024 * 1024) { setSkillsErr('ZIP too large (max 25 MB)'); return }
    setSkillUploading(true)
    try {
      const b64 = await new Promise<string>((resolve, reject) => { const fr = new FileReader(); fr.onload = () => { const s = String(fr.result || ''); resolve(s.includes(',') ? s.slice(s.indexOf(',') + 1) : s) }; fr.onerror = () => reject(new Error('failed to read ZIP file')); fr.readAsDataURL(file) })
      const r = await gw.rpc<any>('skills.manage', { action: 'upload_zip', zip_base64: b64, ...(skillUploadCat.trim() ? { category: skillUploadCat.trim() } : {}) })
      const list = (r?.installed ?? []) as any[]
      setSkillMsg(`Installed ${list.length} skill${list.length === 1 ? '' : 's'}: ${list.map(x => x.name).join(', ')}`)
      setSkillsRev(v => v + 1)
    } catch (e) { setSkillsErr(String((e as Error)?.message ?? e)) } finally { setSkillUploading(false) }
  }
  const searchSkillMarket = async () => {
    const q = skillMarketQuery.trim(); if (!q) return
    setSkillMarketErr(''); setSkillMarketLoading(true); setSkillInstallKey(''); setSkillInstallMsg('')
    const enabledSources = skillSources.filter((x: any) => x.enabled && x.capabilities?.search !== false && x.id !== 'github').map((x: any) => String(x.id))
    if (skillSources.length > 0 && enabledSources.length === 0) { setSkillMarketLoading(false); setSkillMarketErr('No enabled searchable sources. Enable a source above first.'); return }
    try { const r = await gw.rpc<any>('skills.manage', { action: 'market_search', query: q, limit: 20, ...(enabledSources.length ? { sources: enabledSources } : {}) }); setSkillMarketHits(Array.isArray(r?.hits) ? r.hits : []); setSkillMarketErrors(Array.isArray(r?.errors) ? r.errors : []); if (Array.isArray(r?.sources)) setSkillSources(r.sources) } catch (e) { setSkillMarketErr(String((e as Error)?.message ?? e)); setSkillMarketHits([]); setSkillMarketErrors([]) } finally { setSkillMarketLoading(false) }
  }
  const installMarketSkill = async (hit: any) => {
    const cat = skillInstallMode === 'existing' ? skillInstallCat : skillInstallMode === 'new' ? skillInstallNew.trim() : ''
    if (skillInstallMode === 'existing' && !cat) { setSkillInstallMsg('Select a category'); return }
    if (skillInstallMode === 'new' && !cat) { setSkillInstallMsg('Enter a new category name'); return }
    setSkillInstallBusy(true); setSkillInstallMsg('')
    try {
      const r = await gw.rpc<any>('skills.manage', { action: 'market_install', source: String(hit.source), id: String(hit.id), ...(hit.version ? { version: String(hit.version) } : {}), ...(hit.name ? { skill: String(hit.name) } : {}), ...(cat ? { category: cat } : {}) })
      const names = (r?.installed ?? []).map((x: any) => x.name).join(', ')
      setSkillInstallMsg(`Installed: ${names || hit.name}`); setSkillMsg(`Installed skill${cat ? ` in ${cat}` : ''}: ${names || hit.name}`)
      setSkillInstallKey(''); setSkillsRev(v => v + 1)
      if (skillMarketQuery.trim()) void searchSkillMarket()
    } catch (e) { setSkillInstallMsg(`Install failed: ${String((e as Error)?.message ?? e)}`) } finally { setSkillInstallBusy(false) }
  }
  useEffect(() => { if (showSettings && wbSection === 'skills' && conn === 'connected') void loadSkillSources() }, [showSettings, wbSection, conn])
  useEffect(() => { if (!showSettings || wbSection !== 'skills' || conn !== 'connected') return; setSkillInfo(null); const t = window.setTimeout(() => void loadSkills(), skillsQuery.trim() ? 150 : 0); return () => window.clearTimeout(t) }, [showSettings, wbSection, conn, skillsQuery, skillsRev])
  const loadMcp = async () => {
    try {
      const r = await gw.rpc<{ servers?: any[] }>('mcp.servers.list', {}); setMcpServers(Array.isArray(r.servers) ? r.servers : []); setMcpErr('')
      try { const st = await gw.rpc<any>('mcp.servers.status', {}); const map: Record<string, any> = {}; for (const row of (st?.servers ?? [])) map[String(row.name)] = row; setMcpStatus(map) } catch { /* optional */ }
    } catch (e) { setMcpErr(String((e as Error)?.message ?? e)) }
  }
  const toggleMcp = async (name: string, connected: boolean) => { try { await gw.rpc(connected ? 'mcp.servers.disable' : 'mcp.servers.enable', { name }); await loadMcp() } catch (e) { setMcpErr(String((e as Error)?.message ?? e)) } }
  const testMcp = async (name: string) => { setMcpTest(prev => ({ ...prev, [name]: 'Testing…' })); try { const r = await gw.rpc<any>('mcp.servers.test', { name }); setMcpTest(prev => ({ ...prev, [name]: r?.ok ? `✓ Available · ${r.tools ?? 0} tools${Array.isArray(r.tool_names) && r.tool_names.length ? ` · ${r.tool_names.slice(0, 4).join(', ')}` : ''}` : `✗ Unavailable · ${r?.error || 'unknown error'}` })); await loadMcp() } catch (e) { setMcpTest(prev => ({ ...prev, [name]: `✗ Unavailable · ${String((e as Error)?.message ?? e)}` })) } }
  const removeMcp = async (name: string) => { if (!window.confirm(`Delete MCP server '${name}'?`)) return; try { await gw.rpc('mcp.servers.remove', { name }); await loadMcp() } catch (e) { setMcpErr(String((e as Error)?.message ?? e)) } }
  const parseMcpJsonPreview = () => {
    setMcpJsonErr(''); setMcpImportMsg(''); setMcpJsonPreview([])
    try {
      const obj = JSON.parse(mcpJson)
      const entries: Array<{ name: string; cfg: any }> = []
      if (Array.isArray(obj)) { obj.forEach((x: any, i: number) => entries.push({ name: String(x?.name ?? x?.id ?? `entry-${i + 1}`), cfg: x ?? {} })) }
      else if (obj && typeof obj === 'object' && obj.mcpServers && typeof obj.mcpServers === 'object') { for (const [k, v] of Object.entries(obj.mcpServers)) entries.push({ name: k, cfg: v ?? {} }) }
      else if (obj && typeof obj === 'object' && obj.servers && typeof obj.servers === 'object') { for (const [k, v] of Object.entries(obj.servers)) entries.push({ name: k, cfg: v ?? {} }) }
      else if (obj && typeof obj === 'object' && (obj.command || obj.url || obj.serverUrl || obj.endpoint)) { const derive = String(obj.name ?? obj.id ?? (obj.command ? String(obj.command).split(/[\\/]/).pop() : '') ?? (obj.url ? (() => { try { return new URL(String(obj.url)).hostname.split('.')[0] } catch { return 'mcp-server' } })() : 'mcp-server')); entries.push({ name: String(derive || 'mcp-server'), cfg: obj }) }
      else throw new Error('Expected {"mcpServers": {name: cfg}}, a single {name, command|url} object, or an array')
      if (!entries.length) throw new Error('No MCP server entries found')
      setMcpJsonPreview(entries.map(e => {
        const cfg = e.cfg || {}
        const url = String(cfg.url ?? cfg.serverUrl ?? cfg.endpoint ?? '')
        const command = String(cfg.command ?? cfg.cmd ?? '')
        const t = String(cfg.type ?? cfg.transport ?? '').toLowerCase()
        const kind = t === 'local' ? 'local/stdio' : t === 'remote' ? 'remote/http' : url ? (t === 'sse' || t === 'http-sse' ? 'http/sse' : 'http') : 'stdio'
        const hdr = cfg.headers && typeof cfg.headers === 'object' ? Object.keys(cfg.headers).join(', ') : ''
        const auth = cfg.auth && cfg.auth !== 'none' ? (typeof cfg.auth === 'string' ? cfg.auth : 'auth object') : (hdr || cfg.token || cfg.api_key || cfg.apiKey ? 'header/bearer' : 'none')
        return { name: e.name, kind, auth, endpoint: url || command || '—' }
      }))
    } catch (e) { setMcpJsonErr(`Invalid MCP JSON: ${String((e as Error)?.message ?? e)}`) }
  }
  const importMcpJson = async () => {
    setMcpJsonErr(''); setMcpImportMsg('')
    if (!mcpJson.trim()) { setMcpJsonErr('Paste MCP JSON first'); return }
    setMcpImporting(true)
    try {
      const r = await gw.rpc<any>('mcp.servers.import_json', { json: mcpJson.trim() })
      const names = (r?.installed ?? []).map((x: any) => x.name).join(', ')
      setMcpImportMsg(`Added ${r?.count ?? (r?.installed?.length ?? 0)} MCP server${(r?.count ?? 0) === 1 ? '' : 's'}: ${names}`)
      setMcpJson(''); setMcpJsonPreview([]); await loadMcp(); setMcpRev(v => v + 1)
    } catch (e) { setMcpJsonErr(String((e as Error)?.message ?? e)) } finally { setMcpImporting(false) }
  }

  const loadFullConfig = async () => { try { const r = await gw.rpc<any>('config.show', {}); setCfgRaw(r?.config && typeof r.config === 'object' ? r.config : {}); setCfgErr('') } catch (e) { setCfgErr(String((e as Error)?.message ?? e)) } }
  const loadRestartNeeded = async () => { try { const r = await gw.rpc<any>('gateway.restartRequired', {}); setRestartNeeded({ required: !!r?.required, areas: Array.isArray(r?.areas) ? r.areas.map(String) : [] }) } catch { setRestartNeeded(null) } }
  const applyConfigPatch = async (patch: Record<string, any>) => { for (const [path, value] of Object.entries(patch)) { await gw.rpc('config.patch', { path: path.split('.'), value }) }; await loadFullConfig(); setConfigRev(v => v + 1) }
  useEffect(() => { if (showSettings && conn === 'connected') { void loadFullConfig(); void loadRestartNeeded() } }, [showSettings, conn, configRev])
  useEffect(() => { if (showSettings && wbSection === 'mcp' && conn === 'connected') void loadMcp() }, [showSettings, wbSection, conn, configRev, mcpRev])
  const loadMemory = async () => {
    setMemoryErr('')
    try { const r = await gw.rpc<any>('memory.list', { kind: 'all' }); setMemoryData(r) } catch (e) { setMemoryErr(String((e as Error)?.message ?? e)) }
  }
  const addMemory = async () => { const text = memoryAddText.trim(); if (!text) return; setMemoryMsg(''); try { await gw.rpc('memory.add', { kind: memoryAddKind, content: text, layer: memoryAddKind === 'transient' ? 'transient' : 'stable' }); setMemoryAddText(''); setMemoryMsg('Memory added'); await loadMemory() } catch (e) { setMemoryMsg(String((e as Error)?.message ?? e)) } }
  const removeMemory = async (kind: string, text: string) => { if (!window.confirm('Remove this memory entry?')) return; setMemoryMsg(''); try { await gw.rpc('memory.remove', { kind, text }); setMemoryMsg('Memory removed'); await loadMemory() } catch (e) { setMemoryMsg(String((e as Error)?.message ?? e)) } }
  const editMemory = (kind: string, text: string) => { setMemoryEdit({ kind, oldText: text, text }) }
  const saveMemoryEdit = async () => {
    if (!memoryEdit || !memoryEdit.text.trim()) return
    setMemoryMsg('')
    try { await gw.rpc('memory.update', { kind: memoryEdit.kind, old_text: memoryEdit.oldText, content: memoryEdit.text.trim() }); setMemoryEdit(null); setMemoryMsg('Memory updated'); await loadMemory() } catch (e) { setMemoryMsg(String((e as Error)?.message ?? e)) }
  }
  useEffect(() => { if (showSettings && wbSection === 'memory' && conn === 'connected') void loadMemory() }, [showSettings, wbSection, conn, configRev])
  useEffect(() => { if (!showSettings || wbSection !== 'memory' || conn !== 'connected') return; const q = memoryQuery.trim(); if (!q) { setMemoryResults([]); return } const t = setTimeout(() => { gw.rpc<any>('memory.search', { query: q, limit: 20 }).then(r => setMemoryResults(r?.results ?? [])).catch(e => setMemoryErr(String((e as Error)?.message ?? e))) }, 150); return () => clearTimeout(t) }, [showSettings, wbSection, conn, memoryQuery])
  const loadCron = async () => {
    setCronErr('')
    try { const [st, mg] = await Promise.all([gw.rpc<any>('cron.status', {}), gw.rpc<any>('cron.manage', { action: 'list' }).catch(() => null)]); const jobs = Array.isArray(mg?.jobs) && mg.jobs.length ? mg.jobs : (st?.jobs ?? []); setCronData({ ...(st || {}), jobs, count: jobs.length, active: jobs.filter((j: any) => j.enabled).length }) } catch (e) { setCronErr(String((e as Error)?.message ?? e)) }
  }
  const cronAction = async (jobId: string, action: 'pause' | 'resume' | 'run' | 'remove') => {
    setCronMsg('')
    if (action === 'remove' && !window.confirm(`Remove cron job ${jobId}?`)) return
    try { await gw.rpc('cron.manage', { action, job_id: jobId }); setCronMsg(`Cron ${action}: ${jobId}`); await loadCron() } catch (e) { setCronErr(String((e as Error)?.message ?? e)) }
  }
  const cronCsv = (v: string) => v.split(/[,\n]/).map(x => x.trim()).filter(Boolean)
  const resetCronForm = () => { setCronEditId(''); setCronName(''); setCronSchedule(''); setCronPrompt(''); setCronDeliver('local'); setCronRepeat(''); setCronSkills(''); setCronContextFrom(''); setCronToolsets(''); setCronWorkdir(''); setCronTimezone(''); setCronWrap(''); setCronScript(''); setCronCatchUp(false); setCronContinuity(false); setCronAttach(false); setCronPinned(false); setCronNoAgent(false) }
  const editCronJob = (j: any) => {
    setCronEditId(String(j.id)); setCronName(String(j.name || j.id)); setCronSchedule(String(j.schedule || '')); setCronPrompt(String(j.prompt || ''))
    setCronDeliver(String(j.deliver || 'local')); setCronRepeat(Array.isArray(j.repeat?.times) ? '' : (typeof j.repeat === 'object' && j.repeat ? String(j.repeat.times ?? j.repeat.count ?? '') : String(j.repeat ?? ''))); setCronSkills(Array.isArray(j.skills) ? j.skills.join(', ') : ''); setCronContextFrom(Array.isArray(j.context_from) ? j.context_from.join(', ') : ''); setCronToolsets(Array.isArray(j.enabled_toolsets) ? j.enabled_toolsets.join(', ') : ''); setCronWorkdir(String(j.workdir || '')); setCronTimezone(String(j.timezone || '')); setCronWrap(String(j.wrap_response || '')); setCronScript(String(j.script || '')); setCronCatchUp(j.catch_up === true); setCronContinuity(j.continuity === true); setCronAttach(j.attach_to_session === true); setCronPinned(j.pinned === true); setCronNoAgent(j.no_agent === true)
  }
  const createCron = async () => {
    const name = cronName.trim(); const schedule = cronSchedule.trim(); const prompt = cronPrompt.trim()
    if (!name || !schedule || (!prompt && !cronScript.trim())) { setCronErr('name, schedule and (prompt or script) are required'); return }
    setCronErr('')
    const payload: Record<string, any> = { name, schedule, prompt: prompt || '' }
    if (cronDeliver && cronDeliver !== 'local') payload.deliver = cronDeliver
    if (cronRepeat.trim() !== '' && Number.isFinite(Number(cronRepeat))) payload.repeat = Number(cronRepeat)
    const skills = cronCsv(cronSkills); if (skills.length) payload.skills = skills
    const ctxFrom = cronCsv(cronContextFrom); if (ctxFrom.length) payload.context_from = ctxFrom
    const toolsets = cronCsv(cronToolsets); if (toolsets.length) payload.enabled_toolsets = toolsets
    if (cronWorkdir.trim()) payload.workdir = cronWorkdir.trim()
    if (cronTimezone.trim()) payload.timezone = cronTimezone.trim()
    if (cronWrap === 'on' || cronWrap === 'off') payload.wrap_response = cronWrap
    if (cronScript.trim()) payload.script = cronScript.trim()
    payload.catch_up = cronCatchUp; payload.continuity = cronContinuity; payload.attach_to_session = cronAttach; payload.pinned = cronPinned; payload.no_agent = cronNoAgent
    try {
      if (cronEditId) { await gw.rpc('cron.manage', { action: 'update', job_id: cronEditId, ...payload }); setCronMsg(`Cron updated: ${name}`) } else { await gw.rpc('cron.manage', { action: 'create', ...payload }); setCronMsg(`Cron created: ${name}`) }
      resetCronForm(); await loadCron()
    } catch (e) { setCronErr(String((e as Error)?.message ?? e)) }
  }
  const viewCronExecution = async (jobId: string, title: string) => {
    setCronExecView({ title, jobId, output: '', loading: true })
    try { const r = await gw.rpc<any>('cron.manage', { action: 'output', job_id: jobId }); setCronExecView({ title, jobId, output: String(r?.output ?? '') || '(no output saved)' }) } catch (e) { setCronExecView({ title, jobId, output: `Failed to load output: ${String((e as Error)?.message ?? e)}` }) }
  }
  useEffect(() => { if (showSettings && wbSection === 'cron' && conn === 'connected') void loadCron() }, [showSettings, wbSection, conn, configRev])
  const loadAgents = async () => {
    setAgentsErr('')
    try { const r = await gw.rpc<any>('subagent.roster', {}); const arr = Array.isArray(r) ? r : (Array.isArray(r?.tasks) ? r.tasks : Array.isArray(r?.agents) ? r.agents : Array.isArray(r?.roster) ? r.roster : []); setAgentsList(Array.isArray(arr) ? arr : []) } catch (e) { setAgentsErr(String((e as Error)?.message ?? e)) }
  }
  useEffect(() => { if (showSettings && wbSection === 'profiles' && conn === 'connected') void loadProfiles() }, [showSettings, wbSection, conn, configRev])
  useEffect(() => {
    if (!showSettings || wbSection !== 'models' || conn !== 'connected') return
    void (async () => {
      try {
        let r = await gw.rpc<any>('model.options', {})
        let ps: any[] = Array.isArray(r?.providers) ? r.providers : []
        setModelProviders(ps)
        // Auto-detect models for every configured provider (backend returns cached list when known).
        await Promise.all(ps.map(p => gw.rpc('model.detect', { provider: String(p.slug ?? p.name ?? 'default') }).catch(() => null)))
        r = await gw.rpc<any>('model.options', {})
        ps = Array.isArray(r?.providers) ? r.providers : []
        setModelProviders(ps)
        await loadFullConfig()
      } catch { /* optional */ }
    })()
  }, [showSettings, wbSection, conn, configRev])
  useEffect(() => {
    if (!showSettings || wbSection !== 'gateways') return
    void window.deapthDesktop?.listConnections().then(r => { setConnections(r.connections); setActiveConnId(r.activeId) }).catch(() => { /* ignore */ })
  }, [showSettings, wbSection, activeConnId])
  useEffect(() => {
    if (conn !== 'connected') return
    void Promise.all([
      gw.rpc<any>('config.get', { key: 'model.provider' }).catch(() => null),
      gw.rpc<any>('config.get', { key: 'model.model' }).catch(() => null),
      gw.rpc<any>('config.get', { key: 'model.reasoning_effort' }).catch(() => null),
    ]).then(([a, b, c]) => {
      setModelInfo({ provider: String(a?.value ?? ''), model: String(b?.value ?? '') })
      if (c?.value) setReasoning(String(c.value))
    })
  }, [conn, configRev, showSettings, wbSection])
  useEffect(() => {
    const off = window.deapthDesktop?.onMenuAction(action => {
      if (action === 'new-session') void newSession()
      else if (action === 'settings') { setShowSettings(true) }
      else if (action === 'focus-search') { setPaletteQuery(''); setPaletteOpen(true) }
      else if (action === 'toggle-sidebar') setSidebarOpen(v => !v)
      else if (action === 'toggle-inspector') setInspectorOpen(v => !v)
    })
    return () => off?.()
  }, [sid, workspaceId])
  useEffect(() => { sidRef.current = sid }, [sid])
  useEffect(() => { const on = () => setWbBounds(b => clampWbBounds(b)); window.addEventListener('resize', on); return () => window.removeEventListener('resize', on) }, [])
  useEffect(() => { if (showSettings && conn === 'connected' && (wbSection === 'secrets' || wbSection === 'models')) void loadSecrets() }, [showSettings, wbSection, conn, configRev])
  useEffect(() => { if (showSettings && wbSection === 'voice' && conn === 'connected') void loadVoiceStatus() }, [showSettings, wbSection, conn, configRev])
  useEffect(() => { if (showSettings && wbSection === 'models' && conn === 'connected' && modelInfo.model) void gw.rpc<any>('model.capabilities', { provider: modelInfo.provider || 'default', model: modelInfo.model }).then(r => { if (r?.ok) setModelCaps(r) }).catch(() => { /* optional */ }) }, [showSettings, wbSection, conn, modelInfo.provider, modelInfo.model, configRev])
  useEffect(() => { if (conn === 'connected') bootedRef.current = true }, [conn])
  useEffect(() => {
    if (!preview || preview.kind === 'none' || preview.error || !preview.path) return
    const p = preview.path, nm = preview.name, mime = preview.mime
    const timer = window.setInterval(() => {
      void window.deapthDesktop?.artifactFetch(p).then(r => {
        if (!r?.ok || !r.base64) return
        if (previewB64Ref.current && r.base64 !== previewB64Ref.current) void openPreview(nm, p, mime)
      }).catch(() => { /* ignore */ })
    }, 2500)
    return () => window.clearInterval(timer)
  }, [preview?.path, preview?.kind, preview?.error])
  useEffect(() => {
    if (!sid || previewRestoringRef.current) return
    savePreviewEntry(sid, {
      inspectorOpen, inspTab, browserUrl, browserInput,
      ...(preview ? { preview: { name: preview.name, path: preview.path, ...(preview.mime ? { mime: preview.mime } : {}) } } : {}),
    })
  }, [sid, inspectorOpen, inspTab, browserUrl, browserInput, preview?.name, preview?.path, preview?.mime])

  useEffect(() => {
    const el = transcriptRef.current; if (!el) return
    const onScroll = () => { const near = el.scrollHeight - el.scrollTop - el.clientHeight < 90; stickBottomRef.current = near; setShowJump(!near) }
    el.addEventListener('scroll', onScroll, { passive: true }); return () => el.removeEventListener('scroll', onScroll)
  }, [conn])
  useEffect(() => { const el = transcriptRef.current; if (!el || !stickBottomRef.current) return; el.scrollTop = el.scrollHeight; setShowJump(false) }, [messages, streamText, activity])
  useEffect(() => { stickBottomRef.current = true; setShowJump(false); requestAnimationFrame(() => { const el = transcriptRef.current; if (el) el.scrollTop = el.scrollHeight }) }, [sid])
  useEffect(() => {
    if (!slashOpen || conn !== 'connected') return
    const raw = input.startsWith('/') ? input : '/'
    const timer = setTimeout(() => {
      gw.rpc<{ items?: SlashItem[] }>('complete.slash', { text: raw }).then(r => {
        const items = Array.isArray(r.items) ? r.items : []
        setSlashItems(items)
        setSlashSel(sel => Math.min(sel, Math.max(0, items.length - 1)))
      }).catch(() => { /* keep fallback */ })
    }, 60)
    return () => clearTimeout(timer)
  }, [input, slashOpen, conn])
  useEffect(() => {
    if (conn !== 'connected') return
    // Paste-collapse thresholds come from the gateway config (shared policy with the TUI).
    gw.rpc<{ config?: { paste_collapse_threshold?: number | string; paste_collapse_char_threshold?: number | string } }>('config.get', { key: 'full' }).then(r => {
      const c = r?.config ?? {}
      const lines = Number(c.paste_collapse_threshold); const chars = Number(c.paste_collapse_char_threshold)
      setPasteLimits({ lines: Number.isFinite(lines) && lines > 0 ? lines : 5, chars: Number.isFinite(chars) && chars > 0 ? chars : 2000 })
    }).catch(() => { /* keep defaults */ })
    gw.rpc<{ items?: Array<{ text?: string }> }>('complete.slash', { text: '/' }).then(r => {
      slashNamesRef.current = new Set((r?.items ?? []).map(i => String(i.text ?? '').split(/\s+/)[0]).filter(Boolean))
    }).catch(() => { /* keep builtin fallback */ })
  }, [conn])
  useEffect(() => {
    if (!slashOpen) return
    const h = (e: PointerEvent) => { const t = e.target as Element | null; if (!t || typeof t.closest !== 'function') { setSlashOpen(false); return } if (t.closest('.slash-pop') || t.closest('.slash-btn')) return; setSlashOpen(false) }
    window.addEventListener('pointerdown', h, true); return () => window.removeEventListener('pointerdown', h, true)
  }, [slashOpen])

  const autoPreviewedRef = useRef<Set<string>>(new Set())
  const previewRestoringRef = useRef(false)
  const shownErrorRef = useRef('')
  const bootedRef = useRef(false)
  /** Loopback reach (Hermes preview-reach): against a REMOTE gateway, localhost:PORT names the gateway host's loopback.
   *  Ask the gateway for a preview lease and open a local tunnel (Electron main) so the preview loads as if local. */
  const reachablePreviewUrl = async (rawUrl: string): Promise<string> => {
    const cached = previewReachCacheRef.current[rawUrl]
    if (cached) {
      // Lease refresh: the gateway extends the lease whenever the same target is requested again.
      if (gatewayInfoRef.current.remote && cached !== rawUrl) void gw.rpc('preview.reach', { url: rawUrl }).catch(() => { /* ignore */ })
      return cached
    }
    const g = gatewayInfoRef.current
    if (g.remote) {
      try {
        const u = new URL(rawUrl)
        const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
        if (['localhost', '127.0.0.1', '::1', '0.0.0.0'].includes(host)) {
          if (previewBridgeBasesRef.current.has(`${u.protocol}//${u.host}`)) return rawUrl
          const r = await gw.rpc<{ lease?: string }>('preview.reach', { url: rawUrl })
          if (r?.lease) {
            const b = await window.deapthDesktop?.startPreviewBridge?.({ origin: g.httpOrigin, lease: r.lease })
            if (b?.ok && b.url) {
              previewBridgeBasesRef.current.add(b.url)
              const out = `${b.url}${u.pathname}${u.search}${u.hash}`
              previewReachCacheRef.current[rawUrl] = out
              return out
            }
          }
        }
      } catch { /* fall through to the original URL */ }
    }
    previewReachCacheRef.current[rawUrl] = rawUrl
    return rawUrl
  }
  const openPreviewUrl = (rawUrl: string) => {
    let u = rawUrl.trim(); if (!u) return
    if (!/^https?:\/\//i.test(u)) u = `http://${u}`
    try { const parsed = new URL(u); if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(parsed.hostname)) { void window.deapthDesktop?.openExternal(u); return } } catch { return }
    setBrowserError(''); setBrowserUrl(u); setBrowserInput(u); setInspTab('browser'); setInspectorOpen(true)
  }
  const scanLocalPreview = (text: string) => {
    if (!text) return
    const urls = text.match(/https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/[^\s)\]"'<>]*)?/gi) ?? []
    const candidates: string[] = []
    for (const raw of urls) {
      const u = raw.replace(/[.,;:]+$/, '')
      if (autoPreviewedRef.current.has(u)) continue
      autoPreviewedRef.current.add(u)
      candidates.push(u)
    }
    if (!candidates.length) return
    // Only auto-open when something is actually listening: a URL merely mentioned inside
    // file contents (e.g. a script's "http://127.0.0.1:8080/health") must not pop a blank preview.
    void (async () => {
      for (const u of candidates.slice(0, 5)) {
        let reachable = false
        try {
          if (gatewayInfoRef.current.remote) {
            const pr = await gw.rpc<{ ok?: boolean }>('preview.probe', { url: u }).catch(() => ({ ok: false }))
            reachable = Boolean(pr?.ok)
          } else if (window.deapthDesktop?.probeUrl) {
            const pr = await window.deapthDesktop.probeUrl(u)
            reachable = Boolean(pr?.ok)
          } else {
            const probe = new AbortController(); const timer = window.setTimeout(() => probe.abort(), 1200)
            try { await fetch(u, { method: 'GET', mode: 'no-cors', cache: 'no-store', signal: probe.signal }); reachable = true } catch { reachable = false } finally { window.clearTimeout(timer) }
          }
        } catch { reachable = false }
        if (reachable) { openPreviewUrl(u); return }
      }
    })()
  }
  useEffect(() => {
    const h = (e: Event) => { const u = String((e as CustomEvent)?.detail?.url ?? ''); if (u) openPreviewUrl(u) }
    const fh = (e: Event) => { const p = String((e as CustomEvent)?.detail?.path ?? ''); if (p) { void openPreview(p.split(/[\\/]/).filter(Boolean).pop() || 'file', p); setInspectorOpen(true) } }
    window.addEventListener('deapth-open-preview', h); window.addEventListener('deapth-open-file-preview', fh)
    return () => { window.removeEventListener('deapth-open-preview', h); window.removeEventListener('deapth-open-file-preview', fh) }
  }, [])
  const handleEvent = (ev: GatewayEvent) => {
    // Background sessions: show a working/unread badge instead of dropping their events silently.
    const bgSid = String((ev as unknown as { session_id?: string }).session_id ?? '')
    if (bgSid && bgSid !== sidRef.current) {
      const t = String(ev.type ?? '')
      if (t === 'turn_end' || t === 'message.complete') setSessionActivity(prev => (prev[bgSid] === 'unread' ? prev : { ...prev, [bgSid]: 'unread' }))
      else if (t === 'message.delta' || t === 'tool_started' || t === 'tool_result' || t === 'turn.started' || t === 'assistant/thinking') setSessionActivity(prev => (prev[bgSid] === 'working' ? prev : { ...prev, [bgSid]: 'working' }))
    }

    const p: any = ev.payload ?? {}
    const evSid = ev.session_id
    if (ev.type === 'session.title') { if (evSid && p.title) { setSessions(prev => prev.map(x => x.id === evSid ? { ...x, title: String(p.title), updated_at: Date.now() } : x)) } return }
    if (ev.type === 'sessions.changed') { void refreshSessions(); return }
    if (ev.type === 'workspace.changed' || ev.type === 'workspaces.changed') { void refreshWorkspaces(); return }
    if (ev.type === 'config.changed') { setConfigRev(v => v + 1); void reloadKeybindsRef.current?.(); return }
    if (ev.type === 'sidebar.org.changed') { if (p?.doc) applyOrgDocRef.current(p.doc); return }
    if (ev.type === 'plugins.changed') { setPluginsRev(v => v + 1); return }
    if (ev.type === 'skills.changed') { setSkillsRev(v => v + 1); return }
    if (ev.type === 'approval.request') { setApproval({ prompt_id: String(p.prompt_id ?? p.id ?? ''), payload: p }); return }
    if (ev.type === 'approval.settled' || ev.type === 'approval.resolved' || ev.type === 'approval.cancelled') { setApproval(prev => (!p.prompt_id || prev?.prompt_id === p.prompt_id ? null : prev)); return }
    if (ev.type === 'clarify.request') { setClarify({ prompt_id: String(p.prompt_id ?? p.id ?? ''), questions: Array.isArray(p.questions) ? p.questions : [] }); setClarifyAns({}); return }
    if (ev.type === 'vault.prompt.request') { setVault({ request_id: String(p.request_id ?? ''), action: String(p.action ?? ''), site: String(p.site ?? p.origin ?? ''), hint: String(p.hint ?? '') }); setVaultValue(''); return }
    if (ev.type === 'vault.prompt.cancel') { setVault(prev => (!p.request_id || prev?.request_id === p.request_id ? null : prev)); setVaultValue(''); return }
    if (ev.type === 'error') {
      const msg = String(p.message ?? p.error ?? '')
      if (msg) pushNotice('turn-error', `Error: ${msg}`, { kind: 'error', level: 'error' })
    }
    if (ev.type === 'notification.show') { const key = String(p.key ?? `notice-${Date.now()}`); if (!evSid || !sidRef.current || evSid === sidRef.current) pushNotice(key, String(p.text ?? p.title ?? ''), { kind: String(p.kind ?? 'info'), level: String(p.level ?? 'info') }); return }
    if (ev.type === 'notification.clear') { const key = String(p.key ?? ''); setNotices(prev => prev.filter(n => n.key !== key)); return }
    if (ev.type === 'status.update') { if (!evSid || !sidRef.current || evSid === sidRef.current) pushNotice('status', String(p.text ?? ''), { kind: String(p.kind ?? 'status'), level: 'info' }); return }
    if (ev.type === 'review.summary') {
      if (!evSid || !sidRef.current || evSid === sidRef.current) {
        const txt = String(p.text ?? '').replace(/^Self-improve\s*·\s*/i, '').trim()
        if (txt) setMessages(prev => { for (let i = prev.length - 1; i >= 0; i--) { if (prev[i]!.role === 'assistant') return prev.map((m, xi) => xi === i ? { ...m, review: txt } : m) } return prev })
      }
      return
    }
    if (ev.type.startsWith('workflow.')) {
      if (!evSid || !sidRef.current || evSid === sidRef.current) {
        const phase = ev.type === 'workflow.start' ? `started ${String(p.name ?? p.run_id ?? '')}` : ev.type === 'workflow.phase' ? `phase: ${String(p.title ?? '')}` : ev.type === 'workflow.log' ? String(p.message ?? '') : ev.type === 'workflow.end' ? `ended (${String(p.stop_reason ?? (p.error ? 'error' : 'done'))})` : ev.type.replace('workflow.', '')
        if (phase) pushNotice('workflow', `Workflow · ${phase}`, { kind: 'workflow', level: ev.type === 'workflow.end' && p.error ? 'error' : 'info' })
      }
      return
    }
    if (evSid && sidRef.current && evSid !== sidRef.current) {
      if (ev.type === 'message.complete' || ev.type === 'turn_end') void refreshSessions()
      return
    }
    const seq = typeof ev.seq === 'number' ? ev.seq : (trace.length + 1)
    if (ev.type === 'user/message' || ev.type.startsWith('message.') || ev.type.startsWith('tool.') || ev.type.startsWith('thinking') || ev.type.startsWith('reasoning.') || ev.type.startsWith('subagent.') || ev.type === 'turn_end' || ev.type === 'assistant.thinking') {
      setTrace(prev => [...prev.slice(-1999), { seq, type: ev.type, ts: Date.now(), payload: p }])
    }
    if (ev.type === 'session.usage') {
      setUsageStat(prev => ({ prompt: Number(p.last_prompt_tokens ?? p.prompt_tokens ?? p.input_tokens ?? prev.prompt) || 0, context: Number(p.context_length ?? prev.context) || prev.context, cacheRead: Number(p.cache_read_tokens ?? prev.cacheRead) || 0, input: Number(p.input_tokens ?? p.prompt_tokens ?? prev.input) || 0 }))
    } else if (ev.type === 'user/message') {
      const text = String(p.content ?? p.text ?? '')
      if (text && busyRef.current) {
        const nowTs = Date.now()
        setActivity(prev => [...prev.map(a => ({ ...a, ...(a.kind === 'interim' || a.kind === 'steer' ? { expanded: true } : { expanded: false }), ...(a.kind === 'thinking' && a.status === 'running' ? { status: 'done' as const, endedAt: a.endedAt ?? nowTs } : {}) })), { id: `steer-${++activitySeqRef.current}`, kind: 'steer', name: 'You', detail: '', status: 'done', startedAt: nowTs, endedAt: nowTs, output: text, expanded: true }])
        setNotices(prev => prev.filter(n => n.key !== 'steer'))
      } else if (text) { interruptedRef.current = null; setMessages(prev => [...prev, { role: 'user', text }]); setBusy(true); setNotices(prev => prev.filter(n => n.key !== 'steer')) }
    } else if (ev.type === 'message.delta') {
      if (interruptedRef.current) return
      const d = String(p.text ?? ''); const wasEmpty = streamTextRef.current === ''
      streamTextRef.current += d; setStreamText(prev => prev + d); setBusy(true)
      if (wasEmpty) setActivity(prev => prev.map(a => ({ ...a, ...(a.kind === 'interim' || a.kind === 'steer' ? { expanded: true } : { expanded: false }), ...(a.kind === 'thinking' && a.status === 'running' ? { status: 'done' as const, endedAt: Date.now() } : {}) })))
    }
    else if (ev.type === 'message.complete') {
      const text = String(p.text ?? '')
      const now = Date.now(); const started = turnStartRef.current || now
      const sealed = interruptedRef.current
      if (sealed) {
        const persisted = text.trim()
        if (persisted && persisted.length > sealed.partial.length && persisted.startsWith(sealed.partial)) {
          const nextText = interruptedText(persisted)
          interruptedRef.current = { partial: persisted, text: nextText, ts: now }
          setMessages(prev => {
            for (let i = prev.length - 1; i >= 0; i--) {
              const m = prev[i]!
              if (m.role === 'assistant' && m.text === sealed.text) return prev.map((x, xi) => xi === i ? { ...x, text: nextText } : x)
            }
            return prev
          })
        }
        interruptedRef.current = null
        setStreamText(''); setBusy(false); setActivity([])
        return
      }
      const acts = activityRef.current; const thoughtMs = acts.filter(a => a.kind === 'thinking').reduce((n, a) => n + ((a.endedAt ?? now) - a.startedAt), 0); const tools = acts.filter(a => a.kind === 'tool').length
      const thinking = acts.filter(a => a.kind === 'thinking').map(a => a.output || '').join('\n').trim()
      const interims = acts.filter(a => a.kind === 'interim').map(a => (a.output || '').trim()).filter(Boolean)
      const toolActs = acts.filter(a => a.kind === 'tool')
      const toolList = toolActs.map(a => ({ name: a.name, status: a.status, output: (a.output || '').slice(0, 2000), durationMs: a.endedAt ? a.endedAt - a.startedAt : undefined, parallel: toolActs.some(b => b !== a && a.startedAt < (b.endedAt ?? now) && b.startedAt < (a.endedAt ?? now)) }))
      const steps = acts.filter(a => !(a.kind === 'thinking' && !(a.output || '').trim())).map(a => {
        if (a.kind === 'thinking') return { kind: 'thinking', text: a.output || '', durationMs: a.endedAt ? a.endedAt - a.startedAt : undefined }
        if (a.kind === 'interim') return { kind: 'interim', text: a.output || '' }
        if (a.kind === 'steer') return { kind: 'steer', name: 'You', text: a.output || '' }
        if (a.kind === 'tool') return { kind: 'tool', name: a.name, output: (a.output || '').slice(0, 4000), status: a.status, durationMs: a.endedAt ? a.endedAt - a.startedAt : undefined, parallel: toolActs.some(b => b !== a && a.startedAt < (b.endedAt ?? now) && b.startedAt < (a.endedAt ?? now)) }
        return { kind: a.kind, name: a.name, output: a.output, status: a.status, durationMs: a.endedAt ? a.endedAt - a.startedAt : undefined }
      })
      const rawU = (p.usage && typeof p.usage === 'object') ? p.usage as Record<string, any> : {}
      const usage = { tookMs: Number(rawU.duration_ms) || Math.max(0, now - started), tools: rawU.tool_calls != null ? Number(rawU.tool_calls) : tools, firstTokMs: rawU.first_token_ms != null ? Number(rawU.first_token_ms) : undefined, input: rawU.input != null ? Number(rawU.input) : undefined, output: rawU.output != null ? Number(rawU.output) : undefined, cache: rawU.cache_read != null ? Number(rawU.cache_read) : undefined }
      const finalText = p.status === 'interrupted' ? interruptedText(text) : text
      scanLocalPreview(finalText)
      const sources = Array.isArray(p.sources) ? p.sources.map(String).filter(Boolean) : []
      const fileChanges = Array.isArray(p.file_changes) ? p.file_changes.filter((c: any) => c && typeof c.path === 'string').map((c: any) => ({ path: String(c.path), added: typeof c.added === 'number' ? c.added : undefined, deleted: typeof c.deleted === 'number' ? c.deleted : undefined, created: c.created === true })) : []
      const failedTurn = p.status === 'error' || p.failed === true || Boolean(p.failure_reason) || Boolean(p.error)
      if (failedTurn && !finalText) {
        const reason = String(p.failure_reason ?? p.error ?? p.message ?? 'turn failed')
        setMessages(prev => [...prev, { role: 'assistant', text: `⚠ Turn failed: ${reason}`, ts: now, usage }])
        streamTextRef.current = ''; setStreamText(''); setBusy(false); setActivity([])
        return
      }
      if (finalText) { setMessages(prev => [...prev, { role: 'assistant', text: finalText, ts: now, usage, ...(sources.length ? { sources } : {}), ...(fileChanges.length ? { fileChanges } : {}), summary: { workedMs: Math.max(0, now - started), thoughtMs, tools, thinking: thinking.slice(0, 8000), interims, steps, toolList } }]); if (p.status !== 'interrupted') void window.deapthDesktop?.notify({ title: 'Deapth · turn complete', body: text.slice(0, 160) }) }
      if (usage.input != null || usage.cache != null) setUsageStat(prev => ({ ...prev, prompt: usage.input ?? prev.prompt, input: usage.input ?? prev.input, cacheRead: usage.cache ?? prev.cacheRead }))
      setArtifactRev(v => v + 1)
      streamTextRef.current = ''; setStreamText(''); setBusy(false); setActivity([])
    } else if (ev.type === 'tool.start' || ev.type === 'tool.call') {
      const id = String(p.id ?? p.tool_call_id ?? p.tool_id ?? `${Date.now()}`)
      const pendingText = streamTextRef.current.trim()
      if (pendingText) { streamTextRef.current = ''; setStreamText('') }
      const nowTs = Date.now()
      setActivity(prev => {
        const closed: Activity[] = prev.filter(a => a.id !== id).map(a => ({ ...a, ...(a.kind === 'interim' || a.kind === 'steer' ? { expanded: true } : { expanded: false }), ...(a.kind === 'thinking' && a.status === 'running' ? { status: 'done' as const, endedAt: a.endedAt ?? nowTs } : {}) }))
        if (pendingText) closed.push({ id: `interim-${++activitySeqRef.current}`, kind: 'interim', name: 'Intermediate reply', detail: '', status: 'done', startedAt: nowTs, endedAt: nowTs, output: pendingText, expanded: true })
        closed.push({ id, kind: 'tool', name: String(p.name ?? p.tool ?? 'tool'), detail: String(p.arguments ?? p.args ?? '').slice(0, 140), status: 'running', startedAt: nowTs, expanded: true })
        return closed
      })
    } else if (ev.type === 'tool.complete' || ev.type === 'tool.end') {
      const id = String(p.id ?? p.tool_call_id ?? p.tool_id ?? '')
      const outText = typeof p.result_text === 'string' ? p.result_text : typeof p.content === 'string' ? p.content : typeof p.result === 'string' ? p.result : p.content != null ? JSON.stringify(p.content) : p.result != null ? JSON.stringify(p.result) : undefined
      setActivity(prev => prev.map(a => a.id === id || (!id && a.kind === 'tool' && a.status === 'running') ? { ...a, status: p.isError || p.is_error || p.error ? 'error' : 'done', endedAt: Date.now(), output: outText } : a))
      if (outText) scanLocalPreview(outText)
    } else if (ev.type === 'reasoning.delta') {
      const t = String(p.text ?? p.delta ?? '')
      if (t) setActivity(prev => {
        const last = prev[prev.length - 1]
        if (last && last.kind === 'thinking' && last.status === 'running') {
          const nextOut = (last.output ?? '') + t
          if (!nextOut.trim()) return prev
          return [...prev.slice(0, -1), { ...last, output: nextOut, expanded: true }]
        }
        if (!t.trim()) return prev
        const collapsed = prev.map(a => ({ ...a, ...(a.kind === 'interim' || a.kind === 'steer' ? { expanded: true } : { expanded: false }), ...(a.kind === 'thinking' && a.status === 'running' ? { status: 'done' as const, endedAt: a.endedAt ?? Date.now() } : {}) }))
        return [...collapsed, { id: `thinking-${Date.now()}-${++activitySeqRef.current}`, kind: 'thinking', name: 'Thinking', detail: '', status: 'running', startedAt: Date.now(), output: t, expanded: true }]
      })
    } else if (ev.type === 'assistant.thinking' || ev.type === 'thinking.start') {
      // wait for first non-whitespace reasoning.delta before creating a Thinking block
    } else if (ev.type === 'subagent.spawn_requested' || ev.type === 'subagent.start') {
      const id = String(p.subagent_id ?? p.id ?? 'sub')
      setActivity(prev => [...prev.filter(a => a.id !== `sub:${id}`), { id: `sub:${id}`, kind: 'subagent', name: String(p.goal ?? p.name ?? 'Subagent'), detail: '', status: 'running', startedAt: Date.now() }])
    } else if (ev.type === 'subagent.complete') {
      const id = String(p.subagent_id ?? p.id ?? 'sub')
      setActivity(prev => prev.map(a => a.id === `sub:${id}` ? { ...a, status: p.status === 'completed' ? 'done' : 'error', endedAt: Date.now() } : a)); pushNotice(`subagent-${id}`, `Subagent ${p.status === 'completed' ? 'completed' : 'failed'}${p.goal ? ` · ${String(p.goal).slice(0, 80)}` : ''}`, { kind: 'subagent', level: p.status === 'completed' ? 'info' : 'warn' })
    } else if (ev.type === 'turn_end') { setBusy(false) }
  }

  const refreshSessions = async (): Promise<SessionRow[]> => {
    try {
      const r = await gw.rpc<{ sessions?: SessionRow[] }>('session.list', {})
      const rows = (r.sessions ?? []).filter(s => !s.id.startsWith('__'))
      setSessions(rows)
      return rows
    } catch { return [] }
  }
  const refreshWorkspaces = async () => {
    try {
      const r = await gw.rpc<{ workspaces?: WorkspaceRow[]; lastActiveWorkspaceId?: string; defaultWorkspaceId?: string }>('workspace.list', {})
      const list = r.workspaces ?? []
      if (list.length) {
        setWorkspaces(list)
        const pick = r.lastActiveWorkspaceId || r.defaultWorkspaceId || list[0]!.id
        setWorkspaceId(prev => list.some(w => w.id === prev) ? prev : pick)
      }
    } catch { /* workspace.list optional */ }
  }

  const connect = async () => {
    setConn('connecting'); setConnError('')
    try {
      const info = await window.deapthDesktop?.getVersion()
      if (info) { setVersion(info.version); document.documentElement.dataset.platform = info.platform || '' }
      const g = await window.deapthDesktop?.getGatewayGrant()
      if (!g?.ok || !g.grant) throw new Error(g?.error || 'no gateway grant (preload unavailable outside Electron)')
      try {
        const gu = new URL(String((g.grant as unknown as { url?: string }).url ?? ''))
        const isLoop = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(gu.hostname)
        gatewayInfoRef.current = { remote: !isLoop, httpOrigin: `${gu.protocol === 'wss:' ? 'https:' : 'http:'}//${gu.host}` }
        previewReachCacheRef.current = {}
      } catch { gatewayInfoRef.current = { remote: false, httpOrigin: '' } }
      await gw.connect(g.grant)
      gw.onEvent = handleEvent
      gw.onClose = () => { setConn('error'); setConnError('gateway connection closed'); if (reconnectTimerRef.current === null) { const attempt = ++reconnectAttemptRef.current; const delay = Math.min(15000, 500 * 2 ** Math.min(5, attempt - 1)); reconnectTimerRef.current = window.setTimeout(() => { reconnectTimerRef.current = null; void connect() }, delay) } }
      const caps = await gw.rpc<any>('gateway.capabilities', {}).catch(() => null)
      if (caps?.protocol && caps.protocol !== 'deapth-gateway-v1') throw new Error(`unsupported gateway protocol: ${caps.protocol}`)
      if (caps?.app_version) setGatewayVersion(String(caps.app_version))
      if (caps && Array.isArray(caps.unsupported_methods)) { const um = caps.unsupported_methods.map(String); setUnsupportedMethods(um); if (um.length) setCapNote(`${um.length} unsupported methods: ${um.slice(0, 6).join(', ')}${um.length > 6 ? '…' : ''}`) }
      reconnectAttemptRef.current = 0; setConn('connected'); setConnError(''); if (!coldLoggedRef.current) { coldLoggedRef.current = true; const ms = Math.round(performance.now()); console.log(`[deapth-perf] cold-start-ms=${ms}`) }
      await refreshWorkspaces()
      void loadProfiles()
      const rows = await refreshSessions()
      const last = localStorage.getItem(scopeKey('deapth.lastSession'))
      if (last && !sidRef.current) {
        if (rows.some(x => x.id === last)) void openSession(last)
        else { localStorage.removeItem(scopeKey('deapth.lastSession')); setConnError('Previous session not found — started a fresh draft') }
      } else if (sidRef.current) {
        // Reconnect / gateway restart: resync the open session (clears a stuck busy state, picks up missed events).
        if (rows.some(x => x.id === sidRef.current)) void openSession(sidRef.current)
      } else if (!last && !rows.length) setOnboarding(true)
    } catch (e) { setConn('error'); setConnError(String((e as Error)?.message ?? e)) }
  }
  useEffect(() => { void connect(); return () => { if (reconnectTimerRef.current !== null) window.clearTimeout(reconnectTimerRef.current); gw.close() } }, [])
  useEffect(() => {
    if (conn !== 'connected') return
    let cancelled = false; let timer = 0
    void window.deapthDesktop?.perfSelfTest?.().then(ok => {
      if (!ok || cancelled) return
      timer = window.setTimeout(async () => { try { await gw.rpc('session.create', { workspace_id: workspaceId }); const b = await gw.rpc<any>('session.create', { workspace_id: workspaceId }); const id = String(b?.session_id ?? b?.id ?? ''); if (id) void openSession(id) } catch (e) { console.log(`[deapth-perf] session-switch-error=${String((e as Error)?.message ?? e)}`) } }, 1800)
    }).catch(() => { /* ignore */ })
    return () => { cancelled = true; if (timer) window.clearTimeout(timer) }
  }, [conn])
  useEffect(() => { if (conn !== 'connected') return; gw.rpc<any>('config.get', { key: 'approvals.mode' }).then(r => { const v = String(r?.value ?? ''); if (v) setApprovalMode(v === 'ask' ? 'manual' : v) }).catch(() => { /* optional */ }) }, [conn])
  useEffect(() => {
    if (conn !== 'connected') return
    const t = window.setTimeout(() => { void window.deapthDesktop?.appMetrics().then(r => { if (!r?.ok || !r.metrics) return; const tab = r.metrics.filter(m => m.type === 'Tab'); const kb = (tab.length ? tab : r.metrics).reduce((n, m) => n + m.workingSetSizeKB, 0); console.log(`[deapth-perf] renderer-mem-mb=${Math.round(kb / 1024)}`) }).catch(() => { /* ignore */ }) }, 2500)
    return () => window.clearTimeout(t)
  }, [conn])
  useEffect(() => {
    const onReject = (e: PromiseRejectionEvent) => { const msg = String((e.reason as any)?.message ?? e.reason ?? ''); if (/clipboard|permission|denied|writeText/i.test(msg)) { e.preventDefault(); setConnError(`Action failed: ${msg}`) } }
    window.addEventListener('unhandledrejection', onReject); return () => window.removeEventListener('unhandledrejection', onReject)
  }, [])
  useEffect(() => {
    if (conn !== 'connected') return
    const id = window.setInterval(() => { void gw.rpc('gateway.ping', {}).catch(() => { try { gw.close() } catch { /* onClose schedules reconnect */ } }) }, 20000)
    return () => window.clearInterval(id)
  }, [conn])

  const newSession = async (): Promise<string | null> => {
    if (sid && messages.length === 0 && attachments.length === 0 && pasteChips.length === 0 && !busy) { setOnboarding(false); return sid }
    try {
      const r = await gw.rpc<{ session_id: string }>('session.create', { source: 'desktop', request_id: `gui-${Date.now()}`, workspaceId })
      interruptedRef.current = null; setSid(r.session_id); setMessages([]); setTrace([]); setStreamText(''); setActivity([]); setBusy(false); setOnboarding(false)
      setPasteChips([]); setAttachments([]); pasteSeqRef.current = 0
      setUsageStat(prev => ({ prompt: 0, context: prev.context || 1000000, cacheRead: 0, input: 0 })); setCtxChars(0); autoPreviewedRef.current.clear()
      previewRestoringRef.current = true; setInspectorOpen(false); setInspTab('trace'); setBrowserUrl(''); setBrowserInput(''); setBrowserError(''); setPreview(null); window.setTimeout(() => { previewRestoringRef.current = false }, 0)
      await refreshSessions()
      return r.session_id
    } catch (e) { setConnError(String((e as Error)?.message ?? e)); return null }
  }

  const openSession = async (id: string) => {
    switchStartRef.current = performance.now()
    setSessionActivity(prev => { if (!prev[id]) return prev; const n = { ...prev }; delete n[id]; return n })
    setPasteChips([]); setAttachments([]); pasteSeqRef.current = 0
    autoPreviewedRef.current.clear()
    try {
      const r = await gw.rpc<any>('session.resume', { session_id: id })
      const msgs: ChatMsg[] = buildRestoredMessages(r.messages ?? [])
      const evRes = await gw.rpc<{ events?: Array<{ seq?: number; type?: string; payload?: any; ts?: number }>; items?: Array<{ seq?: number; type?: string; payload?: any; ts?: number }> }>('session.events.since', { session_id: id, since_seq: 0 }).catch(() => null)
      const rows = (evRes?.events ?? evRes?.items ?? []).filter(Boolean)
      // Restore sources / file-change lists: prefer the per-session sidecar (not subject to event ring truncation), fallback to durable events.
      const sidecarMeta = Array.isArray(r.message_meta) ? r.message_meta.filter((x: any) => x && typeof x === 'object') : []
      const completions = sidecarMeta.length ? sidecarMeta : rows.filter(x => x?.type === 'message.complete').map(x => (x.payload ?? {}) as Record<string, any>)
      const aiIdxs = msgs.map((m, i) => m.role === 'assistant' ? i : -1).filter(i => i >= 0)
      for (let ci = completions.length - 1, mi = aiIdxs.length - 1; ci >= 0 && mi >= 0; ci--, mi--) {
        const cp = completions[ci] || {}; const idx = aiIdxs[mi]!
        const srcs = Array.isArray(cp.sources) ? cp.sources.map(String).filter(Boolean) : []
        const fcs = Array.isArray(cp.file_changes) ? cp.file_changes.filter((c: any) => c && typeof c.path === 'string').map((c: any) => ({ path: String(c.path), added: typeof c.added === 'number' ? c.added : undefined, deleted: typeof c.deleted === 'number' ? c.deleted : undefined, created: c.created === true })) : []
        if (srcs.length || fcs.length) msgs[idx] = { ...msgs[idx]!, ...(srcs.length ? { sources: srcs } : {}), ...(fcs.length ? { fileChanges: fcs } : {}) }
      }
      const mapped = rows.map((ev, i) => ({ seq: Number(ev.seq ?? i + 1), type: String(ev.type ?? 'event'), ts: Number(ev.ts ?? Date.now()), payload: ev.payload ?? {} }))
      // Override per-turn worked/total duration from message.complete usage (transcript only stores the last LLM call duration).
      const completeUsages = mapped.filter(x => x.type === 'message.complete').map(x => (x.payload?.usage ?? null) as Record<string, any> | null)
      for (let ci = completeUsages.length - 1, mi = aiIdxs.length - 1; ci >= 0 && mi >= 0; ci--, mi--) {
        const u = completeUsages[ci]; if (!u || typeof u.duration_ms !== 'number') continue
        const idx = aiIdxs[mi]!; const m = msgs[idx]!; const total = Number(u.duration_ms)
        msgs[idx] = { ...m, usage: { ...(m.usage ?? {}), tookMs: total, firstTokMs: u.first_token_ms != null ? Number(u.first_token_ms) : m.usage?.firstTokMs, input: u.input != null ? Number(u.input) : m.usage?.input, output: u.output != null ? Number(u.output) : m.usage?.output, cache: u.cache_read != null ? Number(u.cache_read) : m.usage?.cache }, ...(m.summary ? { summary: { ...m.summary, workedMs: total } } : {}) }
      }
      // Attach persisted self-improve review summaries to the assistant message they followed.
      let completionOrdinal = -1
      for (const rv of mapped) {
        if (rv.type === 'message.complete') completionOrdinal++
        else if (rv.type === 'review.summary') {
          const txt = String(rv.payload?.text ?? '').replace(/^Self-improve\s*·\s*/i, '').trim()
          if (!txt) continue
          const aiPos = completionOrdinal >= 0 ? aiIdxs[completionOrdinal] : aiIdxs[aiIdxs.length - 1]
          if (aiPos != null) msgs[aiPos] = { ...msgs[aiPos]!, review: txt }
        }
      }
      autoPreviewedRef.current.clear()
      const savedPreview = loadPreviewStore()[id]
      previewRestoringRef.current = true
      setInspectorOpen(Boolean(savedPreview?.inspectorOpen))
      setInspTab(savedPreview?.inspTab === 'browser' || savedPreview?.inspTab === 'files' || savedPreview?.inspTab === 'artifacts' ? savedPreview.inspTab : 'trace')
      setBrowserUrl(String(savedPreview?.browserUrl || '')); setBrowserInput(String(savedPreview?.browserInput || savedPreview?.browserUrl || '')); setBrowserError('')
      if (savedPreview?.preview?.path) { void openPreview(savedPreview.preview.name, savedPreview.preview.path, savedPreview.preview.mime) } else setPreview(null)
      window.setTimeout(() => { previewRestoringRef.current = false }, 0)
      interruptedRef.current = null; setSid(id); setMessages(msgs); setStreamText(''); setActivity([]); setBusy(Boolean(r.running))
      const hasUser = mapped.some(x => x.type === 'user/message' || x.type === 'message.user')
      const syntheticUsers = hasUser ? [] : msgs.filter(m => m.role === 'user').map((m, i) => ({ seq: -(i + 1), type: 'user/message', ts: Date.now() - (msgs.length - i) * 1000, payload: { content: m.text } }))
      setTrace([...syntheticUsers, ...mapped].slice(-2000))
      const usageEvs = mapped.filter(x => x.type === 'session.usage')
      if (usageEvs.length) { const u: any = usageEvs[usageEvs.length - 1]!.payload || {}; setUsageStat({ prompt: Number(u.last_prompt_tokens ?? u.prompt_tokens ?? u.input_tokens ?? 0) || 0, context: Number(u.context_length ?? 1000000) || 1000000, cacheRead: Number(u.cache_read_tokens ?? 0) || 0, input: Number(u.input_tokens ?? u.prompt_tokens ?? 0) || 0 }) }
      else { const lastA = [...msgs].reverse().find(m => m.role === 'assistant' && m.usage); if (lastA) setUsageStat(prev => ({ ...prev, prompt: lastA.usage?.input ?? prev.prompt, input: lastA.usage?.input ?? prev.input, cacheRead: lastA.usage?.cache ?? prev.cacheRead })) }
      if (r.pending_approval) gw.rpc<any>('approval.pending', { session_id: id }).then(x => { const a = x?.approvals?.[0]; if (a) setApproval({ prompt_id: String(a.prompt_id ?? a.request_id ?? ''), payload: a }) }).catch(() => { /* optional */ })
      const t0 = switchStartRef.current; if (t0) { switchStartRef.current = null; requestAnimationFrame(() => requestAnimationFrame(() => console.log(`[deapth-perf] session-switch-ms=${Math.round(performance.now() - t0)}`))) }
    } catch (e) { setConnError(String((e as Error)?.message ?? e)) }
  }

  const regenerateMessage = async (idx: number) => {
    if (busy || !sid) return
    const prevUser = [...messages.slice(0, idx)].reverse().find(m => m.role === 'user')
    if (!prevUser) return
    try { interruptedRef.current = null; setMessages(prev => [...prev, { role: 'user', text: prevUser.text }]); appendLocalTrace('user/message', { content: prevUser.text }); setCtxChars(c => c + prevUser.text.length + 24); setBusy(true); turnStartRef.current = Date.now(); await gw.rpc('prompt.submit', { session_id: sid, text: prevUser.text, early_admission: true }) } catch (e) { setBusy(false); setConnError(String((e as Error)?.message ?? e)) }
  }
  const executeSlashCommand = async (raw: string) => {
    const cmd = raw.trim(); if (!cmd) return
    setSlashOpen(false)
    try {
      let target = sid
      if (!target) { target = await newSession(); if (!target) return }
      const r = await gw.rpc<{ output?: string | null }>('slash.exec', { command: cmd.startsWith('/') ? cmd : `/${cmd}`, session_id: target })
      const out = String(r?.output ?? '').trim()
      const name = cmd.replace(/^\//, '').split(/\s+/)[0]
      setMessages(prev => [...prev, { role: 'assistant', text: out || `/${name} — done`, ts: Date.now() }])
    } catch (e) { setConnError(`/${cmd.replace(/^\//, '').split(/\s+/)[0]} failed: ${String((e as Error)?.message ?? e)}`) }
  }
  const submit = async () => {
    const firstToken = input.trim().split(/\s+/)[0] || ''
    if (input.trim() && !input.includes('\n') && firstToken.startsWith('/') && (slashNamesRef.current.has(firstToken) || /^\/(help|model|reasoning|compress|approve|deny|workspace|skills|usage|new|clear|status|save|export|memory|sessions|tools|config)$/i.test(firstToken))) {
      const cmd = input.trim(); setInput(''); setSlashOpen(false); resetComposerHeight(); void executeSlashCommand(cmd); return
    }
    const pastes = pasteChips.slice()
    const atts = attachments.slice()
    const text = [input.trim(), ...pastes.map(p => `[Pasted text #${p.id}: ${p.lines} lines → ${p.path}]`)].filter(Boolean).join('\n')
    // Attachments alone are a valid submission (Hermes: payload = text OR attachments).
    if (!text && !atts.length) return
    if (busy) {
      if (!sid) return
      const restoreBusyDraft = () => { setInput(input); setPasteChips(pastes); setAttachments(atts) }
      if (atts.length) {
        // Steer injects text only: attachments have to travel with a queued prompt.
        try {
          await gw.rpc('prompt.submit', { session_id: sid, text, attachments: atts, queued: true, early_admission: true })
          setInput(''); setPasteChips([]); setAttachments([]); setSlashOpen(false); resetComposerHeight()
          setMessages(prev => [...prev, { role: 'user', text, attachments: atts }])
          pushNotice('steer', 'Queued — will run when the current turn finishes', { kind: 'steer', level: 'info' })
        } catch (e) { setConnError(`Queue failed: ${String((e as Error)?.message ?? e)}`); restoreBusyDraft() }
        return
      }
      setInput(''); setPasteChips([]); setAttachments([]); setSlashOpen(false); resetComposerHeight()
      try {
        const r = await gw.rpc<{ steered?: boolean; status?: string }>('session.steer', { session_id: sid, message: text })
        if (r?.steered === true) {
          pushNotice('steer', 'Correction queued — injected into the running turn after the current step', { kind: 'steer', level: 'info' })
        } else {
          // The turn already ended (or steering was refused): queue instead of dropping the draft.
          await gw.rpc('prompt.submit', { session_id: sid, text, queued: true, early_admission: true })
          setMessages(prev => [...prev, { role: 'user', text }])
          pushNotice('steer', 'Queued — will run when the current turn finishes', { kind: 'steer', level: 'info' })
        }
      } catch (e) { setNotices(prev => prev.filter(n => n.key !== 'steer')); setConnError(String((e as Error)?.message ?? e)); restoreBusyDraft() }
      return
    }
    let target = sid
    if (!target) {
      target = await newSession()
      if (!target) return
    }
    setInput(''); setPasteChips([]); setAttachments([]); setSlashOpen(false); resetComposerHeight()
    setMessages(prev => [...prev, { role: 'user', text, ...(atts.length ? { attachments: atts } : {}) }])
    appendLocalTrace('user/message', { content: text })
    setCtxChars(c => c + text.length + 24)
    interruptedRef.current = null; setBusy(true); turnStartRef.current = Date.now()
    try { await gw.rpc('prompt.submit', { session_id: target, text, early_admission: true, ...(atts.length ? { attachments: atts } : {}) }) }
    catch (e) {
      // Keep the user's draft: restore composer state and drop the optimistic bubble.
      setBusy(false)
      setMessages(prev => prev.slice(0, -1))
      setInput(input); setPasteChips(pastes); setAttachments(atts)
      setConnError(`Send failed: ${String((e as Error)?.message ?? e)} — draft restored`)
    }
  }
  useEffect(() => {
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files')
    const onEnter = (e: DragEvent) => { if (!hasFiles(e)) return; dragDepthRef.current += 1; setDragOver(true) }
    const onLeave = (e: DragEvent) => { if (!hasFiles(e)) return; dragDepthRef.current = Math.max(0, dragDepthRef.current - 1); if (dragDepthRef.current === 0) setDragOver(false) }
    const onOver = (e: DragEvent) => { if (!hasFiles(e)) return; e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy' }
    const onDrop = (e: DragEvent) => {
      if (e.defaultPrevented) return
      dragDepthRef.current = 0; setDragOver(false)
      const files = Array.from(e.dataTransfer?.files ?? [])
      if (files.length) {
        e.preventDefault()
        const paths = files.map(f => window.deapthDesktop?.pathForFile(f) || '').filter(Boolean)
        if (paths.length) void stageAttachments(paths).then(addAttachments)
        return
      }
      const uri = e.dataTransfer?.getData('text/uri-list') ?? ''
      if (uri.trim()) { e.preventDefault(); insertTextAtCursor(uri.split(/\r?\n/).find(l => l && !l.startsWith('#')) ?? uri) }
    }
    window.addEventListener('dragenter', onEnter); window.addEventListener('dragleave', onLeave); window.addEventListener('dragover', onOver); window.addEventListener('drop', onDrop)
    return () => { window.removeEventListener('dragenter', onEnter); window.removeEventListener('dragleave', onLeave); window.removeEventListener('dragover', onOver); window.removeEventListener('drop', onDrop) }
  }, [sid])
  const onDropFiles = (e: React.DragEvent) => {
    e.preventDefault(); setDragOver(false)
    const files = Array.from(e.dataTransfer?.files ?? [])
    if (!files.length) return
    const paths = files.map(f => window.deapthDesktop?.pathForFile(f) || '').filter(Boolean)
    if (paths.length) void stageAttachments(paths).then(addAttachments)
  }
  const openUiPluginPreview = async (p: { key: string; name: string; permissions?: string[] }) => {
    setUiPluginPreviewErr('')
    const perms = (p.permissions || []).join(', ') || 'none'
    if (!window.confirm(`Load UI plugin "${p.name}" in a sandboxed preview?\n\nPermissions: ${perms}\n\nScripts run without Node, Electron, host storage or same-origin access.`)) return
    const r = await window.deapthDesktop?.getUiPluginEntry(p.key)
    if (!r?.ok || r.html === undefined) { setUiPluginPreviewErr(r?.error || 'cannot load UI plugin entry'); return }
    setUiPluginPreview({ name: r.name || p.name, html: r.html })
  }
  const previewReqRef = useRef(0)
  const openPreview = async (name: string, path: string, knownMime?: string) => {
    const req = ++previewReqRef.current
    const mine = () => req === previewReqRef.current
    setPreview({ name, path, kind: 'none', content: 'Loading…' })
    const r = await window.deapthDesktop?.artifactFetch(path)
    if (!mine()) return
    if (!r?.ok) { setPreview({ name, path, kind: 'none', content: '', error: r?.error || 'preview unavailable' }); return }
    const mime = r.mime || knownMime || 'application/octet-stream'
    const b64 = r.base64 || ''
    previewB64Ref.current = b64
    if (mime.startsWith('image/svg')) { setPreview({ name, path, kind: 'svg', content: `data:image/svg+xml;base64,${b64}`, mime }); return }
    if (mime.startsWith('image/')) { setPreview({ name, path, kind: 'image', content: `data:${mime};base64,${b64}`, mime }); return }
    if (mime === 'application/pdf') { setPreview({ name, path, kind: 'pdf', content: `data:application/pdf;base64,${b64}`, mime }); return }
    if (mime === 'text/html' || mime.startsWith('text/html')) {
      try { const bin = atob(b64); const bytes = Uint8Array.from(bin, c => c.charCodeAt(0)); setPreview({ name, path, kind: 'html', content: new TextDecoder().decode(bytes.slice(0, 400_000)), mime }); return } catch { /* fall through */ }
    }
    const textLikeMime = mime.startsWith('text/') || /json|xml|javascript|typescript|yaml|markdown|svg/.test(mime)
    const textLikeName = /\.(md|markdown|txt|json|jsonl|ya?ml|toml|ini|cfg|conf|env|log|csv|tsv|ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|fish|sql|html?|css|scss|less|vue|svelte|xml|svg|diff|patch)$/i.test(name)
    if (textLikeMime || (mime === 'application/octet-stream' && textLikeName)) {
      try {
        const bin = atob(b64); const bytes = Uint8Array.from(bin, c => c.charCodeAt(0))
        // binary sniff: NUL byte in the first 8 KB → refuse to decode as text (Hermes preview-file warning)
        const probe = bytes.slice(0, 8192)
        if (probe.includes(0)) { setPreview({ name, path, kind: 'none', content: '', error: 'binary file — preview not supported (use Reveal in Finder)', mime }); return }
        const truncated = bytes.length > 240_000
        const decoder = new TextDecoder()
        const text = decoder.decode(bytes.slice(0, 240_000), { stream: truncated })
        setPreview({ name, path, kind: 'text', content: truncated ? `${text}\n\n… (truncated: showing first 240 KB of ${(bytes.length / 1024).toFixed(0)} KB)` : text, mime }); return
      } catch { setPreview({ name, path, kind: 'none', content: '', error: 'cannot decode text' }); return }
    }
    setPreview({ name, path, kind: 'none', content: '', error: `preview not supported for ${mime}`, mime })
  }
  const autoGrow = (el: HTMLTextAreaElement) => { el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 160)}px` }
  const insertTextAtCursor = (snippet: string) => {
    const el = composerRef.current; const cur = input; const start = el?.selectionStart ?? cur.length; const end = el?.selectionEnd ?? cur.length
    const next = cur.slice(0, start) + snippet + cur.slice(end); setInput(next)
    requestAnimationFrame(() => { if (el) { el.focus(); const pos = start + snippet.length; el.setSelectionRange(pos, pos); autoGrow(el) } })
  }
  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const cd = e.clipboardData
    const txt = cd?.getData('text/plain') ?? ''
    // Images / files win over text (Hermes composer: file/image path runs before text).
    const hasImage = Boolean((cd?.items && Array.from(cd.items).some(it => it.type.startsWith('image/'))) || (cd?.files && Array.from(cd.files).some(f => f.type.startsWith('image/'))))
    if (hasImage) {
      e.preventDefault()
      // Gateway clipboard.paste: session-tagged uploads/ + platform handlers (Hermes parity); Electron IPC is the fallback.
      try {
        const r = await gw.rpc<{ attached?: boolean; path?: string; message?: string }>('clipboard.paste', { ...(sid ? { session_id: sid } : {}) })
        if (r?.attached && r.path) { addAttachments([String(r.path)]); return }
        if (r?.message && !txt) pushNotice('clip-err', `Clipboard image: ${r.message}`, { kind: 'error', level: 'warn' })
      } catch { /* fall back to the Electron IPC below */ }
      const saved = await window.deapthDesktop?.saveClipboardImage()
      if (saved) addAttachments([saved])
      else if (!txt) pushNotice('clip-err', 'Clipboard paste failed — no image could be attached', { kind: 'error', level: 'warn' })
      return
    }
    if (!txt) {
      // Finder-copied files (File objects that still carry a path) are attached like dropped files.
      const files = Array.from(cd?.files ?? []).map(f => window.deapthDesktop?.pathForFile(f) || '').filter(Boolean)
      if (files.length) { e.preventDefault(); const staged = await stageAttachments(files); addAttachments(staged) }
      return
    }
    const normalized = txt.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    const lineCount = normalized.split('\n').length
    const over = lineCount > pasteLimits.lines || normalized.length >= pasteLimits.chars
    if (!over) return
    e.preventDefault()
    const seq = ++pasteSeqRef.current
    const localFallback = () => {
      void window.deapthDesktop?.savePaste({ text: normalized, seq }).then(r => {
        if (r?.ok && r.path) setPasteChips(prev => [...prev, { id: seq, lines: r.lines ?? lineCount, path: r.path as string }])
        else insertTextAtCursor(normalized)
      }).catch(() => insertTextAtCursor(normalized))
    }
    // Store the paste in the session's workspace artifacts (previewable via /artifact); the local
    // IPC fallback writes under ~/.deapth/pastes when the gateway isn't available.
    void gw.rpc<{ path?: string; lines?: number }>('paste.collapse', { text: normalized, ...(sid ? { session_id: sid } : {}) })
      .then(r => {
        if (r && r.path) setPasteChips(prev => [...prev, { id: seq, lines: r.lines ?? lineCount, path: String(r.path) }])
        else localFallback()
      })
      .catch(localFallback)
  }
  const resetComposerHeight = () => { if (composerRef.current) composerRef.current.style.height = 'auto' }
  /** Stage picked/dropped files into the session workspace artifacts (gateway file.attach stage:true) so the
   *  attachment has a persistent, previewable path right away (Hermes file.attach staging). Falls back to the source path. */
  const stageAttachments = async (paths: string[]): Promise<string[]> => {
    if (!paths.length) return paths
    const out: string[] = []
    for (const p of paths) {
      try {
        const r = await gw.rpc<{ path?: string; ok?: boolean; error?: string }>('file.attach', { path: p, stage: true, ...(sid ? { session_id: sid } : {}) })
        if (r && r.ok === false) { pushNotice('attach-err', `Attachment skipped: ${r.error || 'not a file'}`, { kind: 'error', level: 'warn' }); continue }
        out.push(r?.path || p)
      } catch { out.push(p) }
    }
    return out
  }
  const addAttachments = (paths: string[]) => {
    if (!paths.length) return
    setAttachments(prev => {
      const seen = new Set(prev)
      const fresh = paths.filter(p => p && !seen.has(p) && (seen.add(p), true))
      const room = Math.max(0, 8 - prev.length)
      if (fresh.length > room) setTimeout(() => pushNotice('attach-limit', `At most 8 attachments per message — ${fresh.length - room} skipped`, { kind: 'error', level: 'warn' }), 0)
      return [...prev, ...fresh.slice(0, room)]
    })
  }
  const pickAttachments = async () => { try { const files = await window.deapthDesktop?.pickFiles(); if (files?.length) { const staged = await stageAttachments(files); addAttachments(staged) } } catch { /* ignore */ } }
  const renameSession = async (id: string) => {
    const title = editTitle.trim(); if (!title) { setEditingId(null); return }
    try { await gw.rpc('session.mutate', { session_id: id, operation: 'rename', payload: { title } }); setEditingId(null); await refreshSessions() } catch (e) { setConnError(String((e as Error)?.message ?? e)) }
  }
  const restartLocalGateway = async () => {
    setConnMsg(''); setGatewayRestarting(true)
    try {
      const r = await window.deapthDesktop?.restartGateway()
      if (!r?.ok) { setConnMsg(r?.error || 'gateway restart failed'); return }
      setConnMsg('Local gateway stopped; desktop will spawn a fresh one on reconnect…')
      setRestartNeeded(null)
      try { gw.close() } catch { /* ignore */ }
    } catch (e) { setConnMsg(String((e as Error)?.message ?? e)) } finally { setGatewayRestarting(false) }
  }
  const testRemote = async () => {
    setConnProbeMsg('Probing…'); setConnMsg('')
    try { const r = await window.deapthDesktop?.testConnection({ url: connUrl, ticket: connTicket }); setConnProbeMsg(r?.ok ? `✓ reachable · ${r.latency_ms ?? 0}ms${r.version ? ` · v${r.version}` : ''}` : `✗ ${r?.error || 'probe failed'}`); return r?.ok === true } catch (e) { setConnProbeMsg(`✗ ${String((e as Error)?.message ?? e)}`); return false }
  }
  const saveRemote = async () => {
    setConnMsg(''); setConnProbeMsg('')
    const probe = await window.deapthDesktop?.testConnection({ url: connUrl, ticket: connTicket })
    if (!probe?.ok) { setConnProbeMsg(`✗ ${probe?.error || 'probe failed'}`); setConnMsg('Gateway was not saved: connection probe failed'); return }
    setConnProbeMsg(`✓ reachable · ${probe.latency_ms ?? 0}ms${probe.version ? ` · v${probe.version}` : ''}`)
    const r = await window.deapthDesktop?.saveConnection({ name: connName, url: connUrl, ticket: connTicket, version: probe.version })
    if (!r?.ok) { setConnMsg(r?.error || 'save failed'); return }
    setConnName(''); setConnUrl(''); setConnTicket(''); setConnMsg('saved (probe passed)')
    const list = await window.deapthDesktop?.listConnections(); if (list) { setConnections(list.connections); setActiveConnId(list.activeId) }
  }
  const activateRemote = async (id: string | null) => {
    await window.deapthDesktop?.activateConnection(id); setActiveConnId(id); setConnMsg(id ? 'switched — reconnecting…' : 'switched to local — reconnecting…')
    gw.close(); await new Promise(r => setTimeout(r, 250)); await connect()
  }
  const importTheme = async () => {
    const r = await window.deapthDesktop?.importTheme(); if (!r) return
    if (r.canceled) return
    if (!r.ok || !r.theme) { setThemeMsg(r.error || 'import failed'); return }
    const root = document.documentElement
    for (const [k, v] of Object.entries(r.theme.tokens)) root.style.setProperty(`--${k}`, v)
    localStorage.setItem('deapth.customTheme', JSON.stringify(r.theme))
    setThemeMsg(`Imported theme: ${r.theme.name} (${Object.keys(r.theme.tokens).length} tokens)`)
  }
  const exportTheme = async () => {
    const cs = getComputedStyle(document.documentElement)
    const tokens: Record<string, string> = {}
    for (const k of ['bg-base', 'bg-app', 'bg-raised', 'bg-sidebar', 'border-subtle', 'border-strong', 'text-primary', 'text-secondary', 'text-muted', 'accent', 'accent-soft', 'accent-2', 'accent-2-soft', 'success', 'warn', 'danger']) tokens[k] = cs.getPropertyValue(`--${k}`).trim()
    const r = await window.deapthDesktop?.exportTheme({ id: theme, name: theme, tokens })
    setThemeMsg(r?.ok ? `Exported theme → ${r.path}` : (r?.canceled ? '' : (r?.error || 'export failed')))
  }
  const bindProject = async () => {
    const id = bindWs.trim() || workspaceId; const dir = bindDir.trim(); if (!id || !dir) { setConnError('Workspace id and projectDir are required'); return }
    try { await gw.rpc('workspace.bindProject', { id, projectDir: dir }); setBindDir(''); await refreshWorkspaces() }
    catch (e) { setConnError(String((e as Error)?.message ?? e)) }
  }
  const saveApprovalMode = async (mode: string) => {
    try { await gw.rpc('config.set', { key: 'approvals.mode', value: mode }); setApprovalMode(mode); setToolsMsg(`Approval mode: ${mode}`) } catch (e) { setToolsMsg(String((e as Error)?.message ?? e)) }
  }
  const loadTools = async () => { try { const r = await gw.rpc<{ tools?: any[] }>('tools.list', {}); setToolsList(Array.isArray(r.tools) ? r.tools : []); setToolsMsg('') } catch (e) { setToolsMsg(String((e as Error)?.message ?? e)) } }
  const toggleTool = async (name: string, available: boolean) => { try { const r = await gw.rpc<any>('tools.configure', { action: available ? 'disable' : 'enable', names: [name] }); setToolsMsg(`${available ? 'disabled' : 'enabled'}: ${(r?.changed ?? [name]).join(', ')}`); await loadTools() } catch (e) { setToolsMsg(String((e as Error)?.message ?? e)) } }
  useEffect(() => { if (showSettings && wbSection === 'tools' && conn === 'connected') { void gw.rpc<any>('config.get', { key: 'approvals.mode' }).then(r => { if (r?.value) setApprovalMode(String(r.value)) }).catch(() => { /* ignore */ }); void loadTools() } }, [showSettings, wbSection, conn])
  const wbDirty = Boolean(secretName.trim() || secretValue.trim() || modelDraft.trim() || bindDir.trim())
  useEffect(() => {
    if (!wbDirty) return
    const handler = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', handler); return () => window.removeEventListener('beforeunload', handler)
  }, [wbDirty])
  const checkUpdates = async () => {
    const repo = (updateRepo.trim() || 'anyforge/deapth-agent'); localStorage.setItem('deapth.updateRepo', repo); setUpdateMsg('Checking…'); setUpdateUrl('')
    try {
      const r = await window.deapthDesktop?.checkUpdates(repo)
      if (!r?.ok) { setUpdateMsg(r?.error || 'update check failed'); return }
      setUpdateInfo({ hasUpdate: !!r.hasUpdate, latest: r.latest, behind: typeof r.behind === 'number' ? r.behind : null })
      const parts: string[] = []
      if (r.hasUpdate) parts.push(`Update available: ${r.latest} (current ${r.current})`)
      else if (r.latest) parts.push(`Desktop is on the latest release (${r.current}; latest release ${r.latest})`)
      else parts.push(`Release check: ${r.releaseError || 'no published releases found'}`)
      if (typeof r.behind === 'number') parts.push(r.behind > 0 ? `${r.behind} commit${r.behind === 1 ? '' : 's'} behind origin/main` : 'Source checkout is up to date')
      else if (r.behindError) parts.push(`Source check: ${r.behindError}`)
      setUpdateMsg(parts.join(' · '))
      setUpdateUrl(r.url || '')
    } catch (e) { setUpdateMsg(String((e as Error)?.message ?? e)) }
  }
  const runUpdate = async () => {
    const ok = window.confirm('This will quit Deapth, run `deapth update` in a terminal window (rebuilds CLI / TUI / runtime and this desktop app), then reopen Deapth automatically.\n\nContinue?')
    if (!ok) return
    setUpdateBusy(true)
    try {
      const r = await window.deapthDesktop?.runUpdate()
      if (!r?.ok) { setUpdateMsg(r?.error || 'could not start the update'); setUpdateBusy(false); return }
      setUpdateMsg('Terminal opened — Deapth will quit and update, then reopen automatically.')
    } catch (e) { setUpdateMsg(String((e as Error)?.message ?? e)); setUpdateBusy(false) }
  }
  const runDoctor = async () => {
    setDoctorBusy(true); setDoctorOut('')
    try { const r = await window.deapthDesktop?.runDoctor(); setDoctorOut(r?.ok ? (r.stdout || 'doctor ok') : `${r?.error || ''}\n${r?.stdout || ''}${r?.stderr || ''}`.trim() || 'doctor failed') } catch (e) { setDoctorOut(String((e as Error)?.message ?? e)) } finally { setDoctorBusy(false) }
  }
  const testModelRuntime = async () => {
    setModelTest('Testing…')
    try { const r = await gw.rpc<any>('setup.runtime_check', { ...(modelInfo.provider ? { provider: modelInfo.provider } : {}) }); setModelTest(r?.ok ? `OK · ${r.provider}/${r.model} (${r.source || 'default'})` : `${r?.error_code || 'error'}: ${r?.error || 'not ready'}`) } catch (e) { setModelTest(String((e as Error)?.message ?? e)) }
  }
  const toggleVoiceRecord = async () => {
    if (transcribing) return
    if (recording && recorderRef.current) { setTranscribing(true); recorderRef.current.stop(); return }
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('microphone API unavailable in this runtime')
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const chunks: Blob[] = []
      const rec = new MediaRecorder(stream)
      recorderRef.current = rec
      rec.ondataavailable = ev => { if (ev.data.size) chunks.push(ev.data) }
      rec.onerror = () => {
        setRecording(false); setTranscribing(false); recorderRef.current = null
        for (const t of stream.getTracks()) t.stop()
        pushNotice('voice-error', T('voiceFailed').replace('{error}', 'MediaRecorder error'), { kind: 'voice', level: 'error', ttlMs: 6000 })
      }
      rec.onstop = async () => {
        setRecording(false); recorderRef.current = null
        for (const t of stream.getTracks()) t.stop()
        setTranscribing(true)
        try {
          const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' })
          const buf = new Uint8Array(await blob.arrayBuffer())
          let bin = ''; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000))
          const b64 = btoa(bin)
          if (!b64) throw new Error(T('voiceNoSpeech'))
          const r = await gw.rpc<any>('voice.transcribe', { audio_base64: b64, format: 'webm' })
          const text = String(r?.text ?? r?.transcript ?? '').trim()
          if (!text) throw new Error(T('voiceNoSpeech'))
          setInput(prev => (prev ? prev + ' ' : '') + text)
          requestAnimationFrame(() => { if (composerRef.current) { composerRef.current.focus(); autoGrow(composerRef.current); const n = composerRef.current.value.length; composerRef.current.setSelectionRange(n, n) } })
        } catch (e) {
          pushNotice('voice-error', T('voiceFailed').replace('{error}', String((e as Error)?.message ?? e)), { kind: 'voice', level: 'error', ttlMs: 6000 })
        } finally { setTranscribing(false); setRecordMs(0) }
      }
      rec.start(); setRecording(true); setRecordMs(0)
    } catch (e) {
      setRecording(false); setTranscribing(false)
      pushNotice('voice-error', T('voiceDenied').replace('{error}', String((e as Error)?.message ?? e)), { kind: 'voice', level: 'error', ttlMs: 6000 })
    }
  }

  const parallelToolIds = useMemo(() => {
    const ids = new Set<string>()
    const tools = activity.filter(a => a.kind === 'tool')
    for (let i = 0; i < tools.length; i++) for (let j = i + 1; j < tools.length; j++) {
      const a = tools[i]!, b = tools[j]!
      const ae = a.endedAt ?? Number.POSITIVE_INFINITY; const be = b.endedAt ?? Number.POSITIVE_INFINITY
      if (a.startedAt < be && b.startedAt < ae) { ids.add(a.id); ids.add(b.id) }
    }
    return ids
  }, [activity])
  const visibleMessages = useMemo(() => {
    const base = showAllMessages || messages.length <= 200 ? messages : messages.slice(-200)
    const q = findQuery.trim().toLowerCase()
    if (!q) return base
    return base.filter(m => String(m.text ?? '').toLowerCase().includes(q) || String(m.summary?.thinking ?? '').toLowerCase().includes(q))
  }, [messages, showAllMessages, findQuery])
  const lastAssistantText = useMemo(() => [...messages].reverse().find(m => m.role === 'assistant')?.text ?? '', [messages])
  const toggleSpeak = () => {
    try {
      const synth = window.speechSynthesis; if (!synth) throw new Error('speechSynthesis unavailable')
      if (speaking) { synth.cancel(); setSpeaking(false); return }
      const text = lastAssistantText.trim(); if (!text) return
      const u = new SpeechSynthesisUtterance(text.slice(0, 4000)); u.onend = () => setSpeaking(false); u.onerror = () => { setSpeaking(false); setConnError('TTS playback failed') }; synth.cancel(); synth.speak(u); setSpeaking(true)
    } catch (e) { setSpeaking(false); setConnError(`TTS unavailable: ${String((e as Error)?.message ?? e)}`) }
  }
  const exportSession = async (targetSid?: string) => {
    const exportId = targetSid || sid
    if (!exportId) return
    try {
      const r = await gw.rpc<any>('session.export', { session_id: exportId, format: 'jsonl' })
      const saved = await window.deapthDesktop?.saveFile({ defaultName: String(r?.suggested_filename || `${exportId}.jsonl`), content: String(r?.content || ''), filters: [{ name: 'JSONL', extensions: ['jsonl'] }] })
      if (saved?.ok) pushNotice('export', `Exported session JSONL → ${saved.path}`, { kind: 'export', level: 'info', ttlMs: 4000 })
      else if (!saved?.canceled) setConnError(saved?.error || 'export failed')
    } catch (e) { setConnError(String((e as Error)?.message ?? e)) }
  }
  const toggleModelMenu = async () => {
    if (composerMenu === 'model') { setComposerMenu(null); return }
    setComposerMenu('model')
    try {
      const r = await gw.rpc<{ providers?: any[] }>('model.options', {})
      const opts: Array<{ provider: string; model: string }> = []
      for (const p of r?.providers ?? []) {
        const slug = String(p.slug ?? p.name ?? 'default')
        let models: string[] = Array.isArray(p.models) ? p.models.map(String) : (p.model ? [String(p.model)] : [])
        if (models.length <= 1) {
          // Auto-detect models from provider /models endpoint (cached or live) so multi-model providers expose every model.
          try { const t = await gw.rpc<any>('model.detect', { provider: slug }); if (Array.isArray(t?.models) && t.models.length) models = t.models.slice(0, 200).map(String) } catch { /* ignore */ }
        }
        if (!models.length && p.model) models = [String(p.model)]
        for (const m of models) opts.push({ provider: slug, model: m })
      }
      setModelOptions(opts)
    } catch (e) { setConnError(String((e as Error)?.message ?? e)); setModelOptions([]) }
  }
  const chooseModel = async (opt: { provider: string; model: string }) => {
    try {
      const r = await gw.rpc<any>('model.select', { provider: opt.provider, model: opt.model })
      setModelInfo({ provider: String(r?.provider || opt.provider || modelInfo.provider), model: String(r?.model || opt.model) })
      if (r?.ok) setModelCaps(r)
      setComposerMenu(null); setConfigRev(v => v + 1)
    } catch (e) { setConnError(String((e as Error)?.message ?? e)) }
  }
  const chooseApproval = async (mode: string) => {
    const v = mode === 'ask' ? 'manual' : mode === 'workspace-auto' ? 'smart' : mode
    try { await gw.rpc('config.set', { key: 'approvals.mode', value: v }); setApprovalMode(v); setComposerMenu(null) } catch (e) { setConnError(String((e as Error)?.message ?? e)) }
  }
  const chooseReasoning = async (level: string) => {
    setReasoning(level); setComposerMenu(null)
    if (sid) { try { await gw.rpc('session.mutate', { session_id: sid, operation: 'reasoning', payload: { effort: level } }) } catch (e) { setConnError(String((e as Error)?.message ?? e)) } }
  }
  const switchProfile = async (name: string) => {
    if (name === profileName) { setProfileOpen(false); return }
    try { await gw.rpc('profile.use', { name }); setProfileName(name); setProfileOpen(false); pushNotice('profile', `Active profile set to ${name} — restart Deapth Desktop to apply`, { kind: 'profile', level: 'warn' }) }
    catch (e) { setConnError(String((e as Error)?.message ?? e)) }
  }
  const createProfile = async () => {
    const name = newProfileName.trim().toLowerCase()
    if (!name) { setProfileErr('profile name is required'); return }
    setProfileErr('')
    try {
      const p = newProfilePersona
      const persona = { identity: p.identity.trim(), soul: p.soul.trim(), rules: p.rules.trim(), tools: p.tools.trim() }
      const hasPersona = Object.values(persona).some(Boolean)
      const r = await gw.rpc<any>('profile.create', { name, clone_from: newProfileClone, ...(hasPersona ? { persona } : {}) })
      setNewProfileName(''); setNewProfilePersona({ identity: '', soul: '', rules: '', tools: '' })
      await loadProfiles()
      pushNotice('profile', `Created profile ${name}${r?.profile?.cloned_from ? ` (assets copied from ${r.profile.cloned_from})` : ''}`, { kind: 'profile', level: 'info' })
    } catch (e) { setProfileErr(String((e as Error)?.message ?? e)) }
  }
  const openProfileConfig = async (name: string) => {
    setProfileCfgMsg(''); setProfileErr('')
    try {
      const r = await gw.rpc<any>('profile.detail', { name })
      setProfileDetail(r); setProfileCfgName(name)
      setProfileCfgSkills([...(r?.skills?.enabled ?? []), ...(r?.skills?.disabled ?? [])])
      const mcp: Record<string, boolean> = {}; for (const m of (r?.mcp ?? [])) mcp[String(m.name)] = m.enabled !== false
      setProfileCfgMcp(mcp)
      const plg: Record<string, boolean> = {}; for (const pl of (r?.plugins ?? [])) { const dir = typeof pl === 'string' ? pl : String(pl.dir || pl.name); plg[dir] = typeof pl === 'string' ? true : pl.enabled !== false }
      setProfileCfgPlugins(plg)
    } catch (e) { setProfileErr(String((e as Error)?.message ?? e)) }
  }
  const saveProfileConfig = async () => {
    if (!profileCfgName) return
    setProfileCfgMsg('')
    try {
      const enabledSet = new Set(profileCfgSkills)
      const allSkills = [...new Set([...(profileDetail?.skills?.enabled ?? []), ...(profileDetail?.skills?.disabled ?? [])])] as string[]
      await gw.rpc('profile.configure', { name: profileCfgName, skills_enabled: allSkills.filter(x => enabledSet.has(x)), mcp_enabled: profileCfgMcp, plugins_enabled: profileCfgPlugins })
      setProfileCfgMsg(`Saved configuration for ${profileCfgName} — restart/switch profile to apply`)
    } catch (e) { setProfileErr(String((e as Error)?.message ?? e)) }
  }
  useEffect(() => { busyRef.current = busy }, [busy])
  useEffect(() => {
    if (!busy) return
    setTick(Date.now())
    const id = window.setInterval(() => setTick(Date.now()), 250)
    return () => window.clearInterval(id)
  }, [busy])
  useEffect(() => {
    if (!busy) { setWorkingPhrase(''); return }
    setWorkingPhrase(pickWorkingPhrase(lang))
    const started = Date.now(); let lastSwitch = started
    const id = window.setInterval(() => { const now = Date.now(); if (now - started > 10000 && now - lastSwitch >= 8000) { setWorkingPhrase(pickWorkingPhrase(lang)); lastSwitch = now } }, 1000)
    return () => window.clearInterval(id)
  }, [busy, lang])
  const copyText = async (text: string, label = 'Copied') => {
    try {
      await navigator.clipboard.writeText(text)
      pushNotice('copy', `${label} copied to clipboard`, { kind: 'copy', level: 'info' })
      window.setTimeout(() => setNotices(prev => prev.filter(n => n.key !== 'copy')), 2200)
    } catch (e) { setConnError(`Copy failed: ${String((e as Error)?.message ?? e)}`) }
  }
  useEffect(() => {
    const h = (e: Event) => { const label = String((e as CustomEvent)?.detail?.label || 'Copied'); pushNotice('copy', `${label} copied to clipboard`, { kind: 'copy', level: 'info' }); window.setTimeout(() => setNotices(prev => prev.filter(n => n.key !== 'copy')), 2200) }
    window.addEventListener('deapth:copied', h); return () => window.removeEventListener('deapth:copied', h)
  }, [])
  const renameProfile = async (name: string, newName: string) => { setProfileBusy(name); setProfileErr(''); try { await gw.rpc('profile.rename', { name, new_name: newName.trim() }); setProfileRename(null); await loadProfiles(); pushNotice('profile', `Renamed profile ${name} → ${newName.trim()}`, { kind: 'profile', level: 'info', ttlMs: 4000 }) } catch (e) { setProfileErr(String((e as Error)?.message ?? e)) } finally { setProfileBusy('') } }
  const deleteProfile = async (name: string) => { if (!window.confirm(`Remove profile '${name}' and its data folder?`)) return; setProfileBusy(name); setProfileErr(''); try { await gw.rpc('profile.delete', { name }); await loadProfiles(); pushNotice('profile', `Removed profile ${name}`, { kind: 'profile', level: 'info', ttlMs: 4000 }) } catch (e) { setProfileErr(String((e as Error)?.message ?? e)) } finally { setProfileBusy('') } }
  const renameWorkspace = async (id: string, title: string) => { setWsMsg(''); try { await gw.rpc('workspace.rename', { id, title: title.trim() }); setWsRename(null); await refreshWorkspaces(); setWsMsg('Workspace renamed') } catch (e) { setWsMsg(String((e as Error)?.message ?? e)) } }
  const removeWorkspace = async (id: string) => { if (!window.confirm(`Remove workspace '${id}'?`)) return; setWsMsg(''); try { await gw.rpc('workspace.remove', { id }); await refreshWorkspaces(); setWsMsg(`Removed workspace ${id}`) } catch (e) { setWsMsg(String((e as Error)?.message ?? e)) } }
  const removePlugin = async (key: string, kind: 'gateway' | 'ui' = 'gateway') => { if (!window.confirm(`Remove ${kind === 'ui' ? 'UI plugin' : 'plugin'} '${key}' from disk?`)) return; setPluginMsg(''); try { await gw.rpc('plugins.delete', { key, ...(kind === 'ui' ? { kind: 'ui' } : {}) }); setPluginMsg(`Removed ${kind === 'ui' ? 'UI plugin' : 'plugin'}: ${key}`); setPluginsRev(v => v + 1); setConfigRev(v => v + 1) } catch (e) { setPluginMsg(String((e as Error)?.message ?? e)) } }
  const uploadPluginZip = async (file: File) => {
    setPluginMsg(''); setPluginsErr('')
    if (file.size > 25 * 1024 * 1024) { setPluginsErr('ZIP too large (max 25 MB)'); return }
    setPluginUploading(true)
    try {
      const b64 = await new Promise<string>((resolve, reject) => { const fr = new FileReader(); fr.onload = () => { const s = String(fr.result || ''); resolve(s.includes(',') ? s.slice(s.indexOf(',') + 1) : s) }; fr.onerror = () => reject(new Error('failed to read ZIP file')); fr.readAsDataURL(file) })
      const r = await gw.rpc<any>('plugins.manage', { action: 'upload_zip', zip_base64: b64 })
      const list = (r?.installed ?? []) as any[]
      setPluginMsg(`Installed ${list.length} plugin${list.length === 1 ? '' : 's'}: ${list.map(x => `${x.kind === 'ui' ? 'ui/' : ''}${x.name}`).join(', ')}`)
      setPluginsRev(v => v + 1); setConfigRev(v => v + 1)
    } catch (e) { setPluginsErr(String((e as Error)?.message ?? e)) } finally { setPluginUploading(false) }
  }
  const searchPluginsOnline = async () => {
    const q = pluginSearchQuery.trim(); if (!q) return
    setPluginSearchErr(''); setPluginSearchMsg(''); setPluginSearchLoading(true)
    try { const r = await gw.rpc<any>('plugins.manage', { action: 'search', query: q }); setPluginSearchHits(Array.isArray(r?.hits) ? r.hits : []) } catch (e) { setPluginSearchErr(String((e as Error)?.message ?? e)); setPluginSearchHits([]) } finally { setPluginSearchLoading(false) }
  }
  const installSearchPlugin = async (h: any) => {
    const key = String(h.full_name || h.url || h.name)
    setPluginInstallingKey(key); setPluginSearchErr(''); setPluginSearchMsg('')
    try { const r = await gw.rpc<any>('plugins.manage', { action: 'install_search', zip_url: h.zip_url, url: h.url, full_name: h.full_name }); const list = (r?.installed ?? []) as any[]; setPluginSearchMsg(`Installed: ${list.map(x => `${x.kind === 'ui' ? 'ui/' : ''}${x.name}`).join(', ') || h.name}`); setPluginMsg(`Installed plugin: ${list.map(x => x.name).join(', ') || h.name}`); setPluginSearchHits(prev => prev.map(x => x.full_name === h.full_name ? { ...x, installed: true } : x)); setPluginsRev(v => v + 1); setConfigRev(v => v + 1) } catch (e) { setPluginSearchErr(`Install failed: ${String((e as Error)?.message ?? e)}`) } finally { setPluginInstallingKey('') }
  }
  const startWbDrag = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement)?.closest?.('button,input,select,textarea,a')) return
    if (e.button !== 0) return; e.preventDefault()
    const sx = e.clientX, sy = e.clientY, base = wbBounds
    const move = (ev: PointerEvent) => setWbBounds(clampWbBounds({ ...base, x: base.x + ev.clientX - sx, y: base.y + ev.clientY - sy }))
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); setWbBounds(b => { try { localStorage.setItem('deapth.wbBounds', JSON.stringify(b)) } catch { /* ignore */ } return b }) }
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up)
  }
  const startWbResize = (e: React.PointerEvent) => {
    e.preventDefault(); e.stopPropagation()
    const sx = e.clientX, sy = e.clientY, base = wbBounds
    const move = (ev: PointerEvent) => setWbBounds(clampWbBounds({ x: base.x, y: base.y, w: base.w + ev.clientX - sx, h: base.h + ev.clientY - sy }))
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); setWbBounds(b => { try { localStorage.setItem('deapth.wbBounds', JSON.stringify(b)) } catch { /* ignore */ } return b }) }
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up)
  }
  const openProviderEditor = (p?: any) => {
    setProviderMsg('')
    const cfg = cfgRaw || {}; const mainProv = String(cfg.model?.provider ?? '')
    if (!p) { setProviderEditor({ slug: '', isNew: true, isMain: false, base_url: '', key_env: '', api_key: '', model: '', models: '', temperature: '', top_p: '', max_tokens: '', context_length: '' }); return }
    const slug = String(p.slug || p.name || ''); const isMain = slug === mainProv || p.primary === true
    const src = isMain ? (cfg.model || {}) : ((cfg.model_providers || {})[slug] || {})
    setProviderEditor({ slug, isNew: false, isMain, base_url: String(src.base_url ?? ''), key_env: String(src.key_env ?? ''), api_key: '', model: String(src.model ?? p.model ?? ''), models: Array.isArray(src.models) ? src.models.join(', ') : (Array.isArray(p.models) ? p.models.join(', ') : ''), temperature: src.temperature != null ? String(src.temperature) : '', top_p: src.top_p != null ? String(src.top_p) : '', max_tokens: src.max_tokens != null ? String(src.max_tokens) : '', context_length: src.context_length != null ? String(src.context_length) : '' })
  }
  const selectModel = async (provider: string, model: string) => {
    if (!model) { setProviderMsg('Select a model first (fill Default model or Models list)'); return }
    try { const r = await gw.rpc<any>('model.select', { provider, model }); setModelInfo({ provider: String(r?.provider || provider), model: String(r?.model || model) }); if (r?.ok) setModelCaps(r); if (r?.ok && Number(r?.context_length) > 0) setUsageStat(prev => ({ ...prev, context: Number(r.context_length) })); setProviderMsg(`Active model: ${r?.provider || provider} / ${r?.model || model}`); await loadFullConfig(); await gw.rpc<any>('model.options', {}).then(x => setModelProviders(Array.isArray(x?.providers) ? x.providers : [])).catch(() => {}); setConfigRev(v => v + 1) } catch (e) { setProviderMsg(String((e as Error)?.message ?? e)) }
  }
  const saveProvider = async () => {
    if (!providerEditor) return
    const slug = providerEditor.slug.trim().toLowerCase(); if (!/^[a-z0-9][a-z0-9._-]{0,47}$/.test(slug)) { setProviderMsg('Provider ID must be lowercase letters, digits, . _ -'); return }
    setProviderMsg('')
    try {
      const patch: Record<string, any> = {}
      const isMain = providerEditor.isMain
      const existing = isMain ? (cfgRaw?.model || {}) : (cfgRaw?.model_providers?.[slug] || {})
      const target = isMain ? { ...existing } : { ...existing }
      const setStr = (k: string, v: string) => { const t = v.trim(); if (t) target[k] = t; else delete target[k] }
      setStr('base_url', providerEditor.base_url); setStr('key_env', providerEditor.key_env); setStr('model', providerEditor.model)
      const models = providerEditor.models.split(',').map(x => x.trim()).filter(Boolean)
      if (models.length) target.models = models; else delete target.models
      for (const k of ['temperature', 'top_p', 'max_tokens', 'context_length'] as const) { const v = (providerEditor as any)[k].trim(); if (v !== '') target[k] = Number(v); else delete target[k] }
      if (isMain) { for (const [k, v] of Object.entries(target)) patch[`model.${k}`] = v }
      else patch[`model_providers.${slug}`] = target
      await applyConfigPatch(patch)
      if (providerEditor.api_key.trim()) await gw.rpc('model.save_key', { provider: slug, api_key: providerEditor.api_key.trim() })
      setProviderMsg(`Saved provider ${slug}`); setProviderEditor(null)
      await gw.rpc<any>('model.options', {}).then(r => setModelProviders(Array.isArray(r?.providers) ? r.providers : [])).catch(() => {})
    } catch (e) { setProviderMsg(String((e as Error)?.message ?? e)) }
  }

  const deleteProvider = async (slug: string) => {
    if (slug === (cfgRaw?.model?.provider || '') || slug === 'default') { setProviderMsg('Cannot delete the active primary provider. Switch to another provider first.'); return }
    if (!window.confirm(`Delete provider '${slug}'?`)) return
    try { await gw.rpc('config.patch', { path: ['model_providers', slug], value: null }); setProviderMsg(`Deleted provider ${slug}`); await loadFullConfig(); setConfigRev(v => v + 1) } catch (e) { setProviderMsg(String((e as Error)?.message ?? e)) }
  }
  const detectProvider = async (slug: string) => {
    setProviderMsg(`Detecting models for ${slug}…`)
    try { const r = await gw.rpc<any>('model.detect', { provider: slug, force: true }); if (r?.ok) { setProviderMsg(`Detected ${r.models?.length ?? 0} models for ${slug}`); await gw.rpc<any>('model.options', {}).then(x => setModelProviders(Array.isArray(x?.providers) ? x.providers : [])).catch(() => {}); await loadFullConfig() } else setProviderMsg(r?.error || `Detect failed for ${slug}`) } catch (e) { setProviderMsg(String((e as Error)?.message ?? e)) }
  }
  const saveDetectedModels = async (slug: string, models: string[]) => {
    if (!models.length) return
    try {
      const isMain = slug === 'default' || slug === (cfgRaw?.model?.provider || '')
      if (isMain) await applyConfigPatch({ 'model.models': models, ...(cfgRaw?.model?.model ? {} : { 'model.model': models[0] }) })
      else { const existing = cfgRaw?.model_providers?.[slug] || {}; await applyConfigPatch({ [`model_providers.${slug}`]: { ...existing, models, ...(existing.model ? {} : { model: models[0] }) } }) }
      setProviderMsg(`Saved ${models.length} detected models for ${slug}`)
      await gw.rpc<any>('model.options', {}).then(r => setModelProviders(Array.isArray(r?.providers) ? r.providers : [])).catch(() => {})
    } catch (e) { setProviderMsg(String((e as Error)?.message ?? e)) }
  }
  const testProvider = async (slug: string, model?: string) => {
    setProviderTests(prev => ({ ...prev, [slug]: { loading: true } }))
    try { const r = await gw.rpc<any>('model.test', { provider: slug, ...(model ? { model } : {}) }); setProviderTests(prev => ({ ...prev, [slug]: r })); } catch (e) { setProviderTests(prev => ({ ...prev, [slug]: { ok: false, error: String((e as Error)?.message ?? e) } })) }
  }
  const loadSecrets = async () => {
    setSecretErr('')
    try { const r = await gw.rpc<any>('secret.list', {}); const entries = Array.isArray(r?.entries) ? r.entries : (Array.isArray(r?.names) ? r.names.map((name: string) => ({ name, in_file: true })) : []); setSecretEntries(entries); setSecretNames(entries.map((e: any) => String(e.name))) } catch (e) { setSecretErr(String((e as Error)?.message ?? e)) }
  }
  const loadVoiceStatus = async () => { try { const r = await gw.rpc<any>('voice.status', { ...(sid ? { session_id: sid } : {}) }); setVoiceStatus(r) } catch { /* optional */ } }
  const applyVoicePreset = async (id: string) => {
    setVoiceTestMsg('')
    if (id === 'local') { await applyConfigPatch({ 'voice.stt_provider': 'local', 'voice.stt_model': 'tiny', 'voice.stt_base_url': '', 'voice.stt_key_env': '', 'voice.tts_provider': 'local', 'voice.tts_model': '', 'voice.tts_voice': '', 'voice.tts_base_url': '', 'voice.tts_key_env': '' }); setVoiceTestMsg('Preset applied: local whisper CLI + system TTS'); await loadVoiceStatus(); return }
    const p = VOICE_PROVIDER_PRESETS_FRONT[id]; if (!p) return
    await applyConfigPatch({ 'voice.stt_provider': id, 'voice.stt_model': p.stt, 'voice.stt_base_url': p.base, 'voice.stt_key_env': p.keyEnv, 'voice.tts_provider': id, 'voice.tts_model': p.tts, 'voice.tts_voice': p.voice, 'voice.tts_base_url': p.base, 'voice.tts_key_env': p.keyEnv })
    setVoiceTestMsg(`Preset applied: ${id} · add secret ${p.keyEnv} in Secrets & Env`); await loadVoiceStatus()
  }
  const testVoiceTts = async () => {
    const text = voiceTtsSample.trim(); if (!text) return
    setVoiceTestMsg('Testing TTS…')
    try { const r = await gw.rpc<any>('voice.tts', { text }); setVoiceTestMsg(r?.ok ? `TTS OK · provider ${r.provider || 'local'} · ${r.bytes ?? 0} bytes · ${r.mime || ''} → ${r.path || ''}` : `TTS failed: ${r?.error || 'unknown error'}`) } catch (e) { setVoiceTestMsg(`TTS failed: ${String((e as Error)?.message ?? e)}`) }
  }
  const saveSecret = async () => {
    if (!secretName.trim() || !secretValue.trim()) { setSecretMsg('name and value are required'); return }
    try { await gw.rpc('secret.set', { name: secretName.trim(), value: secretValue }); setSecretMsg('Secret saved (write-only)'); setSecretName(''); setSecretValue(''); await loadSecrets() } catch (e) { setSecretMsg(String((e as Error)?.message ?? e)) }
  }
  const editSecret = async (name: string) => {
    setSecretErr('')
    try { const r = await gw.rpc<any>('secret.get', { name }); setSecretUpdate({ name, value: String(r?.value ?? '') }) } catch (e) { setSecretErr(String((e as Error)?.message ?? e)) }
  }
  const updateSecret = async () => {
    if (!secretUpdate || !secretUpdate.value.trim()) return
    try { await gw.rpc('secret.set', { name: secretUpdate.name, value: secretUpdate.value }); setSecretUpdate(null); setSecretMsg(`Updated ${secretUpdate.name}`); await loadSecrets() } catch (e) { setSecretErr(String((e as Error)?.message ?? e)) }
  }
  const deleteSecret = async (name: string) => {
    if (!window.confirm(`Delete secret/env var '${name}'?`)) return
    try { await gw.rpc('secret.delete', { name }); setSecretMsg(`Removed ${name}`); await loadSecrets(); setConfigRev(v => v + 1) } catch (e) { setSecretErr(String((e as Error)?.message ?? e)) }
  }

  const saveReasoning = async (v: string) => { try { await gw.rpc('config.set', { key: 'model.reasoning_effort', value: v }); setReasoning(v); setModelMsg(`Reasoning effort: ${v}`) } catch (e) { setModelMsg(String((e as Error)?.message ?? e)) } }
  const saveModel = async () => {
    const m = modelDraft.trim(); const prov = modelProviderDraft.trim()
    if (!m && !prov) return
    try {
      if (prov) await gw.rpc('config.set', { key: 'model.provider', value: prov })
      if (m) await gw.rpc('config.set', { key: 'model.model', value: m })
      setModelInfo(prev => ({ provider: prov || prev.provider, model: m || prev.model }))
      setModelMsg(`Saved: ${prov || modelInfo.provider || '—'} / ${m || modelInfo.model || '—'}`)
      setModelDraft(''); setModelProviderDraft('')
    } catch (e) { setModelMsg(String((e as Error)?.message ?? e)) }
  }
  const createWorkspace = async () => {
    const id = workspaceTitle.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
    if (!id) return
    try { await gw.rpc('workspace.create', { id, title: workspaceTitle.trim(), ...(workspaceProject.trim() ? { projectDir: workspaceProject.trim() } : {}) }); setWorkspaceTitle(''); setWorkspaceProject(''); await refreshWorkspaces(); setWorkspaceId(id); setWsOpen(false); setWsNewOpen(false) }
    catch (e) { setConnError(String((e as Error)?.message ?? e)) }
  }
  const setActiveWorkspace = async (id: string) => {
    try {
      await gw.rpc('workspace.setActive', { id })
      setWorkspaceId(id)
      await refreshWorkspaces()
      // Scope the transcript to the workspace: close a session opened in another workspace and start a fresh draft.
      if (sidRef.current) {
        setSid(null); setMessages([]); setTrace([]); setBusy(false); setStreamText(''); setActivity([]); setPreview(null); setInspectorOpen(false)
        pushNotice('ws', 'Switched workspace — started a fresh draft (the previous session stays in its workspace)', { kind: 'export', level: 'info', ttlMs: 4000 })
      }
    } catch (e) { setConnError(String((e as Error)?.message ?? e)) }
  }
  const exportSessionMarkdown = async (targetSid?: string) => {
    const exportId = targetSid || sid
    if (!exportId) return
    try {
      const r = await gw.rpc<any>('session.export', { session_id: exportId, format: 'markdown' })
      const saved = await window.deapthDesktop?.saveFile({ defaultName: String(r?.suggested_filename || `${exportId}.md`), content: String(r?.content || ''), filters: [{ name: 'Markdown', extensions: ['md'] }] })
      if (saved?.ok) pushNotice('export', `Exported session Markdown → ${saved.path}`, { kind: 'export', level: 'info', ttlMs: 4000 })
      else if (!saved?.canceled) setConnError(saved?.error || 'export failed')
    } catch (e) { setConnError(String((e as Error)?.message ?? e)) }
  }
  const archiveSession = async (id: string) => {
    try {
      await gw.rpc('session.archive', { session_id: id, value: true })
      if (sidRef.current === id) { setSid(null); setMessages([]); setTrace([]) }
      await refreshSessions()
      pushNotice('arch', 'Session archived', { kind: 'export', level: 'info', ttlMs: 3000 })
    } catch (e) { setConnError(String((e as Error)?.message ?? e)) }
  }
  const branchSession = async (id: string) => {
    try {
      const r = await gw.rpc<any>('session.mutate', { session_id: id, operation: 'branch' })
      const nid = r?.result?.branched_session_id ?? r?.branched_session_id
      await refreshSessions()
      if (nid) { await openSession(String(nid)); pushNotice('branch', `Branched → ${nid}`, { kind: 'export', level: 'info', ttlMs: 3000 }) }
    } catch (e) { setConnError(String((e as Error)?.message ?? e)) }
  }
  const rewindSession = async (id: string) => {
    if (!window.confirm('Rewind this session to before its last turn?')) return
    try {
      await gw.rpc('session.mutate', { session_id: id, operation: 'rewind' })
      if (sidRef.current === id) await openSession(id)
      await refreshSessions()
    } catch (e) { setConnError(String((e as Error)?.message ?? e)) }
  }
  const deleteSession = async (id: string) => {
    if (!window.confirm('Delete this session and its artifacts?')) return
    try { await gw.rpc('session.delete', { session_id: id }); if (sid === id) { setSid(null); setMessages([]); setTrace([]) } await refreshSessions() } catch (e) { setConnError(String((e as Error)?.message ?? e)) }
  }
  const respondApproval = async (choice: string) => {
    if (!approval) return
    try { await gw.rpc('approval.respond', { session_id: sid, prompt_id: approval.prompt_id, choice }) } finally { setApproval(null) }
  }
  const respondClarify = async () => {
    if (!clarify) return
    const answers: Record<string, string> = {}
    for (const q of clarify.questions) answers[q.qid] = clarifyAns[q.qid] ?? ''
    try { await gw.rpc('clarify.respond', { session_id: sid, prompt_id: clarify.prompt_id, answers }) } finally { setClarify(null); setClarifyAns({}) }
  }
  const respondVault = async (value?: string) => {
    if (!vault) return
    const v = value ?? vaultValue
    try { await gw.rpc('vault.prompt.respond', { request_id: vault.request_id, ...(v ? { value: v } : {}) }) } finally { setVault(null); setVaultValue('') }
  }
  useEffect(() => {
    if (conn !== 'connected') return
    const m = input.match(/(?:^|\s)@([^\s@]*)$/)
    if (!m) { setAtOpen(false); setAtItems([]); return }
    const query = m[1] || ''
    const ws = workspaces.find(w => w.id === workspaceId)
    const cwd = ws?.projectDir || ws?.workspaceDir || ''
    setAtOpen(true); setAtErr('')
    const timer = setTimeout(() => { gw.rpc<{ items?: any[]; denied?: boolean }>('complete.path', { word: query, ...(cwd ? { cwd } : {}) }).then(r => { if (r.denied) { setAtItems([]); setAtErr('Path outside workspace roots'); return } setAtItems((r.items ?? []).slice(0, 20)) }).catch(e => { setAtItems([]); setAtErr(String((e as Error)?.message ?? e)) }) }, 80)
    return () => clearTimeout(timer)
  }, [input, conn, workspaceId, workspaces])
  const insertAt = (text: string) => {
    // Server-resolvable reference tokens (Hermes @file:/@folder: references): expanded by prompt.submit.
    const token = text.endsWith('/') ? `@folder:${text}` : `@file:${text}`
    setInput(prev => prev.replace(/@[^@\s]*$/, token + ' ')); setAtOpen(false); requestAnimationFrame(() => { if (composerRef.current) autoGrow(composerRef.current) })
  }
  const cycleReasoning = async () => {
    const order: string[] = [...REASONING_LEVELS]
    const next = order[(order.indexOf(reasoning) + 1) % order.length]!
    setReasoning(next)
    if (sid) { try { await gw.rpc('session.mutate', { session_id: sid, operation: 'reasoning', payload: { effort: next } }); setConnError('') } catch (e) { setConnError(String((e as Error)?.message ?? e)) } }
  }
  const queueSubmit = async () => {
    const text = input.trim(); if (!text || !sid) return
    setInput(''); setSlashOpen(false); setQueueNote(''); resetComposerHeight()
    try { await gw.rpc('prompt.submit', { session_id: sid, text, queued: true, early_admission: true }) }
    catch (e) { setQueueNote(String((e as Error)?.message ?? e)) }
  }
  const appendLocalTrace = (type: string, payload: Record<string, any>) => setTrace(prev => { const seq = prev.reduce((m, e) => Math.max(m, e.seq), 0) + 1; return [...prev.slice(-1999), { seq, type, ts: Date.now(), payload }] })
  const stop = async () => {
    if (!sid) return
    const partial = streamText
    const acts = activityRef.current
    const now = Date.now(); const started = turnStartRef.current || now
    const thoughtMs = acts.filter(a => a.kind === 'thinking').reduce((n, a) => n + ((a.endedAt ?? now) - a.startedAt), 0)
    const thinking = acts.filter(a => a.kind === 'thinking').map(a => a.output || '').join('\n').trim()
    const toolActs = acts.filter(a => a.kind === 'tool')
    const toolList = toolActs.map(a => ({ name: a.name, status: a.status, output: (a.output || '').slice(0, 2000), durationMs: a.endedAt ? a.endedAt - a.startedAt : undefined, parallel: toolActs.some(b => b !== a && a.startedAt < (b.endedAt ?? now) && b.startedAt < (a.endedAt ?? now)) }))
    const steps = acts.filter(a => !(a.kind === 'thinking' && !(a.output || '').trim())).map(a => a.kind === 'thinking' ? { kind: 'thinking', text: a.output || '', durationMs: a.endedAt ? a.endedAt - a.startedAt : undefined } : a.kind === 'interim' ? { kind: 'interim', text: a.output || '' } : a.kind === 'steer' ? { kind: 'steer', name: 'You', text: a.output || '' } : a.kind === 'tool' ? { kind: 'tool', name: a.name, output: (a.output || '').slice(0, 4000), status: a.status, durationMs: a.endedAt ? a.endedAt - a.startedAt : undefined, parallel: toolActs.some(b => b !== a && a.startedAt < (b.endedAt ?? now) && b.startedAt < (a.endedAt ?? now)) } : { kind: a.kind, name: a.name, output: a.output, status: a.status })
    try { await gw.rpc('session.interrupt', { session_id: sid }) } catch (e) { setConnError(String((e as Error)?.message ?? e)); return }
    // Hermes-style local seal: keep whatever streamed/collected so far, then let late message.complete extend it.
    const text = interruptedText(partial.trimStart())
    interruptedRef.current = { partial: partial.trimStart(), text, ts: now }
    setMessages(prev => [...prev, { role: 'assistant', text, ts: now, usage: { tookMs: Math.max(0, now - started), tools: toolList.length }, summary: { workedMs: Math.max(0, now - started), thoughtMs, tools: toolList.length, ...(thinking ? { thinking: thinking.slice(0, 8000) } : {}), interims: acts.filter(a => a.kind === 'interim').map(a => a.output || '').filter(Boolean), steps, ...(toolList.length ? { toolList } : {}) } }])
    setStreamText(''); setBusy(false); setActivity([])
    pushNotice('interrupt-' + now, 'Turn interrupted — partial reply preserved', { kind: 'interrupt', level: 'warn' })
  }
  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // IME (Chinese/Japanese/Korean) composition: Enter commits composition, must not send.
    if (e.nativeEvent.isComposing || composingRef.current || e.keyCode === 229) return
    if (slashOpen) {
      const order = slashOrderRef.current.length ? slashOrderRef.current : slashItems
      if (e.key === 'ArrowDown') { e.preventDefault(); setSlashSel(i => order.length ? (i + 1) % order.length : 0); return }
      if (e.key === 'ArrowUp') { e.preventDefault(); setSlashSel(i => order.length ? (i - 1 + order.length) % order.length : 0); return }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) {
        e.preventDefault()
        const it = order[Math.min(slashSel, Math.max(0, order.length - 1))] || order[0]
        if (it) {
          if (e.key === 'Enter' && it.kind === 'command') { setSlashOpen(false); setSlashSel(0); setInput(''); resetComposerHeight(); void executeSlashCommand(it.text) }
          else { setInput(it.text); setSlashOpen(false); setSlashSel(0); resetComposerHeight() }
        }
        return
      }
    }
    if (atOpen && atItems.length) {
      // @ completion keyboard navigation (the popup advertises Enter/Tab insert)
      if (e.key === 'ArrowDown') { e.preventDefault(); setAtSel(i => (i + 1) % atItems.length); return }
      if (e.key === 'ArrowUp') { e.preventDefault(); setAtSel(i => (i - 1 + atItems.length) % atItems.length); return }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) {
        e.preventDefault()
        const it = atItems[Math.min(atSel, atItems.length - 1)]
        if (it) insertAt(it.text)
        setAtOpen(false); setAtSel(0)
        return
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void submit() }
    if (e.key === 'Escape') { setSlashOpen(false); if (busy) void stop() }
  }
  useEffect(() => {
    if (inspTab !== 'browser' || !browserUrl || browserError) { void window.deapthDesktop?.browserHide(); return }
    const host = browserHostRef.current
    if (!host) return
    let alive = true
    const send = () => {
      if (!alive) return
      const rect = host.getBoundingClientRect()
      if (rect.width < 4 || rect.height < 4) return
      const maxW = browserViewport === 'mobile' ? 430 : browserViewport === 'tablet' ? 760 : rect.width
      const w = Math.min(rect.width, maxW); const x = rect.left + (rect.width - w) / 2
      const targetUrl = previewReachCacheRef.current[browserUrl] || browserUrl
      void window.deapthDesktop?.browserShow({ url: targetUrl, bounds: { x, y: rect.top, width: w, height: rect.height } }).then(r => { if (r && !r.ok && alive) setBrowserError(r.error || 'browser error') })
    }
    if (previewReachCacheRef.current[browserUrl]) { send() } else {
      void reachablePreviewUrl(browserUrl).then(() => { if (alive) send() })
    }
    const ro = new ResizeObserver(() => { if (alive && previewReachCacheRef.current[browserUrl]) send() }); ro.observe(host)
    const off = window.deapthDesktop?.onBrowserEvent(ev => {
      if (ev.type === 'start') setBrowserLoading(true)
      if (ev.type === 'stop') { setBrowserLoading(false) }
      if (ev.type === 'title' && ev.title) setBrowserTitle(ev.title)
      if (ev.url && ev.type !== 'fail') {
        const bridged = [...previewBridgeBasesRef.current].some((b) => ev.url!.startsWith(b))
        if (!bridged) { setBrowserUrl(ev.url); setBrowserInput(ev.url) }
      }
      if (ev.type === 'fail') { setBrowserLoading(false); setBrowserError(`${ev.desc || 'load failed'} (${ev.code ?? ''})`) }
    })
    return () => { alive = false; ro.disconnect(); off?.(); void window.deapthDesktop?.browserHide() }
  }, [inspTab, browserUrl, browserViewport, browserError])
  const openBrowser = () => {
    let u = browserInput.trim(); if (!u) return
    if (!/^https?:\/\//i.test(u)) u = u.startsWith('localhost') || u.startsWith('127.0.0.1') ? `http://${u}` : `https://${u}`
    try { const parsed = new URL(u); if (!['http:', 'https:'].includes(parsed.protocol)) { setBrowserError('Only http/https URLs are allowed'); return } } catch { setBrowserError('Invalid URL'); return }
    setBrowserError(''); setBrowserUrl(u); setBrowserInput(u)
  }
  useEffect(() => {
    if (inspTab !== 'files' || conn !== 'connected') return
    const proj = workspaces.find(w => w.id === workspaceId)?.projectDir || workspaces.find(w => w.id === workspaceId)?.workspaceDir || ''
    setFileErr('')
    gw.rpc<{ items?: Array<{ display?: string; text?: string; meta?: string }>; denied?: boolean }>('complete.path', { word: '', ...(proj ? { cwd: proj } : {}) })
      .then(r => { if (r.denied) { setFileItems([]); setFileErr('Path is outside the allowed workspace roots'); return } setFileItems((r.items ?? []).map(i => ({ name: String(i.display || i.text || ''), dir: i.meta === 'dir' || String(i.display || '').endsWith('/') }))) })
      .catch(e => { setFileItems([]); setFileErr(String((e as Error)?.message ?? e)) })
  }, [inspTab, sid, workspaceId, workspaces, conn])
  useEffect(() => {
    if (inspTab !== 'artifacts' || conn !== 'connected' || !sid) return
    setArtifactErr('')
    gw.rpc<any>('session.info', { session_id: sid }).then(async info => {
      const dir = String(info?.artifact_dir || info?.artifactDir || '')
      if (!dir) { setArtifactItems([]); setArtifactErr('No artifact directory for this session'); return }
      setArtifactRoot(dir)
      const target = artifactDir || dir
      const r = await gw.rpc<{ entries?: any[] }>('artifact.list', { path: target })
      const items = Array.isArray(r.entries) ? r.entries : []
      setArtifactItems(items)
      // lazy thumbnails for image artifacts (artifact.thumbnail → cached PNG → data URL)
      const imgs = items.filter((it: any) => !it.is_dir && it.path && /^image\//.test(String(it.mime || ''))).slice(0, 36)
      for (const it of imgs) {
        try {
          const tr = await gw.rpc<{ ok?: boolean; path?: string }>('artifact.thumbnail', { path: it.path, max_dim: 96 })
          if (tr?.ok && tr.path) {
            const fr = await window.deapthDesktop?.artifactFetch(tr.path)
            if (fr?.ok && fr.base64) setArtifactThumbs(prev => ({ ...prev, [String(it.path)]: `data:${fr.mime || 'image/png'};base64,${fr.base64}` }))
          }
        } catch { /* thumbnail unavailable */ }
      }
    }).catch(e => { setArtifactItems([]); setArtifactErr(String((e as Error)?.message ?? e)) })
  }, [inspTab, sid, conn, artifactRev, artifactDir])
  const paletteResults = useMemo(() => {
    const q = paletteQuery.trim().toLowerCase()
    const sess = sessions.filter(s => !q || `${s.title ?? ''} ${s.id}`.toLowerCase().includes(q)).slice(0, 6).map(s => ({ kind: 'session', label: s.title?.trim() || 'New session', sub: s.id.slice(0, 16) + '…', run: () => { setPaletteOpen(false); void openSession(s.id) } }))
    const cmds = [['/help', 'List slash commands'], ['/compress', 'Compact session context'], ['/usage', 'Session token usage'], ['/skills', 'List installed skills'], ['/mcp', 'List MCP servers'], ['/model', 'Switch model']].filter(([c, d]) => !q || c.includes(q) || d.toLowerCase().includes(q)).map(([c, d]) => ({ kind: 'command', label: c, sub: d, run: () => { setPaletteOpen(false); setInput(c + ' ') } }))
    const settings = [['appearance', 'Appearance & Themes'], ['shortcuts', 'Keyboard Shortcuts'], ['models', 'Models & Providers'], ['secrets', 'Secrets & Env'], ['agents', 'Agents & Tools'], ['voice', 'Voice'], ['skills', 'Skills'], ['mcp', 'MCP Servers'], ['plugins', 'Plugins'], ['memory', 'Memory'], ['cron', 'Cron'], ['workspaces', 'Workspaces'], ['profiles', 'Profiles'], ['gateways', 'Gateways'], ['about', 'About & Diagnostics']].filter(([, l]) => !q || l.toLowerCase().includes(q)).map(([id, l]) => ({ kind: 'setting', label: l, sub: 'Workbench', run: () => { setPaletteOpen(false); setWbSection(id as any); setShowSettings(true) } }))
    return [...sess, ...cmds, ...settings]
  }, [paletteQuery, sessions])
  const startDrag = (which: 'side' | 'insp', e: React.MouseEvent) => { dragRef.current = { which, sx: e.clientX, base: which === 'side' ? sidebarW : inspectorW }; document.body.style.cursor = 'col-resize'; document.body.style.userSelect = 'none'; e.preventDefault() }
  const detectedUrl = useMemo(() => {
    const texts = [streamText, ...messages.slice(-3).reverse().map(m => m.text), ...activity.map(a => a.output || '')]
    for (const t of texts) { const mm = String(t || '').match(/https?:\/\/[^\s)<>"']+/); if (mm) return mm[0] }
    return ''
  }, [messages, streamText, activity])
  const traceView = useMemo(() => {
    const base = normalizeTrace(trace)
    if (base.some(e => e.kind !== 'user') || messages.length === 0) return base
    const out: ReturnType<typeof normalizeTrace> = []
    messages.forEach((m, i) => {
      if (m.role === 'user') { out.push({ seq: -(i + 1), ts: m.ts || Date.now(), type: 'user/message', kind: 'user', label: '用户输入', payload: { text: m.text } }); return }
      if (m.summary?.thinking) out.push({ seq: -(i + 1) - 0.1, ts: m.ts || Date.now(), type: 'reasoning', kind: 'reasoning', label: '思考', payload: { text: m.summary.thinking, deltas: 1 } })
      for (const t of m.summary?.toolList ?? []) out.push({ seq: -(i + 1) - 0.2, ts: m.ts || Date.now(), type: 'tool', kind: 'tool', label: `工具 · ${t.name}`, payload: { name: t.name, status: t.status, durationMs: t.durationMs, output: t.output, parallel: t.parallel } })
      out.push({ seq: -(i + 1) - 0.3, ts: m.ts || Date.now(), type: 'assistant', kind: 'final', label: '最终回复', payload: { text: m.text } })
    })
    return out
  }, [trace, messages])
  const traceShown = useMemo(() => traceView.filter(e => {
    if (traceFilter === 'all') return true
    if (traceFilter === 'user') return e.kind === 'user'
    if (traceFilter === 'think') return e.kind === 'reasoning'
    if (traceFilter === 'tools') return e.kind === 'tool'
    if (traceFilter === 'assistant') return e.kind === 'assistant' || e.kind === 'interim' || e.kind === 'final'
    if (traceFilter === 'agent') return e.kind === 'subagent'
    return true
  }), [traceView, traceFilter])
  const pinned = useMemo(() => new Set(org.pinned), [org.pinned])
  useEffect(() => { orgRef.current = org }, [org])

  const applyOrgDoc = (incoming: unknown) => {
    const d = (incoming && typeof incoming === 'object' ? incoming : {}) as Partial<SidebarOrg>
    const next: SidebarOrg = {
      version: 1, rev: Number(d.rev ?? 0) || 0, updated_at: Number(d.updated_at ?? 0) || 0,
      groups: Array.isArray(d.groups) ? (d.groups as SidebarGroup[]).map((g, i) => ({ id: String(g.id), name: String(g.name), color: String(g.color || '#5e8bff'), order: Number.isFinite(Number(g.order)) ? Number(g.order) : i, collapsed: g.collapsed === true })) : [],
      assignments: (d.assignments && typeof d.assignments === 'object' && !Array.isArray(d.assignments)) ? Object.fromEntries(Object.entries(d.assignments as Record<string, unknown>).map(([k, v]) => [k, String(v)])) : {},
      pinned: Array.isArray(d.pinned) ? d.pinned.map(String) : [],
      collapsed: { pinned: Boolean((d.collapsed as { pinned?: boolean } | undefined)?.pinned), conversations: Boolean((d.collapsed as { conversations?: boolean } | undefined)?.conversations) },
    }
    orgRef.current = next; setOrg(next)
  }
  applyOrgDocRef.current = applyOrgDoc

  const persistSidebarOrg = async (doc: SidebarOrg, baseRev: number) => {
    try {
      const r = await gw.rpc<{ ok?: boolean; conflict?: boolean; rev?: number; doc?: SidebarOrg }>('sidebar.org.set', { base_rev: baseRev, doc })
      if (r?.conflict && r.doc) {
        // Another device wrote first: rebase our document onto the server revision and retry once.
        const r2 = await gw.rpc<{ ok?: boolean; doc?: SidebarOrg }>('sidebar.org.set', { base_rev: Number(r.doc.rev ?? 0), doc: { ...doc, rev: Number(r.doc.rev ?? 0) } })
        applyOrgDoc(r2?.doc ?? r.doc)
        return
      }
      if (r?.doc) applyOrgDoc(r.doc)
    } catch { pushNotice('sidebar-org-err', 'Failed to sync sidebar groups (gateway unreachable)', { kind: 'error', level: 'warn' }) }
  }
  const updateOrg = (mutator: (d: SidebarOrg) => SidebarOrg) => {
    const base = orgRef.current
    const baseRev = Number(base.rev ?? 0)
    const next = mutator({ ...base, groups: base.groups.map((g) => ({ ...g })), assignments: { ...base.assignments }, pinned: [...base.pinned], collapsed: { ...base.collapsed } })
    next.updated_at = Date.now()
    orgRef.current = next; setOrg(next)
    void persistSidebarOrg(next, baseRev)
  }
  const loadSidebarOrg = async () => {
    try {
      const r = await gw.rpc<{ doc?: SidebarOrg }>('sidebar.org.get', {})
      const doc = r?.doc
      if (!doc) return
      // One-time migration of legacy localStorage pins when the gateway document is still empty.
      const legacyRaw = localStorage.getItem(scopeKey('deapth.pinned'))
      if (legacyRaw && !doc.groups?.length && !(doc.pinned?.length) && !Object.keys(doc.assignments || {}).length) {
        try {
          const legacy = JSON.parse(legacyRaw) as unknown
          if (Array.isArray(legacy) && legacy.length) {
            const baseRev = Number(doc.rev ?? 0)
            localStorage.removeItem(scopeKey('deapth.pinned'))
            const migrated = { ...doc, pinned: legacy.map(String), updated_at: Date.now() }
            applyOrgDoc(migrated)
            void persistSidebarOrg(migrated, baseRev)
            return
          }
        } catch { /* ignore */ }
      }
      applyOrgDoc(doc)
    } catch { /* older gateway without sidebar.org — keep empty local state */ }
  }
  const moveSessionToOrg = (sessionId: string, target: string) => {
    updateOrg((d) => {
      const pinnedSet = new Set(d.pinned)
      const assignments = { ...d.assignments }
      if (target === 'pinned') { pinnedSet.add(sessionId); delete assignments[sessionId] }
      else if (target === 'conv') { pinnedSet.delete(sessionId); delete assignments[sessionId] }
      else if (d.groups.some((g) => g.id === target)) { pinnedSet.delete(sessionId); assignments[sessionId] = target }
      return { ...d, pinned: [...pinnedSet], assignments }
    })
  }
  const togglePin = (id: string) => moveSessionToOrg(id, orgRef.current.pinned.includes(id) ? 'conv' : 'pinned')
  const addGroup = () => {
    const name = newGroupName.trim()
    if (!name) return
    const id = `g_${Math.random().toString(36).slice(2, 8)}`
    updateOrg((d) => ({ ...d, groups: [...d.groups, { id, name: name.slice(0, 24), color: newGroupColor, order: d.groups.length, collapsed: false }] }))
    setCreatingGroup(false); setNewGroupName(''); setNewGroupColor('#5e8bff')
  }
  const saveGroupEdit = (gid: string) => {
    const name = editGroupName.trim()
    if (!name) return
    updateOrg((d) => ({ ...d, groups: d.groups.map((g) => g.id === gid ? { ...g, name: name.slice(0, 24), color: editGroupColor } : g) }))
    setEditingGroupId(null)
  }
  const deleteGroup = (gid: string) => {
    const g = orgRef.current.groups.find((x) => x.id === gid)
    if (!g) return
    const cnt = Object.values(orgRef.current.assignments).filter((v) => v === gid).length
    if (cnt && !window.confirm(`Delete group "${g.name}"? ${cnt} session(s) will move back to Conversations (sessions themselves are kept).`)) return
    updateOrg((d) => {
      const assignments = { ...d.assignments }
      for (const [k, v] of Object.entries(assignments)) if (v === gid) delete assignments[k]
      return { ...d, assignments, groups: d.groups.filter((x) => x.id !== gid).map((x, i) => ({ ...x, order: i })) }
    })
    setEditingGroupId(null)
  }
  const toggleGroupCollapsed = (gid: string) => updateOrg((d) => ({ ...d, groups: d.groups.map((g) => g.id === gid ? { ...g, collapsed: !g.collapsed } : g) }))
  const reorderGroup = (srcId: string, targetId: string) => {
    if (srcId === targetId) return
    updateOrg((d) => {
      const arr = d.groups.slice()
      const from = arr.findIndex((g) => g.id === srcId), to = arr.findIndex((g) => g.id === targetId)
      if (from < 0 || to < 0) return d
      const [moved] = arr.splice(from, 1)
      arr.splice(to, 0, moved!)
      return { ...d, groups: arr.map((g, i) => ({ ...g, order: i })) }
    })
  }
  const collapseAllGroups = () => {
    const d = orgRef.current
    const anyExpanded = d.groups.some((g) => !g.collapsed) || !d.collapsed?.pinned || !d.collapsed?.conversations
    updateOrg((cur) => ({ ...cur, collapsed: { pinned: anyExpanded, conversations: anyExpanded }, groups: cur.groups.map((g) => ({ ...g, collapsed: anyExpanded })) }))
  }

  const filtered = useMemo(() => {
    const ws = sessions.filter((s) => (!s.empty || s.id === sid) && (!filterWorkspace || (s.workspaceId || 'default') === workspaceId))
    const q = search.trim().toLowerCase()
    if (!q) return ws
    const gNameHit = new Map(org.groups.map((g) => [g.id, g.name.toLowerCase().includes(q)]))
    return ws.filter((s) => `${s.title ?? ''} ${s.id}`.toLowerCase().includes(q) || Boolean(org.assignments[s.id] && gNameHit.get(org.assignments[s.id]!)))
  }, [sessions, sid, filterWorkspace, workspaceId, search, org.groups, org.assignments])
  const sortSessions = (arr: SessionRow[]) => arr.slice().sort((a, b) => sortMode === 'title' ? String(a.title ?? a.id).localeCompare(String(b.title ?? b.id), 'zh-Hans-CN') : (Number(b.updated_at ?? 0) - Number(a.updated_at ?? 0)))
  const pinnedList = sortSessions(filtered.filter((s) => pinned.has(s.id)))
  const regularList = sortSessions(filtered.filter((s) => !pinned.has(s.id) && !org.assignments[s.id]))
  const groupViews = org.groups.map((g) => ({
    g,
    all: sessions.filter((s) => (!s.empty || s.id === sid) && (!filterWorkspace || (s.workspaceId || 'default') === workspaceId) && !pinned.has(s.id) && org.assignments[s.id] === g.id),
    list: sortSessions(filtered.filter((s) => !pinned.has(s.id) && org.assignments[s.id] === g.id)),
  }))
  const visibleGroupViews = groupViews.filter((v) => !filterPinned && !(search.trim() && v.list.length === 0))
  const topCount = filterPinned ? pinnedList.length : filtered.length

  // Keyboard shortcuts: config-backed overrides + registry dispatch.
  const persistKeybinds = (next: KeybindOverrides) => {
    const clean = sanitizeOverrides(next)
    setKeybindOverrides(clean)
    try { localStorage.setItem('deapth.keybinds.cache', JSON.stringify(clean)) } catch { /* ignore */ }
    void saveKeybindOverrides(gw, clean).then((ok) => { if (!ok) pushNotice('kb-save-err', 'Failed to save shortcuts to config.yaml', { kind: 'error', level: 'warn' }) })
  }
  const reloadKeybinds = async () => {
    const next = await loadKeybindOverrides(gw)
    setKeybindOverrides(next)
    try { localStorage.setItem('deapth.keybinds.cache', JSON.stringify(next)) } catch { /* ignore */ }
  }
  reloadKeybindsRef.current = () => { void reloadKeybinds() }
  useEffect(() => { if (conn === 'connected') { void loadSidebarOrg(); void reloadKeybinds(); setOsKind(detectOs()) } }, [conn])

  const fmtSn = (n: number): string => { const v = Math.max(0, Math.trunc(Number(n) || 0)); if (v < 1000) return String(v); if (v < 100000) return `${(v / 1000).toFixed(v < 10000 ? 1 : 0).replace(/\.0$/, '')}k`; return '99k+' }
  const kbdHint = (id: string): string => { const a = SHORTCUT_ACTIONS.find((x) => x.id === id); if (!a) return ''; const combos = combosForAction(a, keybindOverrides, osKind); return combos.length ? formatCombo(combos[0]!, osKind) : '' }
  const stepReasoning = async (dir: number) => {
    const order: string[] = [...REASONING_LEVELS]
    const idx = order.indexOf(reasoning)
    const next = order[Math.min(order.length - 1, Math.max(0, (idx < 0 ? 0 : idx) + dir))]
    if (!next || next === reasoning) return
    setReasoning(next)
    if (sid) {
      try { await gw.rpc('session.mutate', { session_id: sid, operation: 'reasoning', payload: { effort: next } }); setConnError('') }
      catch (e) { setConnError(String((e as Error)?.message ?? e)) }
    }
  }
  const cycleSession = async (dir: number) => {
    const list = sessions.slice().sort((a, b) => Number(b.updated_at ?? 0) - Number(a.updated_at ?? 0))
    if (!list.length) return
    const idx = list.findIndex((x) => x.id === sidRef.current)
    const next = list[(idx < 0 ? 0 : (idx + dir + list.length) % list.length)]
    if (next && next.id !== sidRef.current) await openSession(next.id)
  }
  const cycleProfile = async (dir: number) => {
    let names = profiles.map((p) => p.name)
    if (!names.length) { try { const r = await gw.rpc<{ profiles?: Array<{ name?: string }> }>('profile.list', {}); names = (r?.profiles ?? []).map((x) => String(x.name ?? '')).filter(Boolean); setProfiles((r?.profiles ?? []) as Array<{ name: string; active?: boolean; home?: string }>) } catch { /* ignore */ } }
    if (!names.length) return
    const idx = names.indexOf(profileName)
    const next = names[(idx < 0 ? 0 : (idx + dir + names.length) % names.length)]
    if (next && next !== profileName) await switchProfile(next)
  }
  const shortcutHandlers: ShortcutHandlers = {
    'composer.focus': () => { composerRef.current?.focus(); if (composerRef.current) autoGrow(composerRef.current) },
    'composer.modelPicker': () => { void toggleModelMenu() },
    'composer.voice': () => { void toggleVoiceMode() },
    'composer.reasoningUp': () => { void stepReasoning(1) },
    'composer.reasoningDown': () => { void stepReasoning(-1) },
    'composer.dictate': () => { void toggleVoiceRecord() },
    'session.new': () => { void newSession() },
    'session.next': () => { void cycleSession(1) },
    'session.prev': () => { void cycleSession(-1) },
    'session.focusSearch': () => { searchRef.current?.focus(); searchRef.current?.select() },
    'session.togglePin': () => { if (sidRef.current) togglePin(sidRef.current) },
    'session.archive': () => { if (sidRef.current) void archiveSession(sidRef.current) },
    'conversation.scrollPageUp': () => { const el = transcriptRef.current; if (el) el.scrollBy({ top: -Math.round(el.clientHeight * 0.9), behavior: 'smooth' }) },
    'conversation.scrollPageDown': () => { const el = transcriptRef.current; if (el) el.scrollBy({ top: Math.round(el.clientHeight * 0.9), behavior: 'smooth' }) },
    'nav.commandPalette': () => { setPaletteOpen(true) },
    'nav.settings': () => { setShowSettings(true) },
    'keybinds.openPanel': () => { setWbSection('shortcuts'); setShowSettings(true) },
    'nav.back': () => { void window.deapthDesktop?.browserAction('back') },
    'nav.forward': () => { void window.deapthDesktop?.browserAction('forward') },
    'view.tab.1': () => { setInspTab('trace'); setInspectorOpen(true) },
    'view.tab.2': () => { setInspTab('browser'); setInspectorOpen(true) },
    'view.tab.3': () => { setInspTab('files'); setInspectorOpen(true) },
    'view.tab.4': () => { setInspTab('artifacts'); setInspectorOpen(true) },
    'view.toggleSidebar': () => { setSidebarOpen((v) => !v) },
    'view.toggleInspector': () => { setInspectorOpen((v) => !v) },
    'view.showBrowser': () => { setInspTab('browser'); setInspectorOpen(true) },
    'view.findInPage': () => { setFindOpen(true) },
    'view.collapseGroups': () => { collapseAllGroups() },
    'view.cycleSidebarGrouping': () => { collapseAllGroups() },
    'appearance.toggleMode': () => { setTheme((t) => (t === 'paper' ? 'graphite' : 'paper')) },
    'profile.next': () => { void cycleProfile(1) },
    'profile.prev': () => { void cycleProfile(-1) },
    'profile.default': () => { void switchProfile('default') },
  }
  useShortcuts({
    enabled: conn === 'connected',
    paused: shortcutCapturing || paletteOpen || showSettings || Boolean(uiPluginPreview) || Boolean(vault),
    os: osKind,
    overrides: keybindOverrides,
    handlers: shortcutHandlers,
  })
  const groupOf = (it: SlashItem) => { const k = it.kind || 'command'; if (it.text.trim() === '/help' || it.text.trim() === '/usage' || k === 'help') return { key: 'help', icon: '[?]', label: 'HELP', rank: 1 }; if (k === 'skill') return { key: 'skill', icon: '[*]', label: 'SKILLS', rank: 2 }; if (k === 'mcp') return { key: 'mcp', icon: '[@]', label: 'MCP', rank: 3 }; if (k === 'tool') return { key: 'tool', icon: '[#]', label: 'TOOLS', rank: 4 }; if (k === 'arg') return { key: 'arg', icon: '[:]', label: 'ARGS', rank: 5 }; if (k === 'command') return { key: 'command', icon: '[>]', label: 'BUILT-IN COMMANDS', rank: 0 }; return { key: 'other', icon: '[~]', label: 'OTHER', rank: 6 } }
  const slashRows = useMemo(() => { const items = slashItems.map(it => ({ it, g: groupOf(it) })).sort((a, b) => a.g.rank - b.g.rank); const rows: Array<{ kind: 'h'; g: ReturnType<typeof groupOf>; key: string } | { kind: 'i'; it: SlashItem; icon: string; key: string; idx: number }> = []; let prev = ''; let idx = 0; for (const { it, g } of items) { if (g.key !== prev) { rows.push({ kind: 'h', g, key: `h-${g.key}` }); prev = g.key } rows.push({ kind: 'i', it, icon: g.icon, key: `i-${it.text}`, idx: idx++ }) } slashOrderRef.current = rows.filter(r => r.kind === 'i').map(r => (r as Extract<typeof r, { kind: 'i' }>).it); return rows }, [slashItems])

  const renderSessionRow = (s: SessionRow) => (
    <div key={s.id} draggable
      className={`session ${sid === s.id ? 'active' : ''} ${sessionActivity[s.id] ? sessionActivity[s.id] : ''} ${dragSessionId === s.id ? 'dragging' : ''}`}
      onDragStart={(e) => { setDragSessionId(s.id); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', s.id) }}
      onDragEnd={() => { setDragSessionId(null); setDragOverZone(null) }}
      onClick={() => { if (!editingId) void openSession(s.id) }}>
      <span className={`s-dot${sessionActivity[s.id] === 'working' ? ' working' : sessionActivity[s.id] === 'unread' ? ' unread' : ''}`} />
      <div className="s-main">
        {editingId === s.id ? <input className="rename-input" value={editTitle} autoFocus onClick={e => e.stopPropagation()} onChange={e => setEditTitle(e.target.value)} onBlur={() => void renameSession(s.id)} onKeyDown={e => { if (e.key === 'Enter') void renameSession(s.id); if (e.key === 'Escape') setEditingId(null) }} /> : <div className="session-title" title={s.title || 'New session'} onDoubleClick={e => { e.stopPropagation(); setEditingId(s.id); setEditTitle(s.title || 'New session') }}>{s.title || 'New session'}</div>}
        <div className="session-time" title={`${s.updated_at && s.started_at && s.updated_at !== s.started_at ? `Updated ${fmtSessionTime(s.updated_at)} · Started ${fmtSessionTime(s.started_at)}` : `Started ${fmtSessionTime(s.started_at ?? s.updated_at)}`}`}>{fmtSessionTime(s.updated_at ?? s.started_at)}</div>
      </div>
      <div className="s-more-wrap">
        <button className={`s-more-btn ${sessionMenuId === s.id ? 'active' : ''}`} title="More actions" aria-label="More actions" onClick={e => { e.stopPropagation(); setSessionMenuId(prev => prev === s.id ? null : s.id) }}>⋯</button>
        {sessionMenuId === s.id && <div className="s-menu" ref={sessionMenuRef} onClick={e => e.stopPropagation()}>
          <button onClick={() => { setSessionMenuId(null); togglePin(s.id) }}>{pinned.has(s.id) ? 'Unpin' : 'Pin to top'}</button>
          {org.groups.some((g) => g.id !== org.assignments[s.id]) && <div className="menu-label">Move to group</div>}
          {org.groups.filter((g) => g.id !== org.assignments[s.id]).map((g) => <button key={g.id} onClick={() => { setSessionMenuId(null); moveSessionToOrg(s.id, g.id) }}><span className="menu-gdot" style={{ background: g.color }} />{g.name}</button>)}
          {org.assignments[s.id] && <button onClick={() => { setSessionMenuId(null); moveSessionToOrg(s.id, 'conv') }}>Remove from group</button>}
          <button onClick={() => { setSessionMenuId(null); setEditingId(s.id); setEditTitle(s.title || 'New session') }}>Rename</button>
          <button onClick={() => { setSessionMenuId(null); void copyText(s.id, 'Session ID') }}>Copy session ID</button>
          <button onClick={() => { setSessionMenuId(null); void exportSession(s.id) }}>Export session JSONL</button>
          <button onClick={() => { setSessionMenuId(null); void exportSessionMarkdown(s.id) }}>Export session Markdown</button>
          <button onClick={() => { setSessionMenuId(null); void branchSession(s.id) }}>Branch session</button>
          <button onClick={() => { setSessionMenuId(null); void rewindSession(s.id) }}>Rewind last turn</button>
          <button onClick={() => { setSessionMenuId(null); void archiveSession(s.id) }}>Archive</button>
          <button className="danger" onClick={() => { setSessionMenuId(null); void deleteSession(s.id) }}>Delete</button>
        </div>}
      </div>
    </div>
  )
  const RESTART_AREA_LABELS: Record<string, string> = { model: 'model connection params', model_providers: 'model providers', llm: 'LLM timeouts / cooldowns', skills: 'skills startup options', plugins: 'plugins enabled/disabled', terminal: 'terminal', compression: 'compression', fallback: 'fallback', credential_pool: 'credential pool', self_improve: 'self-improve', approvals: 'approvals', memory: 'memory' }
  const WB_TITLES: Record<string, string> = { appearance: T('appearance'), shortcuts: 'Keyboard shortcuts', models: 'Models & Providers', secrets: 'Secrets & Env', agents: 'Agents & Tools', voice: 'Voice', skills: 'Skills', mcp: 'MCP Servers', plugins: 'Plugins', memory: 'Memory', cron: 'Cron', workspaces: 'Workspaces', profiles: 'Profiles', gateways: 'Gateways', about: 'About & Diagnostics' }
  const launchScreen = !bootedRef.current && conn !== 'connected'
  if (launchScreen) {
    return (<div className="launch-screen">
      <div className="launch-card">
        <img src={logoUrl} alt="Deapth" className="launch-logo" />
        <div className="launch-title">Deapth Desktop</div>
        <div className="launch-tagline">Your local AI workspace</div>
        {conn === 'error' ? <div className="launch-error">
          <div className="launch-error-title">{T('launchError')}</div>
          <pre>{connError || 'gateway unavailable'}</pre>
          <button className="btn primary" onClick={() => void connect()}>{T('retry')}</button>
        </div> : <div className="launch-progress">
          <span className="run-spinner purple launch-spin" aria-label="starting" />
          <span>{T(version ? 'launchConnecting' : 'launchStarting')}</span>
        </div>}
        <div className="launch-tip">{T('launchTip')}</div>
        {version && <div className="launch-version">v{version}</div>}
      </div>
    </div>)
  }

  return (
    <div className="stage">
      <div className="window">
        <div className="titlebar">
          <div className="spacer" />
          <button className="icon-btn lg" title={T('settings')} aria-label={T('settings')} onClick={() => setShowSettings(true)}><IconSettings width={21} height={21} /></button>
        </div>
        <div className="body">
          {sidebarOpen && <aside className="sidebar" style={{ width: sidebarW }}>
            <div className="brand"><div className="brand-row"><img src={logoUrl} alt="Deapth" /><div className="brand-name"><span className="brand-deapth">DEAPTH</span><span className="brand-agent">AGENT</span></div></div><div className="brand-rule" /></div>
            <div className="ws-switcher" title="Workspace" onClick={() => setWsOpen(v => !v)}><div className="ws-ic">▣</div><div className="ws-main"><div className="ws-name">{workspaces.find(w => w.id === workspaceId)?.title || workspaceId}{workspaces.length > 0 && !workspaces.some(w => w.id === workspaceId) ? ' ⚠ workspace_missing' : ''}</div><div className="ws-path">{workspaces.find(w => w.id === workspaceId)?.projectDir || `workspace/${workspaceId}`}</div></div><span className="ws-caret">▾</span></div>
            {wsOpen && <div className="ws-pop"><input className="clarify-input ws-search" placeholder="Search workspaces…" value={wsQuery} onChange={e => setWsQuery(e.target.value)} autoFocus />{workspaces.filter(w => !wsQuery.trim() || `${w.id} ${w.title ?? ''} ${w.projectDir ?? ''}`.toLowerCase().includes(wsQuery.trim().toLowerCase())).map(w => <div key={w.id} className={`ws-opt ${w.id === workspaceId ? 'active' : ''}`} onClick={() => { setWorkspaceId(w.id); setWsOpen(false); setWsQuery('') }}><span className="wdot" /><div style={{ minWidth: 0, flex: 1 }}><div className="wname ellipsis">{w.title || w.id}</div><div className="wpath ellipsis" title={w.projectDir || w.workspaceDir || ''}>{w.projectDir || 'workspace-only'}</div></div><span className="wcount">{sessions.filter(x => (x.workspaceId || 'default') === w.id).length}</span></div>)}{workspaces.length === 0 && <div className="empty-hint">No workspaces</div>}<div style={{ display: 'flex', gap: 5, marginTop: 5 }}><button className="btn" style={{ flex: 1 }} title="Open this workspace's folder in Finder / Explorer" onClick={() => { const w = workspaces.find(x => x.id === workspaceId); const p = w?.projectDir || w?.workspaceDir; if (p) void window.deapthDesktop?.showInFolder(p) }}>Open folder</button><button className="btn" style={{ flex: 1 }} onClick={() => setWsNewOpen(v => !v)}>＋ New workspace</button></div>{wsNewOpen && <div className="ws-new-form"><input className="clarify-input" placeholder="Workspace name (e.g. My Project)" value={workspaceTitle} onChange={e => setWorkspaceTitle(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void createWorkspace() }} /><input className="clarify-input" placeholder="Project directory (optional absolute path)" value={workspaceProject} onChange={e => setWorkspaceProject(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void createWorkspace() }} /><button className="btn primary" onClick={() => void createWorkspace()}>Create workspace</button></div>}</div>}
            <button className="new-btn" onClick={() => void newSession()}><span>＋ {T('newSession')}</span>{kbdHint('session.new') ? <kbd>{kbdHint('session.new')}</kbd> : null}</button>
            <div className="search-row" ref={filterRef}>
              <div className="search-mini"><span>⌕</span><input ref={searchRef} value={search} onChange={e => setSearch(e.target.value)} placeholder={T('search')} onKeyDown={e => { if (e.key === 'Escape') { setSearch(''); (e.target as HTMLInputElement).blur() } }} />{search ? <button className="mini-btn" title="Clear search" onClick={() => setSearch('')}>×</button> : <kbd>⌘K</kbd>}</div>
              <button className={`filter-btn ${filterOpen ? 'active' : ''}`} title="Filter & sort" aria-label="Filter and sort conversations" onClick={() => setFilterOpen(v => !v)}><IconFilter width={17} height={17} /></button>
                {filterOpen && <div className="hist-pop">
                  <div className="pop-title">Filter</div>
                  <div className="pop-opt" onClick={() => setFilterPinned(v => !v)}><span className="ck">{filterPinned ? '✓' : ''}</span> Pinned only</div>
                  <div className="pop-opt" onClick={() => setFilterWorkspace(v => !v)}><span className="ck">{filterWorkspace ? '✓' : ''}</span> Current workspace only</div>
                  <div className="pop-title">Sort</div>
                  <div className="pop-opt" onClick={() => { setSortMode('recent'); setFilterOpen(false) }}><span className="ck">{sortMode === 'recent' ? '✓' : ''}</span> Most recent</div>
                  <div className="pop-opt" onClick={() => { setSortMode('title'); setFilterOpen(false) }}><span className="ck">{sortMode === 'title' ? '✓' : ''}</span> Title A→Z</div>
                </div>}
            </div>
            <div className="shead list-head">
              <span className="lbl">{T('conversations')}</span>
              <span className="sn" title={`${topCount} sessions`}>{fmtSn(topCount)}</span>
              <span style={{ flex: 1 }} />
              <button className="head-btn add" title="New group" aria-label="New group" onClick={() => { setCreatingGroup(true); setEditingGroupId(null); setNewGroupName('') }}>＋</button>
              <button className="head-btn" title="Refresh sessions" aria-label="Refresh sessions" onClick={() => void refreshSessions()}>↻</button>
            </div>
            <div className="history-scroll">
              {creatingGroup === false && filtered.length === 0 && (
                <div className="empty-hint">{(search.trim() || filterPinned || filterWorkspace) ? T('noMatchingSessions') : T('noSessions')}</div>
              )}
              <div className={`shead ${org.collapsed?.pinned ? 'collapsed' : ''}`} onClick={() => updateOrg(d => ({ ...d, collapsed: { ...d.collapsed, pinned: !d.collapsed?.pinned } }))}>
                <span className="lead">📌</span><span className="sname">{T('pinned')}</span><span className="schev" aria-hidden="true"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 6l6 6-6 6" /></svg></span><span className="sn" title={`${pinnedList.length} sessions`}>{fmtSn(pinnedList.length)}</span>
              </div>
              {!org.collapsed?.pinned && (
                <div className={`dropzone ${dragOverZone === 'pinned' ? 'pin-over' : ''}`}
                  onDragOver={e => { if (!dragSessionId) return; e.preventDefault(); setDragOverZone('pinned') }}
                  onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOverZone(z => z === 'pinned' ? null : z) }}
                  onDrop={e => { e.preventDefault(); setDragOverZone(null); const id = dragSessionId || e.dataTransfer.getData('text/plain'); if (id) moveSessionToOrg(id, 'pinned'); setDragSessionId(null) }}>
                  {pinnedList.length ? pinnedList.map(renderSessionRow) : <div className="group-empty">{search.trim() ? 'No matches' : 'Drag a session here to pin it'}</div>}
                </div>
              )}
              {!filterPinned && creatingGroup && (
                <div className="gcard">
                  <div className="gcard-head">
                    <span className="gdot" style={{ background: newGroupColor }} />
                    <span className="gcard-title">New group</span>
                    <button className="gcard-x" title="Close" onClick={() => { setCreatingGroup(false); setNewGroupName('') }}>×</button>
                  </div>
                  <input className="gcard-input" autoFocus value={newGroupName} placeholder="Group name…" maxLength={24} onChange={e => setNewGroupName(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') addGroup(); if (e.key === 'Escape') { setCreatingGroup(false); setNewGroupName('') } }} />
                  <div className="gcard-row">
                    <span className="gcard-label">Color</span>
                    <div className="gcard-swatches">{GROUP_COLORS.map(c => <span key={c} className={`gsw ${newGroupColor === c ? 'on' : ''}`} style={{ background: c }} onClick={() => setNewGroupColor(c)} />)}<label className={`gsw custom ${GROUP_COLORS.includes(newGroupColor) ? '' : 'on'}`} style={GROUP_COLORS.includes(newGroupColor) ? undefined : { background: newGroupColor }} title="Custom color">
                      <input type="color" value={newGroupColor} onChange={e => setNewGroupColor(e.target.value)} />
                    </label></div>
                  </div>
                  <div className="gcard-actions">
                    <button className="btn gcard-btn" onClick={() => { setCreatingGroup(false); setNewGroupName('') }}>Cancel</button>
                    <button className="btn primary gcard-btn" disabled={!newGroupName.trim()} onClick={addGroup}>Create</button>
                  </div>
                </div>
              )}
              {!filterPinned && visibleGroupViews.map(({ g, list }) => (
                <Fragment key={g.id}>
                  <div className={`shead group-head ${g.collapsed ? 'collapsed' : ''}`} draggable
                    onClick={() => toggleGroupCollapsed(g.id)}
                    onDragStart={e => { setDragGroupId(g.id); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', `group:${g.id}`) }}
                    onDragEnd={() => { setDragGroupId(null); setDragOverZone(null) }}
                    onDragOver={e => { if (dragSessionId) { e.preventDefault(); setDragOverZone(`ghead:${g.id}`) } }}
                    onDrop={e => {
                      if (dragSessionId) { e.preventDefault(); setDragOverZone(null); moveSessionToOrg(dragSessionId, g.id); setDragSessionId(null); return }
                      if (dragGroupId && dragGroupId !== g.id) { e.preventDefault(); reorderGroup(dragGroupId, g.id); setDragGroupId(null) }
                    }}>
                    <span className="lead"><span className="gdot" style={{ background: g.color }} /></span>
                    <span className="sname">{g.name}</span><span className="schev" aria-hidden="true"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 6l6 6-6 6" /></svg></span>
                    <span className="sn" title={`${groupViews.find(v => v.g.id === g.id)?.all.length ?? list.length} sessions`}>{fmtSn(groupViews.find(v => v.g.id === g.id)?.all.length ?? list.length)}</span>
                    <span className="gact">
                      <button title="Edit group" onClick={e => { e.stopPropagation(); setEditingGroupId(g.id); setEditGroupName(g.name); setEditGroupColor(/^#[0-9a-fA-F]{6}$/.test(g.color) ? g.color : '#5e8bff'); setCreatingGroup(false) }}>✎</button>
                      <button title="Delete group" onClick={e => { e.stopPropagation(); deleteGroup(g.id) }}>×</button>
                    </span>
                  </div>
                  {editingGroupId === g.id && (
                    <div className="gcard">
                      <div className="gcard-head">
                        <span className="gdot" style={{ background: editGroupColor }} />
                        <span className="gcard-title">Edit group</span>
                        <button className="gcard-x" title="Close" onClick={() => setEditingGroupId(null)}>×</button>
                      </div>
                      <input className="gcard-input" autoFocus value={editGroupName} placeholder="Group name…" maxLength={24} onChange={e => setEditGroupName(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') saveGroupEdit(g.id); if (e.key === 'Escape') setEditingGroupId(null) }} />
                      <div className="gcard-row">
                        <span className="gcard-label">Color</span>
                        <div className="gcard-swatches">{GROUP_COLORS.map(c => <span key={c} className={`gsw ${editGroupColor === c ? 'on' : ''}`} style={{ background: c }} onClick={() => setEditGroupColor(c)} />)}<label className={`gsw custom ${GROUP_COLORS.includes(editGroupColor) ? '' : 'on'}`} style={GROUP_COLORS.includes(editGroupColor) ? undefined : { background: editGroupColor }} title="Custom color">
                          <input type="color" value={editGroupColor} onChange={e => setEditGroupColor(e.target.value)} />
                        </label></div>
                      </div>
                      <div className="gcard-actions">
                        <button className="btn gcard-btn" onClick={() => setEditingGroupId(null)}>Cancel</button>
                        <button className="btn primary gcard-btn" disabled={!editGroupName.trim()} onClick={() => saveGroupEdit(g.id)}>Save</button>
                      </div>
                    </div>
                  )}
                  {!g.collapsed && (
                    <div className={`group-body dropzone ${dragOverZone === g.id || dragOverZone === `ghead:${g.id}` ? 'group-over' : ''}`}
                      onDragOver={e => { if (!dragSessionId) return; e.preventDefault(); setDragOverZone(g.id) }}
                      onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOverZone(z => z === g.id ? null : z) }}
                      onDrop={e => { e.preventDefault(); setDragOverZone(null); const id = dragSessionId || e.dataTransfer.getData('text/plain'); if (id && !id.startsWith('group:')) moveSessionToOrg(id, g.id); setDragSessionId(null) }}>
                      {list.length ? list.map(renderSessionRow) : <div className="group-empty">Drag sessions here</div>}
                    </div>
                  )}
                </Fragment>
              ))}
              {!filterPinned && (
                <>
                  <div className={`shead ${org.collapsed?.conversations ? 'collapsed' : ''}`} onClick={() => updateOrg(d => ({ ...d, collapsed: { ...d.collapsed, conversations: !d.collapsed?.conversations } }))}>
                    <span className="lead"><ChatIcon /></span><span className="sname">{T('conversations')}</span><span className="schev" aria-hidden="true"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 6l6 6-6 6" /></svg></span><span className="sn" title={`${regularList.length} sessions`}>{fmtSn(regularList.length)}</span>
                  </div>
                  {!org.collapsed?.conversations && (
                    <div className={`dropzone ${dragOverZone === 'conv' ? 'over' : ''}`}
                      onDragOver={e => { if (!dragSessionId) return; e.preventDefault(); setDragOverZone('conv') }}
                      onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOverZone(z => z === 'conv' ? null : z) }}
                      onDrop={e => { e.preventDefault(); setDragOverZone(null); const id = dragSessionId || e.dataTransfer.getData('text/plain'); if (id) moveSessionToOrg(id, 'conv'); setDragSessionId(null) }}>
                      {regularList.map(renderSessionRow)}
                    </div>
                  )}
                </>
              )}
            </div>
            <div className="sidebar-footer">
              <button className={`profile ${profileOpen ? 'active' : ''}`} title="Switch profile" onClick={() => { setProfileOpen(v => !v); setWsOpen(false); void loadProfiles() }}>
                <div className="avatar">AP</div>
                <div style={{ minWidth: 0, flex: 1, textAlign: 'left' }}><div className="profile-name ellipsis">{profileName} profile</div><div className="profile-meta">{profiles.length} profile(s) · click to switch</div></div>
                <span className="profile-caret">▾</span>
              </button>
              {profileOpen && <div className="profile-pop">
                <div className="pop-title">Switch profile</div>
                {profiles.map(p => <button key={p.name} className={`profile-opt ${p.name === profileName ? 'active' : ''}`} onClick={() => void switchProfile(p.name)}><span className="menu-check">{p.name === profileName ? '✓' : ''}</span><span className="profile-opt-text"><b>{p.name}</b>{p.home && <small className="ellipsis" title={p.home}>{p.home}</small>}</span></button>)}
                {profileErr && <div className="browser-error" style={{ margin: '4px 4px 0' }}>{profileErr}</div>}
                <div className="hist-sep" />
                <button className="profile-opt" onClick={() => { setProfileOpen(false); setWbSection('profiles'); setShowSettings(true) }}><span className="menu-check">＋</span><span className="profile-opt-text"><b>New / manage profiles…</b><small>Open Workbench → Profiles</small></span></button>
              </div>}
            </div>
          </aside>}
          {sidebarOpen && <div className="resizer" onMouseDown={e => startDrag('side', e)} />}

          <main className="main">
            <div className="chat-head"><div className="chat-title">{(sid && (sessions.find(s => s.id === sid)?.title?.trim() || 'New session')) || 'Deapth'}<span className="sep">›</span><span className="sub">{profileName} profile › {workspaces.find(w => w.id === workspaceId)?.title || workspaceId}</span></div><div className="spacer" /><button className={`icon-btn chat-icon ${inspectorOpen && inspTab === 'trace' ? 'active' : ''}`} title={T('trace')} aria-label={T('trace')} onClick={() => { if (inspectorOpen && inspTab === 'trace') setInspectorOpen(false); else { setInspTab('trace'); setInspectorOpen(true) } }}><IconTrace width={19} height={19} /></button><button className={`icon-btn chat-icon ${inspectorOpen && inspTab === 'browser' ? 'active' : ''}`} title={T('preview')} aria-label={T('preview')} onClick={() => { if (inspectorOpen && inspTab === 'browser') setInspectorOpen(false); else { setInspTab('browser'); setInspectorOpen(true) } }}><IconPreview width={19} height={19} /></button></div>
            {conn === 'error' ? (
              <div className="error-card"><h2>{T('failed')}</h2><pre>{connError}</pre><button className="send-btn" onClick={() => void connect()}>{T('retry')}</button></div>
            ) : (<>
              {onboarding && <div className="onboarding-overlay"><div className="onboarding-card"><img src={logoUrl} alt="Deapth" style={{ width: 44, height: 44 }} /><h2>Welcome to Deapth Desktop</h2><p>No sessions yet. Configure a provider secret (write-only) or start right away with existing profile config.</p><div className="wb-new" style={{ width: '100%' }}><input className="clarify-input" placeholder="ENV_NAME (e.g. DEEPSEEK_API_KEY)" value={secretName} onChange={e => setSecretName(e.target.value)} /><input className="clarify-input" type="password" autoComplete="off" placeholder="Secret value (optional)" value={secretValue} onChange={e => setSecretValue(e.target.value)} /></div>{secretMsg && <div className="wb-note">{secretMsg}</div>}<div style={{ display: 'flex', gap: 7 }}><button className="btn" onClick={() => void saveSecret()}>Save secret</button><button className="btn primary" onClick={() => { setOnboarding(false); void newSession() }}>Start new session →</button><button className="btn" onClick={() => setOnboarding(false)}>Skip</button></div></div></div>}
              <div className={`transcript${chatBg ? ' has-chat-bg' : ''}`} ref={transcriptRef} style={chatBg ? ({ '--chat-bg': `url(${chatBg})`, '--chat-bg-opacity': String(chatBgOpacity) } as React.CSSProperties) : undefined}>
                {messages.length === 0 && !streamText && !busy && (
                  conn === 'connecting'
                    ? <div className="empty-chat"><span className="run-spinner purple" /> {T('connecting')}</div>
                    : <div className="welcome-card">
                        <img src={logoUrl} alt="Deapth" className="welcome-logo" />
                        <h2>{T('welcomeTitle')}</h2>
                        <p>{T('welcomeSub')}</p>
                        <div className="welcome-suggestions">{(['try1', 'try2', 'try3'] as const).map(k => <button key={k} className="suggestion-chip" onClick={() => { setInput(T(k)); requestAnimationFrame(() => { composerRef.current?.focus(); autoGrow(composerRef.current!) }) }}>{T(k)}</button>)}</div>
                        <div className="welcome-meta">{modelInfo.provider || modelInfo.model ? `${modelInfo.provider ? modelInfo.provider + ' / ' : ''}${modelInfo.model || ''}` : 'Deapth'} · {workspaces.find(w => w.id === workspaceId)?.title || workspaceId}</div>
                      </div>
                )}
                {findOpen && <div className="find-bar" style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '6px 10px', border: '1px solid var(--border)', borderRadius: 8, margin: '0 0 8px' }}><input className="clarify-input" autoFocus placeholder="Find in conversation…" value={findQuery} onChange={e => setFindQuery(e.target.value)} onKeyDown={e => { if (e.key === 'Escape') { setFindOpen(false); setFindQuery('') } }} /><span style={{ fontSize: 11, opacity: 0.7 }}>{findQuery.trim() ? `${visibleMessages.length} matches` : ''}</span><button className="btn" onClick={() => { setFindOpen(false); setFindQuery('') }}>Close</button></div>}
                {messages.length > visibleMessages.length && !findQuery.trim() && <button className="btn" onClick={() => setShowAllMessages(true)}>Show earlier {messages.length - visibleMessages.length} messages</button>}{visibleMessages.map((m, i) => m.role === 'user' ? (
                  <div className="turn user" key={i}><div className="u-row"><div className="u-avatar">YOU</div><div className="u-bubble"><UserBubble msg={m} onOpen={(label, path) => { void openPreview(label, path); setInspectorOpen(true) }} /></div></div></div>
                ) : (
                  <div className="turn agent" key={i}><div className="a-row"><div className="a-avatar">A</div><div className="a-col"><div className="a-head"><b>DEAPTH</b> <span>·</span> <span>{T('final')}</span></div>{m.summary && <details className="work-summary"><summary><span className="ok">✓ Done</span> · worked {(m.summary.workedMs / 1000).toFixed(1)}s</summary><div className="summary-expand">
                  {(m.summary.steps?.length ?? 0) > 0 ? (m.summary.steps ?? []).map((st, si) => {
                    if (st.kind === 'interim') return <div className="summary-interim" key={si}><div className="summary-label">Intermediate reply</div><MdText text={st.text || ''} /></div>
                    if (st.kind === 'steer') return <div className="summary-interim summary-steer" key={si}><div className="summary-label">You</div><MdText text={st.text || ''} /></div>
                    if (st.kind === 'thinking') return <details className="summary-sub" key={si}><summary><span className="emoji-ic" aria-hidden="true">🧠</span> Thinking · {fmtDur(st.durationMs ?? m.summary!.thoughtMs)}</summary><pre className="tool-output">{st.text || ''}</pre></details>
                    if (st.kind === 'tool') return <details className="summary-sub tool-sub" key={si}><summary><span className={`tdot ${st.status}`} /><ToolIcon name={st.name || 'tool'} width={13} height={13} /><b>{st.name}</b>{st.parallel && <span className="pill parallel">parallel</span>}<span className="summary-dur">· {st.durationMs != null ? fmtDur(st.durationMs) : '—'} {st.status === 'error' ? '✗' : '✓'}</span></summary>{st.output ? <pre className="tool-output">{st.output}</pre> : null}</details>
                    return null
                  }) : (m.summary.thinking || m.summary.interims?.length || (m.summary.toolList?.length ?? 0) > 0) ? <>
                    {m.summary.thinking && <details className="summary-sub"><summary><span className="emoji-ic" aria-hidden="true">🧠</span> Thinking · {(m.summary.thoughtMs / 1000).toFixed(1)}s</summary><pre className="tool-output">{m.summary.thinking}</pre></details>}
                    {(m.summary.interims?.length ?? 0) > 0 && <div className="summary-interims">{(m.summary.interims ?? []).map((t, ii) => <div className="summary-interim" key={ii}><div className="summary-label">Intermediate reply</div><MdText text={t} /></div>)}</div>}
                    {(m.summary.toolList?.length ?? 0) > 0 && <details className="summary-sub"><summary><IconTool width={13} height={13} /> Tools · {m.summary.toolList!.length}</summary><div className="summary-tool-list">{(m.summary.toolList ?? []).map((t, ti) => <details className="summary-sub tool-sub" key={ti}><summary><span className={`tdot ${t.status}`} /><ToolIcon name={t.name} width={13} height={13} /><b>{t.name}</b>{t.parallel && <span className="pill parallel">parallel</span>}<span className="summary-dur">· {t.durationMs != null ? fmtDur(t.durationMs) : '—'} {t.status === 'error' ? '✗' : '✓'}</span></summary>{t.output ? <pre className="tool-output">{t.output}</pre> : null}</details>)}</div></details>}
                  </> : <div className="summary-empty">No detailed thinking/tool trace captured for this turn.</div>}
                </div></details>}<div className="final-reply"><MdText text={m.text} hideSourceLines={(m.sources?.length ?? 0) > 0} /></div>{(m.sources?.length ?? 0) > 0 && <details className="msg-list" open={(m.sources?.length ?? 0) <= 5}><summary>来源 · {m.sources!.length}</summary><ul className="msg-list-ul src-list">{m.sources!.map((u, ui) => { const href = /^https?:\/\//i.test(u) ? u : `https://${u}`; return <li key={ui}><LinkChip href={href} /></li> })}</ul></details>}{(m.fileChanges?.length ?? 0) > 0 && <details className="msg-list" open={(m.fileChanges?.length ?? 0) <= 5}><summary>文件更改 · {m.fileChanges!.length} files · +{m.fileChanges!.reduce((n, c) => n + (c.added ?? 0), 0)} -{m.fileChanges!.reduce((n, c) => n + (c.deleted ?? 0), 0)}</summary><ul className="msg-list-ul file-list">{m.fileChanges!.map((c, ci) => <li key={ci}><FileChip path={c.path} label={pathLabel(c.path)} /><span className="fc-stat"> +{c.added ?? 0} -{c.deleted ?? 0}{c.created ? ' created' : ''}</span></li>)}</ul></details>}<div className="msg-meta-row"><button className="mini-action" title="Copy reply" aria-label="Copy reply" onClick={() => void copyText(m.text)}><IconCopy width={14} height={14} /></button><button className="mini-action" title={T('reask')} aria-label={T('reask')} disabled={busy || !sid} onClick={() => void regenerateMessage(i + (messages.length - visibleMessages.length))}><IconRefresh width={14} height={14} /></button><TurnMetrics ts={m.ts} tools={m.usage?.tools ?? m.summary?.tools ?? 0} firstTokMs={m.usage?.firstTokMs} input={m.usage?.input} output={m.usage?.output} cache={m.usage?.cache} onCopy={copyText} />{m.review && (() => { const rk = `${sid || ''}:${m.review}`; if (dismissedReviews.has(rk)) return null; return <span className="msg-review"><span className="msg-review-text">{m.review}</span><button className="review-dismiss" title="Dismiss review status" onClick={() => { setDismissedReviews(prev => { const n = new Set(prev); n.add(rk); try { localStorage.setItem('deapth.dismissedReviews', JSON.stringify([...n].slice(-300))) } catch { /* ignore */ } return n }) }}>✕</button></span> })()}</div></div></div></div>
                ))}
                {(streamText || busy) && (
                  <div className="turn agent"><div className="a-row"><div className="a-avatar">A</div><div className="a-col">
                    <div className="a-head"><b>DEAPTH</b></div>
                    {busy && !streamText && activity.length === 0 && <div className="wait-first"><span className="run-spinner purple" aria-label="waiting" /><span>{T('waitingFirstToken').replace('{model}', modelInfo.model || modelInfo.provider || 'model')}</span><span className="wait-time">· {fmtDur(Math.max(0, tick - (turnStartRef.current || tick)))}</span></div>}
                    {activity.map((a, i) => (
                      <div className={`seg-block ${a.status === 'running' ? 'tool-live' : ''}`} key={a.id + i} title={a.detail || a.name}>
                        <div className="seg-head" style={{ cursor: a.output ? 'pointer' : 'default' }} onClick={() => { if (!a.output) return; setActivity(prev => prev.map(x => x.id === a.id ? { ...x, expanded: !x.expanded } : x)) }}>{a.status === 'running' ? <span className="run-spinner" aria-label="running" /> : <span className="chev">{a.expanded ? '▾' : '▸'}</span>}<span className="label">{a.kind === 'thinking' ? <span className="emoji-ic" aria-hidden="true">🧠</span> : a.kind === 'tool' ? <ToolIcon name={a.name} width={14} height={14} /> : a.kind === 'interim' ? <IconSend width={14} height={14} /> : a.kind === 'steer' ? <span className="emoji-ic" aria-hidden="true">👤</span> : <IconAgent width={14} height={14} />} {a.name}</span>{a.kind === 'tool' && parallelToolIds.has(a.id) && <span className="pill parallel">parallel</span>}<span className="dim ellipsis">{a.detail}</span><span className={`dur ${a.status === 'running' ? 'live-dur' : ''}`}>{a.status === 'running' ? `· ${fmtDur(Math.max(0, tick - a.startedAt))}` : `· ${a.endedAt ? `${fmtDur(a.endedAt - a.startedAt)} ${a.status === 'error' ? '✗' : '✓'}` : ''}`}</span></div>
                        {a.expanded && a.output && <pre className="tool-output" ref={el => { if (el && a.kind === 'thinking') el.scrollTop = el.scrollHeight }}>{a.output.slice(0, 4000)}{a.output.length > 4000 ? '\n… truncated (see Trace for full payload)' : ''}</pre>}
                      </div>
                    ))}
                    {streamText && <div className="final-reply"><MdText text={streamText} /></div>}
                  </div></div></div>
                )}
                <div ref={msgEndRef} />{showJump && <button className="jump-latest" onClick={() => { const el = transcriptRef.current; if (el) { el.scrollTop = el.scrollHeight; stickBottomRef.current = true; setShowJump(false) } }}>↓ Latest</button>}
              </div></>
            )}

            {(approval || clarify || vault) && (
              <div className="pending-wrap">
                {approval && <div className="pending-card approval">
                  <div className="pending-head"><b>Approval required</b><span className="ellipsis" title={JSON.stringify(approval.payload)}>{String(approval.payload?.description || approval.payload?.tool || approval.payload?.summary || 'Tool requires approval')}</span></div>
                  {approval.payload?.command && <pre className="pending-cmd">{String(approval.payload.command)}</pre>}
                  <div className="pending-actions"><button className="btn danger" onClick={() => void respondApproval('deny')}>Deny</button><button className="btn primary" onClick={() => void respondApproval('approve')}>Approve</button></div>
                </div>}
                {vault && <div className="pending-card clarify"><div className="pending-head"><b>Vault · {vault.action === 'save_login' ? 'Save login' : 'Verification code'}</b><span className="ellipsis" title={vault.site}>{vault.site}</span></div>{vault.hint && <div className="wb-note">{vault.hint}</div>}<input className="clarify-input" type="password" autoComplete="off" placeholder={vault.action === 'save_login' ? 'Password (sent once, never stored in session)' : 'Code'} value={vaultValue} onChange={e => setVaultValue(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void respondVault() }} /><div className="pending-actions"><button className="btn" onClick={() => void respondVault('')}>Skip</button><button className="btn primary" onClick={() => void respondVault()}>Submit</button></div></div>}
                {clarify && <div className="pending-card clarify">
                  <div className="pending-head"><b>Clarify</b></div>
                  {clarify.questions.map(q => <div className="clarify-q" key={q.qid}><label>{q.question}</label>{q.choices?.length ? <div className="choices">{q.choices.map(c => <button key={c} className={`btn ${clarifyAns[q.qid] === c ? 'primary' : ''}`} onClick={() => setClarifyAns(a => ({ ...a, [q.qid]: c }))}>{c}</button>)}</div> : <input className="clarify-input" value={clarifyAns[q.qid] ?? ''} onChange={e => setClarifyAns(a => ({ ...a, [q.qid]: e.target.value }))} onKeyDown={e => { if (e.key === 'Enter') void respondClarify() }} />}</div>)}
                  <div className="pending-actions"><button className="btn primary" onClick={() => void respondClarify()}>Submit</button></div>
                </div>}
              </div>
            )}
            {notices.length > 0 && <div className="notice-stack">{notices.map(n => <div className={`notice ${n.level || 'info'} kind-${n.kind || 'info'}`} key={n.key}><span className="notice-text">{n.text}</span><button className="icon-btn" title="Dismiss" onClick={() => setNotices(prev => prev.filter(x => x.key !== n.key))}>✕</button></div>)}</div>}
            <div className={`composer-area ${dragOver ? 'dragging' : ''}`} onDragOver={e => { if (Array.from(e.dataTransfer?.types ?? []).includes('Files')) { e.preventDefault(); setDragOver(true) } }} onDragLeave={e => { if (e.currentTarget === e.target) setDragOver(false) }} onDrop={e => { e.stopPropagation(); onDropFiles(e) }}>
              {dragOver && <div className="drop-overlay">Drop files to attach</div>}
              <div className="status-rail" role="status" aria-live="polite">
                {busy ? <span className="sr-state busy"><span className="run-spinner purple" aria-label="running" /><span className="wp-phrase">{workingPhrase || T('working')}</span></span> : <span className="sr-state ready"><span className="sr-dot" /><span>{T('ready')}</span></span>}
                <span className="sr-sep">｜</span>
                <span className="sr-item sr-ctx">{fmtTokShort(usageStat.prompt)}/{fmtTokShort(usageStat.context)}</span>
                <span className="sr-sep">｜</span>
                <span className="sr-item sr-prog">[{(() => { const pct = usageStat.context > 0 ? Math.min(100, Math.round(usageStat.prompt / usageStat.context * 100)) : 0; const filled = Math.round(pct / 10); return '█'.repeat(filled) + '░'.repeat(Math.max(0, 10 - filled)) })()}] {usageStat.context > 0 ? Math.min(100, Math.round(usageStat.prompt / usageStat.context * 100)) : 0}%</span>
                <span className="sr-sep">｜</span>
                <span className={`sr-item sr-cache ${usageStat.input > 0 && Math.round(usageStat.cacheRead / usageStat.input * 100) >= 70 ? 'good' : usageStat.input > 0 && Math.round(usageStat.cacheRead / usageStat.input * 100) >= 40 ? 'warn' : ''}`}>◎ {usageStat.input > 0 ? `${Math.round(usageStat.cacheRead / usageStat.input * 100)}%` : '—'}</span>
              </div>
              {atOpen && !slashOpen && <div className="slash-pop open"><div className="pop-head"><span className="q">@</span><span>Workspace paths · {workspaces.find(w => w.id === workspaceId)?.title || workspaceId}</span><kbd>Enter/Tab insert · Esc close</kbd></div><div className="slash-list">{atErr && <div className="browser-error" style={{ margin: 6 }}>{atErr}</div>}{atItems.length === 0 && !atErr ? <div className="placeholder">No matching paths</div> : atItems.map((it, idx) => <div className="slash-item" key={idx} onClick={() => insertAt(it.text)}><span className="ic">{it.meta === 'dir' ? '▸' : '·'}</span><span className="cmd">{it.display || it.text}</span><span className="desc">{it.meta || ''}</span></div>)}</div></div>}
              {slashOpen && <div className="slash-pop open"><div className="pop-head"><span className="q">/</span><span>Slash commands · grouped</span><kbd>↑↓ select · Tab complete · Enter run · Esc close</kbd></div><div className="slash-list">{slashRows.length === 0 && <div className="slash-empty" style={{ padding: '10px 14px', opacity: 0.7 }}>No matching commands</div>}{slashRows.map(r => r.kind === 'h' ? <div className="slash-group" key={r.key}><span className="ic">{r.g.icon}</span> {r.g.label}</div> : <div className={`slash-item ${slashSel === r.idx ? 'active' : ''}`} key={r.key} onClick={() => { setSlashOpen(false); setSlashSel(0); if (r.it.kind === 'command') { setInput(''); resetComposerHeight(); void executeSlashCommand(r.it.text) } else { setInput(r.it.text); resetComposerHeight() } }}><span className="ic">{r.icon}</span><span className="cmd">{r.it.display || r.it.text}</span><span className="desc ellipsis" title={r.it.meta || ''}>{r.it.meta || ''}</span></div>)}</div></div>}
              <div className="composer" ref={composerWrapRef}>
                <ComposerMenus menu={composerMenu} approvalMode={approvalMode} reasoning={reasoning} modelProvider={modelInfo.provider} modelName={modelInfo.model} modelOptions={modelOptions} onApproval={chooseApproval} onReasoning={chooseReasoning} onModel={chooseModel} />
                <div className="composer-top">
                  <button className="ct-pill" title="Workspace">▣ {T('workspace')}</button>
                  <button className="ct-pill" title="Approval mode" onClick={() => setComposerMenu(m => m === 'approval' ? null : 'approval')}>◈ approval: {approvalMode} ▾</button>
                  <div className="spacer" />
                  <button className="ct-pill strong" title="Switch model" onClick={() => void toggleModelMenu()}>◆ {modelInfo.provider || 'model'} / {modelInfo.model || '—'} ▾</button>
                  <button className="ct-pill strong" title="Reasoning effort" onClick={() => setComposerMenu(m => m === 'reasoning' ? null : 'reasoning')}>↯ reasoning: {reasoning} ▾</button>
                </div>
                {(attachments.length > 0 || pasteChips.length > 0) && <div className="att-chips">
                  {pasteChips.map(p => <span className="att-chip paste-chip clickable" key={`paste-${p.id}`} title={`${p.path} — click to preview`} onClick={() => { void openPreview(`Pasted text #${p.id}`, p.path); setInspectorOpen(true) }}>📋 <span className="ellipsis">Pasted #{p.id} · {p.lines} lines</span><button onClick={(ev) => { ev.stopPropagation(); setPasteChips(prev => prev.filter(x => x.id !== p.id)) }}>×</button></span>)}
                  {attachments.map(f => <span className="att-chip clickable" key={f} title={`${f} — click to preview`} onClick={() => { void openPreview(f.split('/').pop() || 'attachment', f); setInspectorOpen(true) }}>📎 <span className="ellipsis">{f.split('/').pop()}</span><button onClick={(ev) => { ev.stopPropagation(); setAttachments(prev => prev.filter(x => x !== f)) }}>×</button></span>)}
                </div>}
                {recording || transcribing ? (
                  <div className={`voice-capture ${recording ? 'recording' : 'transcribing'}`}>
                    {recording ? <>
                      <span className="voice-dot" />
                      <span className="voice-bars" aria-hidden="true"><i /><i /><i /><i /><i /><i /></span>
                      <span className="voice-label">{T('voiceListening')}</span>
                      <span className="voice-time">{String(Math.floor(recordMs / 60000)).padStart(2, '0')}:{String(Math.floor(recordMs / 1000) % 60).padStart(2, '0')}</span>
                      <button className="voice-stop-btn" title={T('voiceStop')} aria-label={T('voiceStop')} onClick={() => void toggleVoiceRecord()}><span className="voice-stop-square" /></button>
                    </> : <>
                      <span className="run-spinner purple" aria-label="transcribing" />
                      <span className="voice-label">{T('voiceTranscribing')}</span>
                    </>}
                  </div>
                ) : (<>
                <textarea ref={composerRef} className="composer-input" rows={1} value={input} onPaste={handlePaste} onCompositionStart={() => { composingRef.current = true }} onCompositionEnd={() => { composingRef.current = false }} style={{ maxHeight: 160, overflowY: 'auto' }} onChange={e => { const t0 = performance.now(); setInput(e.target.value); autoGrow(e.target); requestAnimationFrame(() => { const ms = performance.now() - t0; if (!inputPerfLoggedRef.current || ms > 50) { inputPerfLoggedRef.current = true; console.log(`[deapth-perf] input-latency-ms=${Math.round(ms)}`) } }); if (/^\/[\w-]*$/.test(e.target.value)) { setSlashOpen(true); setSlashSel(0) } else if (slashOpen) setSlashOpen(false) }} onKeyDown={onKeyDown} placeholder={busy ? T('steerPlaceholder') : T('ask')} autoFocus />
                <div className="composer-bar">
                  <button className="plus-btn" title={T('attach')} onClick={() => void pickAttachments()}>＋</button>
                  <button className="slash-btn" title="/" onClick={() => setSlashOpen(v => !v)}>/</button>
                  <div className="spacer" />
                  <button className={`voice-btn ${recording ? 'recording' : ''}`} title={recording ? 'Stop recording' : T('voice')} aria-label={T('voice')} onClick={() => void toggleVoiceRecord()}><svg viewBox="0 0 24 24"><path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z"/><path d="M19 11a7 7 0 0 1-14 0"/><path d="M12 18v3"/></svg></button>
                  {busy ? <button className="send-btn stop" title="Stop" aria-label="Stop" onClick={() => void stop()}><IconStop width={12} height={12} /></button> : <button className="send-btn" title={T('send')} aria-label={T('send')} disabled={!input.trim() && pasteChips.length === 0 && attachments.length === 0} onClick={() => void submit()}><IconSend width={15} height={15} /></button>}
                </div>
                </>)}
              </div>
              <div className="hint-row"><span>{queueNote || T(busy ? 'hintBusy' : 'hintIdle')}</span>{recording || transcribing ? <span className="hint-voice">{T(recording ? 'voiceListening' : 'voiceTranscribing')}</span> : null}</div>
            </div>
          </main>

          {inspectorOpen && <div className="resizer" onMouseDown={e => startDrag('insp', e)} />}
          {inspectorOpen && <aside className="inspector" style={{ width: inspectorW }}>
            <div className="insp-head">
              <span className={`insp-tab ${inspTab === 'trace' ? 'active' : ''}`} onClick={() => setInspTab('trace')}>{T('trace')}</span>
              <span className={`insp-tab ${inspTab === 'browser' ? 'active' : ''}`} onClick={() => setInspTab('browser')}>{T('preview')}</span>
              <span className={`insp-tab ${inspTab === 'files' ? 'active' : ''}`} onClick={() => setInspTab('files')}>{T('files')}</span>
              <span className={`insp-tab ${inspTab === 'artifacts' ? 'active' : ''}`} onClick={() => setInspTab('artifacts')}>Artifacts</span>
            </div>
            <div className="inspector-body">
              {inspTab === 'trace' && <div className="insp-card trace-card">
                <div className="trace-head"><div className="tt"><span style={{ color: 'var(--accent)' }}>◆</span> Conversation trajectory</div><div className="tm">{traceShown.length}/{traceView.length} steps · aggregated <button className="btn" style={{ height: 20, padding: '0 7px', marginLeft: 6, fontSize: 9.5 }} onClick={() => { setTrace([]); setExpandedTrace(null) }}>Clear</button> <button className="btn" style={{ height: 20, padding: '0 7px', marginLeft: 4, fontSize: 9.5 }} onClick={() => void copyText(JSON.stringify(traceView, null, 2))}>Copy JSON</button></div></div>
                <div className="trace-filter">{([['all', 'All'], ['user', 'User'], ['think', 'Think'], ['tools', 'Tools'], ['assistant', 'Assistant'], ['agent', 'Agent']] as const).map(([id, label]) => <button key={id} className={`trace-chip ${traceFilter === id ? 'on' : ''}`} onClick={() => setTraceFilter(id)}>{label}</button>)}</div>
                <div className="trace-list">{traceShown.length === 0 ? <div className="empty-hint">{T('traceEmpty')}</div> : traceShown.slice(-500).map((e, idx) => {
                  const p = e.payload || {}
                  const dot = e.kind === 'tool' ? 'tool' : e.kind === 'reasoning' ? 'think' : e.kind === 'user' ? 'user' : e.kind === 'subagent' ? 'sub' : 'reasoning'
                  const textKinds = e.kind === 'reasoning' || e.kind === 'assistant' || e.kind === 'interim' || e.kind === 'final' || e.kind === 'user'
                  const titleText = e.kind === 'tool' ? String(p.name || 'tool') : e.kind === 'subagent' ? e.type.replace('subagent.', '') : e.kind === 'workflow' ? e.type.replace('workflow.', '') : e.kind === 'event' ? e.type : ''
                  const summary = e.kind === 'reasoning' ? String(p.text || '').replace(/\s+/g, ' ').slice(0, 180) : e.kind === 'tool' ? `args: ${String(typeof p.args === 'string' ? p.args : JSON.stringify(p.args || '')).slice(0, 120)}` : textKinds ? String(p.text || '').replace(/\s+/g, ' ').slice(0, 180) : (typeof p.text === 'string' ? p.text.slice(0, 160) : JSON.stringify(p).slice(0, 140))
                  return <div className={`trace-item kind-${e.kind}`} key={`${e.seq}-${e.kind}-${idx}`} onClick={() => setExpandedTrace(prev => prev === e.seq ? null : e.seq)}>
                    <div className="trace-rail"><span className={`trace-dot ${dot}`} /></div>
                    <div className="trace-body"><div className="trace-row1"><span className="trace-seq">{e.seq > 0 ? `#${String(e.seq).padStart(3, '0')}` : ''}</span><span className="trace-kind">{traceKindLabel(e.kind, lang)}</span><span className="trace-title ellipsis" title={titleText}>{titleText}</span>{e.kind === 'tool' && <span className={`pill trace-status ${p.status}`}>{p.status === 'running' ? '◌ running' : p.status === 'error' ? '✗ error' : `✓ ${p.durationMs != null ? fmtDur(Number(p.durationMs)) : 'done'}`}</span>}{e.kind === 'reasoning' && <span className="trace-meta">{String(p.text || '').length} chars · {String(p.deltas || 0)} deltas</span>}<span className="trace-meta">{fmtTime(e.ts)}</span></div><div className="trace-desc ellipsis" title={summary}>{summary}</div>{expandedTrace === e.seq && <div className="trace-payload"><button className="btn" onClick={ev => { ev.stopPropagation(); void copyText(JSON.stringify(p, null, 2)) }}>Copy step JSON</button>{textKinds ? <pre>{String(p.text || '')}</pre> : e.kind === 'tool' ? <pre>{JSON.stringify({ name: p.name, status: p.status, durationMs: p.durationMs, args: p.args, output: String(p.output || '').slice(0, 6000) }, null, 2)}</pre> : <pre>{JSON.stringify(p, null, 2)}</pre>}</div>}</div>
                  </div>
                })}</div>
              </div>}
              {inspTab === 'browser' && <div className="browser-panel">
                <div className="browser-bar">
                  <button className="browser-nav" title="Back" onClick={() => void window.deapthDesktop?.browserAction('back')}>‹</button>
                  <button className="browser-nav" title="Forward" onClick={() => void window.deapthDesktop?.browserAction('forward')}>›</button>
                  <button className="browser-nav" title="Reload" onClick={() => { setBrowserError(''); void window.deapthDesktop?.browserAction('reload') }}>{browserLoading ? '×' : '↻'}</button>
                  <input className="browser-url" value={browserInput} onChange={e => setBrowserInput(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') openBrowser() }} placeholder="https://… or http://localhost:3000" spellCheck={false} />
                  <button className="browser-nav" title="Open" onClick={openBrowser}>→</button>
                </div>
                <div className="browser-meta"><span className="ellipsis" title={browserUrl}>{browserTitle || (browserUrl ? 'Loading…' : 'No page loaded')}</span>{browserUrl && <button className="btn" onClick={() => void window.deapthDesktop?.openExternal(browserUrl)}>↗</button>}</div>
                <div className="browser-vps"><button className={`browser-vp ${browserViewport === 'desktop' ? 'on' : ''}`} onClick={() => setBrowserViewport('desktop')}>desktop</button><button className={`browser-vp ${browserViewport === 'tablet' ? 'on' : ''}`} onClick={() => setBrowserViewport('tablet')}>tablet</button><button className={`browser-vp ${browserViewport === 'mobile' ? 'on' : ''}`} onClick={() => setBrowserViewport('mobile')}>mobile</button></div>
                {browserError && <div className="browser-error">{browserError} <button className="btn" style={{ marginLeft: 8 }} onClick={() => { const u = browserUrl; setBrowserError(''); setBrowserUrl(''); window.setTimeout(() => setBrowserUrl(u), 30) }}>Try again</button> <button className="btn" onClick={() => { if (browserUrl) void window.deapthDesktop?.openExternal?.(browserUrl) }}>Open in browser</button></div>}
                <div className="browser-host" ref={browserHostRef}>{!browserUrl && <div className="placeholder">Embedded browser preview. Enter a localhost/dev URL above — pages run in an isolated WebContentsView (no Node, no preload, popups blocked) and http/https only.</div>}</div>
              </div>}
              {inspTab === 'files' && <div className="insp-card"><div className="insp-card-head"><span className="path">{T('files')}</span><span className="badge">{workspaces.find(w => w.id === workspaceId)?.projectDir ? 'projectDir' : 'workspace'}</span></div><div className="insp-list">{fileErr ? <div className="browser-error" style={{ margin: 8 }}>{fileErr}</div> : fileItems.length === 0 ? <div className="placeholder">No files visible (or no workspace root bound).</div> : fileItems.map(f => <div className="insp-row" key={f.name} title={f.name} onClick={() => { if (f.dir) return; const proj = workspaces.find(w => w.id === workspaceId)?.projectDir || workspaces.find(w => w.id === workspaceId)?.workspaceDir || ''; if (proj) void openPreview(f.name, `${proj.replace(/\/$/, '')}/${f.name}`) }}><span className="insp-ic">{f.dir ? '▸' : '·'}</span><span className="ellipsis">{f.name}</span></div>)}</div></div>}
{preview && <div className="insp-card"><div className="insp-card-head"><span className="path ellipsis" title={preview.path}>{preview.name}</span><div style={{ marginLeft: 'auto', display: 'flex', gap: 4 }}><button className="btn" title="Reveal in Finder" onClick={() => void window.deapthDesktop?.showInFolder(preview.path)}>Finder</button><button className="btn" title="Copy full path" onClick={() => void copyText(preview.path)}>Copy path</button><button className="btn" onClick={() => setPreview(null)}>×</button></div></div>{preview.error ? <div className="browser-error" style={{ margin: 8 }}>{preview.error} <button className="btn" style={{ marginLeft: 8 }} onClick={() => void openPreview(preview.name, preview.path, preview.mime)}>Retry</button> <button className="btn" onClick={() => void window.deapthDesktop?.openPath(preview.path)}>Open externally</button></div> : preview.kind === 'image' || preview.kind === 'svg' ? <img className="insp-img" src={preview.content} alt={preview.name} /> : preview.kind === 'pdf' ? <iframe className="insp-preview" style={{ width: '100%', height: 480, border: 0 }} src={preview.content} title={preview.name} /> : preview.kind === 'html' ? <iframe className="insp-preview" style={{ width: '100%', height: 420, border: 0, background: '#fff' }} sandbox="" srcDoc={preview.content} title={preview.name} /> : (/markdown/i.test(preview.mime || '') || /\.(md|markdown)$/i.test(preview.name)) ? <div className="insp-preview md-preview"><MdText text={preview.content} /></div> : codeFence(preview.name, preview.content) ? <div className="insp-preview md-preview"><MdText text={codeFence(preview.name, preview.content)} /></div> : <pre className="insp-preview">{preview.content}</pre>}</div>}
              {inspTab === 'artifacts' && <div className="insp-card"><div className="insp-card-head"><span className="path" title={artifactDir || artifactRoot}>{artifactDir ? `Artifacts / ${artifactDir.split('/').slice(-1)[0]}` : 'Workspace artifacts'}</span><span className="badge">{artifactItems.length}</span>{artifactDir && <button className="btn" title="Up one level" onClick={() => { const parent = artifactDir.split('/').slice(0, -1).join('/'); setArtifactDir(parent && artifactRoot && parent.length >= artifactRoot.length ? parent : '') }}>↑ Up</button>}<button className="btn" style={{ marginLeft: 'auto' }} title="Refresh" onClick={() => setArtifactRev(v => v + 1)}>↻</button></div><div className="insp-list">{artifactErr ? <div className="browser-error" style={{ margin: 8 }}>{artifactErr}</div> : artifactItems.length === 0 ? <div className="placeholder">No artifacts in this workspace yet.</div> : artifactItems.map(a => <div className="insp-row" key={a.path || a.name} title={a.path || a.name} onClick={() => { if (a.is_dir) { if (a.path) { setArtifactDir(a.path); setArtifactThumbs({}) } } else if (a.path) void openPreview(a.name, a.path, a.mime) }}><span className="insp-ic">{a.is_dir ? '▸' : '◇'}</span>{!a.is_dir && a.path && artifactThumbs[a.path] ? <img src={artifactThumbs[a.path]} style={{ width: 22, height: 22, objectFit: 'cover', borderRadius: 4 }} alt="" /> : null}<span className="ellipsis" style={{ flex: 1 }}>{a.name}</span><span className="insp-meta">{a.mime ? a.mime.split(';')[0] : a.is_dir ? 'dir' : a.size != null ? fmtSize(a.size) : ''}</span>{a.path && <button className="mini-btn" title="Copy full path" onClick={e => { e.stopPropagation(); void copyText(a.path!) }}>⧉</button>}{a.path && !a.is_dir && <button className="mini-btn danger" title="Delete artifact" onClick={async e => { e.stopPropagation(); if (!window.confirm(`Delete artifact ${a.name}?`)) return; try { await gw.rpc('artifact.delete', { path: a.path }); setArtifactItems(prev => prev.filter(x => x.path !== a.path)) } catch (err) { setArtifactErr(String((err as Error)?.message ?? err)) } }}>×</button>}</div>)}</div></div>}
            </div>
          </aside>}
        </div>
        <div className="statusbar"><span className="grp"><span className="led" /> <b>{conn === 'connected' ? T('connected') : T('connecting')}</b> · {activeConnId ? (connections.find(c => c.id === activeConnId)?.name || 'remote') : 'local'}</span><span className="grp">gateway v{gatewayVersion || '—'}</span><span className="grp">{activeSubagents} {T('background')}</span><span className="spacer" /><span className="grp">{T('context')} {Math.max(1, Math.round((ctxChars + messages.reduce((n, m) => n + m.text.length, 0)) / 4))}</span><span className="grp">{lang.toUpperCase()}</span><span className="grp">{T('shortcuts')}</span><span className="grp desktop-ver">Desktop v{version || '1.96'}</span></div>
      </div>
      {tip && <div className="tip-card" style={{ left: tip.x, top: tip.y }}>{tip.text}</div>}
      {paletteOpen && <div className="modal-backdrop" onClick={() => setPaletteOpen(false)}><div className="palette" onClick={e => e.stopPropagation()}><input className="palette-input" autoFocus placeholder="Search sessions, commands, settings…" value={paletteQuery} onChange={e => setPaletteQuery(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && paletteResults[0]) paletteResults[0].run(); if (e.key === 'Escape') setPaletteOpen(false) }} /><div className="palette-list">{paletteResults.length === 0 && <div className="placeholder">No results</div>}{paletteResults.map((r, i) => <div key={`${r.kind}-${i}`} className="palette-row" onClick={r.run}><span className={`pill`}>{r.kind}</span><span className="ellipsis" style={{ flex: 1 }}>{r.label}</span><span className="palette-sub ellipsis">{r.sub}</span></div>)}</div></div></div>}
      {uiPluginPreview && <div className="modal-backdrop" onClick={() => setUiPluginPreview(null)}><div className="ui-plugin-modal" onClick={e => e.stopPropagation()}><div className="modal-head"><b>{uiPluginPreview.name} · sandbox preview</b><button className="icon-btn" onClick={() => setUiPluginPreview(null)}>✕</button></div><iframe className="ui-plugin-frame" sandbox="allow-scripts" srcDoc={uiPluginPreview.html} title={uiPluginPreview.name} /></div></div>}
      {conn === 'connected' && connError && <div className="toast-error"><span className="ellipsis" title={connError}>{connError}</span>{/permission|denied|microphone|clipboard|screen|权限/i.test(connError) && <button className="btn" onClick={() => void window.deapthDesktop?.openPrivacy(/microphone|麦克风/i.test(connError) ? 'microphone' : /screen|屏幕/i.test(connError) ? 'screen' : /clipboard/i.test(connError) ? 'clipboard' : 'files')}>Open Settings</button>}<button className="icon-btn" onClick={() => setConnError('')}>✕</button></div>}
      {showSettings && <div className="modal-backdrop" onClick={() => setShowSettings(false)}>
        <div className="workbench" style={{ left: wbBounds.x, top: wbBounds.y, width: wbBounds.w, height: wbBounds.h }} onClick={e => e.stopPropagation()}>
          <div className="wb-resize-handle" title="Drag to resize" onPointerDown={startWbResize} />
          <aside className="wb-nav">
            <div className="wb-brand" title="Drag to move" onPointerDown={startWbDrag}><img src={logoUrl} alt="Deapth" /><b>Deapth Workbench</b></div>
            <input className="wb-search" placeholder="Search settings…" value={wbSearch} onChange={e => setWbSearch(e.target.value)} onKeyDown={e => { if (e.key === 'Escape') { setWbSearch(''); (e.target as HTMLInputElement).blur() } }} />
            {([['appearance', T('appearance')], ['shortcuts', 'Keyboard shortcuts'], ['models', 'Models & Providers'], ['secrets', 'Secrets & Env'], ['agents', 'Agents & Tools'], ['voice', 'Voice'], ['skills', 'Skills'], ['mcp', 'MCP Servers'], ['plugins', 'Plugins'], ['memory', 'Memory'], ['cron', 'Cron'], ['workspaces', 'Workspaces'], ['profiles', 'Profiles'], ['gateways', 'Gateways'], ['about', 'About & Diagnostics']] as const).filter(([id, label]) => (!wbSearch.trim() || label.toLowerCase().includes(wbSearch.trim().toLowerCase())) && !(id === 'plugins' && unsupportedMethods.includes('plugins.list')) && !(id === 'skills' && unsupportedMethods.includes('skills.manage')) && !(id === 'mcp' && unsupportedMethods.includes('mcp.servers.list')) && !(id === 'agents' && unsupportedMethods.includes('subagent.roster'))).map(([id, label]) => <button key={id} className={`wb-nav-item ${wbSection === id ? 'active' : ''}`} onClick={() => setWbSection(id)}>{label}</button>)}
            <button className="wb-back" onClick={() => setShowSettings(false)}>← Back to chat</button>
          </aside>
          <section className="wb-content">
            <div className="wb-head" title="Drag to move" onPointerDown={startWbDrag}><h2>{WB_TITLES[wbSection] || 'Workbench'}</h2><button className="icon-btn" onClick={() => setShowSettings(false)}>✕</button></div>
            {restartNeeded?.required && <div className="wb-restart-banner"><div className="wb-restart-text"><b>Restart required</b><span>Changed: {restartNeeded.areas.map(a => RESTART_AREA_LABELS[a] || a).join(', ')} — read only at gateway startup, restart the gateway to apply.</span></div><button className="btn primary" disabled={gatewayRestarting} onClick={() => void restartLocalGateway()}>{gatewayRestarting ? 'Restarting…' : 'Restart gateway'}</button></div>}
            {cfgErr && <div className="browser-error" style={{ margin: '0 20px' }}>{cfgErr}</div>}
            {wbSection === 'voice' && <div className="wb-card">
              <div className="wb-row"><div><b>Voice (STT / TTS)</b><div className="wb-sub">Local speech CLI or common OpenAI-compatible providers · used by composer mic & voice tools</div></div><div style={{ display: 'flex', gap: 5 }}><button className="btn" onClick={() => void loadVoiceStatus()}>Refresh status</button><button className="btn" onClick={() => setWbSection('secrets' as any)}>Manage secrets →</button></div></div>
              <div className="wb-panel"><div className="wb-panel-head"><div><div className="wb-panel-title">Quick presets</div><div className="wb-panel-desc">Presets fill STT/TTS provider, model, base URL and key env var; add the matching secret in Secrets & Env</div></div></div><div className="wb-new"><button className="btn" onClick={() => void applyVoicePreset('local')}>Local speech</button><button className="btn" onClick={() => void applyVoicePreset('openai')}>OpenAI</button><button className="btn" onClick={() => void applyVoicePreset('groq')}>Groq</button><button className="btn" onClick={() => void applyVoicePreset('siliconflow')}>SiliconFlow</button><button className="btn" onClick={() => void applyVoicePreset('dashscope')}>DashScope</button></div></div>
              <SettingsForm title="Voice configuration" description="Speech-to-text and text-to-speech providers · config.yaml voice.*" fields={VOICE_FIELDS} config={cfgRaw || {}} onApply={applyConfigPatch} note="Changes hot-apply to voice.transcribe / voice.tts" />
              {voiceStatus && <div className="wb-panel"><div className="wb-panel-head"><div><div className="wb-panel-title">Current status</div><div className="wb-panel-desc">Effective providers, credentials and local binaries</div></div></div><div className="wb-caps"><span className={`wb-cap ${voiceStatus.config?.stt_provider === 'local' ? (voiceStatus.local?.whisper ? 'ok' : 'off') : voiceStatus.config?.stt_key_present ? 'ok' : 'off'}`}>STT {voiceStatus.config?.stt_provider} / {voiceStatus.config?.stt_model}{voiceStatus.config?.stt_provider !== 'local' ? ` · key ${voiceStatus.config?.stt_key_present ? '✓' : '✗ ' + (voiceStatus.config?.stt_key_env || '')}` : ''}</span><span className={`wb-cap ${voiceStatus.config?.tts_provider === 'local' ? 'ok' : voiceStatus.config?.tts_key_present ? 'ok' : 'off'}`}>TTS {voiceStatus.config?.tts_provider} / {voiceStatus.config?.tts_model || voiceStatus.config?.tts_voice || 'system'}{voiceStatus.config?.tts_provider !== 'local' ? ` · key ${voiceStatus.config?.tts_key_present ? '✓' : '✗ ' + (voiceStatus.config?.tts_key_env || '')}` : ''}</span><span className={`wb-cap ${voiceStatus.local?.whisper ? 'ok' : 'off'}`}>whisper CLI {voiceStatus.local?.whisper ? '✓' : '✗'}</span><span className={`wb-cap ${voiceStatus.local?.say || voiceStatus.local?.espeak ? 'ok' : 'off'}`}>system TTS {voiceStatus.local?.say ? 'say' : voiceStatus.local?.espeak ? 'espeak' : '✗'}</span></div></div>}
              <div className="wb-panel"><div className="wb-panel-head"><div><div className="wb-panel-title">Test TTS</div><div className="wb-panel-desc">Synthesize a short sample with the current TTS provider; STT can be tested with the composer microphone button</div></div></div><div className="wb-new"><input className="clarify-input" style={{ flex: 1, minWidth: 220 }} value={voiceTtsSample} onChange={e => setVoiceTtsSample(e.target.value)} /><button className="btn" onClick={() => void testVoiceTts()}>Test TTS</button></div>{voiceTestMsg && <div className="wb-note">{voiceTestMsg}</div>}</div>
            </div>}
{wbSection === 'skills' && <div className="wb-card">
              <div className="wb-row"><div><b>Skills</b><div className="wb-sub">Install from ZIP or online skill market · grouped by category · profile skills directory</div></div><div style={{ display: 'flex', gap: 5 }}><button className="btn" disabled={skillsLoading} onClick={() => setSkillsRev(v => v + 1)}>{skillsLoading ? 'Loading…' : 'Reload'}</button></div></div>
              <SettingsForm title="Skill settings" description="Persisted in config.yaml · skills.*" fields={SKILLS_FIELDS} config={cfgRaw || {}} onApply={applyConfigPatch} />
              {skillMsg && <div className="wb-note">{skillMsg}</div>}
              <div className="wb-panel">
                <div className="wb-panel-head"><div><div className="wb-panel-title">Upload skill ZIP</div><div className="wb-panel-desc">Single skill zip · multiple skills flat zip (<code>skill-a/SKILL.md</code>, <code>skill-b/SKILL.md</code>) · category zip (<code>category/skill/SKILL.md</code>). Duplicate skills are rejected atomically.</div></div></div>
                <div className="wb-new"><input className="clarify-input" placeholder="Optional category for single/flat ZIP (blank = uncategorized)" value={skillUploadCat} onChange={e => setSkillUploadCat(e.target.value)} /><label className={`btn primary${skillUploading ? ' disabled' : ''}`} style={{ cursor: skillUploading ? 'default' : 'pointer' }}>{skillUploading ? 'Uploading…' : 'Upload ZIP…'}<input type="file" accept=".zip,application/zip" style={{ display: 'none' }} disabled={skillUploading} onChange={e => { const f = e.target.files?.[0]; e.currentTarget.value = ''; if (f) void uploadSkillZip(f) }} /></label></div>
                {skillsErr && <div className="browser-error">{skillsErr}</div>}
              </div>
              <div className="wb-panel">
                <div className="wb-panel-head"><div><div className="wb-panel-title">Skill market sources ({skillSources.length})</div><div className="wb-panel-desc">Built-in sources + custom sources · enable/disable controls which sources are searched · custom source reuses a built-in protocol with its own base URL</div></div><div style={{ display: 'flex', gap: 5, flexShrink: 0 }}><button className="btn" onClick={() => void loadSkillSources()}>Refresh</button><button className="btn" style={{ whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', lineHeight: 1 }} onClick={() => { setNewSourceOpen(v => !v); setSkillSourceErr(''); setSkillSourceMsg('') }}>{newSourceOpen ? 'Close' : '＋ New source'}</button></div></div>
                {skillSourceErr && <div className="browser-error">{skillSourceErr}</div>}
                {skillSourceMsg && <div className="wb-note">{skillSourceMsg}</div>}
                {newSourceOpen && <div className="skill-source-form">
                  <div className="wb-sublabel">New source</div>
                  <div className="wb-new"><input className="clarify-input" placeholder="Source ID (e.g. my-skillhub)" value={srcId} onChange={e => setSrcId(e.target.value)} /><input className="clarify-input" placeholder="Display name (optional)" value={srcName} onChange={e => setSrcName(e.target.value)} /><select className="clarify-input" value={srcType} onChange={e => setSrcType(e.target.value)}><option value="skillhub">SkillHub protocol</option><option value="modelscope">ModelScope protocol</option><option value="clawhub">ClawHub protocol</option><option value="qwenpaw">QwenPaw protocol</option><option value="skills_sh">skills.sh protocol</option></select></div>
                  <div className="wb-new"><input className="clarify-input" style={{ flex: 1 }} placeholder="Base URL (https://mirror.example.com)" value={srcBase} onChange={e => setSrcBase(e.target.value)} /><input className="clarify-input" placeholder="Token env var (optional, e.g. MY_SOURCE_TOKEN)" value={srcToken} onChange={e => setSrcToken(e.target.value)} /><button className="btn primary" onClick={() => void addSkillSource()}>Add source</button><button className="btn" onClick={() => setNewSourceOpen(false)}>Cancel</button></div>
                </div>}
                {skillSources.length === 0 && <div className="wb-note">No sources loaded. Click Refresh.</div>}
                <div className="skill-source-list">{skillSources.map((src: any) => {
                  const caps = src.capabilities || {}
                  const isGithub = src.id === 'github'
                  return <div key={src.id} className={`skill-source-chip ${src.enabled ? 'on' : ''}`}>
                    <span className={`mcp-dot ${src.enabled ? 'ok' : ''}`} />
                    <div className="skill-source-info"><div className="skill-source-title"><b>{src.name || src.id}</b><span className="pill">{src.id}</span>{src.builtIn ? <span className="pill">built-in</span> : <span className="pill">custom</span>}<span className="pill">{src.type}</span></div><div className="wb-sub ellipsis" title={src.baseUrl || ''}>{src.baseUrl || '—'}</div></div>
                    <div className="skill-source-caps">{caps.search && <span className="pill">search</span>}{caps.install && <span className="pill">install</span>}</div>
                    {isGithub ? <span className="pill">install-only</span> : <button className="btn" onClick={() => void toggleSkillSource(src.id, !src.enabled)}>{src.enabled ? 'Disable' : 'Enable'}</button>}
                  </div>
                })}</div>
              </div>
              <div className="wb-panel">
                <div className="wb-panel-head"><div><div className="wb-panel-title">Search online skills</div><div className="wb-panel-desc">Search built-in skill market sources by skill name, then install into an existing category, a new category or uncategorized · duplicates checked</div></div></div>
                <div className="wb-new"><input className="clarify-input" style={{ flex: 1 }} placeholder="Skill name or keyword (e.g. pdf, code review, powerpoint)…" value={skillMarketQuery} onChange={e => setSkillMarketQuery(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void searchSkillMarket() }} /><button className="btn primary" disabled={skillMarketLoading || !skillMarketQuery.trim()} onClick={() => void searchSkillMarket()}>{skillMarketLoading ? 'Searching…' : 'Search'}</button></div>
                {skillMarketErr && <div className="browser-error">{skillMarketErr}</div>}
                {skillMarketErrors.length > 0 && <div className="wb-note">Some sources failed: {skillMarketErrors.map(x => `${x.source}: ${x.error}`).join(' · ')}</div>}
                {skillInstallMsg && <div className="wb-note">{skillInstallMsg}</div>}
                {skillMarketHits.length === 0 && !skillMarketLoading && skillMarketQuery.trim() && !skillMarketErr && <div className="wb-note">No results. Try another keyword.</div>}
                {skillMarketHits.length > 0 && (() => {
                  const groups: Record<string, Array<{ h: any; i: number }>> = {}
                  skillMarketHits.forEach((h, i) => { const src = String(h.source || 'market'); (groups[src] ??= []).push({ h, i }) })
                  return <div className="skill-market-results">{Object.entries(groups).map(([src, arr]) => <div key={src} className="skill-market-group">
                    <div className="skill-market-source-head"><span className="skill-group-dot" /><b>{sourceNameOf(src)}</b><span className="pill">{src}</span><span className="skill-group-count">{arr.length}</span></div>
                    <div className="skill-cards">{arr.map(({ h, i }) => {
                  const hkey = `${h.source}:${h.id}:${i}`
                  const open = skillInstallKey === hkey
                  const existingCats = [...new Set(skillDetails.map(d => d.category).filter((c): c is string => Boolean(c)))]
                  return <div className="skill-card" key={hkey}>
                    <div className="skill-card-top"><span className="skill-card-icon">{(String(h.name || h.id || 'S')[0] || 'S').toUpperCase()}</span><div className="skill-card-name" title={String(h.id || h.name)}>{String(h.name || h.id)}</div>{h.installed ? <span className="skill-badge ok">Installed</span> : <button className="btn primary" onClick={() => { setSkillInstallKey(open ? '' : hkey); setSkillInstallMode(existingCats.length ? 'existing' : 'none'); setSkillInstallCat(existingCats[0] || ''); setSkillInstallNew(''); setSkillInstallMsg('') }}>{open ? 'Cancel' : 'Install'}</button>}</div>
                    <div className="skill-card-desc">{String(h.description || 'No description')}</div>
                    <div className="skill-card-meta"><span className="pill">{String(h.source || 'market')}</span>{h.owner && <span className="pill">{String(h.owner)}</span>}{h.version && <span className="pill">v{String(h.version)}</span>}{typeof h.downloads === 'number' && <span className="pill">{h.downloads} ↓</span>}{Array.isArray(h.tags) && h.tags.slice(0, 3).map((t: any) => <span key={String(t)} className="pill">#{String(t)}</span>)}</div>
                    {open && <div className="skill-install-box"><div className="wb-sublabel">Install into</div><div className="skill-cat-choices"><label><input type="radio" checked={skillInstallMode === 'none'} onChange={() => setSkillInstallMode('none')} /> Uncategorized</label>{existingCats.length > 0 && <label><input type="radio" checked={skillInstallMode === 'existing'} onChange={() => setSkillInstallMode('existing')} /> Existing category</label>}<label><input type="radio" checked={skillInstallMode === 'new'} onChange={() => setSkillInstallMode('new')} /> New category</label></div>{skillInstallMode === 'existing' && <select className="clarify-input" value={skillInstallCat} onChange={e => setSkillInstallCat(e.target.value)}>{existingCats.map(c => <option key={c} value={c}>{c}</option>)}</select>}{skillInstallMode === 'new' && <input className="clarify-input" placeholder="new-category (letters, digits, . _ -)" value={skillInstallNew} onChange={e => setSkillInstallNew(e.target.value)} />}<div className="wb-new"><button className="btn primary" disabled={skillInstallBusy} onClick={() => void installMarketSkill(h)}>{skillInstallBusy ? 'Installing…' : 'Confirm install'}</button><button className="btn" onClick={() => setSkillInstallKey('')}>Cancel</button></div></div>}
                  </div>
                })}</div>
                  </div>)}</div>
                })()}
              </div>
              <input className="clarify-input" placeholder="Filter installed skills…" value={skillsQuery} onChange={e => setSkillsQuery(e.target.value)} />
              {!skillsLoading && !skillsErr && Object.keys(skillsMap).length === 0 && <div className="wb-note">{skillsQuery.trim() ? 'No matching skills.' : 'No skills installed.'}</div>}
              {Object.entries(skillsMap).map(([cat, names]) => <div className="skill-group" key={cat}>
                <div className="skill-group-head"><span className="skill-group-dot" /><span className="skill-group-title">{cat === 'general' ? 'Uncategorized' : cat === 'search' ? 'Search results' : cat}</span><span className="skill-group-count">{names.length}</span></div>
                <div className="skill-cards">{names.slice(0, 200).map(n => {
                  const d = skillDetails.find(x => (x.category || 'general') === cat && (x.id === n || x.name === n || x.name === `${cat}/${n}`))
                  return <div className="skill-card" key={n}>
                    <div className="skill-card-top"><span className="skill-card-icon">{(String(n)[0] || 'S').toUpperCase()}</span><div className="skill-card-name" title={n}>{n}</div><button className="skill-del-btn" title={`Delete skill ${n}`} onClick={() => void deleteSkill(cat && cat !== 'general' && cat !== 'search' ? `${cat}/${n}` : n)}>Delete</button></div>
                    <div className="skill-card-desc" title={d?.description || ''}>{d?.description || 'No description'}</div>
                  </div>
                })}</div>
              </div>)}
            </div>}
            {wbSection === 'shortcuts' && <div className="wb-card kb-card"><ShortcutSettings gw={gw} lang={lang} os={osKind} overrides={keybindOverrides} onChange={persistKeybinds} onCapturingChange={setShortcutCapturing} /></div>}
            {wbSection === 'appearance' && <div className="wb-card">
              <div className="set-row"><label>{T('language')}</label><div className="seg"><button className={lang === 'en' ? 'on' : ''} onClick={() => setLang('en')}>{T('english')}</button><button className={lang === 'zh' ? 'on' : ''} onClick={() => setLang('zh')}>{T('chinese')}</button></div></div>
              <div className="set-row"><label>Interface font size</label><div className="seg">{[12, 13, 14, 15, 16].map(n => <button key={n} className={uiFontSize === n ? 'on' : ''} onClick={() => setUiFontSize(n)}>{n}px</button>)}</div></div>
              <div className="set-row"><label>Chat font size</label><div className="seg">{[12, 13, 14, 15, 16].map(n => <button key={n} className={chatFontSize === n ? 'on' : ''} onClick={() => setChatFontSize(n)}>{n}px</button>)}</div></div>
              <div className="set-row"><label>Accent color</label><div className="seg">{['#ffb86b', '#5e8bff', '#6fe7e0', '#f08fbd', '#62f08a'].map(c => <button key={c} className={accent === c ? 'on' : ''} onClick={() => setAccent(c)}><span style={{ display: 'inline-block', width: 10, height: 10, borderRadius: '50%', background: c, verticalAlign: -1 }} /> {c === '#ffb86b' ? 'Amber' : c === '#5e8bff' ? 'Cobalt' : c === '#6fe7e0' ? 'Teal' : c === '#f08fbd' ? 'Pink' : 'Green'}</button>)}</div></div>
              <div className="set-row"><label>Reduce transparency</label><div className="seg"><button className={!reduceTransparency ? 'on' : ''} onClick={() => setReduceTransparency(false)}>Off</button><button className={reduceTransparency ? 'on' : ''} onClick={() => setReduceTransparency(true)}>On</button></div></div>
              <div className="set-row"><label>Reduce motion</label><div className="seg"><button className={!reduceMotion ? 'on' : ''} onClick={() => setReduceMotion(false)}>Off</button><button className={reduceMotion ? 'on' : ''} onClick={() => setReduceMotion(true)}>On</button></div></div>
              <div className="set-row"><label>Glass effect (frosted blur)</label><div className="seg"><button className={!glassEffect ? 'on' : ''} onClick={() => setGlassEffect(false)}>Off</button><button className={glassEffect ? 'on' : ''} onClick={() => setGlassEffect(true)}>On</button></div></div>
              {glassEffect && <div className="set-row"><label>Glass blur intensity</label><div style={{ display: 'flex', alignItems: 'center', gap: 8 }}><input type="range" min={4} max={32} step={1} value={glassBlur} onChange={e => setGlassBlur(Number(e.target.value))} /><span className="pill">{glassBlur}px</span></div></div>}
              <div className="set-row"><label>Chat background image</label><div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}><label className="btn" style={{ cursor: 'pointer' }}>{chatBg ? 'Change image…' : 'Choose local image…'}<input type="file" accept="image/*" style={{ display: 'none' }} onChange={e => { const f = e.target.files?.[0]; e.currentTarget.value = ''; if (f) void chooseChatBg(f) }} /></label>{chatBg && <><button className="btn" onClick={() => { setChatBg(''); setChatBgMsg('Background cleared') }}>Clear</button><img src={chatBg} alt="chat background preview" className="chat-bg-thumb" /></>}</div></div>
              {chatBgMsg && <div className="wb-note">{chatBgMsg}</div>}
              {chatBg && <div className="set-row"><label>Chat background image opacity</label><div style={{ display: 'flex', alignItems: 'center', gap: 8 }}><input type="range" min={0.05} max={0.95} step={0.05} value={chatBgOpacity} onChange={e => setChatBgOpacity(Number(e.target.value))} /><span className="pill">{Math.round(chatBgOpacity * 100)}%</span></div></div>}
              <div className="set-row"><label>Density</label><div className="seg"><button className={density === 'comfortable' ? 'on' : ''} onClick={() => setDensity('comfortable')}>Comfortable</button><button className={density === 'compact' ? 'on' : ''} onClick={() => setDensity('compact')}>Compact</button></div></div>
              <div className="wb-sublabel">Interface theme</div>
              <div className="wb-theme-grid">{(['graphite', 'midnight', 'paper', 'terminal'] as ThemeId[]).map(id => <button key={id} className={`wb-theme-card ${theme === id ? 'active' : ''}`} onClick={() => applyTheme(id)}><span className={`wb-swatch ${id}`}><i /><i /><i /></span><span className="wb-theme-info"><b>{T('theme' + id[0].toUpperCase() + id.slice(1))}{theme === id ? ' ✓' : ''}</b><small>{id === 'graphite' ? 'Dark graphite · Deapth Amber' : id === 'midnight' ? 'Deeper contrast · cool' : id === 'paper' ? 'Light · macOS paper' : 'Geek green/amber · high contrast'}</small></span></button>)}</div>
              <div className="wb-note">Default accent: Deapth Amber #FFB86B · Graphite theme · custom theme tokens override via import/export (.deapththeme.json).</div>
              <div className="wb-new"><button className="btn" onClick={() => void importTheme()}>Import theme…</button><button className="btn" onClick={() => void exportTheme()}>Export current theme…</button><button className="btn" onClick={() => { applyTheme('graphite'); setThemeMsg('Theme reset to Graphite') }}>Reset theme</button><button className="btn" onClick={() => { try { const raw = localStorage.getItem('deapth.customTheme'); if (raw) { const d = JSON.parse(raw); if (d?.tokens) setThemeJson(JSON.stringify(d.tokens, null, 2)) } } catch { /* ignore */ } setThemeEditorOpen(v => !v) }}>Edit tokens…</button></div>
              {themeEditorOpen && <div><textarea className="clarify-input" style={{ width: '100%', minHeight: 110, fontFamily: 'var(--font-mono)', fontSize: 10 }} value={themeJson} onChange={e => setThemeJson(e.target.value)} spellCheck={false} /><div className="wb-new"><button className="btn primary" onClick={() => { try { const obj = JSON.parse(themeJson); if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('tokens must be an object'); const tokens: Record<string, string> = {}; for (const [k, v] of Object.entries(obj)) { if (!/^[a-z0-9-]+$/.test(k)) throw new Error(`invalid token: ${k}`); if (typeof v !== 'string' || !/^[#(),.%\sa-zA-Z0-9-]+$/.test(v)) throw new Error(`invalid value for ${k}`); tokens[k] = v } for (const [k, v] of Object.entries(tokens)) document.documentElement.style.setProperty(`--${k}`, v); localStorage.setItem('deapth.customTheme', JSON.stringify({ tokens })); setThemeMsg(`Applied ${Object.keys(tokens).length} token(s)`); setThemeEditorOpen(false) } catch (e) { setThemeMsg(String((e as Error)?.message ?? e)) } }}>Apply tokens</button><span className="wb-sub">Keys: bg-base, bg-app, bg-raised, text-primary, accent, accent-soft, border-subtle…</span></div></div>}
              {themeMsg && <div className="wb-note">{themeMsg}</div>}
            </div>}
            {wbSection === 'profiles' && <div className="wb-card">
              <div className="wb-row"><div><b>Profiles ({profiles.length})</b><div className="wb-sub">Each profile has separate config, sessions, skills, MCP servers, plugins and persona. Reload · create · configure.</div></div><button className="btn" onClick={() => void loadProfiles()}>Reload</button></div>
              {profileErr && <div className="browser-error">{profileErr}</div>}
              <div className="wb-panel">
                <div className="wb-panel-head"><div><div className="wb-panel-title">Existing profiles</div><div className="wb-panel-desc">Switch, rename, configure skills/MCP or delete</div></div></div>
                {profiles.length === 0 && <div className="wb-note">No profiles loaded.</div>}
                <div className="profile-cards">{profiles.map(p => <div key={p.name} className={`skill-card profile-card ${p.name === profileName ? 'active' : ''}`}>
                  <div className="skill-card-top"><span className="skill-card-icon">{(p.name[0] || 'P').toUpperCase()}</span><div className="skill-card-name">{p.name}</div>{p.name === profileName ? <span className="skill-badge ok">active</span> : <span className="skill-badge">profile</span>}</div>
                  <div className="skill-card-desc" title={p.home || ''}>{p.home || ''}</div>
                  {profileRename?.name === p.name && <div className="wb-new"><input className="clarify-input" value={profileRename.value} onChange={e => setProfileRename({ name: p.name, value: e.target.value })} onKeyDown={e => { if (e.key === 'Enter') void renameProfile(p.name, profileRename.value) }} autoFocus /><button className="btn primary" onClick={() => void renameProfile(p.name, profileRename.value)}>Save</button><button className="btn" onClick={() => setProfileRename(null)}>Cancel</button></div>}
                  <div className="profile-card-actions">
                    <button className="btn" onClick={() => void openProfileConfig(p.name)}>Configure</button>
                    {p.name !== profileName && <button className="btn" disabled={profileBusy === p.name} onClick={() => void switchProfile(p.name)}>Switch</button>}
                    {p.name !== 'default' && <><button className="btn" onClick={() => setProfileRename({ name: p.name, value: p.name })}>Rename</button><button className="btn danger" disabled={profileBusy === p.name || p.name === profileName} title={p.name === profileName ? 'Switch away before deleting the active profile' : 'Remove profile and its data dir'} onClick={() => void deleteProfile(p.name)}>Delete</button></>}
                  </div>
                </div>)}</div>
              </div>
              {profileCfgName && <div className="wb-panel profile-config-panel">
                <div className="wb-panel-head"><div><div className="wb-panel-title">Configure profile · {profileCfgName}</div><div className="wb-panel-desc">Enable/disable skills, MCP servers and plugins for this profile · active profile applies after gateway restart</div></div><button className="btn" onClick={() => { setProfileCfgName(''); setProfileDetail(null); setProfileCfgMsg('') }}>Close</button></div>
                {profileDetail?.home && <div className="wb-note">{profileDetail.home} · config: {profileDetail.config_path}</div>}
                <div className="profile-config-grid">
                  <div className="profile-cfg-section">
                    <div className="profile-cfg-head"><span className="skill-group-dot" /><b>Skills</b><span className="skill-group-count">{profileCfgSkills.length}</span><span className="wb-sub" style={{ marginLeft: 'auto' }}>{profileDetail?.skills?.enabled?.length ?? 0} enabled</span></div>
                    <div className="profile-cfg-body">{profileCfgSkills.length === 0 && <div className="wb-note">No skills in this profile.</div>}{profileCfgSkills.map(sk => { const on = profileDetail?.skills?.enabled?.includes(sk) ?? true; return <label key={sk} className={`profile-toggle-row ${on ? 'on' : 'off'}`}><input type="checkbox" checked={on} onChange={e => { const nextOn = e.target.checked; setProfileDetail((prev: any) => { if (!prev) return prev; const en = new Set(prev.skills?.enabled ?? []); const dis = new Set(prev.skills?.disabled ?? []); if (nextOn) { dis.delete(sk); en.add(sk) } else { en.delete(sk); dis.add(sk) } return { ...prev, skills: { enabled: [...en], disabled: [...dis] } } }) }} /><span className="profile-toggle-name" title={sk}>{sk}</span><span className={`profile-status-dot ${on ? 'on' : ''}`} /><span className="profile-toggle-state">{on ? 'enabled' : 'disabled'}</span></label> })}</div>
                  </div>
                  <div className="profile-cfg-section">
                    <div className="profile-cfg-head"><span className="skill-group-dot" /><b>MCP servers</b><span className="skill-group-count">{Object.keys(profileCfgMcp).length}</span><span className="wb-sub" style={{ marginLeft: 'auto' }}>{Object.values(profileCfgMcp).filter(Boolean).length} enabled</span></div>
                    <div className="profile-cfg-body">{Object.keys(profileCfgMcp).length === 0 && <div className="wb-note">No MCP servers in this profile.</div>}{Object.entries(profileCfgMcp).map(([m, on]) => <label key={m} className={`profile-toggle-row ${on ? 'on' : 'off'}`}><input type="checkbox" checked={on} onChange={e => setProfileCfgMcp(prev => ({ ...prev, [m]: e.target.checked }))} /><span className="profile-toggle-name" title={m}>{m}</span><span className={`profile-status-dot ${on ? 'on' : ''}`} /><span className="profile-toggle-state">{on ? 'enabled' : 'disabled'}</span></label>)}</div>
                  </div>
                  <div className="profile-cfg-section">
                    <div className="profile-cfg-head"><span className="skill-group-dot" /><b>Plugins</b><span className="skill-group-count">{Object.keys(profileCfgPlugins).length}</span><span className="wb-sub" style={{ marginLeft: 'auto' }}>{Object.values(profileCfgPlugins).filter(Boolean).length} enabled</span></div>
                    <div className="profile-cfg-body">{Object.keys(profileCfgPlugins).length === 0 && <div className="wb-note">No plugins in this profile.</div>}{Object.entries(profileCfgPlugins).map(([pl, on]) => { const meta = (profileDetail?.plugins ?? []).find((x: any) => (typeof x === 'string' ? x : (x.dir || x.name)) === pl); const label = typeof meta === 'object' && meta && meta.name ? String(meta.name) : pl; const kind = typeof meta === 'object' && meta && meta.kind ? String(meta.kind) : ''; return <label key={pl} className={`profile-toggle-row ${on ? 'on' : 'off'}`}><input type="checkbox" checked={on} onChange={e => setProfileCfgPlugins(prev => ({ ...prev, [pl]: e.target.checked }))} /><span className="profile-toggle-name" title={`${label}${kind ? ` · ${kind}` : ''}`}>{label}{kind ? <small> · {kind}</small> : null}</span><span className={`profile-status-dot ${on ? 'on' : ''}`} /><span className="profile-toggle-state">{on ? 'enabled' : 'disabled'}</span></label> })}</div>
                  </div>
                </div>
                {profileCfgMsg && <div className="wb-note">{profileCfgMsg}</div>}
                <div className="wb-form-foot"><button className="btn primary" onClick={() => void saveProfileConfig()}>Save profile config</button><button className="btn" onClick={() => void openProfileConfig(profileCfgName)}>Reload</button></div>
              </div>}
              <div className="wb-panel">
                <div className="wb-panel-head"><div><div className="wb-panel-title">New profile</div><div className="wb-panel-desc">Define persona blocks; config, skills, MCP servers, plugins and persona are copied from the selected source profile</div></div></div>
                <div className="wb-form-grid">
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Profile name</label><span className="wb-field-help">lowercase, digits, . _ -</span></div><input className="clarify-input" placeholder="e.g. work" value={newProfileName} onChange={e => setNewProfileName(e.target.value)} /></div>
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Copy assets from</label><span className="wb-field-help">config · skills · MCP · plugins · persona</span></div><select className="clarify-input" value={newProfileClone} onChange={e => setNewProfileClone(e.target.value)}><option value="default">default (empty starter config)</option>{profiles.filter(p => p.name !== 'default').map(p => <option key={p.name} value={p.name}>{p.name}</option>)}<option value="none">none (blank)</option></select></div>
                  <div className="wb-field wide"><div className="wb-field-head"><label className="wb-field-label">Identity</label><span className="wb-field-help">Who this profile is: name, role, background and what it is responsible for</span></div><textarea className="clarify-input wb-textarea" rows={3} placeholder="e.g. A research assistant named Ada who helps with literature review and data analysis" value={newProfilePersona.identity} onChange={e => setNewProfilePersona({ ...newProfilePersona, identity: e.target.value })} /></div>
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Soul</label><span className="wb-field-help">Personality, values, tone and communication style</span></div><textarea className="clarify-input wb-textarea" rows={3} placeholder="e.g. Calm, direct and curious; explains reasoning clearly; prefers concise answers with concrete examples" value={newProfilePersona.soul} onChange={e => setNewProfilePersona({ ...newProfilePersona, soul: e.target.value })} /></div>
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Rules</label><span className="wb-field-help">Hard boundaries: what it must always / never do, safety and approval rules</span></div><textarea className="clarify-input wb-textarea" rows={3} placeholder="e.g. Always confirm before deleting files; never invent sources; keep private data local" value={newProfilePersona.rules} onChange={e => setNewProfilePersona({ ...newProfilePersona, rules: e.target.value })} /></div>
                  <div className="wb-field wide"><div className="wb-field-head"><label className="wb-field-label">Tools</label><span className="wb-field-help">Preferred tools, toolsets, skills and working conventions for this profile</span></div><textarea className="clarify-input wb-textarea" rows={3} placeholder="e.g. Prefer web_search + browser for research, use terminal for code, load the citations skill when answering with sources" value={newProfilePersona.tools} onChange={e => setNewProfilePersona({ ...newProfilePersona, tools: e.target.value })} /></div>
                </div>
                <div className="wb-form-foot"><button className="btn primary" onClick={() => void createProfile()}>Create profile</button></div>
              </div>
              <div className="wb-note">After switching profiles, restart Deapth Desktop so gateway binds to the selected profile's home.</div>
            </div>}
            {wbSection === 'workspaces' && <div className="wb-card">
              <div className="wb-row"><div><b>Workspaces ({workspaces.length})</b><div className="wb-sub">Create, rename, switch active and remove workspaces · current: {workspaceId}</div></div><button className="btn" onClick={() => void refreshWorkspaces()}>Refresh</button></div>
              {wsMsg && <div className="wb-note">{wsMsg}</div>}
              {workspaces.map(w => <div key={w.id} className={`wb-row ${w.id === workspaceId ? 'active' : ''}`}><div style={{ minWidth: 0, flex: 1 }}><b className="ellipsis">{w.title || w.id}</b><div className="wb-sub ellipsis" title={w.projectDir || ''}>{w.projectDir || 'workspace-only directory'}</div>{wsRename?.id === w.id && <div className="wb-new" style={{ marginTop: 6 }}><input className="clarify-input" value={wsRename.value} onChange={e => setWsRename({ id: w.id, value: e.target.value })} onKeyDown={e => { if (e.key === 'Enter') void renameWorkspace(w.id, wsRename.value) }} autoFocus /><button className="btn primary" onClick={() => void renameWorkspace(w.id, wsRename.value)}>Save</button><button className="btn" onClick={() => setWsRename(null)}>Cancel</button></div>}</div><div style={{ display: 'flex', gap: 5, flexShrink: 0 }}><button className="btn" onClick={() => void setActiveWorkspace(w.id)}>{w.id === workspaceId ? 'Current' : 'Use'}</button><button className="btn" onClick={() => setWsRename({ id: w.id, value: w.title || w.id })}>Rename</button>{workspaces.length > 1 && <button className="btn danger" title="Non-destructive remove; files and sessions are kept" onClick={() => void removeWorkspace(w.id)}>Remove</button>}</div></div>)}
              <div className="wb-sublabel">New workspace</div>
              <div className="wb-new"><input className="clarify-input" placeholder="workspace name (e.g. My Project)" value={workspaceTitle} onChange={e => setWorkspaceTitle(e.target.value)} /><input className="clarify-input" style={{ flex: 1, minWidth: 200 }} placeholder="projectDir (optional /path)" value={workspaceProject} onChange={e => setWorkspaceProject(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void createWorkspace() }} /><button className="btn primary" onClick={() => void createWorkspace()}>＋ Create workspace</button></div>
            </div>}
            {wbSection === 'models' && <div className="wb-card">
              <div className="wb-row"><div><b>{modelInfo.provider || '—'} / {modelInfo.model || '—'}</b><div className="wb-sub">Active model · hot-applies via config.yaml</div></div><div style={{ display: 'flex', gap: 5 }}><button className="btn" onClick={() => void loadFullConfig()}>Reload</button><button className="btn" onClick={() => { if (modelProviders[0] || modelInfo.model) void testProvider(modelInfo.provider || 'default', modelInfo.model); void testModelRuntime() }}>Test connection</button><button className="btn primary" onClick={() => openProviderEditor()}>＋ Add provider</button></div></div>
              {modelCaps && <div className="wb-panel"><div className="wb-panel-head"><div><div className="wb-panel-title">Active model capabilities</div><div className="wb-panel-desc">Auto-detected from config / provider metadata / model heuristic</div></div></div><div className="wb-caps"><span className={`wb-cap ${modelCaps.vision ? 'ok' : 'off'}`}>Vision {modelCaps.vision ? '✓' : '✗'}</span><span className="wb-cap">Context {Number(modelCaps.context_length || 0) >= 1e6 ? `${(Number(modelCaps.context_length) / 1e6).toFixed(1)}M` : `${Math.round(Number(modelCaps.context_length || 0) / 1000)}k`}</span><span className="wb-cap">Max output {Number(modelCaps.max_output_tokens || 0) >= 1000 ? `${Math.round(Number(modelCaps.max_output_tokens) / 1000)}k` : Number(modelCaps.max_output_tokens || 0)}</span><span className="wb-cap muted">sources: v={modelCaps.visionSource} c={modelCaps.contextSource} o={modelCaps.outputSource}</span></div></div>}
              <SettingsForm title="Main model settings" description="Active provider/model, reasoning and sampling parameters · config.yaml model.*" fields={MODEL_FIELDS} config={cfgRaw || {}} onApply={applyConfigPatch} />
              {providerMsg && <div className="wb-note">{providerMsg}</div>}
              {providerEditor && <div className="wb-panel">
                <div className="wb-panel-head"><div><div className="wb-panel-title">{providerEditor.isNew ? 'Add provider' : `Edit provider · ${providerEditor.slug}`}</div><div className="wb-panel-desc">{providerEditor.isMain ? 'Primary provider settings are written to model.*' : `Custom provider written to model_providers.${providerEditor.slug || '<id>'}.*`}</div></div><button className="btn" onClick={() => setProviderEditor(null)}>Close</button></div>
                <div className="wb-form-grid">
                  {providerEditor.isNew && <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Provider ID</label><span className="wb-field-help">lowercase slug, e.g. openai / deepseek / local</span></div><input className="clarify-input" value={providerEditor.slug} onChange={e => setProviderEditor({ ...providerEditor, slug: e.target.value })} placeholder="provider-id" /></div>}
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Base URL</label><span className="wb-field-help">OpenAI-compatible endpoint</span></div><input className="clarify-input" value={providerEditor.base_url} onChange={e => setProviderEditor({ ...providerEditor, base_url: e.target.value })} placeholder="https://api.openai.com/v1" /></div>
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Key env var</label><span className="wb-field-help">Env var name holding API key</span></div><input className="clarify-input" list="deapth-secret-names" value={providerEditor.key_env} onChange={e => setProviderEditor({ ...providerEditor, key_env: e.target.value })} placeholder="select or type ENV_NAME" /><datalist id="deapth-secret-names">{secretNames.map(n => <option key={n} value={n} />)}</datalist></div>
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">API key (write-only)</label><span className="wb-field-help">Optional; stored via model.save_key, never echoed</span></div><input className="clarify-input" type="password" autoComplete="off" value={providerEditor.api_key} onChange={e => setProviderEditor({ ...providerEditor, api_key: e.target.value })} placeholder="sk-… (leave blank to keep existing)" /></div>
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Default model</label></div><input className="clarify-input" value={providerEditor.model} onChange={e => setProviderEditor({ ...providerEditor, model: e.target.value })} placeholder="e.g. gpt-4.1" /></div>
                  <div className="wb-field wide"><div className="wb-field-head"><label className="wb-field-label">Models</label><span className="wb-field-help">Comma-separated model IDs available for this provider</span></div><input className="clarify-input" value={providerEditor.models} onChange={e => setProviderEditor({ ...providerEditor, models: e.target.value })} placeholder="gpt-4.1, gpt-4o-mini" /></div>
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Temperature</label></div><input className="clarify-input" type="number" step="0.1" min="0" max="2" value={providerEditor.temperature} onChange={e => setProviderEditor({ ...providerEditor, temperature: e.target.value })} /></div>
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Top P</label></div><input className="clarify-input" type="number" step="0.05" min="0" max="1" value={providerEditor.top_p} onChange={e => setProviderEditor({ ...providerEditor, top_p: e.target.value })} /></div>
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Max output tokens</label></div><input className="clarify-input" type="number" step="256" min="1" value={providerEditor.max_tokens} onChange={e => setProviderEditor({ ...providerEditor, max_tokens: e.target.value })} /></div>
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Context length</label></div><input className="clarify-input" type="number" step="1024" min="1024" value={providerEditor.context_length} onChange={e => setProviderEditor({ ...providerEditor, context_length: e.target.value })} /></div>
                </div>
                <div className="wb-form-foot"><button className="btn primary" onClick={() => void saveProvider()}>Save provider</button><button className="btn" onClick={() => openProviderEditor(modelProviders.find((x: any) => x.slug === providerEditor.slug) || { slug: providerEditor.slug, model: providerEditor.model })}>Reset</button><button className="btn" onClick={() => setProviderEditor(null)}>Cancel</button></div>
              </div>}
              <div className="wb-panel"><div className="wb-panel-head"><div><div className="wb-panel-title">Providers ({modelProviders.length})</div><div className="wb-panel-desc">Use sets active provider/model · Test calls GET /models and detects vision/context/max output</div></div></div>
                {modelProviders.length === 0 && <div className="wb-note">No providers configured. Click “Add provider” to create one.</div>}
                <div className="wb-list">{modelProviders.map((p: any) => {
                  const tr = providerTests[p.slug]
                  return <div key={p.slug} className={`wb-list-row ${p.is_current ? 'active' : ''}`} style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}><div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%' }}><div style={{ minWidth: 0, flex: 1 }}><div className="wb-list-name"><b>{p.name || p.slug}</b>{p.is_current && <span className="pill">current</span>}<span className="pill">{p.has_key ? 'key ✓' : 'no key'}</span><span className="pill">{p.primary ? 'primary' : 'profile'}</span></div><div className="wb-sub ellipsis" title={p.base_url || ''}>{p.base_url || 'default endpoint'}{p.model ? ` · default: ${p.model}` : ''}</div></div><div className="wb-row-actions"><button className="btn" onClick={() => void selectModel(p.slug, String(p.model || p.models?.[0] || ''))}>Use</button><button className="btn" onClick={() => openProviderEditor(p)}>Edit</button><button className="btn" onClick={() => void detectProvider(p.slug)}>Detect models</button><button className="btn" onClick={() => void testProvider(p.slug, p.model || undefined)}>Test</button>{!p.primary && p.slug !== (cfgRaw?.model?.provider || '') && <button className="btn danger" onClick={() => void deleteProvider(p.slug)}>Delete</button>}</div></div>
                    {(p.models?.length ?? 0) > 0 && <div className="wb-model-chips">{p.models.slice(0, 30).map((m: string) => <button key={m} className={`wb-model-chip ${modelInfo.model === m ? 'on' : ''}`} onClick={() => void selectModel(p.slug, m)} title={`Use ${p.slug} / ${m}`}>{m}</button>)}</div>}
                    {tr && <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}><div className={`wb-test-line ${tr.loading ? '' : tr.ok ? 'ok' : 'err'}`}>{tr.loading ? 'Testing…' : tr.ok ? `✓ HTTP ${tr.status ?? 200} · ${tr.latency_ms ?? '?'}ms · ${tr.model_found === false ? 'model not listed' : 'connected'} · Vision ${tr.vision ? '✓' : '✗'} · context ${tr.context_length} · max out ${tr.max_output_tokens}${tr.models?.length ? ` · ${tr.models.length} models` : ''}${tr.capabilities_persisted ? ' · caps saved' : ''}` : `✗ ${tr.error || 'connection failed'}`}</div>{tr.ok && tr.models?.length > 0 && <button className="btn" onClick={() => void saveDetectedModels(p.slug, tr.models.slice(0, 100))}>Save detected models ({tr.models.length})</button>}</div>}
                  </div>
                })}</div>
              </div>
              {modelTest && <div className="wb-note">{modelTest}</div>}
              {modelMsg && <div className="wb-note">{modelMsg}</div>}
              <div className="wb-row"><div className="wb-sub">API keys are managed in <b>Secrets & Env</b> · use Key env var above to bind one to this provider</div><button className="btn" onClick={() => setWbSection('secrets' as any)}>Manage secrets →</button></div>
            </div>}
            {wbSection === 'secrets' && <div className="wb-card">
              <div className="wb-row"><div><b>Secrets & Environment</b><div className="wb-sub">{secretEntries.length} entries · stored in profile .env (write-only, values never shown) · process env keys listed without values</div></div><button className="btn" onClick={() => void loadSecrets()}>Refresh</button></div>
              {secretErr && <div className="browser-error">{secretErr}</div>}
              {secretMsg && <div className="wb-note">{secretMsg}</div>}
              <div className="wb-sublabel">Add secret / env var</div>
              <div className="wb-new"><input className="clarify-input" placeholder="ENV_NAME (e.g. OPENAI_API_KEY)" value={secretName} onChange={e => setSecretName(e.target.value)} /><input className="clarify-input" type="password" autoComplete="off" placeholder="Value (write-only)" value={secretValue} onChange={e => setSecretValue(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void saveSecret() }} /><button className="btn primary" onClick={() => void saveSecret()}>Add secret</button></div>
              <div className="wb-sublabel">Existing secrets & env vars</div>
              {secretEntries.length === 0 && <div className="wb-note">No secrets or env vars found.</div>}
              <div className="wb-list">{secretEntries.map(en => <div key={en.name} className="wb-list-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}><div style={{ display: 'flex', alignItems: 'center', gap: 6, width: '100%' }}><div className="wb-list-name"><b>{en.name}</b>{en.in_file && <span className="pill">.env</span>}{en.in_process && <span className="pill">process env</span>}{(en.referenced_by ?? []).map(r => <span key={r} className="pill">{r}</span>)}</div><div className="wb-row-actions"><button className="btn" onClick={() => void editSecret(en.name)}>Edit</button><button className="btn danger" onClick={() => void deleteSecret(en.name)}>Delete</button></div></div>{secretUpdate?.name === en.name && <div className="wb-new"><input className="clarify-input" type="text" autoComplete="off" spellCheck={false} placeholder="Value" value={secretUpdate.value} onChange={e => setSecretUpdate({ ...secretUpdate, value: e.target.value })} onKeyDown={e => { if (e.key === 'Enter') void updateSecret() }} autoFocus /><button className="btn primary" onClick={() => void updateSecret()}>Save</button><button className="btn" onClick={() => setSecretUpdate(null)}>Cancel</button></div>}</div>)}</div>
              <div className="wb-note">Bind a secret to a model provider via <b>Models & Providers → Edit provider → Key env var</b>. Values are never returned by the gateway; provider-specific API keys saved from Models are written through model.save_key.</div>
            </div>}
            {wbSection === 'mcp' && <div className="wb-card">
              <div className="wb-row"><div><b>MCP servers</b><div className="wb-sub">Configure timeouts/retries · add by pasting MCP JSON · manage existing servers</div></div><div style={{ display: 'flex', gap: 5 }}><button className="btn" onClick={() => void loadMcp()}>Refresh</button></div></div>
              <SettingsForm title="MCP settings" description="Connection, probe and tool-call timeouts plus retry policy · config.yaml mcp.* (hot-applied to MCP service)" fields={MCP_FIELDS} config={cfgRaw || {}} onApply={applyConfigPatch} note="Changes hot-apply to new MCP connections/probes/calls" />
              <div className="wb-panel">
                <div className="wb-panel-head"><div><div className="wb-panel-title">New MCP server · paste JSON</div><div className="wb-panel-desc">Recognizes local/stdio (<code>command</code>, <code>args</code>, <code>env</code>, <code>cwd</code>), online/http/sse/remote (<code>url</code>, <code>headers</code>), and auth (Bearer/API key/OAuth). Literal auth tokens are converted to Secrets &amp; Env placeholders automatically.</div></div></div>
                <textarea className="clarify-input wb-textarea mcp-json-input" rows={7} spellCheck={false} placeholder={'Examples:\n1) {"mcpServers":{"filesystem":{"command":"npx","args":["-y","@modelcontextprotocol/server-filesystem","~/docs"]}}}\n2) {"name":"remote-tool","type":"http","url":"https://host/mcp","headers":{"Authorization":"Bearer sk-..."}}\n3) [{"name":"a","command":"uvx","args":["mcp-server-git"]},{"name":"b","url":"https://host/mcp","auth":"oauth"}]'} value={mcpJson} onChange={e => { setMcpJson(e.target.value); setMcpJsonErr(''); setMcpJsonPreview([]) }} />
                <div className="wb-new"><button className="btn" onClick={parseMcpJsonPreview}>Parse &amp; preview</button><button className="btn primary" disabled={mcpImporting} onClick={() => void importMcpJson()}>{mcpImporting ? 'Installing…' : 'Install MCP server(s)'}</button><button className="btn" onClick={() => { setMcpJson(''); setMcpJsonPreview([]); setMcpJsonErr(''); setMcpImportMsg('') }}>Clear</button></div>
                {mcpJsonErr && <div className="browser-error">{mcpJsonErr}</div>}
                {mcpImportMsg && <div className="wb-note">{mcpImportMsg}</div>}
                {mcpJsonPreview.length > 0 && <div className="wb-panel"><div className="wb-panel-head"><div><div className="wb-panel-title">Parsed preview ({mcpJsonPreview.length})</div></div></div><div className="mcp-preview-list">{mcpJsonPreview.map((x, i) => <div key={`${x.name}-${i}`} className="mcp-preview-row"><b>{x.name}</b><span className="pill">{x.kind}</span><span className="pill">auth: {x.auth}</span><span className="wb-sub ellipsis" title={x.endpoint}>{x.endpoint}</span></div>)}</div></div>}
                <div className="wb-note">Supported shapes: <code>{'{"mcpServers": {...}}'}</code>, single <code>{'{"name":"x","command":"..."}'}</code> / <code>{'{"name":"x","url":"..."}'}</code>, or an array of servers. Local stdio uses command/args; online/http uses url/headers; OAuth uses <code>"auth":"oauth"</code>.</div>
              </div>
              <div className="wb-panel">
                <div className="wb-panel-head"><div><div className="wb-panel-title">Installed MCP servers ({mcpServers.length})</div><div className="wb-panel-desc">Availability, test, enable/disable and delete · credentials redacted by gateway</div></div></div>
                {mcpErr && <div className="browser-error">{mcpErr}</div>}
                {mcpServers.length === 0 && !mcpErr && <div className="wb-note">No MCP servers configured yet. Paste MCP JSON above to add one.</div>}
                <div className="mcp-grid">{mcpServers.map(sv => {
                  const cfg = sv.config || {}
                  const st = mcpStatus[sv.name] || {}
                  const enabled = cfg.enabled !== false && cfg.disabled !== true
                  const url = String(cfg.url ?? cfg.serverUrl ?? cfg.endpoint ?? '')
                  const cmd = String(cfg.command ?? '')
                  const transport = url ? 'http' : cmd ? 'stdio' : 'unknown'
                  const headers = cfg.headers && typeof cfg.headers === 'object' ? Object.keys(cfg.headers) : []
                  const auth = cfg.auth === 'oauth' ? 'OAuth' : headers.length ? (headers.some(h => /authorization|api-key|token/i.test(h)) ? 'Bearer/Key' : 'Headers') : 'None'
                  const state = String(st.state ?? (sv.connected ? 'connected' : enabled ? 'not_connected' : 'disabled'))
                  const stateOk = state === 'connected'
                  const stateBad = state === 'error' || state === 'needs_auth'
                  const endpoint = url || [cmd, ...(Array.isArray(cfg.args) ? cfg.args.map(String) : [])].join(' ')
                  const test = mcpTest[sv.name]
                  return <div className="mcp-card" key={sv.name}>
                    <div className="mcp-card-head"><span className={`mcp-dot ${stateOk ? 'ok' : stateBad ? 'err' : ''}`} /><b className="ellipsis" title={sv.name}>{sv.name}</b><span className={`skill-badge ${stateOk ? 'ok' : stateBad ? 'err' : ''}`}>{state.replace('_', ' ')}</span></div>
                    <div className="mcp-endpoint ellipsis" title={endpoint}>{endpoint || '—'}</div>
                    <div className="skill-card-meta"><span className="pill">{transport}</span><span className="pill">auth: {auth}</span><span className="pill">{sv.tools ?? st.tool_count ?? 0} tools</span>{enabled ? <span className="pill">enabled</span> : <span className="pill">disabled</span>}{st.error && <span className="pill err" title={String(st.error)}>error</span>}</div>
                    {test && <div className={`mcp-test-line ${test.startsWith('✓') ? 'ok' : test === 'Testing…' ? '' : 'err'}`}>{test}</div>}
                    {st.error && <div className="mcp-test-line err" title={String(st.error)}>{String(st.error)}</div>}
                    <div className="mcp-card-actions"><button className="btn" onClick={() => void testMcp(sv.name)}>Test</button><button className="btn" onClick={() => void toggleMcp(sv.name, enabled)}>{enabled ? 'Disable' : 'Enable'}</button><button className="btn danger" onClick={() => void removeMcp(sv.name)}>Delete</button></div>
                  </div>
                })}</div>
              </div>
            </div>}
            {wbSection === 'agents' && <div className="wb-card">
              <div className="wb-row"><div><b>Agents & Tools</b><div className="wb-sub">Model runtime limits, retries, timeouts and recovery · delegation · approvals & tools</div></div></div>
              <SettingsForm title="Agent & model runtime" description="Turn limits, API retries, reconnect recovery, idle and max timeouts · config.yaml agent.* / llm.*" fields={AGENT_CORE_FIELDS} config={cfgRaw || {}} onApply={applyConfigPatch} note="Hot-applied to agent loop and delegation services" />
              <div className="wb-panel">
                <div className="wb-panel-head"><div><div className="wb-panel-title">Subagents (delegation)</div><div className="wb-panel-desc">Configuration only — live subagent activity is shown in the chat transcript and Trace → Agent filter</div></div></div>
                <SettingsForm title="Delegation settings" description="Concurrency, limits and safety · config.yaml delegation.*" fields={AGENTS_FIELDS} config={cfgRaw || {}} onApply={applyConfigPatch} />
              </div>
              <div className="wb-panel">
                <div className="wb-panel-head"><div><div className="wb-panel-title">Computer Use (cua-driver)</div><div className="wb-panel-desc">Background desktop control via cua-driver · optional · free · local · does not steal your cursor or focus</div></div><button className="btn" onClick={() => setCuRev(v => v + 1)}>Refresh</button></div>
                {!cuStatus && <div className="wb-note">Checking cua-driver status…</div>}
                {cuStatus?.error && <div className="browser-error">{String(cuStatus.error)}</div>}
                {cuStatus && !cuStatus.error && <>
                  <div className="wb-row"><div><b>{cuStatus.installed ? `cua-driver ${cuStatus.version || ''}` : 'cua-driver not installed'}</b><div className="wb-sub">{cuStatus.installed ? `${cuStatus.path || 'cua-driver'} · ${cuStatus.source}${cuStatus.ready ? ' · ready' : ' · needs repair'}` : (cuStatus.skipped ? 'Skipped in saved preference — install explicitly to enable' : 'Install the optional Computer Use driver to use computer_use tools')}</div></div>
                    <div className="cron-job-actions">
                      <button className="btn" disabled={cuBusy} onClick={() => void cuAction('computer_use.install', { upgrade: Boolean(cuStatus.installed) })}>{cuStatus.installed ? 'Repair / reinstall' : 'Install driver'}</button>
                      {cuStatus.installed && cuStatus.platform === 'darwin' && <button className="btn" disabled={cuBusy} onClick={() => void cuAction('computer_use.grant')}>Grant permissions</button>}
                    </div>
                  </div>
                  {cuStatus.installed && cuStatus.permissions && <div className="wb-sub">{cuStatus.permissions.platform_supported === false ? `Permissions are a macOS concept; on ${cuStatus.permissions.platform} readiness is driver health (run deapth computer-use doctor).` : `Accessibility: ${cuStatus.permissions.accessibility === true ? '✓' : cuStatus.permissions.accessibility === false ? '✗' : '?'} · Screen Recording: ${cuStatus.permissions.screen_recording === true ? '✓' : cuStatus.permissions.screen_recording === false ? '✗' : '?'}${cuStatus.permissions.ready ? ' · ready' : ' · grant required'}`}</div>}
                  {cuStatus.installed && cuStatus.source === 'managed' && !cuStatus.ready && <div className="wb-note">Repair with “Repair / reinstall” or CLI: deapth computer-use install --upgrade</div>}
                  <div className="set-row"><label>Windows: register cua-driver-serve at logon (opt-in, requires UAC)</label><div className="seg"><button className={cfgRaw?.computer_use?.autostart === true ? 'on' : ''} onClick={() => void applyConfigPatch({ 'computer_use.autostart': true })}>on</button><button className={cfgRaw?.computer_use?.autostart !== true ? 'on' : ''} onClick={() => void applyConfigPatch({ 'computer_use.autostart': false })}>off (on-demand)</button></div></div>
                  {cuStatus.autostart && cuStatus.autostart.applicable && <div className="wb-sub">cua-driver-serve task: {cuStatus.autostart.registered ? (cuStatus.autostart.matches_current_binary ? '✓ registered for current binary' : '⚠ stale task (points to old binary)') : 'not registered'}{cuStatus.autostart.opt_in && (!cuStatus.autostart.registered || !cuStatus.autostart.matches_current_binary) ? ' · run deapth computer-use autostart enable (elevated)' : ''}</div>}
                </>}
                {cuMsg && <div className="wb-note">{cuMsg}</div>}
                <div className="wb-note">CLI: deapth computer-use install | status | doctor | permissions status | permissions grant</div>
              </div>
              <div className="wb-panel">
                <div className="wb-panel-head"><div><div className="wb-panel-title">Approvals & tools</div><div className="wb-panel-desc">Approval mode, guardrails and tool availability</div></div></div>
                <div className="set-row"><label>Approval mode (hot-applied)</label><div className="seg">{[['manual', 'manual'], ['smart', 'smart'], ['off', 'off']].map(([v, label]) => <button key={v} className={approvalMode === v ? 'on' : ''} onClick={() => void saveApprovalMode(v)}>{label}</button>)}</div></div>
                <SettingsForm title="Tool & approval settings" description="Concurrency, timeouts and approval guardrails · config.yaml tools.* / approvals.*" fields={TOOLS_FIELDS} config={cfgRaw || {}} onApply={applyConfigPatch} />
                {toolsMsg && <div className="wb-note">{toolsMsg}</div>}
                <div className="wb-note">Approvals mode is hot-applied. Tool enable/disable uses tools.configure and persists agent.disabled_tools.</div>
                <div className="wb-row"><div><b>Tools ({toolsList.filter(t => t.available !== false).length}/{toolsList.length} enabled)</b><div className="wb-sub">Toggle availability · tools.configure · persisted in agent.disabled_tools</div></div><button className="btn" onClick={() => void loadTools()}>Reload</button></div>
                <input className="clarify-input" placeholder="Filter tools…" value={toolsQuery} onChange={e => setToolsQuery(e.target.value)} />
                {toolsList.length === 0 && !toolsMsg && <div className="wb-note">No tools registered.</div>}
                <div className="wb-tools">{toolsList.filter(t => !toolsQuery.trim() || t.name.toLowerCase().includes(toolsQuery.trim().toLowerCase()) || String(t.description || '').toLowerCase().includes(toolsQuery.trim().toLowerCase())).map(t => <div key={t.name} className="wb-tool-row" title={t.description || t.name}><span className={`tooldot ${t.available === false ? 'off' : ''}`} /><div style={{ flex: 1, minWidth: 0 }}><div className="ellipsis">{t.name}</div>{t.description && <div className="wb-sub ellipsis" title={t.description}>{t.description}</div>}</div><button className="btn" onClick={() => void toggleTool(t.name, t.available !== false)}>{t.available === false ? 'Enable' : 'Disable'}</button></div>)}</div>
              </div>
            </div>}
            {wbSection === 'cron' && <div className="wb-card">
              <div className="wb-row"><div><b>Cron jobs ({cronData?.count ?? 0})</b><div className="wb-sub">Scheduled agent tasks · active {cronData?.active ?? 0} · running {cronData?.running_count ?? 0}</div></div><button className="btn" onClick={() => void loadCron()}>Refresh</button></div>
              <SettingsForm title="Cron scheduler settings" description="Tick, catch-up and script limits · config.yaml cron.*" fields={CRON_FIELDS} config={cfgRaw || {}} onApply={applyConfigPatch} />
              {cronErr && <div className="browser-error">{cronErr}</div>}
              {cronMsg && <div className="wb-note">{cronMsg}</div>}
              <div className="wb-panel">
                <div className="wb-panel-head"><div><div className="wb-panel-title">Cron jobs</div><div className="wb-panel-desc">Enable/pause, run now, edit or remove scheduled jobs</div></div></div>
                {!cronErr && cronData && (cronData.jobs?.length ?? 0) === 0 && <div className="wb-note">No cron jobs.</div>}
                <div className="cron-jobs">{(cronData?.jobs ?? []).map((j: any) => <div key={j.id} className="cron-job-card">
                  <div className="cron-job-head"><span className={`mcp-dot ${j.last_status === 'ok' ? 'ok' : j.last_status === 'error' ? 'err' : ''}`} /><b className="ellipsis">{j.name || j.id}</b><span className="pill">{j.enabled ? 'enabled' : 'paused'}</span><span className="pill">{j.last_status || 'idle'}</span>{j.current_stage && <span className="pill">stage: {j.current_stage}</span>}</div>
                  <div className="wb-sub">schedule: {String(j.schedule_display || j.schedule || '—')} · next: {j.next_run_at ? new Date(Number(j.next_run_at)).toLocaleString() : '—'} · deliver: {String(j.deliver || 'local')}{j.workdir ? ` · workdir: ${j.workdir}` : ''}</div>
                  <div className="cron-job-actions"><button className="btn" onClick={() => editCronJob(j)}>Edit</button><button className="btn" onClick={() => void cronAction(j.id, j.enabled ? 'pause' : 'resume')}>{j.enabled ? 'Pause' : 'Resume'}</button><button className="btn" onClick={() => void cronAction(j.id, 'run')}>Run now</button><button className="btn danger" onClick={() => void cronAction(j.id, 'remove')}>Remove</button></div>
                </div>)}</div>
              </div>
              <div className="wb-panel">
                <div className="wb-panel-head"><div><div className="wb-panel-title">{cronEditId ? `Edit cron job · ${cronEditId}` : 'New cron job'}</div><div className="wb-panel-desc">Hermes-style schedule builder: schedule, prompt, delivery, skills, context, toolsets, pinned model and options</div></div></div>
                <div className="wb-form-grid cron-form-grid">
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Job name</label></div><input className="clarify-input" placeholder="e.g. Morning briefing" value={cronName} onChange={e => setCronName(e.target.value)} /></div>
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Schedule</label><span className="wb-field-help">cron or natural expression</span></div><input className="clarify-input" placeholder="0 9 * * *" value={cronSchedule} onChange={e => setCronSchedule(e.target.value)} /><div className="cron-presets">{['0 * * * *', '0 */2 * * *', '0 9 * * *', '0 9 * * 1-5', '0 9 * * 1', '30 18 * * *'].map(x => <button key={x} className="btn" onClick={() => setCronSchedule(x)}>{x}</button>)}</div></div>
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Deliver to</label></div><select className="clarify-input" value={cronDeliver} onChange={e => setCronDeliver(e.target.value)}><option value="local">local (saved output only)</option><option value="origin">origin</option><option value="all">all targets</option></select></div>
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Repeat / max runs</label><span className="wb-field-help">empty = unlimited</span></div><input className="clarify-input" type="number" min={1} value={cronRepeat} onChange={e => setCronRepeat(e.target.value)} /></div>
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Skills</label><span className="wb-field-help">comma-separated skill names to pin</span></div><input className="clarify-input" value={cronSkills} onChange={e => setCronSkills(e.target.value)} placeholder="skill-a, skill-b" /></div>
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Enabled toolsets</label><span className="wb-field-help">comma-separated toolsets</span></div><input className="clarify-input" value={cronToolsets} onChange={e => setCronToolsets(e.target.value)} placeholder="web, terminal, files" /></div>
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Context from sessions</label><span className="wb-field-help">comma-separated session IDs</span></div><input className="clarify-input" value={cronContextFrom} onChange={e => setCronContextFrom(e.target.value)} /></div>
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Workdir</label></div><input className="clarify-input" placeholder="/path/to/project" value={cronWorkdir} onChange={e => setCronWorkdir(e.target.value)} /></div>
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Timezone</label></div><input className="clarify-input" placeholder="Asia/Shanghai" value={cronTimezone} onChange={e => setCronTimezone(e.target.value)} /></div>
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Wrap response</label></div><select className="clarify-input" value={cronWrap} onChange={e => setCronWrap(e.target.value)}><option value="">default</option><option value="on">on</option><option value="off">off</option></select></div>
                  <div className="wb-field wide"><div className="wb-field-head"><label className="wb-field-label">Prompt</label><span className="wb-field-help">task instructions for the agent</span></div><textarea className="clarify-input wb-textarea" rows={4} placeholder="What should the agent do on this schedule?" value={cronPrompt} onChange={e => setCronPrompt(e.target.value)} /></div>
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Script (optional)</label><span className="wb-field-help">shell/js script mode; can run without agent</span></div><textarea className="clarify-input wb-textarea" rows={3} value={cronScript} onChange={e => setCronScript(e.target.value)} /></div>
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Options</label></div><div className="cron-checks"><label><input type="checkbox" checked={cronCatchUp} onChange={e => setCronCatchUp(e.target.checked)} /> Catch up missed runs</label><label><input type="checkbox" checked={cronContinuity} onChange={e => setCronContinuity(e.target.checked)} /> Continuity</label><label><input type="checkbox" checked={cronAttach} onChange={e => setCronAttach(e.target.checked)} /> Attach to session</label><label><input type="checkbox" checked={cronPinned} onChange={e => setCronPinned(e.target.checked)} /> Pin model</label><label><input type="checkbox" checked={cronNoAgent} onChange={e => setCronNoAgent(e.target.checked)} /> No agent (script only)</label></div></div>
                </div>
                <div className="wb-form-foot"><button className="btn primary" onClick={() => void createCron()}>{cronEditId ? 'Save changes' : 'Create job'}</button>{cronEditId && <button className="btn" onClick={() => resetCronForm()}>Cancel</button>}<button className="btn" onClick={() => resetCronForm()}>Reset form</button></div>
              </div>
              <div className="wb-panel">
                <div className="wb-panel-head"><div><div className="wb-panel-title">Recent executions ({cronData?.executions?.length ?? 0})</div><div className="wb-panel-desc">Latest runs across all jobs · click View result to inspect saved output</div></div></div>
                {(cronData?.executions?.length ?? 0) === 0 && <div className="wb-note">No executions yet.</div>}
                <div className="cron-executions">{(cronData?.executions ?? []).map((ex: any, i: number) => {
                  const jobId = String(ex.jobId ?? ex.job_id ?? '')
                  const bad = ['error', 'timeout', 'missed', 'cancelled'].includes(String(ex.status))
                  return <div key={String(ex.id ?? i)} className="cron-exec-card">
                    <div className="cron-job-head"><span className={`mcp-dot ${ex.status === 'ok' ? 'ok' : bad ? 'err' : ''}`} /><b className="ellipsis">{String((ex.jobName ?? ex.job_name ?? ex.name ?? jobId) || 'job')}</b><span className={`skill-badge ${ex.status === 'ok' ? 'ok' : bad ? 'err' : ''}`}>{String(ex.status || 'unknown')}</span><span className="pill">{String(ex.trigger || '')}</span></div>
                    <div className="wb-sub">{ex.startedAt ? new Date(Number(ex.startedAt)).toLocaleString() : ''}{ex.finishedAt ? ` → ${new Date(Number(ex.finishedAt)).toLocaleString()}` : ''}{typeof ex.outputChars === 'number' ? ` · ${ex.outputChars} chars` : ''}{ex.error ? ` · ${String(ex.error).slice(0, 120)}` : ''}</div>
                    <div className="cron-job-actions">{jobId && <button className="btn" onClick={() => void viewCronExecution(jobId, String(ex.jobName ?? ex.job_name ?? jobId))}>View result</button>}</div>
                  </div>
                })}</div>
              </div>
              {cronExecView && <div className="modal-backdrop" onClick={() => setCronExecView(null)}><div className="modal cron-result-modal" onClick={e => e.stopPropagation()}><div className="modal-head"><div><b>Execution result · {cronExecView.title}</b><div className="wb-sub">latest saved output for job {cronExecView.jobId}</div></div><div style={{ display: 'flex', gap: 5 }}><button className="btn" disabled={cronExecView.loading || !cronExecView.output} onClick={() => void copyText(cronExecView.output, 'Result')}>Copy</button><button className="btn" onClick={() => setCronExecView(null)}>Close</button></div></div><div className="modal-body cron-result-body">{cronExecView.loading ? <div className="wb-note">Loading…</div> : <pre className="tool-output cron-output">{cronExecView.output}</pre>}</div></div></div>}
            </div>}
            {wbSection === 'memory' && <div className="wb-card">
              <div className="wb-row"><div><b>Memory</b><div className="wb-sub">Add, edit, remove and search persistent memory entries · backend {memoryData?.backend || 'builtin-local'}</div></div><button className="btn" onClick={() => void loadMemory()}>Refresh</button></div>
              <SettingsForm title="Memory settings" description="Memory storage & lifecycle · config.yaml memory.*" fields={MEMORY_FIELDS} config={cfgRaw || {}} onApply={applyConfigPatch} />
              {memoryMsg && <div className="wb-note">{memoryMsg}</div>}
              <div className="wb-panel">
                <div className="wb-panel-head"><div><div className="wb-panel-title">Add memory entry</div><div className="wb-panel-desc">Write a clear, durable note · choose memory / user / transient layer</div></div></div>
                <div className="memory-add-form"><select className="clarify-input" value={memoryAddKind} onChange={e => setMemoryAddKind(e.target.value as any)}><option value="memory">memory</option><option value="user">user</option><option value="transient">transient</option></select><textarea className="clarify-input wb-textarea" rows={4} placeholder="What should Deapth remember…" value={memoryAddText} onChange={e => setMemoryAddText(e.target.value)} /><div className="wb-new"><button className="btn primary" onClick={() => void addMemory()}>Add memory</button></div></div>
              </div>
              <input className="clarify-input" placeholder="Search memory…" value={memoryQuery} onChange={e => setMemoryQuery(e.target.value)} />
              {memoryErr && <div className="browser-error">{memoryErr}</div>}
              {memoryQuery.trim() && <div className="skill-group"><div className="skill-group-head"><span className="skill-group-dot" /><span className="skill-group-title">Search results</span><span className="skill-group-count">{memoryResults.length}</span></div>{memoryResults.length === 0 && <div className="wb-note" style={{ padding: 8 }}>No matching memories.</div>}<div className="skill-cards">{memoryResults.map((r: any, i: number) => <div key={i} className="skill-card memory-card"><div className="skill-card-desc" style={{ WebkitLineClamp: 5, minHeight: 0 }} title={r.text || JSON.stringify(r)}>{r.text || r.snippet || JSON.stringify(r)}</div><div className="skill-card-meta">{[r.kind, r.layer].filter(Boolean).map((x: any) => <span key={String(x)} className="pill">{String(x)}</span>)}</div></div>)}</div></div>}
              {memoryQuery.trim() ? null : Object.entries(memoryData?.kinds || {}).map(([k, v]: any) => <div key={k} className="skill-group">
                <div className="skill-group-head"><span className="skill-group-dot" /><span className="skill-group-title">{k}</span><span className="skill-group-count">{(v.entries?.length ?? 0)} entries</span><span className="pill">{(v.usage?.chars ?? 0)}/{(v.usage?.limit ?? 0)} chars</span></div>
                {v.error && <div className="browser-error" style={{ margin: 8 }}>{v.error}</div>}
                {(v.entries?.length ?? 0) === 0 && !v.error && <div className="wb-note" style={{ padding: 8 }}>No entries.</div>}
                <div className="skill-cards">{(v.entries ?? []).slice(0, 300).map((en: any, i: number) => { const txt = String(en.text ?? en.content ?? (typeof en === 'string' ? en : JSON.stringify(en))); const editing = memoryEdit && memoryEdit.kind === k && memoryEdit.oldText === txt; return <div key={i} className="skill-card memory-card">
                  {editing ? <><textarea className="clarify-input wb-textarea" rows={4} value={memoryEdit.text} onChange={e => setMemoryEdit({ ...memoryEdit, text: e.target.value })} autoFocus /><div className="wb-new"><button className="btn primary" onClick={() => void saveMemoryEdit()}>Save</button><button className="btn" onClick={() => setMemoryEdit(null)}>Cancel</button></div></> : <><div className="skill-card-desc" style={{ WebkitLineClamp: 4, minHeight: 0 }} title={txt}>{txt}</div><div className="memory-card-actions"><button className="btn" onClick={() => editMemory(k, txt)}>Edit</button><button className="btn danger" onClick={() => void removeMemory(k, txt)}>Delete</button></div></>}
                </div> })}</div>
              </div>)}
            </div>}
            {wbSection === 'plugins' && <div className="wb-card">
              <div className="wb-row"><div><b>Plugins</b><div className="wb-sub">Configure plugin loading · upload plugin ZIP · search online plugins · manage installed gateway & UI plugins</div></div><div style={{ display: 'flex', gap: 5, flexShrink: 0 }}><button className="btn" onClick={() => { setPluginsRev(v => v + 1); setConfigRev(v => v + 1) }}>Reload</button></div></div>
              <SettingsForm title="Plugin settings" description="Enable/disable lists and clone timeout · config.yaml plugins.*" fields={PLUGIN_FIELDS} config={cfgRaw || {}} onApply={applyConfigPatch} />
              {pluginMsg && <div className="wb-note">{pluginMsg}</div>}
              <div className="wb-panel">
                <div className="wb-panel-head"><div><div className="wb-panel-title">Upload plugin ZIP</div><div className="wb-panel-desc">Single plugin zip (<code>plugin.json|yaml</code> + entry) · multiple plugins flat zip (<code>plugin-a/plugin.json</code>, <code>plugin-b/plugin.json</code>) · UI plugin under <code>ui/&lt;id&gt;/plugin.json</code>. Duplicate plugins rejected atomically.</div></div></div>
                <div className="wb-new"><label className={`btn primary${pluginUploading ? ' disabled' : ''}`} style={{ cursor: pluginUploading ? 'default' : 'pointer' }}>{pluginUploading ? 'Uploading…' : 'Upload plugin ZIP…'}<input type="file" accept=".zip,application/zip" style={{ display: 'none' }} disabled={pluginUploading} onChange={e => { const f = e.target.files?.[0]; e.currentTarget.value = ''; if (f) void uploadPluginZip(f) }} /></label></div>
              </div>
              <div className="wb-panel">
                <div className="wb-panel-head"><div><div className="wb-panel-title">Search online plugins</div><div className="wb-panel-desc">Search GitHub plugin repositories by name/keyword, then install the repository package directly (duplicate names checked)</div></div></div>
                <div className="wb-new"><input className="clarify-input" style={{ flex: 1 }} placeholder="Plugin name or keyword (e.g. weather, memory, image)…" value={pluginSearchQuery} onChange={e => setPluginSearchQuery(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void searchPluginsOnline() }} /><button className="btn primary" disabled={pluginSearchLoading || !pluginSearchQuery.trim()} onClick={() => void searchPluginsOnline()}>{pluginSearchLoading ? 'Searching…' : 'Search'}</button></div>
                {pluginSearchErr && <div className="browser-error">{pluginSearchErr}</div>}
                {pluginSearchMsg && <div className="wb-note">{pluginSearchMsg}</div>}
                {pluginSearchHits.length === 0 && !pluginSearchLoading && pluginSearchQuery.trim() && !pluginSearchErr && <div className="wb-note">No results. Try another keyword.</div>}
                {pluginSearchHits.length > 0 && <div className="plugin-search-results"><div className="skill-cards">{pluginSearchHits.map((h, i) => {
                  const key = String(h.full_name || h.url || h.name)
                  return <div className="skill-card" key={`${key}-${i}`}>
                    <div className="skill-card-top"><span className="skill-card-icon">{(String(h.name || 'P')[0] || 'P').toUpperCase()}</span><div className="skill-card-name" title={String(h.full_name || h.name)}>{String(h.full_name || h.name)}</div>{h.installed ? <span className="skill-badge ok">Installed</span> : <button className="btn primary" disabled={pluginInstallingKey === key} onClick={() => void installSearchPlugin(h)}>{pluginInstallingKey === key ? 'Installing…' : 'Install'}</button>}</div>
                    <div className="skill-card-desc">{String(h.description || 'No description')}</div>
                    <div className="skill-card-meta"><span className="pill">github</span>{h.owner && <span className="pill">{String(h.owner)}</span>}{typeof h.stars === 'number' && <span className="pill">★ {h.stars}</span>}{h.default_branch && <span className="pill">{String(h.default_branch)}</span>}</div>
                  </div>
                })}</div></div>}
              </div>
              {pluginsLoading && <div className="wb-note">Loading plugins…</div>}
              {pluginsErr && <div className="browser-error">{pluginsErr}</div>}
              <div className="wb-panel">
                <div className="wb-panel-head"><div><div className="wb-panel-title">Gateway plugins ({plugins.length})</div><div className="wb-panel-desc">Source: gateway plugins.list · stored under ~/.deapth/plugins/&lt;name&gt;</div></div></div>
                {!pluginsLoading && !pluginsErr && plugins.length === 0 && <div className="wb-note">No gateway plugins installed.</div>}
                <div className="plugin-cards">{plugins.map(p => <div key={p.key} className="skill-card plugin-card">
                  <div className="skill-card-top"><span className="skill-card-icon">{(String(p.name || p.key || 'P')[0] || 'P').toUpperCase()}</span><div className="skill-card-name" title={p.name || p.key}>{p.name || p.key}</div><button className="skill-del-btn" onClick={() => void removePlugin(p.key, 'gateway')}>Delete</button></div>
                  <div className="skill-card-desc">{p.description || 'No description'}</div>
                  <div className="skill-card-meta"><span className="pill">gateway</span>{p.version && <span className="pill">v{p.version}</span>}{(p as any).hasEntry === false && <span className="pill err">no entry</span>}{p.contributes && Object.keys(p.contributes).map(k => <span key={k} className="pill">{k}</span>)}</div>
                </div>)}</div>
              </div>
              <div className="wb-panel">
                <div className="wb-panel-head"><div><div className="wb-panel-title">UI plugins ({uiPlugins.length})</div><div className="wb-panel-desc">Source: ~/.deapth/plugins/ui/&lt;id&gt;/plugin.json · manifest validated · sandboxed preview enabled</div></div></div>
                {uiPluginsErr && <div className="browser-error">{uiPluginsErr}</div>}
                {!uiPluginsErr && uiPlugins.length === 0 && <div className="wb-note">No UI plugins installed.</div>}
                <div className="plugin-cards">{uiPlugins.map(p => <div key={p.key} className="skill-card plugin-card">
                  <div className="skill-card-top"><span className="skill-card-icon">UI</span><div className="skill-card-name" title={p.name}>{p.name}</div><span className="skill-badge">{p.hasEntry ? 'ready' : 'no entry'}</span><button className="skill-del-btn" onClick={() => void removePlugin(p.id || p.key, 'ui')}>Delete</button></div>
                  <div className="skill-card-desc">{p.description || 'No description'}</div>
                  <div className="skill-card-meta"><span className="pill">{p.id}</span>{p.version && <span className="pill">v{p.version}</span>}<span className="pill">permissions: {(p.permissions || []).join(', ') || 'none'}</span>{p.contributes && Object.keys(p.contributes).map(k => <span key={k} className="pill">{k}</span>)}</div>
                  {p.hasEntry && <div className="plugin-card-actions"><button className="btn" onClick={() => void openUiPluginPreview(p)}>Preview</button></div>}
                </div>)}</div>
                {uiPluginPreviewErr && <div className="browser-error">{uiPluginPreviewErr}</div>}
              </div>
            </div>}
            {wbSection === 'gateways' && <div className="wb-card">
              <div className="wb-row"><div><b>Gateways</b><div className="wb-sub">Local gateway · saved remote gateways · create with connection probe</div></div></div>
              <div className="wb-panel">
                <div className="wb-panel-head"><div><div className="wb-panel-title">Saved gateways ({connections.length + 1})</div><div className="wb-panel-desc">Local gateway is spawned/reused by the desktop app</div></div></div>
                <div className="profile-cards">
                  <div className={`skill-card profile-card ${activeConnId === null ? 'active' : ''}`}><div className="skill-card-top"><span className="skill-card-icon">L</span><div className="skill-card-name">Local gateway</div>{activeConnId === null && <span className="skill-badge ok">current</span>}</div><div className="skill-card-desc">{conn === 'connected' && activeConnId === null ? 'connected · spawned/reused by GUI' : 'spawn scripts/serve-gateway.mjs'}</div><div className="skill-card-meta"><span className="pill">v{gatewayVersion || version || '—'}</span><span className="pill">local</span></div><div className="profile-card-actions"><button className="btn" onClick={() => void activateRemote(null)}>{activeConnId === null ? 'Current' : 'Use local'}</button><button className="btn" disabled={gatewayRestarting} onClick={() => void restartLocalGateway()}>{gatewayRestarting ? 'Restarting…' : 'Restart gateway'}</button></div></div>
                  {connections.map(c => <div key={c.id} className={`skill-card profile-card ${activeConnId === c.id ? 'active' : ''}`}><div className="skill-card-top"><span className="skill-card-icon">R</span><div className="skill-card-name ellipsis" title={c.name}>{c.name}</div>{activeConnId === c.id && <span className="skill-badge ok">current</span>}</div><div className="skill-card-desc" title={c.url}>{c.url} · ticket {c.hasTicket ? 'saved (encrypted)' : 'missing'}</div><div className="skill-card-meta"><span className="pill">v{(activeConnId === c.id && gatewayVersion) ? gatewayVersion : ((c as any).version || '—')}</span><span className="pill">remote</span></div><div className="profile-card-actions"><button className="btn" onClick={() => void activateRemote(c.id)}>{activeConnId === c.id ? 'Current' : 'Connect'}</button><button className="btn danger" onClick={async () => { try { await window.deapthDesktop?.deleteConnection(c.id); const l = await window.deapthDesktop?.listConnections(); if (l) { setConnections(l.connections); setActiveConnId(l.activeId) } } catch (e) { setConnMsg(String((e as Error)?.message ?? e)) } }}>Delete</button></div></div>)}
                </div>
              </div>
              <div className="wb-panel">
                <div className="wb-panel-head"><div><div className="wb-panel-title">New remote gateway</div><div className="wb-panel-desc">Probe validates URL scheme, loopback/TLS policy and performs a real WebSocket handshake with the ticket before saving</div></div></div>
                <div className="wb-form-grid">
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Name</label><span className="wb-field-help">Display label shown in the gateway list</span></div><input className="clarify-input" placeholder="e.g. Team gateway" value={connName} onChange={e => setConnName(e.target.value)} /></div>
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">URL</label><span className="wb-field-help">wss:// required outside loopback</span></div><input className="clarify-input" placeholder="wss://host:port" value={connUrl} onChange={e => setConnUrl(e.target.value)} /></div>
                  <div className="wb-field"><div className="wb-field-head"><label className="wb-field-label">Ticket</label><span className="wb-field-help">stored encrypted with safeStorage, never shown again</span></div><input className="clarify-input" type="password" placeholder="gateway ticket" value={connTicket} onChange={e => setConnTicket(e.target.value)} /></div>
                </div>
                {connMsg && <div className="wb-note">{connMsg}</div>}
                {connProbeMsg && <div className={`wb-test-line ${connProbeMsg.startsWith('✓') ? 'ok' : connProbeMsg === 'Probing…' ? '' : 'err'}`}>{connProbeMsg}</div>}
                <div className="wb-form-foot"><button className="btn" onClick={() => void testRemote()}>Probe connection</button><button className="btn primary" onClick={() => void saveRemote()}>Probe &amp; save remote</button></div>
              </div>
              <div className="wb-note">Remote gateway uses WebSocket + ticket subprotocol, requires wss:// outside loopback; ticket is stored encrypted with Electron safeStorage and never shown again.</div>
            </div>}
            {wbSection === 'about' && <div className="wb-card">
              <div className="wb-row"><div style={{ display: 'flex', alignItems: 'center', gap: 10 }}><img src={logoUrl} alt="Deapth" style={{ width: 34, height: 34 }} /><div><b>Deapth Desktop</b><div className="wb-sub">v{version || 'dev'}</div></div></div></div>
              <div className="wb-note">Deapth Desktop shares the same gateway, sessions, skills, memory and config with the CLI/TUI. Default language: English (简体中文 supported). Default theme: Graphite + Deapth Amber #FFB86B.</div>
              <div className="wb-panel">
                <div className="wb-panel-head"><div><div className="wb-panel-title">Updates</div><div className="wb-panel-desc">Check for a newer version · release feed is built in</div></div></div>
                <div className="wb-form-foot" style={{ display: 'flex', gap: 6 }}><button className="btn primary" onClick={() => void checkUpdates()}>Check updates</button>{(updateInfo?.hasUpdate || (updateInfo?.behind ?? 0) > 0) && <button className="btn" disabled={updateBusy} onClick={() => void runUpdate()}>{updateBusy ? 'Starting…' : 'Update now'}</button>}</div>
                {updateMsg && <div className="wb-note">{updateMsg}{updateUrl && <> · <a href={updateUrl} onClick={e => { e.preventDefault(); void window.deapthDesktop?.openExternal(updateUrl) }}>{updateUrl}</a></>}</div>}
              </div>
              <div className="wb-panel">
                <div className="wb-panel-head"><div><div className="wb-panel-title">Diagnostics</div><div className="wb-panel-desc">Gateway connection: {conn}{connError ? ` · ${connError}` : ''} · logs: ~/.deapth/logs · doctor runs deapth-cli doctor --json</div></div><div style={{ display: 'flex', gap: 5 }}><button className="btn" onClick={() => void copyText(JSON.stringify({ gui: version, gateway_version: gatewayVersion, platform: navigator.platform, connection: conn, gateway_error: connError || 'ok', electron: navigator.userAgent.match(/Electron\/[\d.]+/)?.[0] || '' }, null, 2))}>Copy diagnostics</button><button className="btn" disabled={doctorBusy} onClick={() => void runDoctor()}>{doctorBusy ? 'Running…' : 'Run doctor'}</button></div></div>
                <div className="wb-note">{connError || capNote || 'No gateway errors.'}</div>
                {doctorOut && <pre className="insp-preview">{doctorOut}</pre>}
              </div>
              <div className="wb-panel">
                <div className="wb-panel-head"><div><div className="wb-panel-title">System permissions</div><div className="wb-panel-desc">Open the OS privacy settings for each capability · vertical list for many permissions</div></div></div>
                <div className="perm-list">
                  {([['microphone', 'Microphone', 'Voice input / speech-to-text recording'], ['screen', 'Screen Recording', 'Screen capture and visual previews'], ['files', 'Files & Folders', 'Workspace files, attachments and downloads'], ['clipboard', 'Clipboard', 'Paste access from clipboard'], ['accessibility', 'Accessibility', 'Computer use, keyboard/mouse control'], ['automation', 'Automation', 'Control other apps via Apple Events / scripting'], ['full_disk_access', 'Full Disk Access', 'Read protected folders like Documents/Desktop'], ['camera', 'Camera', 'Vision capture from camera'], ['local_network', 'Local Network', 'Discover and connect to local devices'], ['notifications', 'Notifications', 'Desktop task and approval alerts'], ['bluetooth', 'Bluetooth', 'Bluetooth devices and peripherals']] as Array<[string, string, string]>).map(([kind, label, desc]) => <div key={kind} className="perm-row"><div style={{ minWidth: 0, flex: 1 }}><b>{label}</b><div className="wb-sub">{desc}</div></div><button className="btn" onClick={() => void window.deapthDesktop?.openPrivacy(kind)}>Open settings</button></div>)}
                </div>
              </div>
            </div>}
          </section>
        </div>
      </div>}
    </div>
  )
}
