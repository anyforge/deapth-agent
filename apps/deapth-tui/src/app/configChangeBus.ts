/** gateway `config.changed` event → useConfigSync polls immediately, not waiting for the interval. */
const listeners = new Set<() => void>()

export function onConfigChanged(fn: () => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

export function notifyConfigChanged(): void {
  for (const fn of [...listeners]) {
    try { fn() } catch { /* ignore listener errors */ }
  }
}
