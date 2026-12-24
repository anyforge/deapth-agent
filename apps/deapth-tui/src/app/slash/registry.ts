import { billingCommands } from './commands/billing.js'
import { coreCommands } from './commands/core.js'
import { debugCommands } from './commands/debug.js'
import { opsCommands } from './commands/ops.js'
import { sessionCommands } from './commands/session.js'
import { setupCommands } from './commands/setup.js'
import { wakeCommands } from './commands/wake.js'
import type { SlashCommand } from './types.js'

// /billing runs the topup and subscription handlers (commands/billing.ts); their old bare names
// (/topup, /subscription, /upgrade) are retired, so they are not in this table.
/** Commands explicitly not landed in deapth (proprietary or unsupported by the backend): not registered in the slash table (don't appear in completion or /help). */
const EXCLUDED_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  'billing', // Nous Portal balance/topup
  'topup',
  'subscription',
  'wake', // "Hey Hermes" wake word
  'voice', // voice mode (no backend)
  'pet', // petdex mascot
  'personality', // Hermes persona override
  'fast', // OpenAI Priority Processing
  'journey', // learning journey
  'replay',
  'replay-diff',
  'status', // session.status (unsupported)
  'save', // session.save / export (unsupported)
  'update', // deapth self-update unsupported
  'rollback'
])

export const SLASH_COMMANDS: SlashCommand[] = [
  ...coreCommands,
  ...billingCommands,
  ...sessionCommands,
  ...opsCommands,
  ...wakeCommands,
  ...setupCommands,
  ...debugCommands
].filter(cmd => !EXCLUDED_SLASH_COMMANDS.has(cmd.name))

/** Command names treat `_` and `-` as one character (hyphen is canonical), case-insensitively. */
export const normalizeSlashName = (name: string) => name.toLowerCase().replaceAll('_', '-')

const byName = new Map<string, SlashCommand>(
  SLASH_COMMANDS.flatMap(cmd =>
    [cmd.name, ...(cmd.aliases ?? [])].map(name => [normalizeSlashName(name), cmd] as const)
  )
)

export const findSlashCommand = (name: string) => byName.get(normalizeSlashName(name))

/** Dynamically register (TUI plugin) slash commands; write into byName/SLASH_COMMANDS for completion and /help. */
export function registerDynamicSlashCommand(cmd: SlashCommand): () => void {
  for (const n of [cmd.name, ...(cmd.aliases ?? [])]) byName.set(normalizeSlashName(n), cmd)
  if (!SLASH_COMMANDS.some((c) => c.name === cmd.name)) SLASH_COMMANDS.push(cmd)
  return () => {
    for (const n of [cmd.name, ...(cmd.aliases ?? [])]) byName.delete(normalizeSlashName(n))
    const i = SLASH_COMMANDS.findIndex((c) => c.name === cmd.name)
    if (i >= 0) SLASH_COMMANDS.splice(i, 1)
  }
}

export const dynamicSlashCommands = (): SlashCommand[] => SLASH_COMMANDS
