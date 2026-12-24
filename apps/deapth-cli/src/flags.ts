/**
 * Unified argument parsing for chat / run (adapted from Hermes chat flags).
 * Supports: -q/--query, --query-file, --oneshot, -m/--model, --provider, --base-url,
 * --api-key, --reasoning, -t/--toolsets, -s/--skills, -Q/--quiet, --format,
 * -r/--resume/--session, -c/--continue, --in, -w/--worktree, --checkpoints, --yolo,
 * --safe-mode, --max-turns, --ignore-user-config, --ignore-rules, --pass-session-id,
 * --create-if-missing, -v/--verbose, --gateway, --profile, --tui.
 */

export interface ChatOptions {
  query?: string
  queryFile?: string
  oneshot?: boolean
  model?: string
  provider?: string
  baseUrl?: string
  apiKey?: string
  reasoning?: string
  toolsets?: string
  skills?: string[]
  quiet?: boolean
  format?: 'text' | 'stream-json'
  resume?: string
  continueSession?: string | true
  createIfMissing?: boolean
  inDir?: string
  worktree?: boolean
  checkpoints?: boolean
  yolo?: boolean
  safeMode?: boolean
  maxTurns?: number
  ignoreUserConfig?: boolean
  ignoreRules?: boolean
  passSessionId?: boolean
  verbose?: boolean
  gateway?: string
  profile?: string
  workspace?: string
  tui?: boolean
  /** --cli: force the classic line CLI (don't enter the TUI). */
  cli?: boolean
}

export interface ParseResult {
  opts: ChatOptions
  positional: string[]
  error?: string
}

const BOOL_FLAGS: Record<string, keyof ChatOptions> = {
  '--oneshot': 'oneshot',
  '--quiet': 'quiet',
  '-Q': 'quiet',
  '--worktree': 'worktree',
  '-w': 'worktree',
  '--checkpoints': 'checkpoints',
  '--yolo': 'yolo',
  '--safe-mode': 'safeMode',
  '--ignore-user-config': 'ignoreUserConfig',
  '--ignore-rules': 'ignoreRules',
  '--pass-session-id': 'passSessionId',
  '--create-if-missing': 'createIfMissing',
  '--verbose': 'verbose',
  '-v': 'verbose',
  '--tui': 'tui',
  '--native': 'tui',
  '--cli': 'cli',
  '--dev': 'verbose',
}

const VALUE_FLAGS: Record<string, keyof ChatOptions> = {
  '--query': 'query',
  '-q': 'query',
  '--query-file': 'queryFile',
  '--model': 'model',
  '-m': 'model',
  '--provider': 'provider',
  '--base-url': 'baseUrl',
  '--api-key': 'apiKey',
  '--reasoning': 'reasoning',
  '--toolsets': 'toolsets',
  '-t': 'toolsets',
  '--format': 'format',
  '--resume': 'resume',
  '-r': 'resume',
  '--session': 'resume',
  '--in': 'inDir',
  '--max-turns': 'maxTurns',
  '--gateway': 'gateway',
  '--profile': 'profile',
  '--workspace': 'workspace',
}

export function parseChatArgs(argv: string[]): ParseResult {
  const opts: ChatOptions = {}
  const positional: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--') {
      positional.push(...argv.slice(i + 1))
      break
    }
    if (!a.startsWith('-') || a === '-') {
      positional.push(a)
      continue
    }
    // --key=value form
    let key = a
    let inlineValue: string | undefined
    const eq = a.indexOf('=')
    if (a.startsWith('--') && eq > 0) {
      key = a.slice(0, eq)
      inlineValue = a.slice(eq + 1)
    }
    if (key === '--skills' || key === '-s') {
      const list = opts.skills ?? []
      const next = inlineValue ?? argv[++i]
      if (next === undefined) return { opts, positional, error: `option ${key} requires a value` }
      for (const s of String(next).split(',').map((x) => x.trim()).filter(Boolean)) list.push(s)
      opts.skills = list
      continue
    }
    if (key === '--continue' || key === '-c') {
      if (inlineValue !== undefined) { opts.continueSession = inlineValue || true; continue }
      const next = argv[i + 1]
      if (next && !next.startsWith('-')) { opts.continueSession = next; i++ } else opts.continueSession = true
      continue
    }
    const boolKey = BOOL_FLAGS[key]
    if (boolKey) {
      ;(opts as unknown as Record<string, unknown>)[boolKey] = true
      continue
    }
    const valKey = VALUE_FLAGS[key]
    if (valKey) {
      const next = inlineValue ?? argv[++i]
      if (next === undefined) return { opts, positional, error: `option ${key} requires a value` }
      if (valKey === 'maxTurns') {
        const n = Number(next)
        if (!Number.isFinite(n) || n <= 0) return { opts, positional, error: `--max-turns expects a positive number, got '${next}'` }
        opts.maxTurns = Math.trunc(n)
      } else if (valKey === 'format') {
        if (next !== 'text' && next !== 'stream-json') return { opts, positional, error: `--format expects text or stream-json, got '${next}'` }
        opts.format = next
      } else {
        ;(opts as unknown as Record<string, unknown>)[valKey] = String(next)
      }
      continue
    }
    return { opts, positional, error: `unknown option '${a}' (try: deapth chat --help)` }
  }
  return { opts, positional }
}

/** Read query text: -q or --query-file ('-' reads stdin). */
export async function resolveQueryText(opts: ChatOptions, positional: string[]): Promise<string | undefined> {
  if (opts.queryFile) {
    const fs = await import('node:fs/promises')
    if (opts.queryFile === '-') {
      const chunks: Buffer[] = []
      for await (const c of process.stdin) chunks.push(Buffer.from(c))
      return Buffer.concat(chunks).toString('utf8')
    }
    return await fs.readFile(opts.queryFile, 'utf8')
  }
  if (opts.query !== undefined) return opts.query
  if (positional.length) return positional.join(' ')
  return undefined
}
