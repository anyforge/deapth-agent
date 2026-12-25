/**
 * Tool-result handling: budgets, truncation, spillover to disk.
 * Adapted from Hermes `tools/results.py`: oversized output spills to a content-hash-named file, leaving only a preview + path pointer in context.
 */

import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Per-tool result budget (default 100k chars). */
export const DEFAULT_RESULT_SIZE_CHARS = 100_000
/** Per-turn result budget (default 200k chars). */
export const TURN_BUDGET_CHARS = 200_000
/** Preview length kept in context from a spillover file (default 2k chars). */
export const DEFAULT_SPILLOVER_PREVIEW_CHARS = 2_000

/** 40% head / 60% tail truncation. */
export function truncateResult(content: string, maxChars = DEFAULT_RESULT_SIZE_CHARS): string {
  if (content.length <= maxChars) return content
  const head = content.slice(0, Math.floor(maxChars * 0.4))
  const tail = content.slice(-Math.floor(maxChars * 0.6))
  return `${head}\n… [截断 ${content.length - maxChars} 字符] …\n${tail}`
}

/** Spillover-to-disk result: returns spilledTo when the full content was written to a file. */
export interface SpilloverOutcome {
  content: string
  spilledTo?: string
}

/**
 * When tool output exceeds the threshold, the full content is written to `<spilloverDir>/<content-hash>.txt` (content-hash named, concurrent writes don't collide, lock-free).
 * Context keeps only a preview + path pointer. Budget/preview length is overridable via config (tool_output.max_result_chars /
 * tool_output.spillover_preview_chars), defaulting to the constants.
 */
export async function maybePersistToolResult(
  content: string,
  spilloverDir: string,
  opts: { resultSizeChars?: number; previewChars?: number } = {},
): Promise<SpilloverOutcome> {
  const resultSize = opts.resultSizeChars ?? DEFAULT_RESULT_SIZE_CHARS
  const previewChars = opts.previewChars ?? DEFAULT_SPILLOVER_PREVIEW_CHARS
  if (content.length <= resultSize) return { content }
  const hash = createHash('sha256').update(content).digest('hex').slice(0, 16)
  const path = join(spilloverDir, `${hash}.txt`)
  await mkdir(spilloverDir, { recursive: true, mode: 0o700 })
  await writeFile(path, content, 'utf8')
  // head + tail preview (Hermes tools/results.py puts a head+tail preview in context)
  const preview = content.length > previewChars * 2
    ? `${content.slice(0, previewChars)}\n… [中间省略 ${content.length - previewChars * 2} 字符] …\n${content.slice(-previewChars)}`
    : content.slice(0, previewChars)
  return {
    content: `${preview}\n… [完整输出已落盘 ${path}，共 ${content.length} 字符] …`,
    spilledTo: path,
  }
}
