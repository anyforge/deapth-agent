/** Official REA MCP plugin: registers the npx rea-agents@6.7.0 mcp server via api.registerMcpServer and mounts the workflow skill. */
interface Api {
  registerMcpServer(def: { name: string; command?: string; args?: string[]; env?: Record<string, string>; enabled?: boolean }): Promise<() => Promise<void>>
  registerSkill?: (skill: { name: string; path: string }) => void
}
export async function register(api: Api): Promise<void> {
  const passthrough = ['REA_GHIDRA_STARTUP_TIMEOUT_MS', 'REA_PWNTOOLS_PYTHON', 'REA_ANALYSIS_PROVIDER', 'GHIDRA_INSTALL_DIR', 'JAVA_HOME', 'REA_KUNA_COMMAND', 'REA_TSHARK_COMMAND', 'REA_CAPINFOS_COMMAND', 'REA_SIGROK_COMMAND', 'REA_WABT_BIN_DIRECTORY']
  const env: Record<string, string> = { REA_GHIDRA_STARTUP_TIMEOUT_MS: '900000' }
  for (const k of passthrough) { const v = process.env[k]; if (v && v.trim()) env[k] = v.trim() }
  try {
    const command = process.env.REA_MCP_COMMAND?.trim() || 'npx'
    const args = process.env.REA_MCP_ARGS?.trim() ? process.env.REA_MCP_ARGS.trim().split(/\s+/) : ['-y', 'rea-agents@6.7.0', 'mcp']
    await api.registerMcpServer({ name: 'rea', command, args, env })
  } catch (e) {
    process.stderr.write(`[mcp-rea] MCP server registration failed (plugin stays loaded; install Node 22.19+/npx and retry): ${(e as Error)?.message ?? e}\n`)
  }
  try {
    api.registerSkill?.({ name: 'reverse-engineer-anything', path: new URL('../rea/skills/reverse-engineer-anything', import.meta.url).pathname })
  } catch { /* skill optional; never blocks MCP */ }
}
