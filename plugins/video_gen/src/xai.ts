import { makeVideoProvider, type Api } from './shared.ts'
export function register(api: Api): void { api.registerVideoGenProvider(makeVideoProvider('xai','XAI_API_KEY','https://api.x.ai/v1','XAI_BASE_URL','grok-imagine-video','XAI_VIDEO_MODEL') as any) }
