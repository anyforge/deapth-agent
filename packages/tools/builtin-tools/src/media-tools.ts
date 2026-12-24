/**
 * vision_analyze + image_generate + text_to_speech — re-adapted from the Hermes source.
 * Adapted from:
 *   - tools/vision_tools.py          (VISION_ANALYZE_SCHEMA + handler)
 *   - tools/image_generation_tool.py (IMAGE_GENERATE_SCHEMA)
 *   - tools/tts_tool.py              (TTS_SCHEMA)
 * schema fields/types/description copied verbatim; the handler uses fetch to call OpenAI-compatible
 * multimodal / image / TTS endpoints. Credentials read from DEAPTH_MODEL_API_KEY + DEAPTH_MODEL_BASE_URL, never hardcoded.
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import type { ToolDefinition, ToolExecutionContext } from '@deapth/tools'
import { selectImageGenProvider, selectVideoGenProvider } from '@deapth/tools'

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------

function toolError(msg: string): string {
  return JSON.stringify({ success: false, error: msg })
}

function envOr(name: string, fallback: string): string {
  return (process.env[name] || '').trim() || fallback
}

function ensureConfig(): { baseUrl: string; apiKey: string } {
  const apiKey = (process.env.DEAPTH_MODEL_API_KEY || '').trim()
  const baseUrl = (process.env.DEAPTH_MODEL_BASE_URL || '').trim().replace(/\/+$/, '')
  if (!apiKey) {
    throw new Error('DEAPTH_MODEL_API_KEY is not set. Set it to use vision / image / TTS tools.')
  }
  if (!baseUrl) {
    throw new Error('DEAPTH_MODEL_BASE_URL is not set. Set it to an OpenAI-compatible endpoint (e.g. https://api.openai.com/v1).')
  }
  return { baseUrl, apiKey }
}

function ensureVisionConfig(kind: 'image' | 'video'): { baseUrl: string; apiKey: string; model: string } {
  const baseUrl = envOr('DEAPTH_VISION_BASE_URL', envOr('DEAPTH_MODEL_BASE_URL', '')).replace(/\/+$/, '')
  const apiKey = envOr('DEAPTH_VISION_API_KEY', envOr('DEAPTH_MODEL_API_KEY', ''))
  const specific = envOr(kind === 'video' ? 'DEAPTH_VIDEO_MODEL' : 'DEAPTH_VISION_MODEL', '')
  const activeVision = envOr('DEAPTH_MODEL_VISION', '1') !== '0'
  const model = specific || (activeVision ? envOr('DEAPTH_MODEL_NAME', '') : '')
  if (!model) throw new Error('No vision-capable model configured. Set model.vision or configure a vision-capable provider/model (and detect capabilities in Models).')
  if (!apiKey) throw new Error('DEAPTH_VISION_API_KEY / DEAPTH_MODEL_API_KEY is not set for vision analysis.')
  if (!baseUrl) throw new Error('DEAPTH_VISION_BASE_URL / DEAPTH_MODEL_BASE_URL is not set for vision analysis.')
  return { baseUrl, apiKey, model }
}

async function jsonError(resp: Response, label: string): Promise<string> {
  const text = (await resp.text().catch(() => '')).slice(0, 500)
  return toolError(`${label} (HTTP ${resp.status}): ${text}`)
}

// ---------------------------------------------------------------------------
// image source resolution: URL / data: URL pass through; local paths (incl. ~, file://) read the file into a data: URL.
// adapted from Hermes vision_tools._prepare_image / image_source: local files base64-inlined, remote URLs passed through.
// ---------------------------------------------------------------------------

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
}

function mimeFromPath(p: string): string {
  const i = p.lastIndexOf('.')
  const ext = i >= 0 ? p.slice(i).toLowerCase() : ''
  return MIME_BY_EXT[ext] ?? 'image/png'
}

async function resolveImage(imageUrl: string): Promise<string> {
  const src = imageUrl.trim()
  if (src.startsWith('file://')) {
    const p = decodeURIComponent(src.slice('file://'.length))
    const data = await readFile(p)
    return `data:${mimeFromPath(p)};base64,${data.toString('base64')}`
  }
  if (/^(https?|data):/.test(src)) return src
  const p = src.startsWith('~/') ? join(homedir(), src.slice(2)) : src
  const data = await readFile(p)
  return `data:${mimeFromPath(p)};base64,${data.toString('base64')}`
}

// ---------------------------------------------------------------------------
// vision_analyze — adapted from tools/vision_tools.py VISION_ANALYZE_SCHEMA + handler
// ---------------------------------------------------------------------------

const VISION_ANALYZE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    image_url: {
      type: 'string',
      description: 'Image URL (http/https), local file path, or data: URL to load.',
    },
    question: {
      type: 'string',
      description: 'Your question or request about the image.',
    },
  },
  required: ['image_url', 'question'],
}

async function visionAnalyzeExecute(args: unknown, context: ToolExecutionContext): Promise<string> {
  const a = (args ?? {}) as { image_url?: unknown; question?: unknown }
  const imageUrl = String(a.image_url ?? '').trim()
  const question = String(a.question ?? '').trim()
  if (!imageUrl) return toolError('image_url is required')
  if (!question) return toolError('question is required')
  try {
    const cfg = ensureVisionConfig('image')
    const url = await resolveImage(imageUrl)
    const messages = [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `Fully describe and explain everything about this image, then answer the following question:\n\n${question}`,
          },
          { type: 'image_url', image_url: { url } },
        ],
      },
    ]
    const resp = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({ model: cfg.model, messages }),
      signal: context.signal,
    })
    if (!resp.ok) return jsonError(resp, 'vision API error')
    const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> }
    const content = data.choices?.[0]?.message?.content
    if (!content) return toolError('vision API returned no content')
    return content
  } catch (e) {
    return toolError(String(e instanceof Error ? e.message : e))
  }
}

// ---------------------------------------------------------------------------
// image_generate — adapted from tools/image_generation_tool.py IMAGE_GENERATE_SCHEMA
// ---------------------------------------------------------------------------

const IMAGE_GENERATE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    prompt: {
      type: 'string',
      description:
        'The text prompt describing the desired image. Be detailed and descriptive.',
    },
    aspect_ratio: {
      type: 'string',
      enum: ['landscape', 'square', 'portrait'],
      description: "The aspect ratio of the generated image. 'landscape' is 16:9 wide, 'portrait' is 16:9 tall, 'square' is 1:1.",
      default: 'landscape',
    },
  },
  required: ['prompt'],
}

const ASPECT_TO_SIZE: Record<string, string> = {
  landscape: '1536x1024',
  square: '1024x1024',
  portrait: '1024x1536',
}

async function imageGenerateExecute(args: unknown, context: ToolExecutionContext): Promise<string> {
  const rawArgs = (args ?? {}) as Record<string, unknown>
  const imageProvider = selectImageGenProvider(String(rawArgs.provider ?? process.env.DEAPTH_IMAGE_PROVIDER ?? '').trim() || undefined)
  if (imageProvider) {
    try {
      if (!imageProvider.available()) return JSON.stringify({ success: false, error: `image_gen provider '${imageProvider.name}' is unavailable${imageProvider.keyEnv ? ` (missing ${imageProvider.keyEnv})` : ''}`, error_type: 'provider_unavailable' })
      const result = await imageProvider.generate(rawArgs, { artifactDir: context.artifactDir })
      return JSON.stringify({ ...result, provider: imageProvider.name })
    } catch (e) { return JSON.stringify({ success: false, error: String((e as Error)?.message ?? e), provider: imageProvider.name, error_type: 'provider_error' }) }
  }
  const a = (args ?? {}) as { prompt?: unknown; aspect_ratio?: unknown }
  const prompt = String(a.prompt ?? '').trim()
  if (!prompt) return toolError('prompt is required for image generation')
  const aspectRatio = String(a.aspect_ratio ?? 'landscape').trim()
  const size = ASPECT_TO_SIZE[aspectRatio] ?? '1024x1024'
  try {
    const cfg = ensureConfig()
    const resp = await fetch(`${cfg.baseUrl}/images/generations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({ model: envOr('DEAPTH_IMAGE_MODEL', 'gpt-image-1'), prompt, size }),
      signal: context.signal,
    })
    if (!resp.ok) {
      const text = (await resp.text().catch(() => '')).slice(0, 500)
      return JSON.stringify({ success: false, image: null, error: `image API error (HTTP ${resp.status}): ${text}`, error_type: 'api_error' })
    }
    const data = (await resp.json()) as { data?: Array<{ url?: string; b64_json?: string }> }
    const image = data.data?.[0]?.url ?? data.data?.[0]?.b64_json
    if (!image) return JSON.stringify({ success: false, image: null, error: 'image API returned no image', error_type: 'no_image' })
    return JSON.stringify({ success: true, image, modality: 'text' })
  } catch (e) {
    return JSON.stringify({ success: false, image: null, error: String(e instanceof Error ? e.message : e), error_type: 'api_error' })
  }
}

// ---------------------------------------------------------------------------
// text_to_speech — adapted from tools/tts_tool.py TTS_SCHEMA
// ---------------------------------------------------------------------------

const CONFIGURED_VOICE_SENTENCE =
  'Voice, model and endpoint come from DEAPTH_TTS_MODEL / DEAPTH_TTS_VOICE and the configured DEAPTH_MODEL_* endpoint, not model-selected.'

const TTS_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    text: {
      type: 'string',
      description:
        'The text to convert to speech. The configured provider may enforce a per-request character limit; longer input can fail with the provider error unless split into multiple calls.',
    },
    output_path: {
      type: 'string',
      description: 'Optional custom file path to save the audio. Defaults to <DEAPTH_HOME>/states/cache/audio/tts_<timestamp>.mp3',
    },
    speed: {
      type: 'number',
      description: 'Playback speed multiplier. 1.0 = normal, 0.5 = very slow (language learning), 2.0 = fast. Overrides the speed configured in config.yaml.',
      minimum: 0.25,
      maximum: 4.0,
    },
    instructions: {
      type: 'string',
      description:
        'Optional voice-design guidance: tone, emotion, pacing, accent, ' +
        "whispering, impressions (e.g. 'Speak in a cheerful, excited whisper'). " +
        'Forwarded to the OpenAI backend (gpt-4o-mini-tts and OpenAI-compatible ' +
        "voice-design servers). Silently ignored by backends that don't support it.",
    },
  },
  required: ['text'],
}

async function ttsExecute(args: unknown, context: ToolExecutionContext): Promise<string> {
  const a = (args ?? {}) as { text?: unknown; output_path?: unknown; speed?: unknown; instructions?: unknown }
  const text = String(a.text ?? '').trim()
  if (!text) return toolError('Text is required')
  const speed =
    typeof a.speed === 'number' && Number.isFinite(a.speed)
      ? Math.max(0.25, Math.min(4.0, a.speed))
      : undefined
  try {
    const cfg = ensureConfig()
    const body: Record<string, unknown> = {
      model: envOr('DEAPTH_TTS_MODEL', 'gpt-4o-mini-tts'),
      input: text,
      voice: envOr('DEAPTH_TTS_VOICE', 'alloy'),
    }
    if (speed !== undefined) body.speed = speed
    if (typeof a.instructions === 'string' && a.instructions.trim()) body.instructions = a.instructions.trim()
    const resp = await fetch(`${cfg.baseUrl}/audio/speech`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify(body),
      signal: context.signal,
    })
    if (!resp.ok) return jsonError(resp, 'TTS API error')
    const buf = Buffer.from(await resp.arrayBuffer())
    const outPath =
      typeof a.output_path === 'string' && a.output_path.trim()
        ? a.output_path.trim().replace(/^~(?=$|\/)/, homedir())
        : join(process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth'), 'states', 'cache', 'audio', `tts_${Date.now()}.mp3`)
    await mkdir(dirname(outPath), { recursive: true })
    await writeFile(outPath, buf)
    return JSON.stringify({ success: true, file_path: outPath, provider: 'openai-compatible' })
  } catch (e) {
    return toolError(String(e instanceof Error ? e.message : e))
  }
}

// ---------------------------------------------------------------------------
// video_analyze — adapted from tools/vision_tools.py VIDEO_ANALYZE_SCHEMA + _handle_video_analyze
// ---------------------------------------------------------------------------

// extension → MIME (adapted from Hermes _VIDEO_MIME_TYPES: avi/mkv fall back to mp4)
const VIDEO_MIME_BY_EXT: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/mov',
  '.avi': 'video/mp4',
  '.mkv': 'video/mp4',
  '.mpeg': 'video/mpeg',
  '.mpg': 'video/mpeg',
}

function videoMimeFromPath(p: string): string {
  const i = p.lastIndexOf('.')
  const ext = i >= 0 ? p.slice(i).toLowerCase() : ''
  return VIDEO_MIME_BY_EXT[ext] ?? 'video/mp4'
}

// video source resolution: URL / data: URL pass through; local paths (incl. ~, file://) read the file into a data: URL.
async function resolveVideo(videoUrl: string): Promise<string> {
  const src = videoUrl.trim()
  if (src.startsWith('file://')) {
    const p = decodeURIComponent(src.slice('file://'.length))
    const data = await readFile(p)
    return `data:${videoMimeFromPath(p)};base64,${data.toString('base64')}`
  }
  if (/^(https?|data):/.test(src)) return src
  const p = src.startsWith('~/') ? join(homedir(), src.slice(2)) : src
  const data = await readFile(p)
  return `data:${videoMimeFromPath(p)};base64,${data.toString('base64')}`
}

const VIDEO_ANALYZE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    video_url: {
      type: 'string',
      description: 'Video URL (http/https) or local file path to analyze.',
    },
    question: {
      type: 'string',
      description: 'Your specific question about the video. The AI will describe what happens in the video and answer your question.',
    },
  },
  required: ['video_url', 'question'],
}

async function videoAnalyzeExecute(args: unknown, context: ToolExecutionContext): Promise<string> {
  const a = (args ?? {}) as { video_url?: unknown; question?: unknown }
  const videoUrl = String(a.video_url ?? '').trim()
  const question = String(a.question ?? '').trim()
  if (!videoUrl) return toolError('video_url is required')
  if (!question) return toolError('question is required')
  try {
    const cfg = ensureVisionConfig('video')
    const url = await resolveVideo(videoUrl)
    // adapted from the full_prompt + _media_messages of Hermes _handle_video_analyze (video_url content block).
    const messages = [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text:
              'Fully describe and explain everything happening in this video, ' +
              'including visual content, motion, audio cues, text overlays, and scene ' +
              `transitions. Then answer the following question:\n\n${question}`,
          },
          { type: 'video_url', video_url: { url } },
        ],
      },
    ]
    // video analysis goes through the OpenAI-compatible /chat/completions video_url content block; needs a video-capable model (e.g. Gemini).
    // endpoint/model overridden by DEAPTH_VIDEO_MODEL.
    const resp = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({ model: cfg.model, messages }),
      signal: context.signal,
    })
    if (!resp.ok) return jsonError(resp, 'video API error')
    const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> }
    const content = data.choices?.[0]?.message?.content
    if (!content) return toolError('video API returned no content')
    return content
  } catch (e) {
    return toolError(String(e instanceof Error ? e.message : e))
  }
}

// ---------------------------------------------------------------------------
// video_generate — adapted from tools/video_generation_tool.py VIDEO_GENERATE_SCHEMA
// ---------------------------------------------------------------------------

// adapted from Hermes agent/video_gen_provider.py: COMMON_ASPECT_RATIOS / COMMON_RESOLUTIONS / defaults.
const VIDEO_ASPECT_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9']
const VIDEO_RESOLUTIONS = ['480p', '540p', '720p', '768p', '1080p']

const VIDEO_GENERATE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    prompt: {
      type: 'string',
      description:
        'Text instruction describing the desired video, motion, ' +
        'subject, style, camera movement, etc.',
    },
    duration: {
      type: 'integer',
      description:
        'Desired video duration in seconds. Providers clamp to ' +
        'their supported range. Omit for the provider default.',
    },
    aspect_ratio: {
      type: 'string',
      enum: VIDEO_ASPECT_RATIOS,
      description: 'Output aspect ratio.',
      default: '16:9',
    },
    // adapted from a Hermes comment: image_url / reference_image_urls / negative_prompt / audio / seed / upscale
    // are capability-gated and only added in the dynamic schema; the skeleton doesn't statically expose them.
  },
  required: ['prompt'],
}

/** aspect ratio → the OpenAI /videos size param (Sora-style size values). */
const VIDEO_SIZE_BY_RATIO: Record<string, string> = {
  '16:9': '1280x720',
  '9:16': '720x1280',
  '1:1': '720x720',
  '4:3': '960x720',
  '3:4': '720x960',
  '3:2': '1080x720',
  '2:3': '720x1080',
  '21:9': '1280x548'
}

interface VideoJob {
  id?: string
  status?: string
  error?: { message?: string } | string
  [key: string]: unknown
}

async function videoGenerateExecute(args: unknown, context: ToolExecutionContext): Promise<string> {
  const rawArgs = (args ?? {}) as Record<string, unknown>
  const videoProvider = selectVideoGenProvider(String(rawArgs.provider ?? process.env.DEAPTH_VIDEO_PROVIDER ?? '').trim() || undefined)
  if (videoProvider) {
    try {
      if (!videoProvider.available()) return JSON.stringify({ success: false, video: null, error: `video_gen provider '${videoProvider.name}' is unavailable${videoProvider.keyEnv ? ` (missing ${videoProvider.keyEnv})` : ''}`, error_type: 'provider_unavailable' })
      const result = await videoProvider.generate(rawArgs, { artifactDir: context.artifactDir })
      return JSON.stringify({ ...result, provider: videoProvider.name })
    } catch (e) { return JSON.stringify({ success: false, video: null, error: String((e as Error)?.message ?? e), provider: videoProvider.name, error_type: 'provider_error' }) }
  }
  const a = (args ?? {}) as { prompt?: unknown; duration?: unknown; aspect_ratio?: unknown }
  const prompt = String(a.prompt ?? '').trim()
  if (!prompt) return toolError('prompt is required for video generation')
  const ratio = String(a.aspect_ratio ?? '16:9').trim()
  const model = envOr('DEAPTH_VIDEO_GEN_MODEL', 'sora-2')
  const base = (process.env.DEAPTH_VIDEO_GEN_BASE_URL || '').trim().replace(/\/+$/, '')
  const key = (process.env.DEAPTH_VIDEO_GEN_API_KEY || '').trim()
  try {
    const cfg = ensureConfig()
    const url = base || cfg.baseUrl
    const auth = key || cfg.apiKey
    const body: Record<string, unknown> = {
      model,
      prompt,
      size: VIDEO_SIZE_BY_RATIO[ratio] ?? '1280x720',
    }
    if (typeof a.duration === 'number' && Number.isFinite(a.duration) && a.duration > 0) {
      body.seconds = String(Math.round(a.duration))
    }
    const createResp = await fetch(`${url}/videos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${auth}` },
      body: JSON.stringify(body),
      signal: context.signal,
    })
    if (!createResp.ok) {
      const text = (await createResp.text().catch(() => '')).slice(0, 400)
      return JSON.stringify({
        success: false,
        video: null,
        error: `video API error (HTTP ${createResp.status}): ${text}`,
        error_type: createResp.status === 404 || createResp.status === 405 ? 'no_provider_configured' : 'api_error',
      })
    }
    let job = (await createResp.json()) as VideoJob
    const jobId = String(job.id ?? '')
    if (!jobId) {
      return JSON.stringify({ success: false, video: null, error: 'video API returned no job id', error_type: 'no_job' })
    }
    // poll until done (Sora-style: queued/in_progress → completed/failed); cap ~10 minutes
    const deadline = Date.now() + 10 * 60 * 1000
    while (job.status !== 'completed' && job.status !== 'failed' && job.status !== 'succeeded' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5000))
      if (context.signal?.aborted) throw new Error('aborted')
      const pollResp = await fetch(`${url}/videos/${encodeURIComponent(jobId)}`, {
        headers: { authorization: `Bearer ${auth}` },
        signal: context.signal,
      })
      if (!pollResp.ok) {
        const text = (await pollResp.text().catch(() => '')).slice(0, 400)
        return JSON.stringify({ success: false, video: null, error: `video poll error (HTTP ${pollResp.status}): ${text}`, error_type: 'api_error' })
      }
      job = (await pollResp.json()) as VideoJob
    }
    if (job.status === 'failed' || job.status === 'error') {
      const msg = typeof job.error === 'string' ? job.error : (job.error?.message ?? 'video generation failed')
      return JSON.stringify({ success: false, video: null, error: msg, error_type: 'generation_failed' })
    }
    if (job.status !== 'completed' && job.status !== 'succeeded') {
      return JSON.stringify({ success: false, video: null, error: `video job ${jobId} did not finish in time (status=${String(job.status)})`, error_type: 'timeout' })
    }
    const contentResp = await fetch(`${url}/videos/${encodeURIComponent(jobId)}/content`, {
      headers: { authorization: `Bearer ${auth}` },
      signal: context.signal,
    })
    if (!contentResp.ok) {
      const text = (await contentResp.text().catch(() => '')).slice(0, 400)
      return JSON.stringify({ success: false, video: null, error: `video download error (HTTP ${contentResp.status}): ${text}`, error_type: 'api_error' })
    }
    const buf = Buffer.from(await contentResp.arrayBuffer())
    const videoDir = context.artifactDir
      ? join(context.artifactDir, 'videos')
      : join(process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth'), 'workspace', 'default', 'artifacts', 'videos')
    await mkdir(videoDir, { recursive: true })
    const tag = String(context.sessionId ?? '').replace(/[^A-Za-z0-9]/g, '').slice(-8) || 'sess'
    const outPath = join(videoDir, `video-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp4`)
    await writeFile(outPath, buf, { flag: 'wx' })
    return JSON.stringify({ success: true, video: outPath, provider: 'openai-compatible', model, job_id: jobId })
  } catch (e) {
    return JSON.stringify({
      success: false,
      video: null,
      error: String(e instanceof Error ? e.message : e),
      error_type: 'api_error',
    })
  }
}

// ---------------------------------------------------------------------------
// exports
// ---------------------------------------------------------------------------

export const visionAnalyzeTool: ToolDefinition = {
  name: 'vision_analyze',
  description:
    'Analyze an image at an http(s) URL, local file path, or data: URL with the configured ' +
    'vision-capable model and answer a question about it. Returns the model text response.',
  parameters: VISION_ANALYZE_SCHEMA,
  execute: visionAnalyzeExecute,
}

export const imageGenerateTool: ToolDefinition = {
  name: 'image_generate',
  description:
    'Generate an image from a text prompt using the configured image-generation provider. ' +
    'Returns JSON with success and an image URL/data in the `image` field (or an error object).',
  parameters: IMAGE_GENERATE_SCHEMA,
  execute: imageGenerateExecute,
  serialOnly: true, // image generation is expensive with no concurrency benefit, run serially
}

export const textToSpeechTool: ToolDefinition = {
  name: 'text_to_speech',
  description:
    'Convert text to speech audio and save it to an mp3 file. Returns JSON with success/file_path; the client may render it as an audio attachment or file path. ' + CONFIGURED_VOICE_SENTENCE,
  parameters: TTS_SCHEMA,
  execute: ttsExecute,
  serialOnly: true, // audio synthesis is ordered by text, run serially
}

export const videoAnalyzeTool: ToolDefinition = {
  name: 'video_analyze',
  description:
    'Analyze a video from a URL or local file path using a multimodal AI model. ' +
    'Sends the video to a video-capable model (e.g. Gemini) for understanding. ' +
    'Use this for video files — for images, use vision_analyze instead. ' +
    'Supports mp4, webm, mov, avi, mkv, mpeg formats. ' +
    'Large videos may be slow; provider size limits apply.',
  parameters: VIDEO_ANALYZE_SCHEMA,
  execute: videoAnalyzeExecute,
}

export const videoGenerateTool: ToolDefinition = {
  name: 'video_generate',
  description:
    'Generate a video from a text prompt using the configured video-generation provider/model. ' +
    'The model/backend are user-configured through environment/plugin providers, not model-selected. ' +
    'Long-running generations may take 30 seconds to several minutes; the call blocks until the video is saved. ' +
    'Returns JSON with success and a local file path in the `video` field (or an error object).',
  parameters: VIDEO_GENERATE_SCHEMA,
  execute: videoGenerateExecute,
  serialOnly: true, // generation is expensive with no concurrency benefit, run serially
}

export const mediaTools: ToolDefinition[] = [visionAnalyzeTool, imageGenerateTool, textToSpeechTool, videoAnalyzeTool, videoGenerateTool]
export default mediaTools
