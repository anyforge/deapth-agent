import { makeVideoProvider, type Api } from './shared.ts'
export function register(api: Api): void { api.registerVideoGenProvider(makeVideoProvider('deepinfra','DEEPINFRA_API_KEY','https://api.deepinfra.com/v1/openai','DEEPINFRA_BASE_URL','Wan-AI/Wan2.2','DEEPINFRA_VIDEO_MODEL') as any) }
