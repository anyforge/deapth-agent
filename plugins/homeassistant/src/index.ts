/** Official Home Assistant plugin (aligned with Hermes: platform + 4 tools): REST device/state/service + WebSocket event listening + notification replies. */
import WebSocket from 'ws'

const env = (k: string) => (process.env[k] ?? '').trim()
function cfg() {
  const url = env('HA_URL').replace(/\/+$/, '')
  const token = env('HA_TOKEN')
  const timeout = Math.max(1000, (Number(env('HA_TIMEOUT_SECONDS') || '20') || 20) * 1000)
  return { url, token, timeout, wsUrl: env('HA_WS_URL') || url.replace(/^http/i, 'ws') + '/api/websocket', notifyService: env('HA_NOTIFY_SERVICE') || 'notify.notify' }
}
async function haFetch(method: string, path: string, body?: unknown): Promise<unknown> {
  const c = cfg()
  if (!c.url || !c.token) throw new Error('Home Assistant is not configured: set HA_URL and HA_TOKEN')
  const res = await fetch(`${c.url}${path}`, {
    method,
    headers: { authorization: `Bearer ${c.token}`, 'content-type': 'application/json', accept: 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(c.timeout),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`Home Assistant HTTP ${res.status}: ${text.slice(0, 300)}`)
  if (!text.trim()) return null
  try { return JSON.parse(text) } catch { return text }
}
function compactState(s: any) {
  const a = s?.attributes ?? {}
  return { entity_id: String(s?.entity_id ?? ''), state: String(s?.state ?? ''), friendly_name: a.friendly_name ?? undefined, unit_of_measurement: a.unit_of_measurement ?? undefined, device_class: a.device_class ?? undefined, last_changed: s?.last_changed ?? undefined, last_updated: s?.last_updated ?? undefined }
}

interface AdapterApi {
  registerChannelAdapter(adapter: { name: string; start(onMessage: (msg: Record<string, unknown>) => Promise<void> | void): Promise<void> | void; stop(): Promise<void> | void; send(conversationId: string, content: { text: string; files?: string[] }, msg?: Record<string, unknown>): Promise<void> }): () => void
  registerTool(tool: Record<string, unknown>): () => void
  registerSkill?(skill: { name: string; path: string }): void
}
export function register(api: AdapterApi): void {
  let ws: WebSocket | null = null
  let stopped = false
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let seq = 0
  let onMsg: ((msg: Record<string, unknown>) => Promise<void> | void) | null = null
  const watched = () => env('HA_WATCH_EVENTS').split(',').map((s) => s.trim()).filter(Boolean)

  const connect = (): void => {
    const c = cfg()
    if (!c.url || !c.token || stopped) return
    try {
      const socket = new WebSocket(c.wsUrl, { handshakeTimeout: c.timeout })
      ws = socket
      socket.on('open', () => { /* wait auth_required */ })
      socket.on('message', (raw: Buffer) => {
        let m: any; try { m = JSON.parse(raw.toString()) } catch { return }
        if (m.type === 'auth_required') { socket.send(JSON.stringify({ type: 'auth', access_token: c.token })); return }
        if (m.type === 'auth_invalid') { process.stderr.write('[homeassistant] websocket auth failed; tools still work over REST, event watch disabled\n'); try { socket.close() } catch { /* ignore */ } return }
        if (m.type === 'auth_ok') {
          seq += 1
          const events = watched()
          socket.send(JSON.stringify({ id: seq, type: 'subscribe_events', ...(events.length === 1 ? { event_type: events[0] } : {}) }))
          return
        }
        if (m.type === 'event' && m.event) {
          const et = String(m.event.event_type ?? 'event')
          if (watched().length && !watched().includes(et)) return
          const data = m.event.data ?? {}
          onMsg?.({
            channel: 'homeassistant', conversationId: `ha:${et}`, conversationType: 'group', messageId: String(m.event.time_fired ?? Date.now()),
            senderId: 'homeassistant', text: `Home Assistant event ${et}: ${JSON.stringify(data).slice(0, 4000)}`, raw: m.event,
          })?.catch?.(() => {})
        }
      })
      socket.on('error', (e) => { process.stderr.write(`[homeassistant] websocket error: ${(e as Error)?.message ?? e}\n`) })
      socket.on('close', () => { if (!stopped) { reconnectTimer = setTimeout(connect, 5000); reconnectTimer.unref?.() } })
    } catch (e) { process.stderr.write(`[homeassistant] websocket connect failed: ${(e as Error)?.message ?? e}\n`) }
  }

  const adapter = {
    name: 'homeassistant',
    start(onMessage: (msg: Record<string, unknown>) => Promise<void> | void) {
      onMsg = onMessage
      stopped = false
      const c = cfg()
      if (!c.url || !c.token) return // idle until configured
      if (watched().length || env('HA_WATCH_EVENT_BUS') === '1') connect()
    },
    stop() { stopped = true; if (reconnectTimer) clearTimeout(reconnectTimer); try { ws?.close() } catch { /* ignore */ } ws = null },
    async send(conversationId: string, content: { text: string }) {
      const c = cfg()
      const [domain, service] = c.notifyService.split('.')
      const title = conversationId.startsWith('ha:') ? `Deapth (${conversationId.slice(3)})` : 'Deapth Agent'
      await haFetch('POST', `/api/services/${encodeURIComponent(domain || 'notify')}/${encodeURIComponent(service || 'notify')}`, { title, message: String(content.text ?? '') })
    },
  }
  api.registerChannelAdapter(adapter)

  const tool = (name: string, description: string, parameters: Record<string, unknown>, execute: (args: Record<string, unknown>) => Promise<unknown>) => {
    api.registerTool({ name, description, parameters, execute: async (args: unknown) => { try { return await execute((args ?? {}) as Record<string, unknown>) } catch (e) { return { success: false, error: String((e as Error)?.message ?? e) } } } })
  }
  tool('ha_list_entities', 'List Home Assistant entities with compact state. Optional domain filter (light/switch/sensor/climate/...).', {
    type: 'object', properties: { domain: { type: 'string', description: 'Optional domain filter (e.g. light, switch, sensor).' }, limit: { type: 'integer', default: 100, description: 'Maximum entities to return (default 100, max 500).' } },
  }, async (a) => {
    const states = await haFetch('GET', '/api/states') as any[]
    const rows = (Array.isArray(states) ? states : []).filter((s) => { if (!a.domain) return true; const d = String(s?.entity_id ?? '').split('.')[0]; return d === String(a.domain) }).slice(0, Math.max(1, Math.min(500, Number(a.limit ?? 100) || 100))).map(compactState)
    return { success: true, count: rows.length, entities: rows }
  })
  tool('ha_get_state', 'Get the full state and attributes of one Home Assistant entity.', {
    type: 'object', properties: { entity_id: { type: 'string', description: 'Home Assistant entity id (e.g. light.kitchen).' } }, required: ['entity_id'],
  }, async (a) => {
    const id = String(a.entity_id ?? '').trim(); if (!id) throw new Error('entity_id is required')
    const s = await haFetch('GET', `/api/states/${encodeURIComponent(id)}`) as any
    return { success: true, entity: { ...compactState(s), attributes: s?.attributes ?? {} } }
  })
  tool('ha_list_services', 'List Home Assistant service domains and services (optionally filter by domain).', {
    type: 'object', properties: { domain: { type: 'string', description: 'Optional service domain filter.' } },
  }, async (a) => {
    const data = await haFetch('GET', '/api/services') as any[]
    const out = (Array.isArray(data) ? data : []).filter((d) => !a.domain || String(d?.domain) === String(a.domain)).map((d) => ({ domain: String(d?.domain ?? ''), services: Object.keys(d?.services ?? {}).sort() }))
    return { success: true, domains: out }
  })
  tool('ha_call_service', 'Call a Home Assistant service (e.g. light.turn_on, switch.toggle, climate.set_temperature). Mutating operation.', {
    type: 'object', properties: { domain: { type: 'string', description: 'Service domain (e.g. light).' }, service: { type: 'string', description: 'Service name (e.g. turn_on).' }, entity_id: { type: 'string', description: 'Optional target entity id.' }, data: { type: 'object', additionalProperties: true, description: 'Optional service call data/attributes.' } }, required: ['domain', 'service'],
  }, async (a) => {
    if (env('HA_ALLOW_SERVICE_CALLS') === '0') return { success: false, error: 'ha_call_service disabled by HA_ALLOW_SERVICE_CALLS=0' }
    const domain = String(a.domain ?? '').trim(); const service = String(a.service ?? '').trim()
    if (!domain || !service) throw new Error('domain and service are required')
    const body: Record<string, unknown> = { ...((a.data && typeof a.data === 'object' ? a.data : {}) as Record<string, unknown>) }
    if (a.entity_id) body.entity_id = a.entity_id
    const result = await haFetch('POST', `/api/services/${encodeURIComponent(domain)}/${encodeURIComponent(service)}`, body)
    return { success: true, domain, service, result }
  })
  // Official workflow skill
  try {
    api.registerSkill?.({ name: 'homeassistant', path: new URL('../skills/homeassistant', import.meta.url).pathname })
  } catch { /* ignore */ }
}
