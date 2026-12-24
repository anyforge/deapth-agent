import { Box, Text } from '@deapth/ink'
import { useAgentRoster } from '../app/agentRoster.js'
/** Show a one-line entry hint only when this session has active subagents; no placeholder when idle. */
export function LiveAgentsPanel({ cols }: { cols: number }) {
  const roster = useAgentRoster()
  const active = roster.filter(a => a.status === 'running' || a.status === 'queued').length
  // Only occupy a row while something is actually running/queued; finished
  // rosters stay reachable from the Ctrl+T dashboard but do not linger here.
  if (active === 0) return null
  const text = `Agents: ${active} active${roster.length > active ? ` · ${roster.length} total` : ''} · Ctrl+T for dashboard`
  return (
    <Box width={Math.max(10, cols)} paddingX={1}>
      <Text dimColor>{text.length > Math.max(8, cols - 4) ? text.slice(0, Math.max(8, cols - 5)) + '…' : text}</Text>
    </Box>
  )
}
