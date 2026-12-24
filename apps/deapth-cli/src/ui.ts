/** CLI display components: boxen panels + unified icon/semantic output (chalk auto-handles color degradation). */
import boxen from 'boxen'
import { bold, dim, green, red, yellow, cyan } from './term.ts'

export type PanelTone = 'info' | 'success' | 'warn' | 'error'

export function panel(content: string, opts: { tone?: PanelTone; title?: string } = {}): string {
  const tone = opts.tone ?? 'info'
  const color = tone === 'success' ? green : tone === 'warn' ? yellow : tone === 'error' ? red : cyan
  return boxen(content, {
    padding: { top: 0, bottom: 0, left: 1, right: 1 },
    borderStyle: 'round',
    borderColor: tone === 'success' ? 'green' : tone === 'warn' ? 'yellow' : tone === 'error' ? 'red' : 'cyan',
    ...(opts.title ? { title: color(bold(opts.title)), titleAlignment: 'left' as const } : {}),
  })
}

export function successLine(text: string): string { return `${green('✓')} ${text}` }
export function warnLine(text: string): string { return `${yellow('•')} ${text}` }
export function errorLine(text: string): string { return `${red('✗')} ${text}` }
export function infoLine(text: string): string { return `${cyan('ℹ')} ${text}` }
export function hintLine(text: string): string { return dim(text) }
export function statusLine(items: Array<{ label: string; value: string; ok?: boolean; warn?: boolean }>): string {
  return items.map((it) => {
    const dot = it.ok ? green('●') : it.warn ? yellow('◐') : dim('○')
    return `${dot} ${bold(it.label)} ${dim(it.value)}`
  }).join('  ')
}
