/**
 * Types for the MCP system backend. Adapted from Hermes `tools/connectors/targets.py` (McpTarget/enums)
 * and `hermes_cli/mcp_config.py` / `tools/mcp/models.py` (server config shape).
 */

/** A single MCP server config (one entry in servers.json). */
export interface McpServerConfig {
  /** Remote HTTP/OAuth endpoint (takes precedence over command). */
  url?: string
  /** Local stdio executable name (never mcp-remote). */
  command?: string
  args?: string[]
  cwd?: string
  /** HTTP headers; secrets use ${VAR} placeholders (never stored in plaintext). */
  headers?: Record<string, string>
  /** stdio non-secret env vars (no plaintext tokens). */
  env?: Record<string, string>
  /** Secret env var names: collected into .env then referenced as ${VAR}. */
  env_keys?: string[]
  auth?: 'oauth' | 'none'
  enabled?: boolean
  /** legacy `disabled` key (Hermes models compatibility). */
  disabled?: boolean
  connect_timeout?: number
  oauth?: Record<string, unknown>
  tools?: { include?: string[]; exclude?: string[] }
  [key: string]: unknown
}

/** MCP target passed by manage_connections (install params). */
export interface McpTarget {
  name: string
  url?: string
  command?: string
  args?: string[]
  cwd?: string
  headers?: Record<string, string>
  env?: Record<string, string>
  env_keys?: string[]
  auth?: 'oauth' | 'none'
}

/** A single MCP tool (tools/list result). */
export interface McpTool {
  name: string
  description?: string
  inputSchema?: unknown
}

/** Connection state (semantics adapted from mcp_ops._normalize_mcp_state). */
export type McpState = 'connected' | 'needs_auth' | 'disabled' | 'error' | 'not_connected'

/** Status row (entry adapted from build_mcp_status_rows). */
export interface McpStatusRow {
  name: string
  kind: 'mcp'
  transport: 'http' | 'stdio' | 'unknown'
  state: McpState
  tool_count: number
  connected: boolean
  next_action?: 'enable' | 'authorize'
  needs_auth?: boolean
  error?: string
}

export interface McpInstallOutcome {
  name: string
  action: 'install'
  isUpdate: boolean
  transport: 'http' | 'stdio'
  needsOAuth: boolean
  probedTools: string[]
  toolCount: number
  registered: boolean
  registrationError: string
}

export interface McpAuthorizeOutcome {
  name: string
  action: 'authorize'
  authorized: boolean
  note: string
}
