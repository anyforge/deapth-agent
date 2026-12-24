/**
 * Lightweight i18n service (no heavy framework): zh/en bilingual, key→message mapping.
 *
 * - `I18n`: framework-agnostic standalone class, `t(key, params?)` translation + `{name}` parameter interpolation.
 * - `I18nService`: cordis service registered as `ctx.i18n` (kernel entry point for error/notice messages).
 * - `createI18n(locale)`: standalone factory (used directly when CLI/TUI don't boot the kernel).
 * - `loadLocale(configPath?)`: reads the language from config.yaml `i18n.locale`, overridable via `DEAPTH_LOCALE`.
 *
 * Switching: `deapth locale <zh|en>` (or `deapth config set i18n.locale zh|en`),
 * takes effect after restart; `DEAPTH_LOCALE` can force it temporarily.
 */

import { readFileSync, existsSync } from 'node:fs'
import { parse } from 'yaml'
import { Context, Service } from '@deapth/cordis'
import { dictionaries, type Locale, type MessageKey, type MessageParams } from './dict.ts'

export type { Locale, MessageKey, MessageParams } from './dict.ts'

/** Normalize any input to a supported locale (default en). */
export function normalizeLocale(raw: unknown): Locale {
  const s = String(raw ?? '').trim().toLowerCase()
  if (s.startsWith('zh')) return 'zh'
  if (s.startsWith('en')) return 'en'
  return 'en'
}

/** Framework-agnostic translator. */
export class I18n {
  private _locale: Locale

  constructor(locale: Locale = 'en') {
    this._locale = locale
  }

  /** Current language. */
  get locale(): Locale {
    return this._locale
  }

  /** Switch language at runtime (hot-swap, no restart needed). */
  setLocale(locale: string): void {
    this._locale = normalizeLocale(locale)
  }

  /** Translate: `t('cli.unknownCommand', { cmd: 'x' })`. Missing key falls back to en → the raw key. */
  t(key: MessageKey | (string & {}), params?: MessageParams): string {
    const dict = dictionaries[this._locale]
    const template = dict[key as MessageKey] ?? dictionaries.en[key as MessageKey] ?? key
    if (!params) return template
    return template.replace(/\{(\w+)\}/g, (_, name: string) => {
      const v = params[name]
      return v === undefined ? `{${name}}` : String(v)
    })
  }
}

/** Read config.yaml `i18n.locale` (DEAPTH_LOCALE wins), return the normalized language. */
export function loadLocale(configPath?: string, env: NodeJS.ProcessEnv = process.env): Locale {
  const envVal = env.DEAPTH_LOCALE
  if (envVal && envVal.trim() !== '') return normalizeLocale(envVal)
  if (configPath && existsSync(configPath)) {
    try {
      const doc = parse(readFileSync(configPath, 'utf8')) as Record<string, any> | null
      // compatible with v1 flat (i18n.locale / display.language) and v2 grouped (runtime.i18n.locale / runtime.display.language)
      const v = doc?.i18n?.locale ?? doc?.runtime?.i18n?.locale ?? doc?.display?.language ?? doc?.runtime?.display?.language
      if (v !== undefined && v !== null && String(v).trim() !== '') return normalizeLocale(v)
    } catch {
      // config read failure → fall back to default en
    }
  }
  return 'en'
}

/** Standalone factory: get a translator without cordis. */
export function createI18n(locale?: string): I18n {
  return new I18n(normalizeLocale(locale))
}

/** i18n service config. */
export interface I18nServiceConfig {
  /** Initial language (zh|en; default en). */
  locale?: string
}

/** cordis service exposing `ctx.i18n` (kernel message entry point, later wired to kernel errors/notices). */
export class I18nService extends Service {
  private readonly i18n: I18n

  constructor(ctx: Context, config: I18nServiceConfig = {}) {
    super(ctx, 'i18n')
    this.i18n = new I18n(normalizeLocale(config.locale))
  }

  /** Current language. */
  get locale(): Locale {
    return this.i18n.locale
  }

  /** Switch language at runtime (hot-swap). */
  setLocale(locale: string): void {
    this.i18n.setLocale(locale)
  }

  /** Full dictionary for the current language (used by gateway i18n.catalog). */
  catalog(): Record<string, string> {
    return { ...dictionaries[this.i18n.locale] }
  }

  /** Translate (parameter interpolation same as `I18n.t`). */
  t(key: MessageKey | (string & {}), params?: MessageParams): string {
    return this.i18n.t(key, params)
  }
}

export default I18nService

declare module '@deapth/cordis' {
  interface Context {
    i18n: I18nService
  }
}
