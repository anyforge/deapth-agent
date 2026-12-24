import { Box, Text, useInput } from '@deapth/ink'
import { useEffect, useState } from 'react'
interface GwLike { request: (method: string, params?: Record<string, unknown>) => Promise<unknown> }
export function SkillsHub({ gw, onClose }: { gw: unknown; maxWidth: number; onClose: () => void; t: unknown }) {
  const [rows, setRows] = useState<Array<[string, string[]]> | null>(null)
  const [err, setErr] = useState('')
  useInput((input, key) => { if (key.escape || input === 'q' || (key.ctrl && input === 'c')) onClose() })
  useEffect(() => {
    let alive = true
    void (gw as GwLike).request('skills.manage', { action: 'list' }).then((raw) => {
      if (!alive) return
      const r = (raw ?? {}) as { result?: { skills?: Record<string, string[]> }; skills?: Record<string, string[]> }
      const map = r.result?.skills ?? r.skills ?? {}
      setRows(Object.entries(map).sort(([a], [b]) => a.localeCompare(b)))
    }).catch((e) => { if (alive) { setRows([]); setErr(String((e as Error)?.message ?? e)) } })
    return () => { alive = false }
  }, [gw])
  return (
    <Box flexDirection="column" paddingX={1}>
      <Text bold>Skills</Text>
      {rows === null ? <Text dimColor>Loading…</Text> : rows.length === 0 ? <Text dimColor>{err || 'No skills installed.'}</Text> : rows.slice(0, 16).map(([cat, names]) => <Text key={cat}>{`${cat}: ${names.join(', ')}`.slice(0, 160)}</Text>)}
      <Text dimColor>Esc/q close</Text>
    </Box>
  )
}
