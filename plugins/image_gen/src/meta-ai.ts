import { openAiCompatibleImage, type Api } from './shared.ts'
export function register(api: Api): void { api.registerImageGenProvider(openAiCompatibleImage('meta-ai','META_MODEL_API_KEY','https://api.meta.ai/v1','META_MODEL_BASE_URL',{modelDefault:'muse-image',modelEnv:'META_IMAGE_MODEL'}) as any) }
