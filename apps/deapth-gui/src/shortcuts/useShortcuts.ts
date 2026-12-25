import { useEffect, useRef } from 'react'
import { comboFromEvent, type OsKind } from './combos'
import { SHORTCUT_ACTIONS } from './registry'
import { combosForAction, type KeybindOverrides } from './store'

export type ShortcutHandlers = Partial<Record<string, () => void>>

interface Options {
  enabled: boolean
  paused?: boolean
  os: OsKind
  overrides: KeybindOverrides
  handlers: ShortcutHandlers
}

/** Global shortcut dispatcher: one capture-phase keydown listener, overrides → per-OS defaults, input policy like Hermes. */
export function useShortcuts(opts: Options): void {
  const ref = useRef(opts)
  ref.current = opts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const cur = ref.current
      if (!cur.enabled || cur.paused) return
      if (e.repeat || e.isComposing) return
      const target = e.target as HTMLElement | null
      const editable = !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable === true)
      const combo = comboFromEvent(e, cur.os)
      if (!combo) return
      for (const action of SHORTCUT_ACTIONS) {
        const handler = cur.handlers[action.id]
        if (!handler) continue
        if (!combosForAction(action, cur.overrides, cur.os).includes(combo)) continue
        if (editable && !action.allowInInput) continue
        // "/" and Enter focus the composer only from a neutral (body) focus, never from buttons/menus.
        if (action.id === 'composer.focus' && (combo === 'enter' || combo === '/')) {
          const ae = document.activeElement
          if (ae && ae !== document.body) continue
        }
        e.preventDefault()
        e.stopPropagation()
        try { handler() } catch { /* ignore handler errors */ }
        return
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])
}
