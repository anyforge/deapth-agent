import { openAiCompatibleImage, type Api } from './shared.ts'
export function register(api: Api): void { api.registerImageGenProvider(openAiCompatibleImage('openrouter','OPENROUTER_API_KEY','https://openrouter.ai/api/v1','OPENROUTER_BASE_URL',{modelDefault:'google/gemini-2.5-flash-image-preview',modelEnv:'OPENROUTER_IMAGE_MODEL'}) as any) }
