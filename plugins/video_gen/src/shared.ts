import { mkdirSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
export const env = (k: string) => (process.env[k] ?? '').trim()
export interface Api { registerVideoGenProvider(p: any): () => void }
export function makeVideoProvider(name: string, keyEnv: string, defaultBase: string, baseEnv: string, modelDefault: string, modelEnv: string) {
  return {
    name, displayName: name, keyEnv, available: () => Boolean(env(keyEnv)),
    generate: async (args: Record<string, unknown>, ctx: { artifactDir?: string }) => {
      const key = env(keyEnv); if (!key) throw new Error(`${keyEnv} is not set`)
      const base = (env(baseEnv) || defaultBase).replace(/\/+$/, '')
      const prompt = String(args.prompt ?? ''); if (!prompt) throw new Error('prompt is required')
      const model = String(args.model ?? env(modelEnv) ?? modelDefault)
      const headers: Record<string, string> = { 'content-type': 'application/json', authorization: `Bearer ${key}` }
      const payload: Record<string, unknown> = { prompt, model, ...(args.duration ? { duration: Number(args.duration) } : {}), ...(args.aspect_ratio ? { aspect_ratio: String(args.aspect_ratio) } : {}), ...(args.resolution ? { resolution: String(args.resolution) } : {}), ...(args.image_url ? { image_url: String(args.image_url) } : {}) }
      const c = await fetch(`${base}/videos`, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(120_000) })
      const ct = await c.text(); if (!c.ok) throw new Error(`${name} create HTTP ${c.status}: ${ct.slice(0, 300)}`)
      let job: any = {}; try { job = JSON.parse(ct) } catch { /* ignore */ }
      const id = job.id ?? job.job_id ?? job.video_id
      if (!id) throw new Error(`${name} returned no job id`)
      const deadline = Date.now() + 10 * 60_000
      let status = String(job.status ?? 'queued')
      while (Date.now() < deadline) {
        if (/succeeded|completed|done|finished/i.test(status)) break
        if (/failed|error|cancelled/i.test(status)) throw new Error(`${name} generation failed: ${JSON.stringify(job).slice(0, 300)}`)
        await new Promise((r) => setTimeout(r, Math.max(1000, Number(job.poll_interval_ms ?? 5000))))
        const p = await fetch(`${base}/videos/${encodeURIComponent(String(id))}`, { headers, signal: AbortSignal.timeout(30_000) })
        const pt = await p.text(); if (!p.ok) throw new Error(`${name} poll HTTP ${p.status}: ${pt.slice(0, 200)}`)
        try { job = JSON.parse(pt) } catch { /* ignore */ }
        status = String(job.status ?? status)
      }
      if (!/succeeded|completed|done|finished/i.test(status)) throw new Error(`${name} job ${id} timed out (status=${status})`)
      const dres = await fetch(`${base}/videos/${encodeURIComponent(String(id))}/content`, { headers, signal: AbortSignal.timeout(120_000) })
      if (!dres.ok) throw new Error(`${name} download HTTP ${dres.status}`)
      const dir = ctx.artifactDir
        ? join(ctx.artifactDir, 'videos')
        : join(process.env.DEAPTH_HOME || join(process.env.HOME || '.', '.deapth'), 'workspace', 'default', 'artifacts', 'videos')
      mkdirSync(dir, { recursive: true })
      const file = join(dir, `video-${Date.now()}-${randomBytes(3).toString('hex')}.mp4`)
      writeFileSync(file, Buffer.from(await dres.arrayBuffer()), { flag: 'wx' })
      return { success: true, video: file, job_id: id, model }
    },
  }
}
