import type { TraceEv } from '../model'

export type TraceKind = 'user' | 'reasoning' | 'tool' | 'interim' | 'final' | 'assistant' | 'subagent' | 'workflow' | 'event'

export interface TraceView {
  seq: number
  ts: number
  type: string
  kind: TraceKind
  label: string
  payload: Record<string, any>
}

const KIND_LABELS: Record<'en' | 'zh', Record<TraceKind, string>> = {
  en: { user: 'User input', reasoning: 'Thinking', tool: 'Tool', interim: 'Intermediate reply', final: 'Final reply', assistant: 'Reply', subagent: 'Subagent', workflow: 'Workflow', event: 'Event' },
  zh: { user: '用户输入', reasoning: '思考', tool: '工具', interim: '中间回复', final: '最终回复', assistant: '回复', subagent: '子智能体', workflow: '工作流', event: '事件' },
}
export const traceKindLabel = (k: TraceKind, lang: string = 'en'): string => (KIND_LABELS[lang === 'zh' ? 'zh' : 'en'][k]) ?? KIND_LABELS.en.event

/** Normalize raw gateway events into DSH-style trajectory steps:
 *  user input · thinking · tool (merged) · intermediate reply · final reply. */
export function normalizeTrace(events: TraceEv[]): TraceView[] {
  const out: TraceView[] = []
  let reasoning: TraceView | null = null
  let streamingMsg: TraceView | null = null
  const tools = new Map<string, TraceView>()

  const finishReasoning = () => { reasoning = null }
  const promoteInterim = () => {
    if (streamingMsg) { streamingMsg.kind = 'interim'; streamingMsg.label = '中间回复'; streamingMsg.payload.interim = true; streamingMsg = null }
  }
  const finishStream = () => { streamingMsg = null }
  const push = (v: TraceView) => { out.push(v); return v }
  const findTool = (id: string) => {
    if (id && tools.has(id)) return tools.get(id)!
    for (let i = out.length - 1; i >= 0; i--) { const x = out[i]!; if (x.kind === 'tool' && x.payload.status === 'running') return x }
    return null
  }

  for (const ev of events) {
    const p = (ev.payload ?? {}) as Record<string, any>
    const type = ev.type
    if (type === 'reasoning.delta') {
      promoteInterim()
      const delta = String(p.text ?? p.delta ?? '')
      if (!delta) continue
      if (!reasoning) reasoning = push({ seq: ev.seq, ts: ev.ts || Date.now(), type: 'reasoning', kind: 'reasoning', label: '思考', payload: { text: '', deltas: 0 } })
      reasoning.payload.text = String(reasoning.payload.text || '') + delta
      reasoning.payload.deltas = Number(reasoning.payload.deltas || 0) + 1
      reasoning.ts = ev.ts || reasoning.ts
      continue
    }
    if (type === 'assistant.thinking' || type === 'thinking.start' || type === 'thinking') continue
    if (type === 'tool.start' || type === 'tool.call') {
      finishReasoning(); promoteInterim()
      const id = String(p.id ?? p.tool_call_id ?? `${ev.seq}`)
      const name = String(p.name ?? p.tool ?? 'tool')
      const args = p.arguments ?? p.args ?? ''
      const existing = tools.get(id)
      if (existing) { existing.payload = { ...existing.payload, name, args, status: 'running' }; existing.ts = ev.ts || existing.ts; continue }
      const v = push({ seq: ev.seq, ts: ev.ts || Date.now(), type: 'tool', kind: 'tool', label: `工具 · ${name}`, payload: { id, name, args, status: 'running', startedAt: ev.ts || Date.now() } })
      tools.set(id, v)
      continue
    }
    if (type === 'tool.complete' || type === 'tool.end') {
      finishReasoning(); promoteInterim()
      const id = String(p.id ?? p.tool_call_id ?? p.tool_id ?? '')
      const v = findTool(id)
      const status = p.isError || p.is_error || p.error ? 'error' : 'done'
      const output = typeof p.content === 'string' ? p.content : typeof p.result === 'string' ? p.result : p.content != null ? JSON.stringify(p.content) : p.result != null ? JSON.stringify(p.result) : ''
      const endedAt = ev.ts || Date.now()
      if (v) {
        const started = Number(v.payload.startedAt || v.ts || endedAt)
        v.payload = { ...v.payload, status, output, endedAt, is_error: status === 'error', durationMs: p.duration_s != null ? Number(p.duration_s) * 1000 : Math.max(0, endedAt - started) }
        if (v.payload.name) v.label = `工具 · ${v.payload.name}`
      } else {
        const name = String(p.name ?? p.tool ?? 'tool')
        push({ seq: ev.seq, ts: endedAt, type: 'tool', kind: 'tool', label: `工具 · ${name}`, payload: { id, name, status, output, endedAt, durationMs: p.duration_s != null ? Number(p.duration_s) * 1000 : undefined } })
      }
      continue
    }
    if (type === 'message.start') { finishReasoning(); finishStream(); continue }
    if (type === 'message.delta') {
      finishReasoning()
      const delta = String(p.text ?? p.delta ?? '')
      if (!delta) continue
      if (!streamingMsg) streamingMsg = push({ seq: ev.seq, ts: ev.ts || Date.now(), type: 'assistant', kind: 'assistant', label: '回复', payload: { text: '', streaming: true } })
      streamingMsg.payload.text = String(streamingMsg.payload.text || '') + delta
      streamingMsg.ts = ev.ts || streamingMsg.ts
      continue
    }
    if (type === 'message.complete') {
      finishReasoning()
      const text = String(p.text ?? '')
      if (streamingMsg) {
        streamingMsg.kind = p.status === 'interrupted' ? 'final' : 'final'
        streamingMsg.label = p.status === 'interrupted' ? '最终回复 · interrupted' : '最终回复'
        streamingMsg.payload = { ...streamingMsg.payload, text: text || streamingMsg.payload.text, streaming: false, usage: p.usage, status: p.status }
        streamingMsg = null
      } else if (text || p.status === 'error' || p.status === 'interrupted') {
        push({ seq: ev.seq, ts: ev.ts || Date.now(), type: 'assistant', kind: 'final', label: p.status === 'interrupted' ? '最终回复 · interrupted' : '最终回复', payload: { text, usage: p.usage, status: p.status } })
      }
      continue
    }
    if (type === 'user/message' || type === 'message.user' || type === 'user.message') {
      finishReasoning(); finishStream()
      push({ seq: ev.seq, ts: ev.ts || Date.now(), type: 'user/message', kind: 'user', label: '用户输入', payload: { text: String(p.content ?? p.text ?? '') } })
      continue
    }
    if (type === 'turn_end') { finishReasoning(); finishStream(); continue }
    if (type.startsWith('subagent.')) {
      finishReasoning(); finishStream()
      push({ seq: ev.seq, ts: ev.ts || Date.now(), type, kind: 'subagent', label: `子智能体 · ${type.slice('subagent.'.length)}`, payload: p })
      continue
    }
    if (type.startsWith('workflow.')) {
      finishReasoning(); finishStream()
      push({ seq: ev.seq, ts: ev.ts || Date.now(), type, kind: 'workflow', label: `工作流 · ${type.slice('workflow.'.length)}`, payload: p })
      continue
    }
    // Ignore transport/telemetry/system events (model.stream, notification.clear, sessions.changed, session.usage, ...).
    continue
  }
  return out
}
