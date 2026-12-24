/** Copy dictionary aggregation: zh/en variants; the key set follows en.ts (zh.ts is type-checked against it). */

import { en } from './locales/en.ts'
import { zh } from './locales/zh.ts'

/** Supported languages. */
export type Locale = 'zh' | 'en'

/** Message key (one-to-one with en.ts keys). */
export type MessageKey = keyof typeof en

/** Parameter interpolation: values for the `{name}` placeholder. */
export type MessageParams = Record<string, string | number>

export const dictionaries: Record<Locale, Record<MessageKey, string>> = { zh, en }
