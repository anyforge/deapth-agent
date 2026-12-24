/** TUI startup/sync read of config.yaml's `theme` section + the user theme directory themes/ (missing/corrupt auto-fallback). */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'

import { DEFAULT_THEME_CONFIG, normalizeThemeConfig, renderBuiltinThemeFile, THEME_PRESET_IDS, type ThemeConfig } from '@deapth/shared/theme-config'

function deapthRoot(): string {
  return process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth')
}

export function themeConfigFilePath(): string {
  return join(deapthRoot(), 'config.yaml')
}

export function themesDirPath(): string {
  return join(deapthRoot(), 'themes')
}

export interface ThemeState {
  config: ThemeConfig
  userThemes: Record<string, unknown>
  warnings: string[]
}

/** Read the user theme directory; a missing directory / corrupt file is skipped with a warning (never throws). */
export function loadUserThemesSync(dir: string = themesDirPath()): { themes: Record<string, unknown>; warnings: string[] } {
  const themes: Record<string, unknown> = {}
  const warnings: string[] = []
  // On first run, materialize the built-in theme templates into themes/ (never overwrite user-edited files; ignore failure, built-ins still work)
  try {
    mkdirSync(dir, { recursive: true })
    for (const name of THEME_PRESET_IDS) {
      const file = join(dir, `${name}.yaml`)
      if (existsSync(file)) continue
      try {
        writeFileSync(file, renderBuiltinThemeFile(name), { encoding: 'utf8', flag: 'wx' })
      } catch {
        // concurrent creation/permission ignored
      }
    }
  } catch {
    // themes directory not writable/deleted: when nothing is readable, fall back to the built-in preset
  }
  let files: string[]
  try {
    files = readdirSync(dir)
  } catch {
    return { themes, warnings }
  }
  for (const file of files) {
    if (!/\.(ya?ml|json)$/i.test(file)) continue
    const name = file.replace(/\.(ya?ml|json)$/i, '').toLowerCase().replace(/[\s_]+/g, '-')
    if (!name) continue
    try {
      const raw = readFileSync(join(dir, file), 'utf8')
      const parsed = file.toLowerCase().endsWith('.json') ? JSON.parse(raw) : parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        themes[name] = parsed
      } else {
        warnings.push(`theme file ${file}: not a mapping; ignored`)
      }
    } catch (e) {
      warnings.push(`theme file ${file}: ${e instanceof Error ? e.message : String(e)}; ignored`)
    }
  }
  return { themes, warnings }
}

export function readThemeStateSync(): ThemeState {
  let config: ThemeConfig = { ...DEFAULT_THEME_CONFIG }
  const warnings: string[] = []
  try {
    const raw = readFileSync(themeConfigFilePath(), 'utf8')
    const parsed = parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const doc = parsed as Record<string, unknown>
      const theme = doc['theme'] && typeof doc['theme'] === 'object' ? (doc['theme'] as Record<string, unknown>) : {}
      const display = doc['display'] && typeof doc['display'] === 'object' ? (doc['display'] as Record<string, unknown>) : {}
      config = normalizeThemeConfig({ ...theme, __display: display })
    }
  } catch {
    // config.yaml missing/corrupt → default theme
  }
  const loaded = loadUserThemesSync()
  warnings.push(...loaded.warnings)
  return { config, userThemes: loaded.themes, warnings }
}

/** Backward-compatible call: return only the theme config. */
export function readThemeConfigSync(): ThemeConfig {
  return readThemeStateSync().config
}
