import { openAiCompatibleImage, type Api } from './shared.ts'
export function register(api: Api): void { api.registerImageGenProvider(openAiCompatibleImage('xai','XAI_API_KEY','https://api.x.ai/v1','XAI_BASE_URL',{modelDefault:'grok-2-image',modelEnv:'XAI_IMAGE_MODEL'}) as any) }
