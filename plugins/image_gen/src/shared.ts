import { mkdirSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
export const env = (k: string) => (process.env[k] ?? '').trim()
export interface Api { registerImageGenProvider(p: any): () => void }
export async function postJson(url: string, body: unknown, headers: Record<string, string> = {}, timeoutMs = 120_000): Promise<any> {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) })
  const text = await r.text()
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${text.slice(0, 300)}`)
  try { return JSON.parse(text) } catch { return {} }
}
export function saveImageData(outDir: string | undefined, item: { b64?: string; url?: string }, i: number): string {
  // Unified artifact area: <workspace artifactDir>/images (falls back to default workspace artifacts when there is no artifactDir)
  const dir = outDir ? join(outDir, 'images') : join(process.env.DEAPTH_HOME || join(process.env.HOME || '.', '.deapth'), 'workspace', 'default', 'artifacts', 'images')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `image-${Date.now()}-${i}-${randomBytes(3).toString('hex')}.png`)
  if (item.b64) { writeFileSync(file, Buffer.from(item.b64, 'base64'), { flag: 'wx' }); return file }
  if (item.url) return item.url
  throw new Error('image provider returned neither b64_json nor url')
}
export function openAiCompatibleImage(name: string, keyEnv: string, defaultBase: string, baseEnv: string, opts: { modelDefault?: string; modelEnv?: string; responseKey?: 'data' | 'images' } = {}) {
  return {
    name, displayName: name, keyEnv, available: () => Boolean(env(keyEnv)),
    generate: async (args: Record<string, unknown>, ctx: { artifactDir?: string }) => {
      const key = env(keyEnv); if (!key) throw new Error(`${keyEnv} is not set`)
      const base = (env(baseEnv) || defaultBase).replace(/\/+$/, '')
      const model = String(args.model ?? env(opts.modelEnv ?? '') ?? opts.modelDefault ?? '')
      const body: Record<string, unknown> = { prompt: String(args.prompt ?? ''), ...(model ? { model } : {}), ...(args.aspect_ratio ? { size: String(args.aspect_ratio) } : {}), n: 1 }
      const j = await postJson(`${base}/images/generations`, body, { authorization: `Bearer ${key}` })
      const rows = j?.data ?? j?.images ?? []
      if (!Array.isArray(rows) || !rows.length) throw new Error(`${name} returned no images: ${JSON.stringify(j).slice(0, 200)}`)
      const files = rows.map((r: any, i: number) => saveImageData(ctx.artifactDir, { b64: r.b64_json ?? r.b64 ?? r.base64, url: r.url }, i))
      return { success: true, images: files, files }
    },
  }
}
