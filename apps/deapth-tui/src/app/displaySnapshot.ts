/** For session resume: write the TUI's full current transcript (all display state including thinking/tools/parallel/usage/sources/fileChanges)
 *   into the session jsonl as a display/snapshot event, so resume rebuilds it verbatim and matches the current conversation rendering. */
import type { Msg } from '../types.js'
import type { GatewayServices } from './interfaces.js'

let latest: Msg[] = []
let timer: ReturnType<typeof setTimeout> | null = null

export function setLatestTranscript(messages: Msg[]): void { latest = messages }
export function getLatestTranscript(): Msg[] { return latest }

function serializable(messages: Msg[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  for (const m of messages) {
    if (!m || m.kind === 'intro') continue
    // Filter out fields that are clearly not serializable (Msgs are plain objects; this defends against unknown extensions)
    try { out.push(JSON.parse(JSON.stringify(m)) as Record<string, unknown>) } catch { /* skip bad row */ }
  }
  // Cap at 300 entries / ~1.5MB to avoid an oversized snapshot event; keep the most recent messages
  let trimmed = out.slice(-300)
  while (trimmed.length > 20 && JSON.stringify(trimmed).length > 1_500_000) trimmed = trimmed.slice(-Math.floor(trimmed.length * 0.8))
  return trimmed
}

/** Debounced snapshot RPC send (consecutive updates in the same session only send the last one). */
export function scheduleDisplaySnapshot(gateway: GatewayServices, sid?: null | string, delayMs = 120): void {
  if (!sid) return
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    timer = null
    const messages = serializable(latest)
    gateway.gw.request('session.display_snapshot', { session_id: sid, messages }).catch(() => { /* best-effort persist */ })
  }, delayMs)
}
