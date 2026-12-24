import { Box, Text, useInput } from '@deapth/ink'
import { useEffect, useState } from 'react'

interface GwLike { request: (method: string, params?: Record<string, unknown>) => Promise<unknown> }

/** Minimal Plugins Hub: read plugins.manage(list) and display it; Esc/q closes. */
export function PluginsHub({ gw, onClose }: { gw: unknown; maxWidth: number; onClose: () => void; t: unknown }) {
  const [rows, setRows] = useState<Array<Record<string, unknown>> | null>(null)
  const [err, setErr] = useState('')
  useInput((input, key) => {
    if (key.escape || input === 'q' || (key.ctrl && input === 'c')) onClose()
  })
  useEffect(() => {
    let alive = true
    void (gw as GwLike).request('plugins.manage', { action: 'list' })
      .then((raw) => {
        if (!alive) return
        const r = (raw ?? {}) as { result?: { plugins?: Array<Record<string, unknown>> }; plugins?: Array<Record<string, unknown>> }
        const list = r.result?.plugins ?? r.plugins ?? []
        setRows(Array.isArray(list) ? list : [])
      })
      .catch((e) => { if (alive) { setRows([]); setErr(String((e as Error)?.message ?? e)) } })
    return () => { alive = false }
  }, [gw])
  return (
    <Box flexDirection="column" paddingX={1}>
      <Text bold>Plugins</Text>
      {rows === null ? <Text dimColor>Loading…</Text> : (
        rows.length === 0
          ? <Text dimColor>{err || 'No plugins installed.'}</Text>
          : rows.map((p, i) => (
              <Text key={String(p.key ?? i)}>
                {`${String(p.key ?? '?')} · ${String(p.name ?? p.version ?? '')}${p.description ? ` — ${String(p.description).slice(0, 100)}` : ''}`.slice(0, 160)}
              </Text>
            ))
      )}
      <Text dimColor>Esc/q close</Text>
    </Box>
  )
}
