/**
 * Non-vision model fallback for image parts (adapted from Hermes's `agent/vision_message_prep.py`):
 * when the active model has no vision, images are replaced by a description produced by the
 * configured auxiliary vision model (`DEAPTH_VISION_MODEL` / `DEAPTH_VISION_BASE_URL` /
 * `DEAPTH_VISION_API_KEY`), cached per image hash, and finally degraded to a text marker so the
 * model at least knows an image existed and can call `vision_analyze` on the path.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { basename, extname } from 'node:path'

/** Same guard as Hermes: 20 MB base64 ≈ 15 MB decoded keeps one data URL from OOM-ing the gateway. */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const descriptionCache = new Map<string, string>()
const MAX_CACHE_ENTRIES = 200

export interface VisionImageInput {
  path?: string
  data?: string
  mimeType?: string
}

function mimeFromExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case '.jpg':
    case '.jpeg': return 'image/jpeg'
    case '.webp': return 'image/webp'
    case '.gif': return 'image/gif'
    default: return 'image/png'
  }
}

/** Materialize an image input into base64 + media type + cache hash. */
export function loadImageBase64(img: VisionImageInput): { b64: string; mediaType: string; hash: string; name: string } | null {
  let data = img.data
  let mediaType = img.mimeType
  let name = img.path ? basename(img.path) : 'image'
  if (!data && img.path) {
    try {
      if (!existsSync(img.path)) return null
      const buf = readFileSync(img.path)
      if (buf.length > MAX_IMAGE_BYTES) return null
      data = buf.toString('base64')
      if (!mediaType) mediaType = mimeFromExt(extname(img.path))
    } catch { return null }
  }
  if (!data) return null
  if (data.startsWith('data:')) {
    const m = /^data:([^;]+);base64,(.*)$/s.exec(data)
    if (!m) return null
    mediaType = mediaType ?? m[1]
    data = m[2]
  }
  const b64 = data
  if (b64.length > MAX_IMAGE_BYTES) return null
  const hash = createHash('sha256').update(b64).digest('hex')
  return { b64, mediaType: mediaType ?? 'image/png', hash, name }
}

const AUX_PROMPT = 'Describe everything visible in this image in thorough detail. Include any text, code, UI, data, objects, people, layout, colors, and any other notable visual information.'

/** The auxiliary vision route, or null when only the active (non-vision) model is configured. */
export function auxVisionRoute(): { model: string; baseURL: string; apiKey: string } | null {
  const aux = (process.env.DEAPTH_VISION_MODEL ?? '').trim()
  const active = (process.env.DEAPTH_MODEL_NAME ?? '').trim()
  if (!aux) return null
  if (active && aux === active) return null
  const baseURL = (process.env.DEAPTH_VISION_BASE_URL || process.env.DEAPTH_MODEL_BASE_URL || '').trim().replace(/\/+$/, '')
  const apiKey = (process.env.DEAPTH_VISION_API_KEY || process.env.DEAPTH_MODEL_API_KEY || '').trim()
  if (!baseURL || !apiKey) return null
  return { model: aux, baseURL, apiKey }
}

/**
 * Describe one image with the auxiliary vision model (OpenAI-compatible chat completions).
 * Returns null when no auxiliary route exists / the call fails — the caller then uses a text marker.
 */
export async function describeImageWithAuxModel(img: VisionImageInput, signal?: AbortSignal): Promise<string | null> {
  const loaded = loadImageBase64(img)
  if (!loaded) return null
  const cached = descriptionCache.get(loaded.hash)
  if (cached) return cached
  const route = auxVisionRoute()
  if (!route) return null
  try {
    const res = await fetch(`${route.baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${route.apiKey}` },
      body: JSON.stringify({
        model: route.model,
        stream: false,
        max_tokens: 1024,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: AUX_PROMPT },
            { type: 'image_url', image_url: { url: `data:${loaded.mediaType};base64,${loaded.b64}` } },
          ],
        }],
      }),
      signal: signal ?? AbortSignal.timeout(45_000),
    })
    if (!res.ok) return null
    const body = await res.json() as { choices?: Array<{ message?: { content?: unknown } }> }
    const raw = body?.choices?.[0]?.message?.content
    let text = ''
    if (typeof raw === 'string') text = raw.trim()
    else if (Array.isArray(raw)) text = raw.map((p) => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string') ? (p as { text: string }).text : '').join('').trim()
    if (!text) return null
    if (descriptionCache.size >= MAX_CACHE_ENTRIES) {
      const first = descriptionCache.keys().next().value
      if (first !== undefined) descriptionCache.delete(first)
    }
    descriptionCache.set(loaded.hash, text)
    return text
  } catch { return null }
}

/** Text marker used when the image cannot be described (no aux model / call failed). */
export function imageMarkerText(img: VisionImageInput): string {
  const name = img.path ? basename(img.path) : 'image'
  const where = img.path ? ` (${img.path})` : ''
  return `[image attached: ${name}${where} — the active model has no vision; use vision_analyze on this image if you need its contents]`
}
