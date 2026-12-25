/** Keyboard shortcut combo helpers: canonical strings like "mod+k", "mod+shift+]", "shift+x" (adapted from Hermes keybinds/combo). */
export type OsKind = 'mac' | 'win' | 'linux'

export function detectOs(): OsKind {
  try {
    const p = (document.documentElement.dataset.platform || '').toLowerCase()
    const s = `${p} ${navigator.platform || ''} ${navigator.userAgent || ''}`
    if (/darwin|mac/i.test(s)) return 'mac'
    if (/win/i.test(s)) return 'win'
    return 'linux'
  } catch { return 'linux' }
}

const KEY_LABELS: Record<string, string> = {
  up: '↑', down: '↓', left: '←', right: '→', pageup: 'PageUp', pagedown: 'PageDown',
  enter: 'Enter', escape: 'Esc', space: 'Space', backspace: 'Backspace', delete: 'Delete', tab: 'Tab',
  home: 'Home', end: 'End', insert: 'Insert', ',': ',', '.': '.', '/': '/', '\\': '\\', '[': '[', ']': ']', '-': '-', '=': '=', '`': '`', ';': ';', "'": "'",
}

const MOD_KEYS = new Set(['mod', 'ctrl', 'alt', 'shift'])

/** Canonicalize a combo string ("Cmd+Shift+K" → "mod+shift+k"); returns null when invalid. */
export function normalizeCombo(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const parts = raw.replace(/\s+/g, '').toLowerCase().split('+').filter(Boolean)
  if (!parts.length || parts.length > 5) return null
  const mods: string[] = []
  let key = ''
  for (const p of parts) {
    if (MOD_KEYS.has(p)) { if (!mods.includes(p)) mods.push(p); continue }
    if (key) return null
    key = p
  }
  if (!key) return null
  const keyOk = /^[a-z0-9]$/.test(key) || /^f([1-9]|1[0-2])$/.test(key) || Object.prototype.hasOwnProperty.call(KEY_LABELS, key)
  if (!keyOk) return null
  const ordered = ['mod', 'ctrl', 'alt', 'shift'].filter((m) => mods.includes(m))
  return [...ordered, key].join('+')
}

export function isValidCombo(combo: string): boolean {
  return typeof combo === 'string' && normalizeCombo(combo) === combo
}

/** Display formatting per OS: macOS uses ⌘⌃⌥⇧ without separators; Windows/Linux use Ctrl+Shift+K. */
export function formatCombo(combo: string, os: OsKind): string {
  const mac = os === 'mac'
  const parts = combo.split('+')
  const out: string[] = []
  for (const p of parts) {
    if (p === 'mod') out.push(mac ? '⌘' : 'Ctrl')
    else if (p === 'ctrl') out.push(mac ? '⌃' : 'Ctrl')
    else if (p === 'alt') out.push(mac ? '⌥' : 'Alt')
    else if (p === 'shift') out.push(mac ? '⇧' : 'Shift')
    else {
      const label = KEY_LABELS[p] ?? (p.length === 1 ? p.toUpperCase() : p.charAt(0).toUpperCase() + p.slice(1))
      out.push(label)
    }
  }
  return out.join(mac ? '' : '+')
}

/** Build a canonical combo from a keydown event (uses e.code for physical keys so Option/IME/layout don't break it). */
export function comboFromEvent(e: KeyboardEvent, os: OsKind): string | null {
  if (e.isComposing) return null
  const rawKey = (e.key || '').toLowerCase()
  if (!rawKey || ['control', 'meta', 'alt', 'shift', 'os', 'dead', 'compose', 'unidentified'].includes(rawKey)) return null
  const mac = os === 'mac'
  const mods: string[] = []
  if ((mac && e.metaKey) || (!mac && e.ctrlKey)) mods.push('mod')
  if (mac && e.ctrlKey && !e.metaKey) mods.push('ctrl')
  if (e.altKey) mods.push('alt')
  if (e.shiftKey) mods.push('shift')
  const code = e.code || ''
  let key = ''
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3).toLowerCase()
  else if (/^Digit[0-9]$/.test(code)) key = code.slice(5)
  else if (code === 'Space') key = 'space'
  else if (code === 'Comma') key = ','
  else if (code === 'Period') key = '.'
  else if (code === 'Slash') key = '/'
  else if (code === 'Backslash') key = '\\'
  else if (code === 'BracketLeft') key = '['
  else if (code === 'BracketRight') key = ']'
  else if (code === 'Minus') key = '-'
  else if (code === 'Equal') key = '='
  else if (code === 'Backquote') key = '`'
  else if (code === 'Semicolon') key = ';'
  else if (code === 'Quote') key = "'"
  else if (/^Arrow(Up|Down|Left|Right)$/.test(code)) key = code.slice(5).toLowerCase()
  else if (/^(PageUp|PageDown|Enter|Escape|Backspace|Delete|Tab|Home|End|Insert|F([1-9]|1[0-2]))$/.test(code)) key = code.toLowerCase()
  else if (rawKey.length === 1) key = rawKey === ' ' ? 'space' : rawKey
  if (!key) return null
  const ordered = ['mod', 'ctrl', 'alt', 'shift'].filter((m) => mods.includes(m))
  const out = [...ordered, key].join('+')
  return isValidCombo(out) ? out : null
}
