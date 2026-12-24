import { openAiCompatibleImage, type Api } from './shared.ts'
export function register(api: Api): void { api.registerImageGenProvider(openAiCompatibleImage('deepinfra','DEEPINFRA_API_KEY','https://api.deepinfra.com/v1/openai','DEEPINFRA_BASE_URL',{modelDefault:'black-forest-labs/FLUX-1-schnell',modelEnv:'DEEPINFRA_IMAGE_MODEL'}) as any) }
