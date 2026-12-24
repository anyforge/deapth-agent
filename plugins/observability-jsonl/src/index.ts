import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
interface Api { registerObservabilitySink(s: Record<string, unknown>): () => void }
export function register(api: Api): void {
  const home = () => process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth')
  let ready = false
  api.registerObservabilitySink({
    id: 'jsonl', name: 'Local JSONL observability sink',
    write: (ev: { type: string; sessionId?: string; timestamp: number; payload: Record<string, unknown> }) => {
      if (process.env.DEAPTH_OBS_SINK === '0' || process.env.DEAPTH_OBS_SINK === 'false') return
      try {
        const dir = join(home(), 'logs'); if (!ready) { mkdirSync(dir, { recursive: true }); ready = true }
        const line = JSON.stringify({ ts: new Date(ev.timestamp).toISOString(), type: ev.type, session_id: ev.sessionId, payload: ev.payload })
        appendFileSync(join(dir, 'observability.jsonl'), line + '\n', { encoding: 'utf8', mode: 0o600 })
      } catch { /* sink failure must never affect core */ }
    },
  })
}
