/**
 * `deapth --help` grouped help: generated from registry.ts's command registry (single source of truth, avoiding copy drift).
 * Each command/subcommand's detailed help goes through `deapth <cmd> --help` / `deapth <cmd> <sub> --help`.
 */

import { bold, dim, hex } from './term.ts'
import { GLOBAL_OPTIONS, groupedCommands, renderOptions } from './registry.ts'

const _accent = hex('#8B5CF6')

/** Render the `deapth --help` grouped help. */
export function renderHelp(): string {
  const lines: string[] = []
  lines.push(`${bold('deapth')} ${dim('— AI assistant with tool-calling capabilities')}`)
  lines.push('')
  lines.push(dim('Usage:') + '  deapth [command] [args] [options]')
  lines.push(dim('        deapth') + '                       interactive chat (default)')
  lines.push(dim('        deapth run "<prompt>"') + '       one-shot query')
  lines.push(dim('        deapth tui') + '                   launch the terminal UI')
  lines.push('')
  lines.push(_accent(bold('Global options:')))
  lines.push(...renderOptions(GLOBAL_OPTIONS))
  lines.push('')
  for (const group of groupedCommands()) {
    lines.push(_accent(bold(group.name)))
    for (const c of group.commands) {
      const usage = c.usage ? ` ${c.usage}` : ''
      const head = `${bold(c.name)}${dim(usage)}`
      const rawLen = c.name.length + usage.length
      const pad = ' '.repeat(Math.max(2, 34 - rawLen))
      lines.push(`  ${head}${pad}${c.summary}`)
      if (c.subcommands?.length) {
        lines.push(`    ${dim(c.subcommands.map((s) => s.name).join(' | '))}`)
      }
    }
    lines.push('')
  }
  lines.push(dim('For per-command help: deapth <command> --help  (or: deapth <command> <subcommand> --help)'))
  return lines.join('\n') + '\n'
}
