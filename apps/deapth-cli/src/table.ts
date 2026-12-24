/** CLI table rendering (cli-table3 layout/heavy borders + CJK-safe wrapping + chalk semantic colors, unified Hermes-style header). */
import Table from 'cli-table3'
import { bold, dim } from './term.ts'

export interface TableColumn {
  header: string
  /** Maximum column width (display width, default 80) */
  maxWidth?: number
  /** Minimum column width (default 3) */
  minWidth?: number
  /** Flex weight (columns > 0 absorb the remaining terminal width; 0 = fixed natural width) */
  weight?: number
  /** Whether wrapping is allowed (default true) */
  wrap?: boolean
  /** Alignment (default left; indexes/numbers use right) */
  align?: 'left' | 'right' | 'center'
  /** Whole-column style (applied per line after wrapping) */
  color?: (text: string) => string
}

export type TableCell = string | number | boolean | null | undefined
export interface RenderTableOptions {
  width?: number
  renderEmpty?: boolean
  footer?: string
}

const ANSI_RE = /\x1b\[[0-9;]*m/g

function charWidth(cp: number): number {
  if (cp === 0) return 0
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0
  if ((cp >= 0x0300 && cp <= 0x036f) || (cp >= 0x1ab0 && cp <= 0x1aff) || (cp >= 0x20d0 && cp <= 0x20ff)) return 0
  if (
    (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe10 && cp <= 0xfe19) || (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) return 2
  return 1
}

export function displayWidth(text: string): number {
  let w = 0
  for (const ch of String(text ?? '').replace(ANSI_RE, '')) w += charWidth(ch.codePointAt(0) ?? 0)
  return w
}

/** Wrap by display width (prefer breaking at spaces; CJK breaks per character; preserve explicit newlines). */
export function wrapText(text: string, width: number): string[] {
  const max = Math.max(1, Math.floor(width))
  const paragraphs = String(text ?? '').split(/\r?\n/)
  const out: string[] = []
  for (const para of paragraphs) {
    if (para === '') { out.push(''); continue }
    const tokens: string[] = []
    for (const part of para.split(/(\s+)/)) {
      if (!part) continue
      if (/^\s+$/.test(part)) { tokens.push(part); continue }
      // Mixed CJK/ASCII segments: CJK breaks per character, ASCII/number runs stay whole words (avoid splitting Claude into Clau/de)
      const pieces = part.match(/[\u1100-\u9fff\uf900-\ufaff\uff00-\uffef]+|[^\u1100-\u9fff\uf900-\ufaff\uff00-\uffef]+/g) ?? [part]
      for (const piece of pieces) {
        if (/^[\u1100-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(piece)) {
          for (const ch of piece) tokens.push(ch)
        } else if (displayWidth(piece) > max) {
          const step = Math.max(1, Math.floor(max / 2))
          for (let i = 0; i < piece.length; i += step) tokens.push(piece.slice(i, i + step))
        } else tokens.push(piece)
      }
    }
    let line = ''
    let lineW = 0
    const push = (): void => { out.push(line.trimEnd()); line = ''; lineW = 0 }
    for (const tok of tokens) {
      const tw = displayWidth(tok)
      if (/^\s+$/.test(tok)) {
        if (lineW === 0) continue
        if (lineW + 1 > max) { push(); continue }
        line += ' '
        lineW += 1
        continue
      }
      if (lineW > 0 && lineW + tw > max) push()
      if (tw > max) {
        let rest = tok
        while (rest.length) {
          const room = max - lineW
          let take = ''
          let used = 0
          for (const ch of rest) {
            const cw = charWidth(ch.codePointAt(0) ?? 0)
            if (used + cw > room) break
            take += ch
            used += cw
          }
          if (!take) { if (lineW > 0) { push(); continue } take = [...rest][0] ?? '' }
          line += take
          lineW += displayWidth(take)
          rest = rest.slice(take.length)
          if (rest.length) push()
        }
        continue
      }
      line += tok
      lineW += tw
    }
    out.push(line.trimEnd())
  }
  return out.length ? out : ['']
}

function dimBorders(line: string): string {
  return line.replace(/[┏┓┃┡┩┳╇┗┛┣┫┷┿┴┬├┤┼│━─]/g, (m) => dim(m))
}

function styleHeaderLine(line: string): string {
  const parts = line.split('│')
  return parts.map((seg, i) => {
    if (i === 0 || i === parts.length - 1) return seg ? dim(seg) : ''
    const core = seg.trim()
    if (!core) return seg
    const leadLen = seg.indexOf(core)
    const lead = leadLen > 0 ? seg.slice(0, leadLen) : ''
    const tail = seg.slice(lead.length + core.length)
    return `${lead}${bold(core)}${tail}`
  }).join(dim('│'))
}

export function renderTable(columns: readonly TableColumn[], rows: readonly (readonly TableCell[])[], opts: RenderTableOptions = {}): string {
  const termWidth = Math.max(50, Math.min(240, opts.width ?? process.stdout.columns ?? 120))
  const n = columns.length
  if (!columns.length) return ''
  const data = rows.map((r) => columns.map((_, i) => r[i] === null || r[i] === undefined ? '' : String(r[i])))
  const headerTexts = columns.map((c) => c.header)
  const widths = columns.map((c, ci) => {
    const min = Math.max(1, c.minWidth ?? 3, Math.min(10, displayWidth(headerTexts[ci]!)))
    const max = Math.max(min, c.maxWidth ?? 80)
    let natural = displayWidth(headerTexts[ci]!)
    for (const row of data) {
      for (const line of String(row[ci] ?? '').split(/\r?\n/)) natural = Math.max(natural, displayWidth(line))
    }
    return Math.max(min, Math.min(max, natural))
  })
  const margin = 3 * n + 1
  const total = (): number => widths.reduce((a, b) => a + b, 0) + margin
  let guard = 0
  while (total() > termWidth && guard++ < 1000) {
    let best = -1
    let bestW = 0
    for (let i = 0; i < n; i++) {
      const min = Math.max(1, columns[i]!.minWidth ?? 3, Math.min(10, displayWidth(headerTexts[i]!)))
      if (columns[i]!.wrap === false) continue
      if (widths[i]! > min && widths[i]! > bestW) { best = i; bestW = widths[i]! }
    }
    if (best < 0) break
    widths[best]! -= 1
  }
  let remaining = termWidth - total()
  if (remaining > 0) {
    const flex = columns.map((c, i) => ({
      i,
      w: (c.weight ?? 0) > 0 ? (c.weight as number) : 0,
      room: Math.max(0, Math.max(columns[i]!.minWidth ?? 3, columns[i]!.maxWidth ?? 80) - widths[i]!),
    })).filter((x) => x.w > 0 && x.room > 0)
    let rguard = 0
    while (remaining > 0 && flex.some((f) => f.room > 0) && rguard++ < 1000) {
      const active = flex.filter((f) => f.room > 0)
      const totalW = active.reduce((a, f) => a + f.w, 0)
      let given = 0
      for (const f of active) {
        const add = Math.max(1, Math.floor(remaining * (f.w / totalW)))
        const inc = Math.min(add, f.room)
        if (inc > 0) { widths[f.i]! += inc; f.room -= inc; given += inc }
      }
      remaining -= given
      if (given === 0) break
    }
  }
  const table = new Table({
    head: headerTexts.map((h, i) => wrapText(h, widths[i]!).join(' ')),
    colWidths: widths.map((w) => w + 2),
    colAligns: columns.map((c) => c.align ?? 'left'),
    wordWrap: false,
    style: { head: [], border: [], compact: false },
    chars: {
      top: '━', 'top-mid': '┳', 'top-left': '┏', 'top-right': '┓',
      bottom: '─', 'bottom-mid': '┴', 'bottom-left': '└', 'bottom-right': '┘',
      left: '│', 'left-mid': '┡', mid: '━', 'mid-mid': '╇', middle: '│',
      right: '│', 'right-mid': '┩',
    },
  })
  if (data.length === 0) {
    if (opts.renderEmpty !== false) table.push(columns.map((_, i) => i === 0 ? '(empty)' : ''))
  } else {
    for (const row of data) {
      table.push(columns.map((c, i) => {
        let text = wrapText(row[i] ?? '', widths[i]!).join('\n')
        if (c.color && text) text = c.color(text)
        return text
      }))
    }
  }
  let raw = ''
  try { raw = table.toString() } catch { raw = '' }
  const lines = raw.split('\n')
  const out: string[] = []
  let stage: 'top' | 'header' | 'body' = 'top'
  let sepSeen = false
  for (const line of lines) {
    if (stage === 'top') {
      out.push(dimBorders(line))
      if (line.startsWith('┏')) stage = 'header'
      continue
    }
    if (line.startsWith('┡')) {
      if (!sepSeen) { out.push(dimBorders(line)); sepSeen = true; stage = 'body' }
      continue
    }
    if (stage === 'header') { out.push(styleHeaderLine(line)); continue }
    out.push(dimBorders(line))
  }
  if (opts.footer) out.push(dim(opts.footer))
  return out.join('\n') + '\n'
}

export function printTable(columns: readonly TableColumn[], rows: readonly (readonly TableCell[])[], opts: RenderTableOptions = {}): void {
  process.stdout.write(renderTable(columns, rows, opts))
}
