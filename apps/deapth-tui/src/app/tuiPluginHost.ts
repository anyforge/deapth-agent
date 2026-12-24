/** TUI plugin loader (kind: tui): loads local plugins inside the TUI process, offering a restricted UI API.
 *  Current API: registerCommand (slash command, output to the transcript), notify (system line).
 *  Plugins are ESM; the module exports register(api) (Hermes style) or apply(api) (Cordis style). */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerDynamicSlashCommand } from './slash/registry.js'
import { getTuiPluginOverlay, registerTuiPluginInputHandler, registerTuiPluginMessageRenderer, registerTuiPluginOverlay, registerTuiPluginPanel, registerTuiPluginStatusItem, registerTuiPluginToolRenderer, type TuiPluginOverlay, type TuiPluginPanel, type TuiPluginStatusItem } from './pluginWidgets.js'
import { patchOverlayState } from './overlayStore.js'
import { applyTuiPluginTheme, registerTuiPluginTheme } from './pluginWidgets.js'
import { getUiState, patchUiState } from './uiStore.js'
import type { SlashCommand } from './slash/types.js'

export interface TuiPluginApi {
  plugin: string
  registerCommand(cmd: { name: string; help?: string; aliases?: string[]; run: (arg: string, ctx: { sid?: string; say: (text: string) => void }) => string | void | Promise<string | void> }): () => void
  registerStatusItem(item: TuiPluginStatusItem): () => void
  registerPanel(panel: TuiPluginPanel): () => void
  registerOverlay(overlay: TuiPluginOverlay): () => void
  openOverlay(id: string): boolean
  closeOverlay(): void
  registerInputHandler(handler: { id: string; handle: (ch: string, key: Record<string, unknown>, event?: unknown) => boolean | void }): () => void
  registerToolRenderer(r: { id: string; tool: string; render: (info: { name: string; context: string }) => string | undefined }): () => void
  registerMessageRenderer(r: { id: string; role?: string; kind?: string; render: (msg: Record<string, unknown>) => string | undefined }): () => void
  registerTheme(ext: { id: string; colors?: Record<string, string>; brand?: Record<string, string> }): () => void
}

function findBundledPluginsRoot(): string | null {
  try {
    let d = process.cwd()
    for (let i = 0; i < 12; i++) {
      if (existsSync(join(d, 'scripts', 'serve-gateway.mjs')) || existsSync(join(d, 'pnpm-workspace.yaml'))) return join(d, 'plugins')
      const p = join(d, '..'); if (resolve(p) === resolve(d)) break; d = p
    }
  } catch { /* ignore */ }
  return null
}

function readManifest(dir: string): Record<string, string> {
  for (const f of ['plugin.yaml', 'plugin.yml', 'plugin.json']) {
    const p = join(dir, f)
    if (!existsSync(p)) continue
    try {
      const raw = readFileSync(p, 'utf8')
      if (f.endsWith('.json')) return JSON.parse(raw) as Record<string, string>
      const out: Record<string, string> = {}
      for (const line of raw.split(/\r?\n/)) {
        const m = /^\s*([A-Za-z0-9_-]+)\s*:\s*["']?([^"'#]+)["']?\s*(?:#.*)?$/.exec(line)
        if (m) out[m[1]!] = m[2]!.trim()
      }
      return out
    } catch { /* ignore */ }
  }
  return {}
}

/** Scan ~/.deapth/plugins for kind: tui, enabled plugins and load them. Failure only warns, never blocks TUI startup. */
export async function loadTuiPlugins(): Promise<void> {
  try {
    const home = process.env.DEAPTH_HOME ?? join(homedir(), '.deapth')
    const userRoot = join(home, 'plugins')
    const bundledRoot = findBundledPluginsRoot()
    const roots: Array<{ root: string; bundled: boolean }> = []
    if (bundledRoot && existsSync(bundledRoot)) roots.push({ root: bundledRoot, bundled: true })
    if (existsSync(userRoot)) roots.push({ root: userRoot, bundled: false })
    if (!roots.length) return
    let cfg: { plugins?: { enabled?: string[]; disabled?: string[] } } = {}
    try {
      const cfgFile = join(home, 'config.yaml')
      if (existsSync(cfgFile)) {
        // Lightweight parse of the plugins.enabled/disabled lists (avoid pulling a yaml dependency into the TUI)
        const text = readFileSync(cfgFile, 'utf8')
        const enabled = /plugins:[\s\S]*?\benabled:\s*\[([^\]]*)\]/.exec(text)?.[1]?.split(',').map((s) => s.trim().replace(/["']/g, '')).filter(Boolean) ?? []
        const disabled = /plugins:[\s\S]*?\bdisabled:\s*\[([^\]]*)\]/.exec(text)?.[1]?.split(',').map((s) => s.trim().replace(/["']/g, '')).filter(Boolean) ?? []
        cfg = { plugins: { enabled, disabled } }
      }
    } catch { /* ignore */ }
    const enabled = new Set(cfg.plugins?.enabled ?? [])
    const disabled = new Set(cfg.plugins?.disabled ?? [])
    const candidates: Array<{ dir: string; key: string; bundled: boolean; m: Record<string, string> }> = []
    for (const { root, bundled } of roots) {
      const walk = (base: string, prefix: string) => {
        for (const entry of readdirSync(base, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'model-providers') continue
          const dir = join(base, entry.name)
          const m = readManifest(dir)
          if (Object.keys(m).length || existsSync(join(dir, 'plugin.yaml'))) { candidates.push({ dir, key: prefix ? `${prefix}/${entry.name}` : entry.name, bundled, m }) }
          else if (!prefix) walk(dir, entry.name)
        }
      }
      walk(root, '')
    }
    const seen = new Set<string>()
    for (const cand of candidates.reverse()) {
      const { dir, key: entryName, bundled, m } = cand
      const entry = { name: entryName }
      if (m.kind !== 'tui') continue
      const names = [entryName, m.name ?? '']
      if (names.some((n) => disabled.has(n))) continue
      const auto = bundled && (m.default_enabled === 'true' || m.default_enabled === '1')
      if (!auto && !names.some((n) => enabled.has(n))) continue
      if (names.some((n) => seen.has(n))) continue
      names.forEach((n) => { if (n) seen.add(n) })
      const entryRel = m.entry || ['index.mjs', 'index.js', 'index.cjs'].find((f) => existsSync(join(dir, f)))
      if (!entryRel) continue
      const file = join(dir, entryRel)
      if (!existsSync(file)) continue
      try {
        const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>
        const api: TuiPluginApi = {
          plugin: m.name ?? entry.name,
          registerCommand(cmd) {
            const slash: SlashCommand = {
              name: cmd.name,
              help: cmd.help ?? `plugin command (${entry.name})`,
              ...(cmd.aliases ? { aliases: cmd.aliases } : {}),
              run: (arg, ctx) => {
                void Promise.resolve(cmd.run(arg, { sid: ctx.sid ?? undefined, say: (text) => ctx.transcript.sys(text) }))
                  .then((out) => { if (typeof out === 'string' && out) ctx.transcript.sys(out) })
                  .catch((e: Error) => ctx.transcript.sys(`plugin /${cmd.name} failed: ${e.message}`))
              },
            }
            return registerDynamicSlashCommand(slash)
          },
          registerStatusItem(item) { return registerTuiPluginStatusItem(item) },
          registerPanel(panel) { return registerTuiPluginPanel(panel) },
          registerOverlay(overlay) { return registerTuiPluginOverlay(overlay) },
          openOverlay(id) {
            const ov = getTuiPluginOverlay(String(id ?? '').trim()); if (!ov) return false
            try {
              const raw = ov.render(); const lines = (Array.isArray(raw) ? raw : String(raw ?? '').split('\n')).map((x) => String(x))
              patchOverlayState({ pluginOverlay: { id: ov.id, ...(ov.title ? { title: ov.title } : {}), lines } })
              return true
            } catch (e) { process.stderr.write(`[tui-plugin] overlay '${ov.id}' render failed: ${(e as Error)?.message ?? e}\n`); return false }
          },
          closeOverlay() { patchOverlayState({ pluginOverlay: null }) },
          registerInputHandler(handler) { return registerTuiPluginInputHandler(handler) },
          registerToolRenderer(r) { return registerTuiPluginToolRenderer(r) },
          registerMessageRenderer(r) { return registerTuiPluginMessageRenderer(r) },
          registerTheme(ext) {
            const d = registerTuiPluginTheme(ext)
            try { const cur = getUiState(); patchUiState({ theme: applyTuiPluginTheme(cur.theme as unknown as Record<string, unknown>) as never }) } catch { /* ignore */ }
            return d
          },
        }
        const fn = (mod.register ?? mod.apply) as ((api: TuiPluginApi, config: unknown) => unknown) | undefined
        if (typeof fn === 'function') await fn(api, {})
      } catch (e) {
        process.stderr.write(`[tui-plugin] failed to load ${entry.name}: ${(e as Error)?.message ?? e}\n`)
      }
    }
  } catch { /* A plugin load failure doesn't affect the TUI */ }
}
