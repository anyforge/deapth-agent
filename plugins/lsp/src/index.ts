/** Official LSP plugin: reads lsp.servers from ~/.deapth/config.yaml and registers stdio language server providers. */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { registerStdioLspServers, type StdioLspServerConfig } from '@deapth/lsp-stdio'
import type { LspProvider } from '@deapth/lsp'

export function register(api: { registerLspProvider(p: LspProvider): () => void }): void {
  try {
    const home = process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth')
    const file = join(home, 'config.yaml')
    if (!existsSync(file)) return
    const cfg = parseYaml(readFileSync(file, 'utf8')) as { lsp?: { servers?: Record<string, StdioLspServerConfig> } }
    const servers = cfg?.lsp?.servers
    if (!servers || typeof servers !== 'object') return
    registerStdioLspServers(servers, (p) => api.registerLspProvider(p))
  } catch (e) {
    process.stderr.write(`[lsp] plugin init failed: ${(e as Error)?.message ?? e}\n`)
  }
}
