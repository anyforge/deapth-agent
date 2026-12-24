/**
 * Unified theme config (the `theme` section of config.yaml) + UI/code theme preset tokens + custom theme resolution.
 *
 * Config dimensions:
 *   mode       light/dark mode: auto / dark / light
 *   preset     UI theme: built-in deapth-aurora / tokyo-night / catppuccin, or
 *              a user theme at ~/.deapth/themes/<name>.yaml (supports extends inheritance)
 *   code_theme code-block theme: dracula (dark=Dracula Classic, light=Alucard)
 *   overrides  inline color overrides: dark/light override UI tokens, code.dark/code.light override code-block tokens
 *
 * This file stays pure-function/pure-data (no node:fs dependency); TUI/CLI each read config.yaml and
 * themes/<name>.yaml then pass them into resolveThemeConfig(), so a deleted themes dir, a corrupt file,
 * or a lost extends all auto-fall back to the default theme deapth-aurora without breaking startup.
 */

export type ThemeMode = 'auto' | 'dark' | 'light'
export type ThemePresetId = 'deapth-aurora' | 'tokyo-night' | 'catppuccin'
export type CodeThemeId = 'dracula'

export interface ThemeOverrides {
  dark?: Partial<UiPalette>
  light?: Partial<UiPalette>
  code?: {
    dark?: Partial<CodePalette>
    light?: Partial<CodePalette>
  }
}

export interface ThemeConfig {
  mode: ThemeMode
  /** Built-in preset name or user theme name (themes/<preset>.yaml). */
  preset: string
  /** Code-block highlight theme; written to config.yaml's `theme.code_theme` (`codeTheme` kept for compat). */
  codeTheme: CodeThemeId
  overrides?: ThemeOverrides
}

export const DEFAULT_THEME_CONFIG: ThemeConfig = {
  mode: 'auto',
  preset: 'deapth-aurora',
  codeTheme: 'dracula'
}

export const DEFAULT_THEME_NAME = 'deapth-aurora'
export const THEME_PRESET_IDS: readonly ThemePresetId[] = ['deapth-aurora', 'tokyo-night', 'catppuccin']
export const CODE_THEME_IDS: readonly CodeThemeId[] = ['dracula']

export interface UiPalette {
  bg: string
  surface: string
  border: string
  text: string
  muted: string
  dim: string
  primary: string
  accent: string
  ok: string
  warn: string
  error: string
  info: string
  /** Selected-row / active-row fill; derived from surface + accent when unset. */
  activeRow?: string
  /** Text selection background; defaults to activeRow. */
  selection?: string
  /** Prompt-symbol foreground; defaults to text. */
  prompt?: string
  /** Optional tokens like the status-bar anomaly (orange). */
  statusBad?: string
  /** Shell `$` prompt color; defaults to info. */
  shellDollar?: string
}

export interface CodePalette {
  bg: string
  fg: string
  border: string
  comment: string
  cyan: string
  green: string
  orange: string
  pink: string
  purple: string
  red: string
  yellow: string
}

/** User theme-file schema (~/.deapth/themes/<name>.yaml). */
export interface ThemeDefinitionFile {
  name?: string
  /** Inherit a built-in preset or another user theme; unset fields fall back to deapth-aurora. */
  extends?: string
  dark?: Partial<UiPalette>
  light?: Partial<UiPalette>
  code?: {
    dark?: Partial<CodePalette>
    light?: Partial<CodePalette>
  }
}

/** The three UI themes (dark/light) share tokens; CLI and TUI use the same values. */
export const UI_THEME_PALETTES: Record<ThemePresetId, { dark: UiPalette; light: UiPalette }> = {
  'deapth-aurora': {
    dark: {
      bg: '#0F1117', surface: '#161A23', border: '#5B6B8F', text: '#E8EAF2', muted: '#98A2B8', dim: '#7C879E',
      primary: '#6D7CFF', accent: '#8B7CF6', ok: '#4CC38A', warn: '#E6B566', error: '#F07178', info: '#6CB6FF',
      activeRow: '#353D66', selection: '#353D66', prompt: '#E8EAFF', statusBad: '#F0A35E', shellDollar: '#6CB6FF'
    },
    light: {
      bg: '#FFFFFF', surface: '#F5F7FC', border: '#8E9DB8', text: '#1B2030', muted: '#5E6A82', dim: '#7A859B',
      primary: '#2B5BD6', accent: '#5145CD', ok: '#1F8A5B', warn: '#9A5B00', error: '#C23B45', info: '#2B6CB0',
      activeRow: '#DDE2F7', selection: '#DDE2F7', prompt: '#1B2030', statusBad: '#A65A00', shellDollar: '#2B6CB0'
    },
  },
  'tokyo-night': {
    dark: {
      bg: '#1A1B26', surface: '#24283B', border: '#5A6488', text: '#C0CAF5', muted: '#7F8AB8', dim: '#565F89',
      primary: '#7AA2F7', accent: '#BB9AF7', ok: '#9ECE6A', warn: '#E0AF68', error: '#F7768E', info: '#7DCFFF',
      activeRow: '#36416B', selection: '#36416B', prompt: '#C0CAF5', statusBad: '#FF9E64', shellDollar: '#7DCFFF'
    },
    light: {
      bg: '#E1E2E7', surface: '#D0D3E2', border: '#7F8BB0', text: '#1A1B26', muted: '#6172A8', dim: '#848CB5',
      primary: '#2E7DE9', accent: '#9854F1', ok: '#587539', warn: '#8C6C3E', error: '#F52A65', info: '#007197',
      activeRow: '#C3CCEA', selection: '#C3CCEA', prompt: '#1A1B26', statusBad: '#9854F1', shellDollar: '#007197'
    },
  },
  catppuccin: {
    dark: {
      bg: '#1E1E2E', surface: '#313244', border: '#5F637D', text: '#CDD6F4', muted: '#A6ADC8', dim: '#7F849C',
      primary: '#89B4FA', accent: '#CBA6F7', ok: '#A6E3A1', warn: '#F9E2AF', error: '#F38BA8', info: '#89DCEB',
      activeRow: '#4C4F69', selection: '#4C4F69', prompt: '#CDD6F4', statusBad: '#FAB387', shellDollar: '#89DCEB'
    },
    light: {
      bg: '#EFF1F5', surface: '#DCE0E8', border: '#9298AB', text: '#4C4F69', muted: '#6C6F85', dim: '#8C8FA1',
      primary: '#1E66F5', accent: '#8839EF', ok: '#40A02B', warn: '#DF8E1D', error: '#D20F39', info: '#209FB5',
      activeRow: '#C6CAD8', selection: '#C6CAD8', prompt: '#4C4F69', statusBad: '#FE640B', shellDollar: '#209FB5'
    },
  },
}

/** The official Dracula code-block palettes (dark=Classic, light=Alucard). */
export const DRACULA_CODE_PALETTES: { dark: CodePalette; light: CodePalette } = {
  dark: {
    bg: '#282A36', fg: '#F8F8F2', border: '#44475A', comment: '#6272A4', cyan: '#8BE9FD',
    green: '#50FA7B', orange: '#FFB86C', pink: '#FF79C6', purple: '#BD93F9', red: '#FF5555', yellow: '#F1FA8C',
  },
  light: {
    bg: '#FFFBEB', fg: '#1F1F1F', border: '#CFCFDE', comment: '#6C664B', cyan: '#036A96',
    green: '#14710A', orange: '#A34D14', pink: '#A3144D', purple: '#644AC9', red: '#CB3A2A', yellow: '#846E15',
  },
}

export const UI_PALETTE_KEYS: readonly (keyof UiPalette)[] = [
  'bg', 'surface', 'border', 'text', 'muted', 'dim', 'primary', 'accent', 'ok', 'warn', 'error', 'info',
  'activeRow', 'selection', 'prompt', 'statusBad', 'shellDollar'
]

export const CODE_PALETTE_KEYS: readonly (keyof CodePalette)[] = [
  'bg', 'fg', 'border', 'comment', 'cyan', 'green', 'orange', 'pink', 'purple', 'red', 'yellow'
]

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
}

/** Color normalization: supports #rgb / #rrggbb, returns null on invalid. */
export function normalizeHexColor(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const v = raw.trim()
  if (/^#[0-9a-fA-F]{6}$/.test(v)) return `#${v.slice(1).toUpperCase()}`
  if (/^#[0-9a-fA-F]{3}$/.test(v)) {
    const h = v.slice(1).toUpperCase()
    return `#${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}`
  }
  return null
}

export function normalizeThemeMode(raw: unknown, legacy?: unknown): ThemeMode {
  for (const v of [raw, legacy]) {
    const s = String(v ?? '').trim().toLowerCase()
    if (s === 'dark' || s === 'light' || s === 'auto') return s
  }
  return 'auto'
}

export function normalizePresetName(raw: unknown): string {
  const s = String(raw ?? '').trim().toLowerCase().replace(/[\s_]+/g, '-')
  return s || DEFAULT_THEME_NAME
}

/** Legacy-call compat: normalize known aliases to a built-in preset (unknown names return null, left to user-theme resolution). */
export function normalizeThemePreset(raw: unknown): ThemePresetId | null {
  const s = normalizePresetName(raw)
  if (s === 'tokyo-night' || s === 'tokyonight' || s === 'tokyo') return 'tokyo-night'
  if (s === 'catppuccin' || s === 'catpuccin') return 'catppuccin'
  if (s === 'deapth-aurora' || s === 'aurora' || s === 'deapth' || s === 'default') return 'deapth-aurora'
  return null
}

export function normalizeCodeTheme(raw: unknown): CodeThemeId {
  const s = String(raw ?? '').trim().toLowerCase()
  if (s === 'dracula' || s === 'alucard') return 'dracula'
  return DEFAULT_THEME_CONFIG.codeTheme
}

function normalizeOverridesPart(raw: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  const obj = asRecord(raw)
  if (Object.keys(obj).length === 0) return undefined
  const out: Record<string, unknown> = {}
  for (const k of keys) {
    if (obj[k] !== undefined) out[k] = obj[k]
  }
  return Object.keys(out).length ? out : undefined
}

export function normalizeThemeOverrides(raw: unknown): ThemeOverrides | undefined {
  const obj = asRecord(raw)
  if (!Object.keys(obj).length) return undefined
  const out: ThemeOverrides = {}
  const dark = normalizeOverridesPart(obj['dark'], UI_PALETTE_KEYS as readonly string[])
  const light = normalizeOverridesPart(obj['light'], UI_PALETTE_KEYS as readonly string[])
  if (dark) out.dark = dark as Partial<UiPalette>
  if (light) out.light = light as Partial<UiPalette>
  const code = asRecord(obj['code'])
  if (Object.keys(code).length) {
    const codeDark = normalizeOverridesPart(code['dark'], CODE_PALETTE_KEYS as readonly string[])
    const codeLight = normalizeOverridesPart(code['light'], CODE_PALETTE_KEYS as readonly string[])
    if (codeDark || codeLight) {
      out.code = {}
      if (codeDark) out.code.dark = codeDark as Partial<CodePalette>
      if (codeLight) out.code.light = codeLight as Partial<CodePalette>
    }
  }
  return Object.keys(out).length ? out : undefined
}

export function normalizeThemeConfig(raw: unknown, legacyMode?: unknown): ThemeConfig {
  const obj = asRecord(raw)
  const display = asRecord(obj['__display'])
  return {
    mode: normalizeThemeMode(obj['mode'], legacyMode ?? display['tui_theme']),
    preset: normalizePresetName(obj['preset'] ?? obj['skin'] ?? display['tui_skin']),
    codeTheme: normalizeCodeTheme(obj['code_theme'] ?? obj['codeTheme']),
    overrides: normalizeThemeOverrides(obj['overrides'])
  }
}

export interface ResolvedTheme {
  /** The actually-active theme name (built-in or user theme name). */
  preset: string
  source: 'builtin' | 'fallback' | 'user'
  ui: { dark: UiPalette; light: UiPalette }
  code: { dark: CodePalette; light: CodePalette }
  warnings: string[]
}

function mergeUiPalette(raw: unknown, base: UiPalette, label: string, warnings: string[]): UiPalette {
  const obj = asRecord(raw)
  const out: UiPalette = { ...base }
  for (const key of UI_PALETTE_KEYS) {
    if (obj[key] === undefined) continue
    const hex = normalizeHexColor(obj[key])
    if (hex) {
      ;(out as unknown as Record<string, string>)[key] = hex
    } else {
      warnings.push(`${label}.${key}: invalid color ${JSON.stringify(obj[key])} (expected #RGB or #RRGGBB); ignored`)
    }
  }
  return out
}

function mergeCodePalette(raw: unknown, base: CodePalette, label: string, warnings: string[]): CodePalette {
  const obj = asRecord(raw)
  const out: CodePalette = { ...base }
  for (const key of CODE_PALETTE_KEYS) {
    if (obj[key] === undefined) continue
    const hex = normalizeHexColor(obj[key])
    if (hex) {
      ;(out as unknown as Record<string, string>)[key] = hex
    } else {
      warnings.push(`${label}.${key}: invalid color ${JSON.stringify(obj[key])} (expected #RGB or #RRGGBB); ignored`)
    }
  }
  return out
}

interface ResolvedCore {
  ui: { dark: UiPalette; light: UiPalette }
  code: { dark: CodePalette; light: CodePalette }
  source: 'builtin' | 'fallback' | 'user'
  name: string
}

function cloneUi(ui: { dark: UiPalette; light: UiPalette }): { dark: UiPalette; light: UiPalette } {
  return { dark: { ...ui.dark }, light: { ...ui.light } }
}

function resolveByName(
  rawName: string,
  userThemes: Record<string, unknown>,
  stack: string[],
  warnings: string[]
): ResolvedCore {
  const name = normalizePresetName(rawName)
  if (stack.includes(name)) {
    warnings.push(`theme extends cycle detected: ${[...stack, name].join(' -> ')}; fallback '${DEFAULT_THEME_NAME}'`)
    const def = UI_THEME_PALETTES[DEFAULT_THEME_NAME]
    return { ui: cloneUi(def), code: { dark: { ...DRACULA_CODE_PALETTES.dark }, light: { ...DRACULA_CODE_PALETTES.light } }, source: 'fallback', name: DEFAULT_THEME_NAME }
  }

  // 1) user theme (~/.deapth/themes/<name>.yaml)
  const rawUser = userThemes[name]
  if (rawUser !== undefined) {
    const obj = asRecord(rawUser)
    const extendsRaw = typeof obj['extends'] === 'string' ? obj['extends'].trim() : ''
    let base: ResolvedCore
    if (extendsRaw) {
      base = resolveByName(extendsRaw, userThemes, [...stack, name], warnings)
    } else {
      // no extends: inherit the same-name built-in theme when it exists (so deleting fields while editing a built-in template still has a fallback),
      // otherwise fall back to deapth-aurora.
      const alias = normalizeThemePreset(name)
      const def = UI_THEME_PALETTES[alias ?? DEFAULT_THEME_NAME]
      base = { ui: cloneUi(def), code: { dark: { ...DRACULA_CODE_PALETTES.dark }, light: { ...DRACULA_CODE_PALETTES.light } }, source: 'builtin', name: alias ?? DEFAULT_THEME_NAME }
    }
    const dark = mergeUiPalette(obj['dark'], base.ui.dark, `theme '${name}'.dark`, warnings)
    const light = mergeUiPalette(obj['light'], base.ui.light, `theme '${name}'.light`, warnings)
    const codeObj = asRecord(obj['code'])
    const codeDark = mergeCodePalette(codeObj['dark'], base.code.dark, `theme '${name}'.code.dark`, warnings)
    const codeLight = mergeCodePalette(codeObj['light'], base.code.light, `theme '${name}'.code.light`, warnings)
    return { ui: { dark, light }, code: { dark: codeDark, light: codeLight }, source: 'user', name }
  }

  // 2) built-in preset
  const alias = normalizeThemePreset(name)
  if (alias) {
    const def = UI_THEME_PALETTES[alias]
    return {
      ui: { dark: { ...def.dark }, light: { ...def.light } },
      code: { dark: { ...DRACULA_CODE_PALETTES.dark }, light: { ...DRACULA_CODE_PALETTES.light } },
      source: 'builtin',
      name: alias
    }
  }

  // 3) not found (themes dir deleted, file missing, name typo) → default-theme fallback
  warnings.push(`theme '${name}' not found (check ~/.deapth/themes/${name}.yaml); fallback to '${DEFAULT_THEME_NAME}'`)
  const def = UI_THEME_PALETTES[DEFAULT_THEME_NAME]
  return { ui: cloneUi(def), code: { dark: { ...DRACULA_CODE_PALETTES.dark }, light: { ...DRACULA_CODE_PALETTES.light } }, source: 'fallback', name: DEFAULT_THEME_NAME }
}

/**
 * Resolve the final active theme: a built-in preset or user theme (with extends support) + config.theme.overrides layered on top.
 * Any missing/corrupt/cyclic case falls back to deapth-aurora, with the reason in warnings.
 */
export function resolveThemeConfig(
  config: Pick<ThemeConfig, 'preset' | 'codeTheme' | 'overrides'>,
  userThemes: Record<string, unknown> = {}
): ResolvedTheme {
  const warnings: string[] = []
  const core = resolveByName(config.preset || DEFAULT_THEME_NAME, userThemes, [], warnings)

  let dark = core.ui.dark
  let light = core.ui.light
  let codeDark = core.code.dark
  let codeLight = core.code.light

  const ov = config.overrides
  if (ov?.dark) dark = mergeUiPalette(ov.dark, dark, 'theme.overrides.dark', warnings)
  if (ov?.light) light = mergeUiPalette(ov.light, light, 'theme.overrides.light', warnings)
  if (ov?.code?.dark) codeDark = mergeCodePalette(ov.code.dark, codeDark, 'theme.overrides.code.dark', warnings)
  if (ov?.code?.light) codeLight = mergeCodePalette(ov.code.light, codeLight, 'theme.overrides.code.light', warnings)

  return {
    preset: core.name,
    source: core.source,
    ui: { dark, light },
    code: { dark: codeDark, light: codeLight },
    warnings
  }
}

/** Validate one user-theme object (for CLI `skin validate` / `theme validate`). */
export function validateThemeDefinition(raw: unknown): { ok: boolean; errors: string[]; warnings: string[] } {
  const errors: string[] = []
  const warnings: string[] = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['theme file must be a YAML mapping'], warnings }
  }
  const obj = raw as Record<string, unknown>
  for (const mode of ['dark', 'light'] as const) {
    const part = obj[mode]
    if (part !== undefined && (typeof part !== 'object' || part === null || Array.isArray(part))) {
      errors.push(`${mode}: must be a mapping`)
      continue
    }
    if (part) {
      for (const [k, v] of Object.entries(part as Record<string, unknown>)) {
        if (!(UI_PALETTE_KEYS as readonly string[]).includes(k)) {
          warnings.push(`${mode}.${k}: unknown token (ignored)`)
        } else if (!normalizeHexColor(v)) {
          errors.push(`${mode}.${k}: invalid color ${JSON.stringify(v)} (expected #RGB or #RRGGBB)`)
        }
      }
    }
  }
  const code = obj['code']
  if (code !== undefined) {
    if (typeof code !== 'object' || code === null || Array.isArray(code)) errors.push('code: must be a mapping')
    else {
      for (const mode of ['dark', 'light'] as const) {
        const part = (code as Record<string, unknown>)[mode]
        if (!part) continue
        for (const [k, v] of Object.entries(part as Record<string, unknown>)) {
          if (!(CODE_PALETTE_KEYS as readonly string[]).includes(k)) warnings.push(`code.${mode}.${k}: unknown token (ignored)`)
          else if (!normalizeHexColor(v)) errors.push(`code.${mode}.${k}: invalid color ${JSON.stringify(v)}`)
        }
      }
    }
  }
  if (!obj['dark'] && !obj['light'] && !obj['extends']) {
    warnings.push('theme defines neither dark/light nor extends; it will fall back to deapth-aurora')
  }
  return { ok: errors.length === 0, errors, warnings }
}

/** Generate an editable YAML template of a built-in theme (written to ~/.deapth/themes/<name>.yaml, for users to recolor directly). */
export function renderBuiltinThemeFile(name: ThemePresetId): string {
  const def = UI_THEME_PALETTES[name]
  const lines: string[] = []
  lines.push(`# Deapth Agent 内置主题模板 / built-in theme template: ${name}`)
  lines.push('# 放在 ~/.deapth/themes/<name>.yaml 即可直接修改；删除该文件/目录会自动重建或回落到内置默认。')
  lines.push('# Put this file under ~/.deapth/themes/<name>.yaml to customize; deleting it/dir falls back to the built-in defaults.')
  lines.push('# 颜色格式 / colors: #RGB or #RRGGBB. 可选字段 / optional tokens: activeRow, selection, prompt, statusBad, shellDollar.')
  lines.push('# 自定义主题可加 extends: deapth-aurora | tokyo-night | catppuccin 或另一个用户主题；preset: "' + name + '"。')
  lines.push('# Custom themes may set extends: <preset-or-theme>; then set config.yaml theme.preset: "' + name + '".')
  lines.push('')
  for (const mode of ['dark', 'light'] as const) {
    lines.push(`${mode}:`)
    for (const key of UI_PALETTE_KEYS) {
      const val = def[mode][key]
      if (val) lines.push(`  ${key}: "${val}"`)
    }
    lines.push('')
  }
  lines.push('# 代码块主题默认使用 Dracula（暗色 Classic / 亮色 Alucard）；可在下面覆盖代码块 token：')
  lines.push('# Code blocks default to Dracula (Classic on dark / Alucard on light); override code tokens below if needed:')
  lines.push('# code:')
  lines.push('#   dark:')
  for (const key of ['bg', 'fg', 'border', 'comment', 'cyan', 'green', 'orange', 'pink', 'purple', 'red', 'yellow'] as const) {
    lines.push(`#     ${key}: "${DRACULA_CODE_PALETTES.dark[key]}"`)
  }
  lines.push('#   light:')
  for (const key of ['bg', 'fg', 'border', 'comment', 'cyan', 'green', 'orange', 'pink', 'purple', 'red', 'yellow'] as const) {
    lines.push(`#     ${key}: "${DRACULA_CODE_PALETTES.light[key]}"`)
  }
  lines.push('')
  return lines.join('\n')
}

function cleanScalar(raw: string): string {
  let v = raw.trim()
  const hash = v.search(/\s+#/)
  if (hash >= 0) v = v.slice(0, hash).trim()
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
  return v.trim()
}

/**
 * Lightweight YAML reader (legacy-call compat; the TUI/CLI main path now uses a full YAML parser).
 * Parses only the top-level `theme:` and `display.tui_theme` scalars.
 */
export function parseThemeConfigYamlText(text: string): ThemeConfig {
  const raw: Record<string, unknown> = {}
  let section = ''
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const top = /^([A-Za-z0-9_-]+):(?:\s*(.*))?$/.exec(line)
    if (top) {
      section = top[1]!
      continue
    }
    const child = /^\s+([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (!child) continue
    const key = child[1]!
    const val = cleanScalar(child[2] ?? '')
    if (section === 'theme') raw[key] = val
    if (section === 'display' && key === 'tui_theme') raw['__legacyMode'] = val
    if (section === 'display' && key === 'tui_skin' && raw['preset'] === undefined) raw['__legacySkin'] = val
  }
  return normalizeThemeConfig(
    { mode: raw['mode'], preset: raw['preset'] ?? raw['__legacySkin'], code_theme: raw['code_theme'] },
    raw['__legacyMode']
  )
}
