import { env, postJson, type WebApi } from '../shared.ts'
export function register(api: WebApi): void {
  api.registerWebSearchProvider({
    name: 'perplexity', displayName: 'Perplexity', keyEnv: 'PERPLEXITY_API_KEY', supportsExtract: () => false, available: () => Boolean(env('PERPLEXITY_API_KEY')),
    search: async (q, limit, timeoutMs) => {
      const j = await postJson('https://api.perplexity.ai/chat/completions', { model: env('PERPLEXITY_MODEL') || 'sonar', messages: [{ role: 'user', content: `Search the web for: ${q}. Return concise findings with URLs.` }], search_recency_filter: 'month' }, timeoutMs, { authorization: `Bearer ${env('PERPLEXITY_API_KEY')}` })
      const text = String(j?.choices?.[0]?.message?.content ?? '')
      const urls = [...text.matchAll(/https?:\/\/[^\s)\]"']+/g)].map((m) => m[0]).slice(0, limit)
      if (urls.length) return urls.map((url) => ({ title: url, url, description: text.slice(0, 300) }))
      return [{ title: 'Perplexity answer', url: 'https://www.perplexity.ai/', description: text.slice(0, 800) }]
    },
  })
}
