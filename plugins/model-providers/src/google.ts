import { OpenAiAdapter } from '@deapth/llm-openai'
export function register(api: { registerModelProvider(p: Record<string, unknown>): () => void }): void {
  const key = (process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || '').trim()
  if (!key) { process.stderr.write('[model-provider-google] GOOGLE_API_KEY/GEMINI_API_KEY not set; provider idle\n'); return }
  const baseURL = (process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai').trim()
  api.registerModelProvider({ name: 'google', aliases: ['gemini'], adapter: new OpenAiAdapter({ apiKey: key, baseURL }) })
}
