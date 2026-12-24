/** Scan bundled + user plugin manifests' provides_cli_commands, for deapth --help / completion / help <name> display. */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'

export interface PluginCliCommandInfo { name: string; description: string; usage: string; plugin: string }
function hasMan(d: string): boolean { return ['plugin.yaml', 'plugin.yml', 'plugin.json'].some((f) => existsSync(join(d, f))) }
function readManifest(d: string): Record<string, unknown> {
  for (const f of ['plugin.yaml', 'plugin.yml', 'plugin.json']) {
    const p = join(d, f); if (!existsSync(p)) continue
    try {
      const raw = readFileSync(p, 'utf8')
      if (f.endsWith('.json')) return JSON.parse(raw) as Record<string, unknown>
      return (parseYaml(raw) ?? {}) as Record<string, unknown>
    } catch { /* ignore */ }
  }
  return {}
}
function findRepoRoot(): string {
  let d = resolve(import.meta.dirname ?? process.cwd())
  for (let i = 0; i < 10; i++) {
    if (existsSync(join(d, 'scripts', 'serve-gateway.mjs')) || existsSync(join(d, 'pnpm-workspace.yaml'))) return d
    const p = resolve(d, '..'); if (p === d) break; d = p
  }
  return process.cwd()
}
function scan(root: string): string[] {
  if (!existsSync(root)) return []
  const out: string[] = []
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'model-providers') continue
    const d = join(root, e.name)
    if (hasMan(d)) out.push(e.name)
    else for (const g of readdirSync(d, { withFileTypes: true })) {
      if (!g.isDirectory() || g.name.startsWith('.')) continue
      const gd = join(d, g.name)
      if (hasMan(gd)) out.push(`${e.name}/${g.name}`)
    }
  }
  return out
}
export function pluginCliCommands(): PluginCliCommandInfo[] {
  const out = new Map<string, PluginCliCommandInfo>()
  const home = process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth')
  const roots = [join(home, 'plugins'), join(findRepoRoot(), 'plugins')]
  for (const root of roots) {
    for (const rel of scan(root)) {
      const m = readManifest(join(root, rel))
      const cmds = Array.isArray(m.provides_cli_commands) ? m.provides_cli_commands : []
      for (const c of cmds) {
        const name = String(c).trim().toLowerCase()
        if (!name || out.has(name)) continue // Scan user plugins first, same-name overrides bundled
        const desc = String(m.description ?? '').split('\n')[0] ?? ''
        out.set(name, { name, description: desc.length > 120 ? desc.slice(0, 117) + '…' : desc, usage: `deapth ${name}`, plugin: String(m.name ?? rel) })
      }
    }
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name))
}
export function renderPluginCommandsHelp(commands = pluginCliCommands()): string {
  if (!commands.length) return ''
  return '\nPlugin commands:\n' + commands.map((c) => `  ${c.name.padEnd(16)} ${c.description}`).join('\n') + '\n'
}
