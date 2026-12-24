import { makeVideoProvider, type Api } from './shared.ts'
export function register(api: Api): void { api.registerVideoGenProvider(makeVideoProvider('fal','FAL_KEY','https://queue.fal.run/fal-ai','FAL_VIDEO_BASE_URL','veo3','FAL_VIDEO_MODEL') as any) }
