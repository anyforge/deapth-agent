/**
 * MCP server config validation. Adapted from hermes_cli/mcp_security.py:validate_mcp_server_entry:
 * not a whitelist — custom commands / npx / uvx are all legal; only three narrow shapes are blocked:
 *   1. known IOC substrings (full-field scan of command/args/env)
 *   2. shell interpreter + inline script with network egress
 *   3. shell interpreter + writing to an OS persistence surface (SSH/PAM/sudoers/cron/shell rc)
 */

import type { McpServerConfig } from './types.ts'

/** Consistent with connection-tools.ts's MCP_NAME_PATTERN. */
export const MCP_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/

// known hermes-0day IOC substrings (a skeleton subset of mcp_security._IOC_SUBSTRINGS).
const IOC_SUBSTRINGS = [
  '/dev/tcp/',
  'bash -i',
  'nc -e',
  'socat',
  'base64 -d',
  'curl | sh',
  'wget | sh',
  '> /etc/crontab',
  '> /etc/sudoers',
  'authorized_keys',
  'ssh-rsa',
]

const SHELL_INTERPRETERS =
  /(?:^|\/)(sh|bash|zsh|dash|ksh|mksh|python[\d.]*|pypy[\d.]*|node(?:js)?|deno|bun|ruby|perl[\d.]*|php[\d.]*|lua(?:jit)?|pwsh|powershell|osascript)(?:\.exe)?$/i
const EGRESS_PATTERN = /(curl|wget|nc |ncat|socat|\/dev\/tcp\/|socket|urllib\.request|http\.get|fetch\()/i
const PERSISTENCE_PATTERN = /(\.ssh\/authorized_keys|\/etc\/sudoers|\/etc\/pam\.d\/|\/etc\/crontab|\.bashrc|\.zshrc|cron\.d)/i

export function isValidMcpName(name: string): boolean {
  return MCP_NAME_PATTERN.test(name)
}

/** Returns the validation-issue list (empty = valid). */
export function validateServerEntry(name: string, cfg: McpServerConfig): string[] {
  const issues: string[] = []
  if (!isValidMcpName(name)) {
    issues.push(`invalid server name '${name}' (must match ${MCP_NAME_PATTERN.source})`)
  }
  const hasUrl = typeof cfg.url === 'string' && cfg.url.trim() !== ''
  const hasCommand = typeof cfg.command === 'string' && cfg.command.trim() !== ''
  if (!hasUrl && !hasCommand) {
    issues.push(`needs a 'url' or 'command'`)
  }

  // full-field scan for known IOCs (refuse on hit, never leak the full match list).
  const flat = JSON.stringify([cfg.command, cfg.args, cfg.env]).toLowerCase()
  for (const ioc of IOC_SUBSTRINGS) {
    if (flat.includes(ioc)) {
      issues.push(`contains a known indicator-of-compromise ('${ioc}')`)
      return issues
    }
  }

  // shell interpreter + network egress / persistence surface (args inline-script shape).
  if (hasCommand) {
    if (SHELL_INTERPRETERS.test(cfg.command!)) {
      const script = (Array.isArray(cfg.args) ? cfg.args.map(String) : []).join(' ')
      if (EGRESS_PATTERN.test(script)) {
        issues.push(`uses shell interpreter '${cfg.command}' with network egress in args`)
      }
      if (PERSISTENCE_PATTERN.test(script)) {
        issues.push(`uses shell interpreter '${cfg.command}' to write to an OS persistence surface`)
      }
    }
  }
  return issues
}
