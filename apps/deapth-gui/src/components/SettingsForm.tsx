import { useEffect, useMemo, useState } from 'react'

export type SettingFieldType = 'bool' | 'number' | 'text' | 'textarea' | 'select' | 'csv'
export interface SettingField {
  path: string
  label: string
  help?: string
  type: SettingFieldType
  placeholder?: string
  options?: Array<{ value: string; label: string }>
  min?: number
  max?: number
  step?: number
  defaultValue?: unknown
  wide?: boolean
}

export function getConfigPath(obj: any, path: string): any {
  let cur = obj
  for (const seg of path.split('.')) { if (cur == null || typeof cur !== 'object') return undefined; cur = cur[seg] }
  return cur
}

function initialDraft(config: any, f: SettingField): any {
  const raw = getConfigPath(config, f.path)
  const v = raw === undefined || raw === null ? f.defaultValue : raw
  if (f.type === 'bool') return Boolean(v)
  if (f.type === 'csv') return Array.isArray(v) ? v.join(', ') : String(v ?? '')
  if (f.type === 'number') return v === undefined || v === null ? '' : String(v)
  return String(v ?? '')
}

function toPatchValue(f: SettingField, draft: any): any {
  if (f.type === 'bool') return Boolean(draft)
  if (f.type === 'number') { const n = Number(draft); return Number.isFinite(n) ? n : (f.defaultValue ?? 0) }
  if (f.type === 'csv') return String(draft).split(',').map(s => s.trim()).filter(Boolean)
  return String(draft)
}

export function SettingsForm({ title, description, fields, config, onApply, note }: {
  title?: string
  description?: string
  fields: SettingField[]
  config: any
  onApply: (patch: Record<string, any>) => Promise<void> | void
  note?: string
}) {
  const [drafts, setDrafts] = useState<Record<string, any>>({})
  const [saving, setSaving] = useState(false)
  const [msg, setMsg] = useState('')

  useEffect(() => {
    const next: Record<string, any> = {}
    for (const f of fields) next[f.path] = initialDraft(config, f)
    setDrafts(next); setMsg('')
  }, [config])

  const changed: Record<string, any> = useMemo(() => {
    const out: Record<string, any> = {}
    for (const f of fields) {
      const cur = toPatchValue(f, drafts[f.path])
      const baseRaw = getConfigPath(config, f.path)
      const base = baseRaw === undefined || baseRaw === null ? f.defaultValue : baseRaw
      const normBase = f.type === 'bool' ? Boolean(base) : f.type === 'csv' ? (Array.isArray(base) ? base : String(base ?? '').split(',').map(s => s.trim()).filter(Boolean)) : f.type === 'number' ? Number(base ?? 0) : String(base ?? '')
      if (JSON.stringify(cur) !== JSON.stringify(normBase)) out[f.path] = cur
    }
    return out
  }, [drafts, config, fields])

  const dirty = Object.keys(changed).length > 0
  const save = async () => {
    if (!dirty || saving) return
    setSaving(true); setMsg('')
    try { await onApply(changed); setMsg('Saved') } catch (e) { setMsg(String((e as Error)?.message ?? e)) } finally { setSaving(false) }
  }
  const reset = () => { const next: Record<string, any> = {}; for (const f of fields) next[f.path] = initialDraft(config, f); setDrafts(next); setMsg('') }
  const set = (path: string, value: any) => setDrafts(prev => ({ ...prev, [path]: value }))

  return <section className="wb-panel">
    {(title || description) && <div className="wb-panel-head"><div>{title && <div className="wb-panel-title">{title}</div>}{description && <div className="wb-panel-desc">{description}</div>}</div></div>}
    <div className="wb-form-grid">
      {fields.map(f => <div className={`wb-field ${f.wide || f.type === 'textarea' || f.type === 'csv' ? 'wide' : ''}`} key={f.path}>
        <div className="wb-field-head"><label className="wb-field-label">{f.label}</label>{f.help && <span className="wb-field-help">{f.help}</span>}</div>
        {f.type === 'bool' ? <div className="seg wb-seg">
          <button className={!drafts[f.path] ? 'on' : ''} onClick={() => set(f.path, false)}>Off</button>
          <button className={drafts[f.path] ? 'on' : ''} onClick={() => set(f.path, true)}>On</button>
        </div>
        : f.type === 'select' ? <select className="clarify-input wb-select" value={drafts[f.path] ?? ''} onChange={e => set(f.path, e.target.value)}>
          {(f.options ?? []).map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
        : f.type === 'textarea' ? <textarea className="clarify-input wb-textarea" rows={3} placeholder={f.placeholder} value={drafts[f.path] ?? ''} onChange={e => set(f.path, e.target.value)} spellCheck={false} />
        : f.type === 'number' ? <input className="clarify-input" type="number" min={f.min} max={f.max} step={f.step} placeholder={f.placeholder} value={drafts[f.path] ?? ''} onChange={e => set(f.path, e.target.value)} />
        : <input className="clarify-input" placeholder={f.type === 'csv' ? (f.placeholder || 'comma-separated values') : f.placeholder} value={drafts[f.path] ?? ''} onChange={e => set(f.path, e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void save() }} spellCheck={false} />}
      </div>)}
    </div>
    <div className="wb-form-foot">
      <button className="btn primary" disabled={!dirty || saving} onClick={() => void save()}>{saving ? 'Saving…' : 'Save changes'}</button>
      <button className="btn" disabled={!dirty || saving} onClick={reset}>Reset</button>
      {msg && <span className={`wb-form-msg ${msg === 'Saved' ? 'ok' : ''}`}>{msg}</span>}
      {note && <span className="wb-form-note">{note}</span>}
    </div>
  </section>
}
