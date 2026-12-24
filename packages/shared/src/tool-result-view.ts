/**
 * TUI tool-result display formatting (Phase 3.5).
 * execute_code's JSON result is turned into a readable summary in the detail block: status / nested tool calls / concurrency / spill path / output / hint.
 * Other tools keep their original result_text unchanged.
 */
export interface ToolResultDisplay {
  summary?: string
  text?: string
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined
}

export function formatToolResultForDisplay(name: string, resultText: string | undefined, value?: unknown): ToolResultDisplay | null {
  if (name !== 'execute_code') {
    if (value === undefined || resultText) return null
    const fv = formatToolResultValue(value)
    return fv ? { summary: name, text: fv.json } : null
  }
  if (!resultText) return null
  let parsed: unknown
  try { parsed = JSON.parse(resultText.trim()) } catch { return null }
  if (!parsed || typeof parsed !== 'object') return null
  const data = parsed as Record<string, unknown>
  if (typeof data.status !== 'string') return null

  const status = data.status
  const duration = num(data.duration_seconds)
  const calls = num(data.tool_calls_made) ?? 0
  const maxParallel = num(data.max_parallel_tool_calls) ?? 0
  const lines: string[] = []

  const headParts: string[] = [status]
  if (duration !== undefined) headParts.push(`${duration.toFixed(2)}s`)
  if (calls > 0) headParts.push(`${calls} nested call${calls === 1 ? '' : 's'}`)
  if (maxParallel > 1) headParts.push(`concurrency ${maxParallel}`)
  if (data.kernel_state_lost === true) headParts.push('state lost')
  else if (data.kernel_reset === true) headParts.push('kernel reset')
  else if (data.kernel_reused === true) headParts.push('kernel reused')
  if (data.kernel_fallback === true) headParts.push('one-shot fallback')
  lines.push(headParts.join(' · '))

  const spillPath = str(data.stdout_spill_path)
  if (spillPath) {
    const omitted = num(data.stdout_bytes_omitted)
    lines.push(`spill: ${spillPath}${omitted !== undefined && omitted > 0 ? ` (+${omitted} bytes omitted inline)` : ''}`)
  }

  const log = Array.isArray(data.tool_call_log) ? data.tool_call_log : []
  if (log.length > 0) {
    lines.push('nested calls:')
    const shown = log.slice(0, 10)
    for (const item of shown) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const tool = str(rec.tool) ?? 'tool'
      const ok = rec.ok === true
      const ms = num(rec.duration_ms)
      lines.push(`  ↳ ${tool} ${ok ? '✓' : '✗'}${ms !== undefined ? ` ${ms}ms` : ''}`)
    }
    if (log.length > shown.length) lines.push(`  … +${log.length - shown.length} more`)
  } else if (calls > 0) {
    lines.push(`nested calls: ${calls} (per-call log unavailable)`)
  }

  const error = str(data.error)
  if (error) lines.push(`error: ${error}`)
  const hint = str(data.hint)
  if (hint) lines.push(`hint: ${hint}`)
  const warning = str(data.warning)
  if (warning && !spillPath) lines.push(`warning: ${warning}`)

  const output = typeof data.output === 'string' ? data.output.replace(/\s+$/, '') : ''
  if (output) {
    lines.push('output:')
    lines.push(output.length > 8000 ? `${output.slice(0, 8000)}\n… [output preview truncated in TUI; see spill path above if present]` : output)
  } else {
    lines.push('output: (empty)')
  }

  const summaryParts: string[] = []
  if (calls > 0) summaryParts.push(`${calls} nested call${calls === 1 ? '' : 's'}`)
  if (spillPath) summaryParts.push('full output saved')
  if (maxParallel > 1) summaryParts.push(`∥ ${maxParallel}`)
  if (status !== 'success') summaryParts.push(status === 'timeout' ? 'timeout' : 'error')
  const summary = summaryParts.join(' · ') || (status === 'success' ? 'ok' : status)
  return { summary, text: lines.join('\n') }
}

/** Shared by GUI/TUI: a safe JSON preview of a structured ToolResult.value (the caller has already redacted/capped it). */
export function formatToolResultValue(value: unknown, maxChars = 8000): { json: string; truncated: boolean } | null {
  if (value === undefined) return null
  try {
    const json = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
    if (!json) return null
    return json.length > maxChars ? { json: `${json.slice(0, maxChars)}\n… [value truncated]`, truncated: true } : { json, truncated: false }
  } catch { return null }
}
