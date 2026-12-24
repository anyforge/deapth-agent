/** Memory v2 base types / IDs / hashing / tokenization / privacy filtering (P0). */
import { createHash, randomBytes } from 'node:crypto'

export const MEMORY_SCHEMA_VERSION = 2
export const RECORD_KINDS = ['observation', 'summary', 'session_summary', 'fact', 'diff', 'archive', 'meta'] as const
export type RecordKind = (typeof RECORD_KINDS)[number]
export const OBS_TYPES = ['bugfix', 'feature', 'refactor', 'change', 'discovery', 'decision', 'security_alert', 'security_note', 'sensitive'] as const
export const OBS_CONCEPTS = ['how-it-works', 'why-it-exists', 'what-changed', 'problem-solution', 'gotcha', 'pattern', 'trade-off'] as const
export const MEMORY_MODES = ['simple', 'standard', 'advanced'] as const
export type MemoryMode = (typeof MEMORY_MODES)[number]

export interface JsonlRecord<T = Record<string, unknown>> {
  v: number
  id: string
  kind: RecordKind
  created_at: string
  session_id?: string
  project_key?: string
  content_hash?: string
  schema?: string
  payload: T
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}
export function newId(prefix: string): string {
  const t = Date.now().toString(36)
  const r = randomBytes(6).toString('hex')
  return `${prefix}_${t}_${r}`
}
export function nowIso(): string { return new Date().toISOString() }
export function normalizeText(s: string): string { return String(s ?? '').normalize('NFKC').toLowerCase() }
export function normalizeKey(s: string): string { return normalizeText(s).replace(/[\s\p{P}]+/gu, '') }
export function titleNormKey(title: string): string { return normalizeKey(title).slice(0, 160) }

/** Record-level content_hash (includes details, preventing same-title/different-content collisions). */
export function recordHash(parts: Record<string, unknown>): string {
  return sha256(JSON.stringify(parts))
}

/** Pre-tokenization: ASCII lowercasing / camel/snake splitting + CJK bigrams and unigrams (compensating for FTS5 trigram's weakness on 1-2 char Chinese). */
export function tokenizeForIndex(text: string): string[] {
  const out = new Set<string>()
  const norm = String(text ?? '').normalize('NFKC').toLowerCase()
  // camelCase / snake_case / dotted words
  for (const m of norm.matchAll(/[a-z0-9]+(?:[._-][a-z0-9]+)*/g)) {
    const whole = m[0]
    out.add(whole)
    for (const part of whole.split(/[._-]+/)) if (part) out.add(part)
  }
  // CJK runs → unigram + bigram
  for (const m of norm.matchAll(/[\u3400-\u9fff\uf900-\ufaff]+/g)) {
    const run = m[0]
    for (let i = 0; i < run.length; i++) {
      out.add(run[i]!)
      if (i + 1 < run.length) out.add(run.slice(i, i + 2))
    }
  }
  return [...out].filter(Boolean).slice(0, 4000)
}

export function queryTokens(text: string): string[] {
  return tokenizeForIndex(text).filter((t) => t.length > 0).slice(0, 64)
}

/** Strip private/system tag blocks, returning the visible text and the stripped count. */
export function stripPrivateBlocks(text: string): { text: string; removed: number } {
  let removed = 0
  let out = String(text ?? '')
  const tags = ['private', 'system-reminder', 'system_instruction', 'persisted-output', 'claude-mem-context']
  for (const tag of tags) {
    const re = new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}>`, 'gi')
    out = out.replace(re, () => { removed += 1; return '' })
  }
  return { text: out, removed }
}

export function clip(text: string, max: number): string {
  const s = String(text ?? '')
  if (max <= 0 || s.length <= max) return s
  const head = Math.floor(max * 0.6)
  const tail = Math.floor(max * 0.3)
  return `${s.slice(0, head)}\n<elided chars=${s.length - head - tail} reason="oversize" />\n${s.slice(s.length - tail)}`
}

export function parseJsonLoose<T = unknown>(raw: string): T | null {
  let s = String(raw ?? '').trim()
  if (!s) return null
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(s)
  if (fence) s = fence[1]!.trim()
  try { return JSON.parse(s) as T } catch { /* try substring */ }
  const start = s.indexOf('{')
  const end = s.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try { return JSON.parse(s.slice(start, end + 1)) as T } catch { /* ignore */ }
  }
  return null
}
