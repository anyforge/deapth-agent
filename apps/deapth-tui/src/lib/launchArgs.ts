/** Unified TUI startup args → DEAPTH_TUI_* / DEAPTH_* environment variables (shared by `deapth chat [flags]` / `deapth --tui [flags]`). */
import { readFileSync } from 'node:fs'

const VALUE_FLAGS: Record<string, string> = {
  '--resume': 'resume', '-r': 'resume', '--session': 'resume', '--continue': 'continue', '-c': 'continue',
  '--query': 'query', '-q': 'query', '--query-file': 'query-file', '--image': 'image', '--in': 'query-file',
  '--model': 'model', '-m': 'model', '--provider': 'provider', '--cwd': 'cwd',
  '--skills': 'skills', '-s': 'skills', '--toolsets': 'toolsets', '-t': 'toolsets',
  '--max-turns': 'max-turns', '--gateway': 'gateway',
}
const BOOL_FLAGS = new Set(['--verbose', '-v', '--quiet', '-Q', '--yolo', '--ignore-rules', '--safe-mode', '--ignore-user-config', '--checkpoints', '--pass-session-id', '--accept-hooks', '--tui', '--native'])

export function parseTuiLaunchArgs(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): void {
  const positionals: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') { positionals.push(...argv.slice(i + 1)); break }
    if (!arg.startsWith('-') || arg === '-') { positionals.push(arg); continue }
    let key = arg
    let inline: string | undefined
    const eq = arg.indexOf('=')
    if (eq > 0) { key = arg.slice(0, eq); inline = arg.slice(eq + 1) }
    if (key === '--verbose' || key === '-v') { env.DEAPTH_TUI_TOOL_PROGRESS = 'verbose'; continue }
    if (key === '--quiet' || key === '-Q') { env.DEAPTH_TUI_TOOL_PROGRESS = 'off'; continue }
    if (key === '--yolo') { env.DEAPTH_YOLO_MODE = '1'; continue }
    if (key === '--ignore-rules') { env.DEAPTH_IGNORE_RULES = '1'; continue }
    if (key === '--safe-mode') { env.DEAPTH_SAFE_MODE = '1'; continue }
    if (key === '--ignore-user-config') { env.DEAPTH_IGNORE_USER_CONFIG = '1'; continue }
    if (key === '--checkpoints') { env.DEAPTH_TUI_CHECKPOINTS = '1'; continue }
    if (key === '--pass-session-id') { env.DEAPTH_TUI_PASS_SESSION_ID = '1'; continue }
    if (key === '--accept-hooks') { env.DEAPTH_ACCEPT_HOOKS = '1'; continue }
    if (key === '--tui' || key === '--native') continue
    if (key === '--continue' || key === '-c') { env.DEAPTH_TUI_RESUME = 'latest'; continue }
    const kind = VALUE_FLAGS[key]
    if (!kind) { continue /* unknown args ignored, forward-compatible with later extensions */ }
    const value = inline ?? argv[++i]
    if (value === undefined) continue
    if (kind === 'resume') env.DEAPTH_TUI_RESUME = value
    else if (kind === 'query') env.DEAPTH_TUI_QUERY = value
    else if (kind === 'query-file') { try { env.DEAPTH_TUI_QUERY = readFileSync(value, 'utf8') } catch { /* file unreadable: leave query empty */ } }
    else if (kind === 'image') env.DEAPTH_TUI_IMAGE = value
    else if (kind === 'model') env.DEAPTH_MODEL = value
    else if (kind === 'provider') env.DEAPTH_TUI_PROVIDER = value
    else if (kind === 'cwd') env.DEAPTH_CWD = value
    else if (kind === 'skills') env.DEAPTH_TUI_SKILLS = value
    else if (kind === 'toolsets') env.DEAPTH_TUI_TOOLSETS = value
    else if (kind === 'max-turns') env.DEAPTH_TUI_MAX_TURNS = value
    else if (kind === 'gateway') env.DEAPTH_GATEWAY = value
  }
  if (!env.DEAPTH_TUI_QUERY && positionals.length) env.DEAPTH_TUI_QUERY = positionals.join(' ')
}
