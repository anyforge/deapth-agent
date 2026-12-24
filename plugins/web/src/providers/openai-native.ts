import { env, type WebApi } from '../shared.ts'
export function register(api: WebApi): void {
  api.registerWebSearchProvider({
    name: 'openai-native', displayName: 'OpenAI Native Web Search', supportsExtract: () => false, available: () => Boolean(env('OPENAI_API_KEY')),
    search: async () => { throw new Error('openai-native requires the OpenAI Responses server-side web_search transport, which is not available in the Deapth OpenAI-compatible adapter; select firecrawl/tavily/exa/etc. as web.search_backend') },
  })
}
