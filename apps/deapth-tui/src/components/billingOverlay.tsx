import { Box, Text, useInput } from '@deapth/ink'
export function BillingOverlay({ onClose }: { onClose: () => void; onPatch: unknown; overlay: unknown; t: unknown }) {
  useInput((input, key) => { if (key.escape || input === 'q' || (key.ctrl && input === 'c')) onClose() })
  return (<Box flexDirection="column" paddingX={1}><Text bold>Billing</Text><Text dimColor>Billing is not supported by the Deapth runtime (configure provider API keys in ~/.deapth/.env or environment variables).</Text><Text dimColor>Esc/q close</Text></Box>)
}
