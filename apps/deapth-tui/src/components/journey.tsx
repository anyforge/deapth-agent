import { Box, Text, useInput } from '@deapth/ink'
export function Journey({ onClose }: { gw: unknown; onClose: () => void; t: unknown }) {
  useInput((input, key) => { if (key.escape || input === 'q' || (key.ctrl && input === 'c')) onClose() })
  return (<Box flexDirection="column" paddingX={1}><Text bold>Learning Journey</Text><Text dimColor>Journey timeline is not available in Deapth; use /skills and /memory.</Text><Text dimColor>Esc/q close</Text></Box>)
}
