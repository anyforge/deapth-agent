export interface Grant { url: string; protocols: string[]; profile_id?: string; instance_id?: string }
export interface GatewayEvent { type: string; session_id?: string; seq?: number; payload?: any; replay_epoch?: string }
type Pending = { resolve: (v: any) => void; reject: (e: Error) => void }
export class GatewayClient {
  private ws: WebSocket | null = null
  private nextId = 1
  private pending = new Map<number, Pending>()
  onEvent: (ev: GatewayEvent) => void = () => {}
  onClose: () => void = () => {}
  async connect(grant: Grant): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(grant.url, grant.protocols)
      this.ws = ws
      const timer = setTimeout(() => reject(new Error('gateway connect timeout')), 10_000)
      ws.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('gateway connect error')) }, { once: true })
      ws.addEventListener('message', (ev) => {
        let msg: any
        try { msg = JSON.parse(String(ev.data)) } catch { return }
        if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id)!; this.pending.delete(msg.id)
          if (msg.error) p.reject(new Error(String(msg.error.message ?? 'rpc error'))); else p.resolve(msg.result)
        } else if (msg.method === 'event' && msg.params) this.onEvent(msg.params as GatewayEvent)
      })
      ws.addEventListener('close', () => { this.ws = null; for (const p of this.pending.values()) p.reject(new Error('gateway connection closed')); this.pending.clear(); this.onClose() })
    })
  }
  rpc<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return new Promise((resolve, reject) => {
      const ws = this.ws
      if (!ws || ws.readyState !== WebSocket.OPEN) { reject(new Error('gateway not connected')); return }
      const id = this.nextId++
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`RPC timeout: ${method}`)) }, 60_000)
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v) }, reject: (e) => { clearTimeout(timer); reject(e) } })
      ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
    })
  }
  close(): void { try { this.ws?.close() } catch { /* ignore */ } this.ws = null }
}
