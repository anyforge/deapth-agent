import { openAiCompatibleImage, type Api } from './shared.ts'
export function register(api: Api): void { api.registerImageGenProvider(openAiCompatibleImage('fal','FAL_KEY','https://fal.run/fal-ai/flux/dev','FAL_BASE_URL',{modelDefault:'flux',modelEnv:'FAL_IMAGE_MODEL'}) as any) }
