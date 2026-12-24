import { Box, Link, Text } from '@deapth/ink'
import { compactNumber } from '@deapth/shared/format'
import { useState } from 'react'
import { pathToFileURL } from 'node:url'

import type { Theme } from '../theme.js'

/** First-token latency formatting: ms under 1s, otherwise s. */
function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

/** Total duration formatting: ms / s / m·s. */
function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  const secs = ms / 1000
  if (secs < 60) return `${secs.toFixed(1)}s`
  const mins = Math.floor(secs / 60)
  return `${mins}m${Math.round(secs - mins * 60)}s`
}

/** Reply timestamp: MM-DD HH:mm:ss (local timezone). createdAt is Unix seconds or milliseconds. */
function formatStamp(ts: number): string {
  const d = new Date(ts < 1e12 ? ts * 1000 : ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export interface MessageUsageShape {
  first_token_ms?: number
  input?: number
  output?: number
  cache_read?: number
  cache_write?: number
  duration_ms?: number
  tool_calls?: number
}

/** Additional block after the final reply body (inside the reply divider box, before the bottom `────`):
 *  - web source citations: vertical md list `- [1] url`, collapsed by default, click the title to expand;
 *  - files modified this run: vertical md list `- path`, collapsed by default, click the title to expand. */
export function MessageAttachments({
  t,
  sources,
  files,
  fileChanges
}: {
  t: Theme
  sources?: string[]
  files?: string[]
  fileChanges?: Array<{ path: string; added?: number; deleted?: number; created?: boolean }>
}) {
  const cleanSourceUrl = (raw: string): string => {
    const m = /^https?:\/\/[^\s"'<>`\\]+/i.exec(raw.trim())
    return (m ? m[0] : raw.trim()).replace(/[),.;:!?，。；：！？]+$/u, '')
  }
  const sourceList = [...new Set((sources ?? []).map(cleanSourceUrl).filter(Boolean))]
  type FileEntry = { path: string; added?: number; deleted?: number; created?: boolean }
  const rawFileEntries: FileEntry[] = fileChanges?.length
    ? fileChanges
    : [...new Set(files ?? [])].map((path): FileEntry => ({ path }))
  const seenFilePaths = new Set<string>()
  const fileEntries = rawFileEntries.filter(entry => {
    if (!entry.path || seenFilePaths.has(entry.path)) return false
    seenFilePaths.add(entry.path)
    return true
  })
  const fileList = fileEntries.map(e => e.path)
  // 5 or fewer items expand directly; only more than 5 collapse by default (click the title bar to toggle)
  const [openSources, setOpenSources] = useState(sourceList.length <= 5)
  const [openFiles, setOpenFiles] = useState(fileEntries.length <= 5)

  if (!sourceList.length && !fileList.length) {
    return null
  }

  return (
    <Box flexDirection="column">
      {sourceList.length > 0 && (
        <Box flexDirection="column">
          <Box onClick={() => setOpenSources(v => !v)}>
            <Text color={t.color.muted}>{`${openSources ? '▾' : '▸'} Sources (${sourceList.length})`}</Text>
          </Box>
          {openSources
            ? sourceList.map((url, i) => {
                // consistent with the file list: show only short Markdown-style link text (domain + short path); the full URL is the OSC 8 link target
                let label = url
                try {
                  const u = new URL(url)
                  const host = u.hostname.replace(/^www\./, '')
                  let path = u.pathname === '/' ? '' : u.pathname
                  let query = ''
                  if (u.search) {
                    try { query = decodeURIComponent(u.search) } catch { query = u.search }
                  }
                  let tail = path + query
                  if (tail.length > 28) tail = `${tail.slice(0, 27)}…`
                  label = `${host}${tail}`
                } catch { /* keep raw */ }
                return (
                  <Text key={`${i}-${url}`} wrap="wrap">
                    <Text color={t.color.muted}>{`- [${i + 1}] `}</Text>
                    <Link url={url}>
                      <Text color={t.color.accent} underline>
                        {label}
                      </Text>
                    </Link>
                  </Text>
                )
              })
            : null}
        </Box>
      )}

      {fileList.length > 0 && (
        <Box flexDirection="column">
          <Box onClick={() => setOpenFiles(v => !v)}>
            <Text color={t.color.muted}>{`${openFiles ? '▾' : '▸'} 本次修改的文件清单 (${fileList.length})`}</Text>
          </Box>
          {openFiles
            ? fileEntries.map((entry, i) => {
                const file = entry.path
                // Markdown-link-style local files: the filename is clickable (OSC 8 file:// hyperlink, opened with the default app in the terminal)
                const base = file.split(/[\\/]/).pop() || file
                const dir = file.slice(0, Math.max(0, file.length - base.length)).replace(/[\\/]$/, '')
                const url = file.startsWith('/') || /^[A-Za-z]:[\\/]/.test(file) ? pathToFileURL(file).href : file
                const hasStats = entry.added !== undefined || entry.deleted !== undefined
                return (
                  <Text key={`${i}-${file}`} wrap="wrap">
                    <Text color={t.color.muted}>{`${i + 1}. `}</Text>
                    <Link url={url}>
                      <Text color={t.color.accent} underline>
                        {base}
                      </Text>
                    </Link>
                    {hasStats ? (
                      <>
                        <Text color={t.color.ok}>{` +${entry.added ?? 0}`}</Text>
                        <Text color={t.color.error}>{` -${entry.deleted ?? 0}`}</Text>
                      </>
                    ) : null}
                    {entry.created && !hasStats ? <Text color={t.color.ok}>{' (new)'}</Text> : null}
                    {dir ? <Text color={t.color.muted}>{`  ${dir}`}</Text> : null}
                  </Text>
                )
              })
            : null}
        </Box>
      )}
    </Box>
  )
}

/** usage footnote **below** the final reply divider box: first-token latency + input/output/cache-hit tokens + time/duration/tool count. */
export function MessageUsage({
  t,
  usage,
  createdAt
}: {
  t: Theme
  usage?: MessageUsageShape
  /** reply time (Unix seconds or milliseconds) */
  createdAt?: number
}) {
  if (
    !usage ||
    (usage.first_token_ms === undefined &&
      usage.input === undefined &&
      usage.output === undefined &&
      usage.cache_read === undefined &&
      usage.cache_write === undefined &&
      usage.duration_ms === undefined &&
      usage.tool_calls === undefined)
  ) {
    return null
  }

  const cacheTotal = (usage.cache_read ?? 0) + (usage.cache_write ?? 0)

  return (
    <Box marginTop={1}>
      <Text color={t.color.label}>
        {[
          createdAt !== undefined ? `⏱ ${formatStamp(createdAt)}` : null,
          usage.duration_ms !== undefined ? `took ${formatDuration(usage.duration_ms)}` : null,
          usage.tool_calls !== undefined ? `called ${usage.tool_calls} tools` : null,
          usage.first_token_ms !== undefined ? `first tok ${formatMs(usage.first_token_ms)}` : null,
          `↑ ${compactNumber(usage.input)}`,
          `↓ ${compactNumber(usage.output)}`,
          `cache ${compactNumber(cacheTotal)}`
        ]
          .filter(Boolean)
          .join(' · ')}
      </Text>
    </Box>
  )
}
