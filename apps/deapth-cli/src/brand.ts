/**
 * deapth brand banner (CLI): gradient "DEAPTH" big letters + bilingual tagline +
 * shortcut command recommendations. Uses ANSI truecolor per-segment coloring to simulate a blue-purple gradient (#3B6DF5 → #6C5CE7 → #8B5CF6).
 */

import { accent, bold, cliLogoStops, dim, hex } from './term.ts'

const stops = (): readonly [string, string, string] => cliLogoStops()

// ── gradient sampling (t ∈ [0,1] interpolation across three colors)────────────────────────────────────────

type RGB = [number, number, number]

function parseHex(h: string): RGB {
  const s = h.replace('#', '')
  return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)]
}

function mix(a: RGB, b: RGB, f: number): RGB {
  return [
    Math.round(a[0] + (b[0] - a[0]) * f),
    Math.round(a[1] + (b[1] - a[1]) * f),
    Math.round(a[2] + (b[2] - a[2]) * f),
  ]
}

function colorAt(t: number): RGB {
  const clamped = Math.max(0, Math.min(1, t))
  const palette = stops()
  const scaled = clamped * (palette.length - 1)
  const i = Math.floor(scaled)
  const j = Math.min(i + 1, palette.length - 1)
  return mix(parseHex(palette[i]!), parseHex(palette[j]!), scaled - i)
}

function paintRgb([r, g, b]: RGB, s: string): string {
  return hex(`#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`)(s)
}

/** Per-character horizontal gradient (skip spaces, keep spacing). */
function gradientSpan(s: string): string {
  const chars = [...s]
  const visible = chars.filter((c) => c !== ' ')
  const n = visible.length
  let idx = 0
  let out = ''
  for (const c of chars) {
    if (c === ' ') {
      out += ' '
      continue
    }
    const t = n > 1 ? idx / (n - 1) : 0
    idx += 1
    out += paintRgb(colorAt(t), c)
  }
  return out
}

/** Multi-line block horizontal gradient (per-column sampling, adapted across lines). */
function gradientBlock(lines: readonly string[]): string {
  const maxW = Math.max(...lines.map((l) => [...l].length))
  return lines
    .map((line) => {
      let out = ''
      let i = 0
      for (const c of line) {
        out += c === ' ' ? ' ' : paintRgb(colorAt(maxW > 1 ? i / (maxW - 1) : 0), c)
        i += 1
      }
      return out
    })
    .join('\n')
}

// ── brand content ────────────────────────────────────────────────────────────────

/** "DEAPTH AGENT" ANSI Shadow big letters (horizontal gradient). */
export const WORDMARK_LINES = [
  ' ██████╗ ███████╗ █████╗ ██████╗ ████████╗██╗  ██╗   █████╗  ██████╗ ███████╗███╗   ██╗████████╗',
  ' ██╔══██╗██╔════╝██╔══██╗██╔══██╗╚══██╔══╝██║  ██║   ██╔══██╗██╔════╝ ██╔════╝████╗  ██║╚══██╔══╝',
  ' ██║  ██║█████╗  ███████║██████╔╝   ██║   ███████║   ███████║██║  ███╗█████╗  ██╔██╗ ██║   ██║',
  ' ██║  ██║██╔══╝  ██╔══██║██╔═══╝    ██║   ██╔══██║   ██╔══██║██║   ██║██╔══╝  ██║╚██╗██║   ██║',
  ' ██████╔╝███████╗██║  ██║██║        ██║   ██║  ██║   ██║  ██║╚██████╔╝███████╗██║ ╚████║   ██║',
  ' ╚═════╝ ╚══════╝╚═╝  ╚═╝╚═╝        ╚═╝   ╚═╝  ╚═╝   ╚═╝  ╚═╝ ╚═════╝ ╚══════╝╚═╝  ╚═══╝   ╚═╝',
] as const

export const NAME_LINE = 'Deapth Agent · 深渊智能体'
export const TAGLINE_ZH = '有多少人工就有多少智能'
export const TAGLINE_EN = 'As much human effort, as much intelligence'

/** Common slash-command recommendations (command name + bilingual description). */
export const COMMANDS: ReadonlyArray<readonly [string, string]> = [
  ['/learn', 'learn a reusable skill'],
  ['/compress', 'compact session context'],
  ['/skills', 'list installed skills'],
  ['/sessions', 'list sessions'],
  ['/memory', 'show/append MEMORY'],
  ['/model', 'show provider + model'],
  ['/usage', 'session token usage'],
  ['/cron', 'list cron jobs'],
  ['/approve', 'approve pending'],
  ['/deny', 'deny pending'],
  ['/help', 'show this list'],
] as const

// ── rendering ────────────────────────────────────────────────────────────────────

/** Shortcut command recommendation block (command name highlighted + description dimmed). */
export function renderCommands(): string {
  const lines = ['Commands:']
  for (const [cmd, desc] of COMMANDS) {
    lines.push(`  ${accent(cmd.padEnd(11))}${dim(`  ${desc}`)}`)
  }
  return lines.join('\n')
}

/** Brand banner (big letters + tagline + shortcut commands). */
export function brandBanner(): string {
  return [
    gradientBlock(WORDMARK_LINES),
    '',
    bold(gradientSpan(`  ${NAME_LINE}`)),
    dim(`  ${TAGLINE_ZH}`),
    dim(`  ${TAGLINE_EN}`),
    '',
    renderCommands(),
  ].join('\n')
}
