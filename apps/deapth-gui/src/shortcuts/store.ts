/** Keyboard shortcut overrides: sanitize / merge with defaults / conflicts / config.yaml read-write (desktop.keybinds.overrides). */
import { isValidCombo, normalizeCombo, type OsKind } from './combos'
import { SHORTCUT_ACTIONS, defaultsForAction, getShortcutAction, type ShortcutAction } from './registry'

export type KeybindOverrides = Record<string, string[]>

const MAX_BINDINGS_PER_ACTION = 4

/** Validate an overrides map: known action ids only, canonical combos only, deduped, bounded. */
export function sanitizeOverrides(input: unknown): KeybindOverrides {
  const out: KeybindOverrides = {}
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out
  for (const [id, raw] of Object.entries(input as Record<string, unknown>)) {
    if (!getShortcutAction(id)) continue
    const list = Array.isArray(raw) ? raw : (typeof raw === 'string' ? [raw] : [])
    const clean: string[] = []
    for (const item of list) {
      if (typeof item !== 'string') continue
      const combo = normalizeCombo(item)
      if (!combo || !isValidCombo(combo) || clean.includes(combo)) continue
      clean.push(combo)
      if (clean.length >= MAX_BINDINGS_PER_ACTION) break
    }
    out[id] = clean
  }
  return out
}

/** Effective bindings of an action: override when present (even empty = unbound), else per-OS defaults. */
export function combosForAction(a: ShortcutAction, overrides: KeybindOverrides, os: OsKind): string[] {
  return Object.prototype.hasOwnProperty.call(overrides, a.id) ? (overrides[a.id] ?? []) : defaultsForAction(a, os)
}

/** Action currently owning `combo` other than `actionId` (conflict detection). */
export function findConflict(actionId: string, combo: string, overrides: KeybindOverrides, os: OsKind): ShortcutAction | null {
  for (const a of SHORTCUT_ACTIONS) {
    if (a.id === actionId) continue
    if (combosForAction(a, overrides, os).includes(combo)) return a
  }
  return null
}

export interface KeybindDoc { version: 1; platform: OsKind; overrides: KeybindOverrides }

export function buildExportDoc(overrides: KeybindOverrides, os: OsKind): KeybindDoc {
  return { version: 1, platform: os, overrides: sanitizeOverrides(overrides) }
}

/** Parse an imported JSON doc; returns sanitized overrides + counts of skipped entries. */
export function parseImportDoc(raw: unknown): { overrides: KeybindOverrides; imported: number; skipped: number } {
  let src: unknown = raw
  if (src && typeof src === 'object' && !Array.isArray(src) && 'overrides' in (src as Record<string, unknown>)) src = (src as Record<string, unknown>).overrides
  const overrides = sanitizeOverrides(src)
  let skipped = 0
  if (src && typeof src === 'object' && !Array.isArray(src)) {
    for (const [id, value] of Object.entries(src as Record<string, unknown>)) {
      const clean = sanitizeOverrides({ [id]: value })
      if (!getShortcutAction(id) || !(id in clean) || (clean[id]?.length ?? 0) === 0) skipped += 1
    }
  }
  return { overrides, imported: Object.keys(overrides).length, skipped }
}

/** Gateway RPC surface we need (structural typing avoids importing the concrete client). */
export interface ShortcutRpc { rpc<T = any>(method: string, params?: Record<string, unknown>): Promise<T> }

export async function loadKeybindOverrides(gw: ShortcutRpc): Promise<KeybindOverrides> {
  try {
    const r = await gw.rpc<{ value?: unknown }>('config.get', { key: 'desktop.keybinds.overrides' })
    return sanitizeOverrides(r?.value)
  } catch { return {} }
}

export async function saveKeybindOverrides(gw: ShortcutRpc, overrides: KeybindOverrides): Promise<boolean> {
  const clean = sanitizeOverrides(overrides)
  try {
    await gw.rpc('config.patch', { path: ['desktop', 'keybinds'], value: { overrides: clean } })
    return true
  } catch { return false }
}
