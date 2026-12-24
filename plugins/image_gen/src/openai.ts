import { openAiCompatibleImage, type Api } from './shared.ts'
export function register(api: Api): void { api.registerImageGenProvider(openAiCompatibleImage('openai','OPENAI_API_KEY','https://api.openai.com/v1','OPENAI_BASE_URL',{modelDefault:'gpt-image-1',modelEnv:'OPENAI_IMAGE_MODEL'}) as any) }
