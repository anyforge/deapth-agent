import { OpenAiAdapter } from '@deapth/llm-openai'
export function register(api: { registerModelProvider(p: Record<string, unknown>): () => void }): void {
  const key = (process.env.OPENROUTER_API_KEY || '').trim()
  if (!key) { process.stderr.write('[model-provider-openrouter] OPENROUTER_API_KEY not set; provider idle\n'); return }
  const baseURL = (process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').trim()
  api.registerModelProvider({ name: 'openrouter', adapter: new OpenAiAdapter({ apiKey: key, baseURL }) })
}
