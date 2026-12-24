/**
 * Gradient bold lines: blend multiple brand gradient colors (cyan-blue → blue → purple → magenta → pink) into
 * single-line/multi-char text. Used for input top/bottom lines, the welcome panel border, the final reply divider, etc.,
 * making the lines bolder (━ / ┃) and clearly visible on both light and dark terminals.
 */
import { stringWidth, Text } from '@deapth/ink'
import { mix } from '@deapth/shared/color'
import type { Theme, ThemeColors } from '../theme.js'

export const DEFAULT_RULE_GRADIENT = ['#38BDF8', '#5B8DFF', '#8B7CF6', '#E879F9', '#F472B6'] as const
export const LIGHT_RULE_GRADIENT = ['#0891B2', '#2563EB', '#7C3AED', '#C026D3', '#DB2777'] as const

export function gradientStops(c: ThemeColors): readonly string[] {
  return c.ruleGradient ?? DEFAULT_RULE_GRADIENT
}

/** Normalized position t∈[0,1] → gradient color (multi-stop linear blend). */
export function gradientColorAt(stops: readonly string[], t: number): string {
  if (!stops.length) return '#8B7CF6'
  if (stops.length === 1) return stops[0]!
  const clamped = Math.max(0, Math.min(1, t))
  const scaled = clamped * (stops.length - 1)
  const i = Math.floor(scaled)
  const j = Math.min(i + 1, stops.length - 1)
  const f = scaled - i
  try {
    return mix(stops[i]!, stops[j]!, f)
  } catch {
    return stops[i]!
  }
}

/** Gradient color for column col (0-based) of a line; total is the full line width. */
export function gradientColorForColumn(c: ThemeColors, col: number, total: number): string {
  const denom = Math.max(1, total - 1)
  return gradientColorAt(gradientStops(c), col / denom)
}

interface GradientTextProps {
  text: string
  theme: Pick<Theme, 'color'>
  bold?: boolean
}

/** Per-segment coloring (every 2 chars a segment, avoiding over-fragmentation while keeping a smooth gradient). */
export function GradientText({ text, theme, bold }: GradientTextProps) {
  const chars = [...text]
  const n = Math.max(1, chars.length)
  const chunk = n <= 120 ? 1 : Math.ceil(n / 110)
  const stops = gradientStops(theme.color)
  const parts: Array<{ text: string; color: string }> = []
  for (let i = 0; i < chars.length; i += chunk) {
    const seg = chars.slice(i, i + chunk).join('')
    const t = n > 1 ? i / (n - 1) : 0
    parts.push({ text: seg, color: gradientColorAt(stops, t) })
  }
  return (
    <Text bold={bold}>
      {parts.map((p, i) => (
        <Text color={p.color} bold={bold} key={i}>{p.text}</Text>
      ))}
    </Text>
  )
}

interface GradientRuleProps {
  width: number
  theme: Pick<Theme, 'color'>
  char?: string
  bold?: boolean
}

/** One full-line gradient bold horizontal line (default ━). */
export function GradientRule({ width, theme, char = '━', bold = true }: GradientRuleProps) {
  const cols = Math.max(1, Math.floor(width))
  const text = [...char][0]?.repeat(cols) ?? '━'.repeat(cols)
  return <GradientText text={text} theme={theme} bold={bold} />
}

/** Single-char gradient (for status-bar vertical/short horizontal lines or custom composition). */
export function GradientGlyph({ char, theme, col, total, bold = true }: { char: string; theme: Pick<Theme, 'color'>; col: number; total: number; bold?: boolean }) {
  const color = gradientColorForColumn(theme.color, col, total)
  return <Text bold={bold} color={color}>{char}</Text>
}

interface GradientSegmentProps {
  text: string
  theme: Pick<Theme, 'color'>
  startCol: number
  totalCols: number
  bold?: boolean
}

/** Text segment colored by absolute line column, guaranteeing gradient continuity across segments/labels. */
function GradientSegment({ text, theme, startCol, totalCols, bold }: GradientSegmentProps) {
  const chars = [...text]
  if (!chars.length) return null
  const stops = gradientStops(theme.color)
  const chunk = chars.length <= 160 ? 1 : Math.ceil(chars.length / 120)
  const parts: Array<{ text: string; color: string }> = []
  for (let i = 0; i < chars.length; i += chunk) {
    const seg = chars.slice(i, i + chunk).join('')
    const col = startCol + i
    const t = totalCols > 1 ? col / (totalCols - 1) : 0
    parts.push({ text: seg, color: gradientColorAt(stops, t) })
  }
  return (
    <Text bold={bold}>
      {parts.map((p, i) => (
        <Text bold={bold} color={p.color} key={i}>{p.text}</Text>
      ))}
    </Text>
  )
}

export interface GradientFramedRuleLabel {
  primary: string
  secondary?: string
}

interface GradientFramedRuleProps {
  width: number
  theme: Pick<Theme, 'color'>
  edge?: 'bottom' | 'top'
  /** Label centered inside the top border (e.g. "◆ Deapth Agent  Response"). */
  label?: GradientFramedRuleLabel
  bold?: boolean
}

/**
 * Gradient border line with four small corners (top can embed a centered label):
 *   ┏━━━━━━━━ ◆ Deapth Agent  Response ━━━━━━━━┓
 *   ┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┛
 * Width includes the left and right corners; gradient samples continuously by absolute line column.
 */
export function GradientFramedRule({ width, theme, edge = 'top', label, bold = true }: GradientFramedRuleProps) {
  const total = Math.max(2, Math.floor(width))
  const inner = Math.max(0, total - 2)
  const cornerL = edge === 'top' ? '┏' : '┗'
  const cornerR = edge === 'top' ? '┓' : '┛'

  if (edge === 'top' && label && inner > 0) {
    const primaryW = stringWidth(label.primary)
    const secondaryW = label.secondary ? 2 + stringWidth(label.secondary) : 0
    const labelW = primaryW + secondaryW
    // Label is inset 2 cells from the left corner (auto-tightened when space is short), the rest of the line fills to the right
    if (labelW + 2 <= inner) {
      const left = Math.min(2, Math.max(0, inner - labelW - 2))
      const right = Math.max(0, inner - labelW - 2 - left)
      return (
        <Text bold={bold}>
          <GradientSegment bold={bold} startCol={0} text={cornerL} theme={theme} totalCols={total} />
          <GradientSegment bold={bold} startCol={1} text={'━'.repeat(left)} theme={theme} totalCols={total} />
          {' '}
          <Text bold color={theme.color.primary}>{label.primary}</Text>
          {label.secondary ? (
            <Text bold color={theme.color.muted}>{`  ${label.secondary}`}</Text>
          ) : null}
          {' '}
          <GradientSegment
            bold={bold}
            startCol={1 + left + 1 + labelW + 1}
            text={'━'.repeat(right)}
            theme={theme}
            totalCols={total}
          />
          <GradientSegment bold={bold} startCol={total - 1} text={cornerR} theme={theme} totalCols={total} />
        </Text>
      )
    }
  }

  const line = `${cornerL}${'━'.repeat(inner)}${cornerR}`
  return (
    <Text bold={bold}>
      <GradientSegment bold={bold} startCol={0} text={line} theme={theme} totalCols={total} />
    </Text>
  )
}
