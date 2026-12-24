export function register(api: { registerDelegationProvider(p: Record<string, unknown>): () => void }, config: Record<string, unknown> = {}): void {
  const env = (k: string) => (process.env[k] ?? '').trim()
  const cfg = (config ?? {}) as Record<string, unknown>
  api.registerDelegationProvider({
    id: 'default', name: 'Default delegation policy',
    prepareTask: (task: Record<string, unknown>) => {
      if (typeof task.goal === 'string') return { ...task, goal: task.goal.trim() }
      return task
    },
    resolveChildConfig: () => {
      // Config source: plugin config (plugins.entries.delegation-default) > environment variables > inherited from parent agent
      const provider = String(cfg.provider ?? env('DEAPTH_DELEGATE_PROVIDER') ?? '').trim()
      const model = String(cfg.model ?? env('DEAPTH_DELEGATE_MODEL') ?? '').trim()
      const toolsets = Array.isArray(cfg.toolsets) ? cfg.toolsets.map(String) : undefined
      const timeoutSeconds = typeof cfg.timeout_seconds === 'number' ? cfg.timeout_seconds : undefined
      const maxIterations = typeof cfg.max_iterations === 'number' ? cfg.max_iterations : undefined
      return { ...(provider ? { provider } : {}), ...(model ? { model } : {}), ...(toolsets ? { toolsets } : {}), ...(timeoutSeconds ? { timeoutSeconds } : {}), ...(maxIterations ? { maxIterations } : {}) }
    },
  })
}
