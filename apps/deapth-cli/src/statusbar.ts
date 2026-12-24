/**
 * Status bar (a trimmed adaptation of the Hermes `cli_status_bar_mixin.py` semantics).
 *
 * Adapted points:
 * - Counter surface (`_AGENT_COUNTERS`): session_input_tokens / session_output_tokens /
 *   session_cache_read_tokens / session_cache_write_tokens / session_prompt_tokens /
 *   session_completion_tokens / session_total_tokens / session_api_calls.
 * - cache hit rate: `cache_read / prompt_total * 100`, where `prompt = input + cache_read + cache_write`
 *   (CanonicalUsage, see Hermes `_get_status_bar_snapshot` lines 393-395); no cache data → don't show the segment.
 * - Threshold styling: hit rate `>=70` good / `>=40` warning / else bad (`_cache_hit_rate_style`, inverted from the context percentage).
 * - Separator: narrow `·`, wide (`>=76`) `│` (following `_build_status_bar_text`).
 * - Unit conversion: tokens compact with K/M/B (`format_token_count_compact`), durations with `format_duration_compact`.
 */

import { bold, cyan, dim, formatDurationCompact, formatTokenCount, yellow } from './term.ts'

/** Usage of one LLM call (following SessionUsage / llm usage chunk). */
export interface UsageSample {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}

/** Session-level accumulated counters (adapted from Hermes `_AGENT_COUNTERS`). */
export interface StatusCounters {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  apiCalls: number
}

export function emptyCounters(): StatusCounters {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, apiCalls: 0 }
}

/** Accumulate one usage into the session counters (apiCalls +1 only when there is usage). */
export function addUsage(c: StatusCounters, u: UsageSample): void {
  let seen = false
  if (u.inputTokens !== undefined) {
    c.inputTokens += u.inputTokens
    seen = true
  }
  if (u.outputTokens !== undefined) {
    c.outputTokens += u.outputTokens
    seen = true
  }
  if (u.cacheReadTokens !== undefined) {
    c.cacheReadTokens += u.cacheReadTokens
    seen = true
  }
  if (u.cacheWriteTokens !== undefined) {
    c.cacheWriteTokens += u.cacheWriteTokens
    seen = true
  }
  if (u.reasoningTokens !== undefined) {
    c.reasoningTokens += u.reasoningTokens
    seen = true
  }
  if (seen) c.apiCalls += 1
}

/** Accumulated prompt tokens (`input + cache_read + cache_write`, CanonicalUsage). */
export function promptTokens(c: StatusCounters): number {
  return c.inputTokens + c.cacheReadTokens + c.cacheWriteTokens
}

/** Accumulated total tokens (`input + output + cache_read + cache_write + reasoning`, following the /usage slash). */
export function totalTokens(c: StatusCounters): number {
  return c.inputTokens + c.outputTokens + c.cacheReadTokens + c.cacheWriteTokens + c.reasoningTokens
}

/** cache hit rate: `cache_read / prompt_total * 100`; null without cache data (don't show 0%). */
export function cacheHitRate(c: StatusCounters): number | null {
  const prompt = promptTokens(c)
  if (c.cacheReadTokens > 0 && prompt > 0) return (c.cacheReadTokens / prompt) * 100
  return null
}

/** Hit-rate style (`>=70` good / `>=40` warning / else bad). */
function cacheStyle(pct: number): (s: string) => string {
  if (pct >= 70) return cyan
  if (pct >= 40) return yellow
  return dim
}

export interface StatusSnapshot {
  model: string
  counters: StatusCounters
  /** Seconds the session has been running. */
  elapsedSeconds: number
  /** Optional session title (right side, omitted since deapth has no persistent title yet). */
  title?: string
}

/**
 * Render one status-bar line (adapted from Hermes's segment order, trimmed to the fields deapth has):
 * `◆ model │ ◎ 42.1% │ 1.2K↑ 340↓ 90r/20w Σ3.4K · 2 api · 1m`
 */
export function renderStatusBar(snap: StatusSnapshot, width = 80): string {
  const c = snap.counters
  const segs: string[] = []
  segs.push(`${bold('◆')} ${bold(snap.model)}`)

  const hit = cacheHitRate(c)
  if (hit !== null) {
    const pct = `${hit.toFixed(width >= 76 ? 1 : 0)}%`
    segs.push(cacheStyle(hit)(`◎ ${pct}`))
  }

  // token count segment (↑ input / ↓ output / r cache read / w cache write / Σ total)
  const parts: string[] = [`${formatTokenCount(c.inputTokens)}↑`, `${formatTokenCount(c.outputTokens)}↓`]
  if (c.cacheReadTokens > 0) parts.push(`${formatTokenCount(c.cacheReadTokens)}r`)
  if (c.cacheWriteTokens > 0) parts.push(`${formatTokenCount(c.cacheWriteTokens)}w`)
  segs.push(parts.join(' '))

  const total = totalTokens(c)
  if (total > 0) segs.push(dim(`Σ${formatTokenCount(total)}`))
  if (c.apiCalls > 0) segs.push(dim(`${c.apiCalls} api`))
  segs.push(dim(formatDurationCompact(snap.elapsedSeconds)))

  const sep = width >= 76 ? ' │ ' : ' · '
  let text = segs.join(sep)
  if (snap.title && width >= 76) {
    const right = `${dim(' ─ ')}${snap.title}`
    const widthBudget = width - text.length - right.length
    if (widthBudget > 0) text = text + ' '.repeat(widthBudget) + right
    else text = text + right
  }
  return text
}
