import type { ThemeColors } from './theme.js'
import { LOGO_CELLS as GORILLA_CELLS, LOGO_WIDTH as GORILLA_WIDTH } from './logo.generated.js'

const RICH_RE = /\[(?:bold\s+)?(?:dim\s+)?(#(?:[0-9a-fA-F]{3,8}))\]([\s\S]*?)(\[\/\])/g

export function parseRichMarkup(markup: string): Line[] {
  const lines: Line[] = []

  for (const raw of markup.split('\n')) {
    const trimmed = raw.trimEnd()

    if (!trimmed) {
      lines.push(['', ' '])

      continue
    }

    const matches = [...trimmed.matchAll(RICH_RE)]

    if (!matches.length) {
      lines.push(['', trimmed])

      continue
    }

    let cursor = 0

    for (const m of matches) {
      const before = trimmed.slice(cursor, m.index)

      if (before) {
        lines.push(['', before])
      }

      lines.push([m[1]!, m[2]!])
      cursor = m.index! + m[0].length
    }

    if (cursor < trimmed.length) {
      lines.push(['', trimmed.slice(cursor)])
    }
  }

  return lines
}

// ── display width ──────────────────────────────────────────────────────────
// Before LOGO_ART used box-drawing chars like ╗╝╔╚; `string.length` counts them as 1 column,
// but in CJK/ambiguous terminals they actually occupy 2 columns → each line misaligns and ghosts. Fix in two layers:
//   1) big letters switched to pure ASCII (strictly 1 column per char, no drift on any terminal);
//   2) width switched to a "display width" calculation: wide/full-width code points count 2, combining count 0,
//       everything else (ASCII / block / space) counts 1 —— no longer using `string.length`.

/** Common wide/full-width code point ranges (CJK, fullwidth punctuation, Hangul, etc.), which occupy 2 columns in a terminal. */
const WIDE_RE =
  /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6\u2580\u2584]/
/** combining marks / ZWJ / variation selectors: occupy no column, follow the base character. */
const ZERO_WIDTH_RE = /[\u0300-\u036F\u1AB0-\u1AFF\u1DC0-\u1DFF\u20D0-\u20FF\uFE00-\uFE0F\uFE20-\uFE2F\u200B-\u200D]/

/** Display column count of a string in a terminal (wide=2, combining=0, else=1). */
export function displayWidth(value: string): number {
  let width = 0

  for (const ch of value) {
    if (ZERO_WIDTH_RE.test(ch)) continue
    width += WIDE_RE.test(ch) ? 2 : 1
  }

  return width
}

// DEAPTH AGENT ANSI Shadow big letters (same set as CLI brand.ts WORDMARK_LINES, unified across both UIs).
const LOGO_ART = [
  ' ██████╗ ███████╗ █████╗ ██████╗ ████████╗██╗  ██╗   █████╗  ██████╗ ███████╗███╗   ██╗████████╗',
  ' ██╔══██╗██╔════╝██╔══██╗██╔══██╗╚══██╔══╝██║  ██║   ██╔══██╗██╔════╝ ██╔════╝████╗  ██║╚══██╔══╝',
  ' ██║  ██║█████╗  ███████║██████╔╝   ██║   ███████║   ███████║██║  ███╗█████╗  ██╔██╗ ██║   ██║',
  ' ██║  ██║██╔══╝  ██╔══██║██╔═══╝    ██║   ██╔══██║   ██╔══██║██║   ██║██╔══╝  ██║╚██╗██║   ██║',
  ' ██████╔╝███████╗██║  ██║██║        ██║   ██║  ██║   ██║  ██║╚██████╔╝███████╗██║ ╚████║   ██║',
  ' ╚═════╝ ╚══════╝╚═╝  ╚═╝╚═╝        ╚═╝   ╚═╝  ╚═╝   ╚═╝  ╚═╝ ╚═════╝ ╚══════╝╚═╝  ╚═══╝   ╚═╝',
]

// Pure ASCII triangle (# filled), for SessionPanel's hero track (adapted from Hermes's caduceus glyph).
const HERO_ART = [
  '              #              ',
  '             ###             ',
  '            #####            ',
  '           #######           ',
  '          #########          ',
  '         ###########         ',
  '        #############        ',
  '       ###############       ',
  '      #################      ',
  '     ###################     ',
  '    #####################    ',
  '   #######################   ',
  '  #########################  ',
  ' ########################### ',
  '#############################',
]

const LOGO_GRADIENT = [0, 0, 1, 1, 2, 2] as const
const HERO_GRADIENT = [2, 2, 1, 1, 0, 0, 1, 1, 2, 2, 3, 3, 3, 3, 3] as const

const colorize = (art: string[], gradient: readonly number[], c: ThemeColors): Line[] => {
  // Logo/tagline fixed blue-purple brand gradient (high-contrast stops given by the theme based on light/dark), not following the UI chrome neutral colors
  const p = [c.logoStart, c.logoMid, c.logoEnd, c.logoEnd]

  return art.map((text, i) => [p[gradient[i]!] ?? c.muted, text])
}

export const LOGO_WIDTH = Math.max(...LOGO_ART.map(line => displayWidth(line)))
export const HERO_WIDTH = GORILLA_WIDTH

export const logo = (c: ThemeColors, customLogo?: string): Line[] =>
  customLogo ? parseRichMarkup(customLogo) : colorize(LOGO_ART, LOGO_GRADIENT, c)

/** Gorilla-face half-block glyph (LOGO_CELLS) → ANSI truecolor lines (passed through by ArtLines). */
export function renderGorillaLines(): Line[] {
  return GORILLA_CELLS.map(row => {
    let out = ''
    for (const [glyph, fg, bg] of row) {
      if (glyph === 0) {
        out += ' '
        continue
      }
      const g = glyph === 1 ? '▀' : '▄'
      const fgSeq = fg ? `\x1b[38;2;${fg[0]};${fg[1]};${fg[2]}m` : ''
      const bgSeq = bg ? `\x1b[48;2;${bg[0]};${bg[1]};${bg[2]}m` : '\x1b[49m'
      out += `${fgSeq}${bgSeq}${g}`
    }
    return ['', `${out}\x1b[0m`] as Line
  })
}

export const hero = (c: ThemeColors, customHero?: string): Line[] =>
  customHero ? parseRichMarkup(customHero) : renderGorillaLines()

const ANSI_RE = /\x1b\[[0-9;]*m/g
export const artWidth = (lines: Line[]) => lines.reduce((m, [, t]) => Math.max(m, displayWidth(t.replace(ANSI_RE, ''))), 0)

type Line = [string, string]
