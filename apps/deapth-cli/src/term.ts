/**
 * Terminal rendering helpers: chalk colors (handles TTY/NO_COLOR automatically) + count/byte/duration formatting.
 * The CLI theme and the TUI both read config.yaml's `theme` section (mode auto/dark/light, preset),
 * using the same Deapth Aurora / Tokyo Night / Catppuccin token set; light/dark auto-detected.
 */
import chalk from 'chalk'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parse } from 'yaml'
import {
  DEFAULT_THEME_CONFIG,
  normalizeThemeConfig,
  resolveThemeConfig,
  type ResolvedTheme,
  type ThemeConfig,
  type UiPalette
} from '@deapth/shared/theme-config'
import { configPath, ensureBuiltinThemeFiles } from './config.ts'

const TEXT_RE = /^(?:1|true|yes|on)$/i
const FALSE_RE = /^(?:0|false|no|off)$/i

function loadCliUserThemes(): Record<string, unknown> {
  ensureBuiltinThemeFiles()
  const dir = join(dirname(configPath()), 'themes')
  const themes: Record<string, unknown> = {}
  let files: string[]
  try {
    files = readdirSync(dir)
  } catch {
    return themes
  }
  for (const file of files) {
    if (!/\.(ya?ml|json)$/i.test(file)) continue
    const name = file.replace(/\.(ya?ml|json)$/i, '').toLowerCase().replace(/[\s_]+/g, '-')
    if (!name) continue
    try {
      const raw = readFileSync(join(dir, file), 'utf8')
      const parsed = file.toLowerCase().endsWith('.json') ? JSON.parse(raw) : parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) themes[name] = parsed
    } catch {
      // Skip corrupt user theme files, falling back to the built-in preset via resolveThemeConfig
    }
  }
  return themes
}

function readCliThemeState(): { config: ThemeConfig; resolved: ResolvedTheme; userThemes: Record<string, unknown> } {
  let config: ThemeConfig = { ...DEFAULT_THEME_CONFIG }
  try {
    const parsed = parse(readFileSync(configPath(), 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const doc = parsed as Record<string, unknown>
      const theme = doc['theme'] && typeof doc['theme'] === 'object' ? (doc['theme'] as Record<string, unknown>) : {}
      const display = doc['display'] && typeof doc['display'] === 'object' ? (doc['display'] as Record<string, unknown>) : {}
      config = normalizeThemeConfig({ ...theme, __display: display })
    }
  } catch {
    // Missing/corrupt config → default theme
  }
  const userThemes = loadCliUserThemes()
  return { config, resolved: resolveThemeConfig(config, userThemes), userThemes }
}

function backgroundIsLight(raw: string): boolean | null {
  const v = raw.trim().toLowerCase().replace(/^#/, '')
  if (!/^[0-9a-f]{3}$|^[0-9a-f]{6}$/.test(v)) return null
  const hex = v.length === 3 ? v.split('').map((c) => c + c).join('') : v
  const [r, g, b] = [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)]
  const luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
  return luma >= 0.6
}

/** Light/dark detection priority: explicit env > config.theme.mode > terminal background hints (OSC-11/COLORFGBG/TERM_PROGRAM). */
function detectCliLight(cfg: ThemeConfig): boolean {
  const env = process.env
  const lightFlag = (env.DEAPTH_TUI_LIGHT ?? '').trim()
  if (TEXT_RE.test(lightFlag)) return true
  if (FALSE_RE.test(lightFlag)) return false
  const envTheme = (env.DEAPTH_TUI_THEME ?? '').trim().toLowerCase()
  if (envTheme === 'light') return true
  if (envTheme === 'dark') return false
  if (cfg.mode === 'light') return true
  if (cfg.mode === 'dark') return false
  const bg = backgroundIsLight(env.DEAPTH_TUI_BACKGROUND ?? '')
  if (bg !== null) return bg
  const colorfgbg = (env.COLORFGBG ?? '').trim()
  if (colorfgbg) {
    const last = colorfgbg.split(';').at(-1) ?? ''
    if (/^\d+$/.test(last)) {
      const n = Number(last)
      if (n === 7 || n === 15) return true
      if (n >= 0 && n < 16) return false
    }
  }
  return (env.TERM_PROGRAM ?? '').trim() === 'Apple_Terminal'
}

interface CachedCliTheme {
  light: boolean
  preset: string
  palette: UiPalette
  source: ResolvedTheme['source']
  warnings: string[]
  resolved: ResolvedTheme
}

let cachedTheme: CachedCliTheme | null = null

export function cliTheme(): CachedCliTheme {
  if (cachedTheme) return cachedTheme
  const state = readCliThemeState()
  const light = detectCliLight(state.config)
  const palette = state.resolved.ui[light ? 'light' : 'dark']
  cachedTheme = {
    light,
    preset: state.resolved.preset,
    palette,
    source: state.resolved.source,
    warnings: state.resolved.warnings,
    resolved: state.resolved
  }
  return cachedTheme
}

/** The current CLI theme resolution result (for skin list/validate and other diagnostic commands). */
export function cliThemeState(): { config: ThemeConfig; resolved: ResolvedTheme; userThemes: Record<string, unknown> } {
  return readCliThemeState()
}

const tint = (color: string) => (s: string) => chalk.hex(color)(s)
const t = (key: keyof UiPalette) => tint(cliTheme().palette[key] ?? cliTheme().palette.text)

export const dim = (s: string): string => t('dim')(s)
export const bold = chalk.bold
export const cyan = (s: string): string => t('info')(s)
export const green = (s: string): string => t('ok')(s)
export const red = (s: string): string => t('error')(s)
export const yellow = (s: string): string => t('warn')(s)
export const accent = (s: string): string => t('accent')(s)
export const primary = (s: string): string => t('primary')(s)
export const muted = (s: string): string => t('muted')(s)

/** Logo/tagline blue-purple gradient stops (light blue-purple for dark / deep blue-purple for light, keeping the brand blue-purple). */
export function cliLogoStops(): readonly [string, string, string] {
  return cliTheme().light ? ['#2B5BD6', '#5145CD', '#7C4AD4'] : ['#3B6DF5', '#6C5CE7', '#8B5CF6']
}

/** `#RRGGBB` → truecolor shader (auto-degrades on non-color terminals). */
export function hex(hexColor: string): (s: string) => string {
  return (s: string) => chalk.hex(hexColor)(s)
}

/** Safely coerce unknown to a number (non-finite values fall back to 0). */
export function num(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/** Byte count → human-readable (`1234567 -> '1.2 MB'`; B/KB/MB/GB/TB, whole-number bytes, one decimal otherwise). */
export function formatBytes(n: number | undefined | null): string {
  if (n === undefined || n === null || !Number.isFinite(n)) return '?'
  let size = n
  if (size < 1024) return `${Math.trunc(size)} B`
  for (const unit of ['KB', 'MB', 'GB'] as const) {
    size /= 1024
    if (size < 1024) return `${size.toFixed(1)} ${unit}`
  }
  return `${(size / 1024).toFixed(1)} TB`
}

/** Byte count → human-readable (KB/MB shorthand, `-` when absent). */
export function humanBytes(n: number | undefined): string {
  if (n === undefined) return '-'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

/** Token count → compact (`<1000` as-is; `>=1K/1M/1B` with suffix). */
export function formatTokenCount(value: number): string {
  const abs = Math.abs(Math.trunc(value))
  if (abs < 1000) return String(Math.trunc(value))
  const sign = value < 0 ? '-' : ''
  let threshold = 1
  let suffix = ''
  if (abs >= 1_000_000_000) { threshold = 1_000_000_000; suffix = 'B' }
  else if (abs >= 1_000_000) { threshold = 1_000_000; suffix = 'M' }
  else { threshold = 1000; suffix = 'K' }
  const scaled = abs / threshold
  let text = scaled < 10 ? scaled.toFixed(2) : scaled < 100 ? scaled.toFixed(1) : scaled.toFixed(0)
  if (text.includes('.')) text = text.replace(/0+$/, '').replace(/\.$/, '')
  return `${sign}${text}${suffix}`
}

/** Accumulated output token stream (`↓ 1.2k tok`); empty string for non-positive. */
export function formatTokenFlow(outputTokens: number, arrow = '↓'): string {
  const count = Math.trunc(outputTokens)
  if (count <= 0) return ''
  if (count < 1000) return `${arrow} ${count} tok`
  if (count < 1_000_000) return `${arrow} ${(count / 1000).toFixed(1)}k tok`
  return `${arrow} ${(count / 1_000_000).toFixed(1)}M tok`
}

/** Seconds → compact duration (`45s` / `3m` / `2h 15m` / `1.5d`). */
export function formatDurationCompact(seconds: number): string {
  if (seconds < 60) return `${seconds.toFixed(0)}s`
  const minutes = seconds / 60
  if (minutes < 60) return `${minutes.toFixed(0)}m`
  const hours = minutes / 60
  if (hours < 24) {
    const remainingMin = Math.trunc(minutes % 60)
    return remainingMin ? `${Math.trunc(hours)}h ${remainingMin}m` : `${Math.trunc(hours)}h`
  }
  return `${(hours / 24).toFixed(1)}d`
}

/** Token count → context length (`128000 -> '128K'`, `1048576 -> '1M'`). */
export function formatContextLength(tokens: number): string {
  for (const [unit, div] of [['M', 1_000_000], ['K', 1000]] as const) {
    if (tokens >= div) {
      const val = tokens / div
      const rounded = Math.round(val)
      return Math.abs(val - rounded) < 0.05 ? `${rounded}${unit}` : `${val.toFixed(1)}${unit}`
    }
  }
  return String(tokens)
}

/** Relative time (epoch ms): `just now` / `3m ago` / `2h ago` / `yesterday` / `5d ago` / date. */
export function relativeTime(tsMs: number | undefined | null, nowMs = Date.now()): string {
  if (tsMs === undefined || tsMs === null || !Number.isFinite(tsMs)) return '?'
  const delta = (nowMs - tsMs) / 1000
  if (delta < 60) return 'just now'
  if (delta < 3600) return `${Math.trunc(delta / 60)}m ago`
  if (delta < 86400) return `${Math.trunc(delta / 3600)}h ago`
  if (delta < 172800) return 'yesterday'
  if (delta < 604800) return `${Math.trunc(delta / 86400)}d ago`
  return new Date(tsMs).toISOString().slice(0, 10)
}
