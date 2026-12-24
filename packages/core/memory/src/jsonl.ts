/** JSONL append-only truth layer: append, trailing half-line recovery, incremental read by byte offset, compaction archiving. */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export function appendJsonl(path: string, record: unknown): string {
  mkdirSync(dirname(path), { recursive: true })
  const line = `${JSON.stringify(record)}\n`
  appendFileSync(path, line, 'utf8')
  return line
}

export function appendJsonlLines(path: string, records: readonly unknown[]): void {
  if (!records.length) return
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
}

/** Read all valid lines; a trailing half-line (crash) is ignored and the valid byte offset returned. */
export function readJsonlRecover<T = Record<string, unknown>>(path: string): { records: T[]; validOffset: number } {
  if (!existsSync(path)) return { records: [], validOffset: 0 }
  const buf = readFileSync(path)
  const records: T[] = []
  let offset = 0
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== 0x0a) continue
    const line = buf.subarray(offset, i).toString('utf8').trim()
    const next = i + 1
    if (!line) { offset = next; continue }
    try { records.push(JSON.parse(line) as T); offset = next } catch { break }
  }
  return { records, validOffset: offset }
}

/** Read complete lines from a byte offset (for incremental index sync); a half-line is never consumed. */
export function readJsonlFromOffset<T = Record<string, unknown>>(path: string, offset: number): { records: T[]; nextOffset: number; truncated: boolean } {
  if (!existsSync(path)) return { records: [], nextOffset: 0, truncated: false }
  const size = statSync(path).size
  if (size < offset) return { records: [], nextOffset: 0, truncated: true }
  if (size === offset) return { records: [], nextOffset: offset, truncated: false }
  const buf = readFileSync(path)
  const records: T[] = []
  let pos = offset
  for (let i = offset; i < buf.length; i++) {
    if (buf[i] !== 0x0a) continue
    const line = buf.subarray(pos, i).toString('utf8').trim()
    const next = i + 1
    if (!line) { pos = next; continue }
    try { records.push(JSON.parse(line) as T); pos = next } catch { break }
  }
  return { records, nextOffset: pos, truncated: false }
}

/** Repair a trailing half-line: truncate back to the last complete line (atomic write-back). */
export function repairJsonlTail(path: string): number {
  if (!existsSync(path)) return 0
  const { validOffset } = readJsonlRecover(path)
  const size = statSync(path).size
  if (validOffset < size) writeFileSync(path, readFileSync(path).subarray(0, validOffset))
  return size - validOffset
}

/** compaction: keep lines where keep() is true + append moved-out lines to the archive path; atomically rewrite the source file. */
export function compactJsonl<T>(path: string, archivePath: string, keep: (rec: T) => boolean): { kept: number; archived: number } {
  if (!existsSync(path)) return { kept: 0, archived: 0 }
  const { records } = readJsonlRecover<T>(path)
  const kept: T[] = []
  const archived: T[] = []
  for (const r of records) (keep(r) ? kept : archived).push(r)
  if (!archived.length) return { kept: kept.length, archived: 0 }
  appendJsonlLines(archivePath, archived)
  const tmp = `${path}.compact.tmp`
  writeFileSync(tmp, kept.map((r) => JSON.stringify(r)).join('\n') + (kept.length ? '\n' : ''), 'utf8')
  renameSync(tmp, path)
  return { kept: kept.length, archived: archived.length }
}
