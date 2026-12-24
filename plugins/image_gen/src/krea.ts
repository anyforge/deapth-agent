import { openAiCompatibleImage, type Api } from './shared.ts'
export function register(api: Api): void { api.registerImageGenProvider(openAiCompatibleImage('krea','KREA_API_KEY','https://api.krea.ai','KREA_BASE_URL',{modelDefault:'krea-3',modelEnv:'KREA_IMAGE_MODEL'}) as any) }
