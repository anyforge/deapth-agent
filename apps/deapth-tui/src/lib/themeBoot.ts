/**
 * The theme boot cache has been removed: no longer read/write `~/.deapth/tui-theme-boot.json`.
 * Dark/light mode, UI theme and code theme all come from config.yaml's `theme` section,
 * read synchronously when the theme.ts module loads (see lib/themeConfig.ts), so the first frame directly
 * uses the configured theme with no disk cache file needed. This file keeps its export for backward-compatible call sites.
 */
import type { Theme } from '../theme.js'

export interface BootTheme {
  background?: string
  mode?: 'dark' | 'light'
  theme: Theme
}

export function readBootTheme(): BootTheme | null {
  return null
}

export function writeBootTheme(_theme: Theme, _background?: string, _mode?: 'dark' | 'light'): void {
  // no-op: theme is fully driven by config.yaml's `theme` section
}

export interface BootSeedResult {
  seededBackground: null | string
  seededPin: boolean
}

export function seedBootEnvironment(_boot: BootTheme | null, _env: NodeJS.ProcessEnv): BootSeedResult {
  return { seededBackground: null, seededPin: false }
}

export function invalidateBootBackground(_env: NodeJS.ProcessEnv = process.env): boolean {
  return false
}

export const bootSeededPin = false
export const bootTheme: Theme | null = null
