import { Box, Text, useInput } from '@deapth/ink'
import { useEffect, useState } from 'react'

interface GwLike { request: (method: string, params?: Record<string, unknown>) => Promise<unknown> }

interface AgentRow { subagent_id?: string; goal?: string; status?: string; model?: string | null; tool_count?: number; parent_id?: string | null }

/** Minimal agents overlay: read subagent.list and display it; Esc/q closes. */
export function AgentsOverlay({ gw, onClose }: { gw: unknown; initialHistoryIndex: number; onClose: () => void; t: unknown }) {
  const [rows, setRows] = useState<AgentRow[] | null>(null)
  const [err, setErr] = useState('')
  useInput((input, key) => {
    if (key.escape || input === 'q' || (key.ctrl && input === 'c')) onClose()
  })
  useEffect(() => {
    let alive = true
    void (gw as GwLike).request('subagent.list', {})
      .then((raw) => {
        if (!alive) return
        const r = (raw ?? {}) as { result?: { subagents?: AgentRow[] }; subagents?: AgentRow[] }
        const list = r.result?.subagents ?? r.subagents ?? []
        setRows(Array.isArray(list) ? list : [])
      })
      .catch((e) => { if (alive) { setRows([]); setErr(String((e as Error)?.message ?? e)) } })
    return () => { alive = false }
  }, [gw])
  return (
    <Box flexDirection="column" paddingX={1}>
      <Text bold>Agents</Text>
      {rows === null ? <Text dimColor>Loading…</Text> : (
        rows.length === 0
          ? <Text dimColor>{err || 'No subagents.'}</Text>
          : rows.map((a, i) => (
              <Text key={`${a.subagent_id ?? i}`}>
                {`${a.status ?? 'unknown'} · ${a.subagent_id ?? '?'} · ${a.model ?? '-'} · tools ${a.tool_count ?? 0} — ${a.goal ?? ''}`.slice(0, 160)}
              </Text>
            ))
      )}
      <Text dimColor>Esc/q close</Text>
    </Box>
  )
}
