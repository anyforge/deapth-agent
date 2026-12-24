/**
 * mcp_servers config store: `~/.deapth/mcp/servers.json`.
 * Lenient reads (bad JSON / non-object shape → empty map); writes atomically overwrite the whole map.
 * Adapted from the read/write semantics of hermes_cli/mcp_config.py's _get_mcp_servers / _save_mcp_server.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { McpServerConfig } from './types.ts'

export function serversFilePath(dir: string): string {
  return join(dir, 'servers.json')
}

export function loadServers(dir: string): Record<string, McpServerConfig> {
  try {
    const path = serversFilePath(dir)
    if (!existsSync(path)) return {}
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: Record<string, McpServerConfig> = {}
    for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        out[name] = value as McpServerConfig
      }
    }
    return out
  } catch {
    return {}
  }
}

export function saveServers(dir: string, servers: Record<string, McpServerConfig>): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(serversFilePath(dir), JSON.stringify(servers, null, 2), 'utf8')
}
