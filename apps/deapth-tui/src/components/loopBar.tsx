import { Box, Text } from '@deapth/ink'
import { useLoopLine } from '../app/loopStatus.js'
/** Show one line of loop status only when the current session has an active/paused loop (session.control); no placeholder when there's no loop. */
export function LoopBar({ cols }: { cols: number }) {
  const line = useLoopLine()
  if (!line) return null
  const text = `${line.glyph} ${line.label} · ${line.detail}`
  return (
    <Box width={Math.max(10, cols)} paddingX={1}>
      <Text dimColor>{text.length > Math.max(8, cols - 4) ? text.slice(0, Math.max(8, cols - 5)) + '…' : text}</Text>
    </Box>
  )
}
