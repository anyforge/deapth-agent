/**
 * Inline image downscaling for 413 / oversized-image recovery (adapted from Hermes's
 * `agent/conversation_compression_image_shrink.py`): re-encode PNG / JPEG payloads down to a byte
 * budget with pure-JS codecs (pngjs + jpeg-js — no native binaries), caching results per
 * (image hash, budget). Unsupported formats (webp / gif / bmp) return null; the adapter then falls
 * back to dropping images.
 */
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { PNG } = require('pngjs') as { PNG: any }
const jpeg = require('jpeg-js') as any

/** Hermes `_DEFAULT_413_TOTAL_IMAGE_BUDGET`: total inline image bytes per request after shrinking. */
export const IMAGE_SHRINK_TOTAL_BYTES = 4 * 1024 * 1024
/** Hermes `_MIN_413_PER_IMAGE_BYTES`: never shrink one image below this, drop instead. */
export const MIN_PER_IMAGE_BYTES = 128 * 1024

const cache = new Map<string, { b64: string; mediaType: string } | null>()
const MAX_CACHE = 32

interface DecodedImage { width: number; height: number; data: Uint8Array }

function decodeImage(b64: string, mediaType: string): DecodedImage | null {
  try {
    const buf = Buffer.from(b64, 'base64')
    if (mediaType === 'image/png') {
      const png = PNG.sync.read(buf)
      return { width: png.width, height: png.height, data: png.data as Uint8Array }
    }
    if (mediaType === 'image/jpeg' || mediaType === 'image/jpg') {
      const img = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 512 })
      if (!img?.width || !img?.height) return null
      return { width: img.width, height: img.height, data: img.data as Uint8Array }
    }
  } catch { /* unsupported or corrupt */ }
  return null
}

function encodeImage(img: DecodedImage, mediaType: string, quality: number): { b64: string; mediaType: string } | null {
  try {
    if (mediaType === 'image/png') {
      const png = new PNG({ width: img.width, height: img.height })
      png.data = Buffer.from(img.data)
      const out = PNG.sync.write(png, { deflateLevel: 9 })
      return { b64: out.toString('base64'), mediaType: 'image/png' }
    }
    const out = jpeg.encode({ width: img.width, height: img.height, data: img.data }, quality)
    return { b64: Buffer.from(out.data as Uint8Array).toString('base64'), mediaType: 'image/jpeg' }
  } catch { return null }
}

function downscale(img: DecodedImage, scale: number): DecodedImage {
  const w = Math.max(1, Math.round(img.width * scale))
  const h = Math.max(1, Math.round(img.height * scale))
  const out = new Uint8Array(w * h * 4)
  const sw = img.width, sh = img.height, src = img.data
  for (let y = 0; y < h; y++) {
    const sy = Math.min(sh - 1, Math.floor(((y + 0.5) * sh) / h))
    for (let x = 0; x < w; x++) {
      const sx = Math.min(sw - 1, Math.floor(((x + 0.5) * sw) / w))
      const si = (sy * sw + sx) * 4
      const di = (y * w + x) * 4
      out[di] = src[si] ?? 0
      out[di + 1] = src[si + 1] ?? 0
      out[di + 2] = src[si + 2] ?? 0
      out[di + 3] = src[si + 3] ?? 255
    }
  }
  return { width: w, height: h, data: out }
}

const byteSize = (b64: string): number => Math.floor((b64.length * 3) / 4)

/**
 * Re-encode one inline image so its decoded size fits `maxBytes`. Returns the shrunk payload or
 * null when the format is unsupported / the image is already small enough to keep as-is?
 * (already-fits returns the original payload unchanged).
 */
export function shrinkImageBase64(b64: string, mediaType: string, maxBytes: number): { b64: string; mediaType: string } | null {
  const mt = mediaType.toLowerCase()
  if (mt !== 'image/png' && mt !== 'image/jpeg' && mt !== 'image/jpg') return null
  if (byteSize(b64) <= maxBytes) return { b64, mediaType }
  const key = `${createHash('sha256').update(b64).digest('hex')}|${maxBytes}`
  if (cache.has(key)) return cache.get(key) ?? null
  const decoded = decodeImage(b64, mt === 'image/jpg' ? 'image/jpeg' : mt)
  let result: { b64: string; mediaType: string } | null = null
  if (decoded) {
    let scale = 1
    for (let i = 0; i < 8; i++) {
      scale *= 0.75
      const resized = downscale(decoded, scale)
      if (resized.width < 48 || resized.height < 48) break
      if (mt === 'image/png') {
        const enc = encodeImage(resized, 'image/png', 100)
        if (enc && byteSize(enc.b64) <= maxBytes) { result = enc; break }
        // PNG stays huge for photos: try JPEG on the same frame.
        const jp = encodeImage(resized, 'image/jpeg', 82)
        if (jp && byteSize(jp.b64) <= maxBytes) { result = jp; break }
      } else {
        const enc = encodeImage(resized, 'image/jpeg', 82)
        if (enc && byteSize(enc.b64) <= maxBytes) { result = enc; break }
      }
    }
  }
  if (cache.size >= MAX_CACHE) {
    const first = cache.keys().next().value
    if (first !== undefined) cache.delete(first)
  }
  cache.set(key, result)
  return result
}
