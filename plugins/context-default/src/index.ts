export function register(api: { registerContextEngine(p: Record<string, unknown>): () => void }): void {
  api.registerContextEngine({
    id: 'default', name: 'Default context engine',
    shouldCompact: (info: { messages?: unknown[]; estimateTokens?: number; thresholdTokens?: number; protectLastN?: number; enabled?: boolean }) => {
      if (info?.enabled === false) return false
      const len = Array.isArray(info?.messages) ? info.messages.length : 0
      if (len <= Number(info?.protectLastN ?? 20)) return false
      return Number(info?.estimateTokens ?? 0) >= Number(info?.thresholdTokens ?? 0)
    },
    // Do not override compaction: delegate to the core built-in compact (next)
    compress: async (_m: unknown[], _i: Record<string, unknown>, next: () => Promise<unknown[]>) => await next(),
  })
}
