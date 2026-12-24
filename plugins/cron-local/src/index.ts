export function register(api: { registerCronProvider(p: Record<string, unknown>): () => void }): void {
  api.registerCronProvider({ id: 'local', name: 'Local scheduler', externalTrigger: false })
}
