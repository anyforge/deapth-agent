/** CLI-level i18n singleton: reads `i18n.locale` from ~/.deapth/config.yaml (`DEAPTH_LOCALE` overrides). */

import { createI18n, loadLocale, type I18n } from '@deapth/i18n'
import { configPath } from './config.ts'

let instance: I18n | null = null

function resolve(): I18n {
  if (!instance) instance = createI18n(loadLocale(configPath()))
  return instance
}

/** Synchronous translate (call after lazy init). */
export function t(key: string, params?: Record<string, string | number>): string {
  return resolve().t(key, params)
}

/** Current language (zh|en). */
export function currentLocale(): string {
  return resolve().locale
}

/** Reset the singleton (refresh after `deapth locale <zh|en>`; effective immediately in this process). */
export function reloadI18n(): void {
  instance = createI18n(loadLocale(configPath()))
}
