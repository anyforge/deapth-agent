import { makeVideoProvider, type Api } from './shared.ts'
export function register(api: Api): void { api.registerVideoGenProvider(makeVideoProvider('openrouter','OPENROUTER_API_KEY','https://openrouter.ai/api/v1','OPENROUTER_BASE_URL','google/veo-3','OPENROUTER_VIDEO_MODEL') as any) }
