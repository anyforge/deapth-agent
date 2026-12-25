import { useEffect, useMemo, useRef, useState } from 'react'
import { comboFromEvent, formatCombo, type OsKind } from './combos'
import { SHORTCUT_ACTIONS, SHORTCUT_CATEGORIES, defaultsForAction, getShortcutAction, labelForAction } from './registry'
import { buildExportDoc, combosForAction, findConflict, parseImportDoc, type KeybindOverrides } from './store'

interface Props {
  gw: { rpc<T = any>(method: string, params?: Record<string, unknown>): Promise<T> }
  lang: string
  os: OsKind
  overrides: KeybindOverrides
  onChange: (next: KeybindOverrides) => void
  onCapturingChange?: (capturing: boolean) => void
}

type Filter = 'all' | 'bound' | 'unbound'
interface Capturing { id: string; index: number }

/** Settings → Keyboard shortcuts: search, filter, click-to-record, multi-binding, reset, conflicts, import/export. */
export function ShortcutSettings({ gw, lang, os, overrides, onChange, onCapturingChange }: Props) {
  const zh = String(lang || '').toLowerCase().startsWith('zh')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [capturing, setCapturing] = useState<Capturing | null>(null)
  const [status, setStatus] = useState('')
  const fileRef = useRef<HTMLInputElement | null>(null)
  const captureRef = useRef<Capturing | null>(null)
  captureRef.current = capturing

  useEffect(() => { onCapturingChange?.(Boolean(capturing)) }, [capturing])
  useEffect(() => () => { onCapturingChange?.(false) }, [])

  // Capture mode: one capture-phase keydown listener; Esc cancels, Backspace/Delete clears, otherwise binds.
  useEffect(() => {
    if (!capturing) return
    const onKey = (e: KeyboardEvent) => {
      const cap = captureRef.current
      if (!cap) return
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'Escape') { setCapturing(null); return }
      const action = getShortcutAction(cap.id)
      if (!action) { setCapturing(null); return }
      const current = combosForAction(action, overrides, os).slice()
      if (e.key === 'Backspace' || e.key === 'Delete') {
        const cleaned = cap.index < current.length ? current.filter((_, i) => i !== cap.index) : current
        onChange({ ...overrides, [action.id]: cleaned })
        setCapturing(null)
        return
      }
      const combo = comboFromEvent(e, os)
      if (!combo) return
      const nextList = current.slice()
      while (nextList.length < cap.index) nextList.push('')
      if (cap.index >= nextList.length) nextList.push(combo)
      else nextList[cap.index] = combo
      const deduped = nextList.filter((c, i) => c && nextList.indexOf(c) === i)
      onChange({ ...overrides, [action.id]: deduped })
      setCapturing(null)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [capturing, overrides, os, onChange])

  const q = query.trim().toLowerCase()
  const sections = useMemo(() => {
    return SHORTCUT_CATEGORIES.map((cat) => {
      const rows = SHORTCUT_ACTIONS.filter((a) => a.category === cat.id).filter((a) => {
        const combos = combosForAction(a, overrides, os)
        if (filter === 'bound' && combos.length === 0) return false
        if (filter === 'unbound' && combos.length > 0) return false
        if (!q) return true
        return labelForAction(a, lang).toLowerCase().includes(q) || a.en.toLowerCase().includes(q) || a.id.toLowerCase().includes(q)
          || combos.some((c) => formatCombo(c, os).toLowerCase().includes(q) || c.includes(q))
      })
      return { cat, rows }
    }).filter((s) => s.rows.length > 0)
  }, [overrides, os, q, filter, lang])

  const startCapture = (id: string, index: number) => { setStatus(''); setCapturing({ id, index }) }
  const addBinding = (id: string) => {
    const a = getShortcutAction(id); if (!a) return
    const current = combosForAction(a, overrides, os)
    setCapturing({ id, index: current.length })
  }
  const resetAction = (id: string) => {
    const next = { ...overrides }; delete next[id]; onChange(next)
  }
  const resetAll = () => {
    if (!window.confirm(zh ? '重置全部快捷键为默认值？' : 'Reset all shortcuts to defaults?')) return
    onChange({})
  }
  const replaceConflict = (actionId: string, combo: string, ownerId: string) => {
    const owner = getShortcutAction(ownerId); const a = getShortcutAction(actionId)
    if (!owner || !a) return
    const ownerNext = combosForAction(owner, overrides, os).filter((c) => c !== combo)
    const current = combosForAction(a, overrides, os)
    const next = { ...overrides, [ownerId]: ownerNext, [actionId]: current.includes(combo) ? current : [...current, combo] }
    onChange(next)
  }
  const doExport = async () => {
    const doc = buildExportDoc(overrides, os)
    const content = JSON.stringify(doc, null, 2) + '\n'
    try {
      const saveFile = (window as unknown as { deapthDesktop?: { saveFile?: (i: { defaultName?: string; content: string; filters?: Array<{ name: string; extensions: string[] }> }) => Promise<{ ok?: boolean; canceled?: boolean; error?: string }> } }).deapthDesktop?.saveFile
      if (saveFile) {
        const r = await saveFile({ defaultName: 'deapth-keybinds.json', content, filters: [{ name: 'JSON', extensions: ['json'] }] })
        if (r?.ok) setStatus(zh ? `已导出 → ${''}` : 'Exported'); else if (!r?.canceled) setStatus(r?.error || 'export failed')
        return
      }
      const blob = new Blob([content], { type: 'application/json' })
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'deapth-keybinds.json'; a.click(); URL.revokeObjectURL(a.href)
    } catch (e) { setStatus(String((e as Error)?.message ?? e)) }
  }
  const onImportFile = (file: File) => {
    const rd = new FileReader()
    rd.onload = () => {
      try {
        const parsed = parseImportDoc(JSON.parse(String(rd.result || '{}')))
        onChange(parsed.overrides)
        setStatus(zh ? `已导入 ${parsed.imported} 条${parsed.skipped ? `，忽略 ${parsed.skipped} 条无效/未知项` : ''}` : `Imported ${parsed.imported}${parsed.skipped ? `, skipped ${parsed.skipped} invalid/unknown` : ''}`)
      } catch { setStatus(zh ? '导入失败：不是合法的 JSON 文件' : 'Import failed: not valid JSON') }
    }
    rd.readAsText(file)
  }

  return (
    <div className="kb-wrap">
      <div className="kb-tools">
        <div className="set-search"><span>⌕</span><input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={zh ? '搜索快捷键（名称 / 动作 id / 按键）…' : 'Search shortcuts (name / id / keys)…'} /></div>
        <div className="chips">
          {(['all', 'bound', 'unbound'] as const).map((f) => (
            <button key={f} className={`chip ${filter === f ? 'on' : ''}`} onClick={() => setFilter(f)}>
              {f === 'all' ? (zh ? '全部' : 'All') : f === 'bound' ? (zh ? '已绑定' : 'Bound') : (zh ? '未绑定' : 'Unbound')}
            </button>
          ))}
        </div>
        <span style={{ flex: 1 }} />
        <button className="btn" onClick={() => fileRef.current?.click()}>{zh ? '导入…' : 'Import…'}</button>
        <button className="btn" onClick={() => void doExport()}>{zh ? '导出…' : 'Export…'}</button>
        <button className="btn danger" onClick={resetAll}>{zh ? '重置全部' : 'Reset all'}</button>
        <input ref={fileRef} type="file" accept="application/json,.json" style={{ display: 'none' }} onChange={(e) => { const f = e.target.files?.[0]; if (f) onImportFile(f); e.target.value = '' }} />
      </div>
      <div className="kb-subline">
        <span>{zh ? '点击右侧按键标签重新绑定 · 保存到 config.yaml（desktop.keybinds.overrides）· 多端同步 · 可导入/导出 JSON' : 'Click a shortcut to rebind · stored in config.yaml (desktop.keybinds.overrides) · synced across devices · JSON import/export'}</span>
        {status && <span className="kb-status">{status}</span>}
      </div>
      <div className="kb-scroll">
        {sections.length === 0 && <div className="kb-empty">{zh ? '没有匹配的快捷键' : 'No matching shortcuts'}</div>}
        {sections.map(({ cat, rows }) => (
          <div className="kb-cat" key={cat.id}>
            <h5>{labelForAction(cat, lang)} <span>· {rows.length}</span></h5>
            {rows.map((a) => {
              const combos = combosForAction(a, overrides, os)
              const isCap = capturing?.id === a.id
              const conflict = !isCap ? combos.map((c) => findConflict(a.id, c, overrides, os)).find(Boolean) ?? null : null
              const conflictCombo = conflict ? combos.find((c) => findConflict(a.id, c, overrides, os)?.id === conflict.id) ?? '' : ''
              const isDefault = !Object.prototype.hasOwnProperty.call(overrides, a.id)
              return (
                <div className={`kb-row ${conflict ? 'conflict' : ''}`} key={a.id}>
                  <div className="lab">
                    <div className="t">{labelForAction(a, lang)}</div>
                    <div className="id">{a.id}</div>
                    {conflict && (
                      <div className="kb-warn">⚠ {zh ? '也绑定给' : 'Also bound to'} 「{labelForAction(conflict, lang)}」
                        <button onClick={() => replaceConflict(a.id, conflictCombo, conflict.id)}>{zh ? '改用并解除对方' : 'Use & unbind other'}</button>
                      </div>
                    )}
                  </div>
                  <div className="kb-keys">
                    {combos.length === 0 && !isCap && (
                      <button className="kb unbound" title={zh ? '点击绑定' : 'Click to bind'} onClick={() => startCapture(a.id, 0)}>{zh ? '未绑定' : 'Unbound'}</button>
                    )}
                    {combos.length === 0 && isCap && (
                      <span className="kb capturing">{zh ? '按下组合键…' : 'Press keys…'}</span>
                    )}
                    {combos.map((c, i) => (
                      <button key={`${c}-${i}`} className={`kb ${isCap && capturing?.index === i ? 'capturing' : ''}`} title={zh ? '点击重新绑定' : 'Click to rebind'} onClick={() => startCapture(a.id, i)}>
                        {isCap && capturing?.index === i ? (zh ? '按下组合键…' : 'Press keys…') : formatCombo(c, os)}
                      </button>
                    ))}
                    <button className="kb-add" title={zh ? '添加第二个绑定' : 'Add binding'} onClick={() => addBinding(a.id)}>＋</button>
                    {!isDefault && <button className="kb-reset" title={zh ? '恢复默认' : 'Reset to default'} onClick={() => resetAction(a.id)}>↺</button>}
                  </div>
                </div>
              )
            })}
          </div>
        ))}
      </div>
      <div className={`kb-recpill ${capturing ? 'on' : ''}`}>{zh ? '● 正在录制… 按下组合键 · Esc 取消 · Backspace 清除' : '● Capturing… press keys · Esc cancels · Backspace clears'}</div>
    </div>
  )
}
