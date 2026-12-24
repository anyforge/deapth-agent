import { Box, Text, useInput } from '@deapth/ink'
export function PetPicker({ onClose }: { gw: unknown; maxWidth: number; onClose: () => void; t: unknown }) {
  useInput((input, key) => { if (key.escape || input === 'q' || (key.ctrl && input === 'c')) onClose() })
  return (<Box flexDirection="column" paddingX={1}><Text bold>Pets</Text><Text dimColor>Pet companions are not available in Deapth.</Text><Text dimColor>Esc/q close</Text></Box>)
}
