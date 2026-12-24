/** TUI plugin widget registry (status-bar items / text panels). */
export interface TuiPluginStatusItem { id: string; text: string | (() => string) }
export interface TuiPluginPanel { id: string; title?: string; render: () => string | string[] }
export interface TuiPluginOverlay { id: string; title?: string; render: () => string | string[] }
const statusItems = new Map<string, TuiPluginStatusItem>()
const panels = new Map<string, TuiPluginPanel>()
const overlays = new Map<string, TuiPluginOverlay>()
const inputHandlers = new Map<string, (ch: string, key: Record<string, unknown>, event?: unknown) => boolean | void>()
const themeExtensions = new Map<string, { id: string; colors?: Record<string, string>; brand?: Record<string, string> }>()
const messageRenderers = new Map<string, { role?: string; kind?: string; render: (msg: Record<string, unknown>) => string | undefined }>()
const toolRenderers = new Map<string, { tool: string; render: (info: { name: string; context: string }) => string | undefined }>()
const listeners = new Set<() => void>()
let version = 0
function emit(): void { version++; for (const l of listeners) { try { l() } catch { /* ignore */ } } }
export function subscribePluginWidgets(cb: () => void): () => void { listeners.add(cb); return () => listeners.delete(cb) }
export function getPluginWidgetsVersion(): number { return version }
export function registerTuiPluginStatusItem(item: TuiPluginStatusItem): () => void {
  const id = String(item?.id ?? '').trim(); if (!id) throw new Error('status item requires an id')
  if (statusItems.has(id)) throw new Error(`TUI status item '${id}' is already registered`)
  statusItems.set(id, { ...item, id }); emit()
  return () => { if (statusItems.get(id)?.text === item.text) { statusItems.delete(id); emit() } }
}
export function listPluginStatusItems(): TuiPluginStatusItem[] { return [...statusItems.values()] }
export function registerTuiPluginPanel(panel: TuiPluginPanel): () => void {
  const id = String(panel?.id ?? '').trim(); if (!id) throw new Error('panel requires an id')
  if (typeof panel.render !== 'function') throw new Error(`TUI panel '${id}' requires render()`)
  if (panels.has(id)) throw new Error(`TUI panel '${id}' is already registered`)
  panels.set(id, panel)
  return () => { if (panels.get(id) === panel) panels.delete(id) }
}
export function listPluginPanels(): TuiPluginPanel[] { return [...panels.values()] }
export function getPluginPanel(id: string): TuiPluginPanel | undefined { return panels.get(id) }

export function registerTuiPluginOverlay(overlay: TuiPluginOverlay): () => void {
  const id = String(overlay?.id ?? '').trim(); if (!id) throw new Error('overlay requires an id')
  if (typeof overlay.render !== 'function') throw new Error(`TUI overlay '${id}' requires render()`)
  if (overlays.has(id)) throw new Error(`TUI overlay '${id}' is already registered`)
  overlays.set(id, overlay)
  return () => { if (overlays.get(id) === overlay) overlays.delete(id) }
}
export function getTuiPluginOverlay(id: string): TuiPluginOverlay | undefined { return overlays.get(id) }
export function listTuiPluginOverlays(): TuiPluginOverlay[] { return [...overlays.values()] }

export function registerTuiPluginInputHandler(handler: { id: string; handle: (ch: string, key: Record<string, unknown>, event?: unknown) => boolean | void }): () => void {
  const id = String(handler?.id ?? '').trim(); if (!id) throw new Error('input handler requires an id')
  if (typeof handler.handle !== 'function') throw new Error(`TUI input handler '${id}' requires handle(ch, key, event)`)
  if (inputHandlers.has(id)) throw new Error(`TUI input handler '${id}' is already registered`)
  inputHandlers.set(id, handler.handle)
  return () => { if (inputHandlers.get(id) === handler.handle) inputHandlers.delete(id) }
}
/** Call plugin input handlers in order; any returning true means the key was consumed. Exceptions are isolated. */
export function runTuiPluginInputHandlers(ch: string, key: Record<string, unknown>, event?: unknown): boolean {
  for (const [id, fn] of [...inputHandlers.entries()].reverse()) {
    try { if (fn(ch, key, event) === true) return true } catch (e) { process.stderr.write(`[tui-plugin] input handler '${id}' failed: ${(e as Error)?.message ?? e}\n`) }
  }
  return false
}
export function listTuiPluginInputHandlers(): string[] { return [...inputHandlers.keys()] }

export function registerTuiPluginToolRenderer(r: { id: string; tool: string; render: (info: { name: string; context: string }) => string | undefined }): () => void {
  const id = String(r?.id ?? '').trim(); if (!id) throw new Error('tool renderer requires an id')
  if (!r.tool || typeof r.render !== 'function') throw new Error(`tool renderer '${id}' requires tool and render(info)`)
  if (toolRenderers.has(id)) throw new Error(`tool renderer '${id}' is already registered`)
  toolRenderers.set(id, { tool: r.tool, render: r.render })
  return () => { if (toolRenderers.get(id) === r) toolRenderers.delete(id) }
}
export function runTuiPluginToolRenderer(name: string, context: string): string | undefined {
  for (const r of [...toolRenderers.values()].reverse()) {
    if (r.tool !== '*' && r.tool !== name) continue
    try { const out = r.render({ name, context }); if (typeof out === 'string' && out.trim()) return out } catch { /* renderer failure falls back builtin */ }
  }
  return undefined
}

export function registerTuiPluginMessageRenderer(r: { id: string; role?: string; kind?: string; render: (msg: Record<string, unknown>) => string | undefined }): () => void {
  const id = String(r?.id ?? '').trim(); if (!id) throw new Error('message renderer requires an id')
  if (typeof r.render !== 'function') throw new Error(`message renderer '${id}' requires render(msg)`)
  if (messageRenderers.has(id)) throw new Error(`message renderer '${id}' is already registered`)
  messageRenderers.set(id, r)
  return () => { if (messageRenderers.get(id) === r) messageRenderers.delete(id) }
}
export function runTuiPluginMessageRenderer(msg: Record<string, unknown>): string | undefined {
  for (const r of [...messageRenderers.values()].reverse()) {
    if (r.role && r.role !== msg.role) continue
    if (r.kind && r.kind !== msg.kind) continue
    try { const out = r.render(msg); if (typeof out === 'string' && out.trim()) return out } catch { /* fall back */ }
  }
  return undefined
}

export function registerTuiPluginTheme(ext: { id: string; colors?: Record<string, string>; brand?: Record<string, string> }): () => void {
  const id = String(ext?.id ?? '').trim(); if (!id) throw new Error('theme extension requires an id')
  if (themeExtensions.has(id)) throw new Error(`TUI theme extension '${id}' is already registered`)
  themeExtensions.set(id, { ...ext, id })
  return () => { if (themeExtensions.get(id) === ext || themeExtensions.get(id)?.id === id) themeExtensions.delete(id) }
}
export function applyTuiPluginTheme<T extends Record<string, unknown>>(theme: T): T {
  if (themeExtensions.size === 0) return theme
  const out = { ...theme } as Record<string, unknown>
  for (const ext of themeExtensions.values()) {
    if (ext.colors) out.color = { ...((out.color as Record<string, string>) ?? {}), ...ext.colors }
    if (ext.brand) out.brand = { ...((out.brand as Record<string, string>) ?? {}), ...ext.brand }
  }
  return out as T
}
export function listTuiPluginThemes(): string[] { return [...themeExtensions.keys()] }
