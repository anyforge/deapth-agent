/**
 * Toolset system: TOOLSETS categories + resolution (recursive includes) + per-session selection (enabled/disabled) + the default-off set.
 * Adapted from Hermes `tools/toolsets.py`: named groups, `resolve_toolset`, `_select_tool_names`, `_DEFAULT_OFF_TOOLSETS`.
 * Excluded (explicitly unwanted): kanban_*, bot/group-chat, and each messaging-platform bundle.
 */

/** Core tool list (adapted from Hermes `_HERMES_CORE_TOOLS`, kanban_* removed). */
export const CORE_TOOLS = [
  'web_search', 'web_fetch',
  'terminal', 'process_manage',
  'read_file', 'write_file', 'patch', 'search_files',
  'vision_analyze', 'image_generate', 'video_analyze', 'video_generate', 'ontology',
  'skills_list', 'skill_view', 'skill_manage', 'skill_market',
  'browser_exec', 'browser_cdp', 'browser_dialog', 'browser_vault',
  'text_to_speech',
  'todo_list', 'memory',
  'memory_search', 'memory_get', 'memory_timeline', 'memory_recall', 'memory_admin',
  'session_search',
  'clarify',
  'execute_code', 'delegate_task', 'workflow', 'ralph',
  'cronjob_manage',
  'computer_use',
  'manage_connections',
] as const

/** A toolset definition. */
export interface ToolsetDef {
  description: string
  tools: string[]
  /** Other toolsets referenced (expanded recursively). */
  includes?: string[]
  /** coding posture: auto-selected by session workspace, not stored in platform config. */
  posture?: boolean
  /** Session platforms this toolset exists on (empty = all platforms). */
  platforms?: ReadonlySet<string>
}

function ts(description: string, tools: readonly string[] = [], includes: readonly string[] = [], extra: Partial<ToolsetDef> = {}): ToolsetDef {
  return { description, tools: [...tools], includes: [...includes], ...extra }
}

/** coding toolset = core tools minus image_generate/text_to_speech/cronjob_manage/computer_use. */
const CODING_TOOLS = CORE_TOOLS.filter((t) => t !== 'image_generate' && t !== 'text_to_speech' && t !== 'cronjob_manage' && t !== 'computer_use')

/** Full toolset definitions (adapted from Hermes `TOOLSETS`, bot/messaging/kanban removed). */
export const TOOLSETS: Record<string, ToolsetDef> = {
  // base categories
  web: ts('Web research and page fetching tools (adapted from Hermes)', ['web_search', 'web_fetch']),
  search: ts('Web search only (no content extraction/scraping)', ['web_search']),
  vision: ts('Image analysis and vision tools', ['vision_analyze']),
  video: ts('Video analysis tools (opt-in, not in default toolset)', ['video_analyze']),
  image_gen: ts('Creative generation tools (images)', ['image_generate']),
  video_gen: ts('Video generation tools', ['video_generate']),
  computer_use: ts('Background desktop control via cua-driver MCP (screenshots, mouse, keyboard, scroll, drag; exposed as mcp__cua-driver-mcp__* tools)', ['computer_use', 'mcp__cua-driver-mcp__*']),
  terminal: ts('Terminal/command execution and process management tools', ['terminal', 'process_manage']),
  skills: ts('Access, create, edit, and manage skill documents', ['skills_list', 'skill_view', 'skill_manage', 'skill_market']),
  browser: ts('Browser automation over CDP', CORE_TOOLS.filter((t) => t.startsWith('browser_'))),
  cronjob: ts('Cronjob management tool', ['cronjob_manage']),
  file: ts('File manipulation: read, write, patch (fuzzy), search (content + files)', ['read_file', 'write_file', 'patch', 'search_files']),
  tts: ts('Text-to-speech', ['text_to_speech']),
  todo: ts('Task planning and tracking for multi-step work', ['todo_list']),
  memory: ts('Persistent memory across sessions (personal notes + user profile + v2 search/recall/lifecycle)', ['memory', 'memory_search', 'memory_get', 'memory_timeline', 'memory_recall', 'memory_admin']),
  context_engine: ts('Runtime tools exposed by the active context engine'),
  session_search: ts('Search and recall past conversations with summarization', ['session_search']),
  connections: ts('Remote connector discovery, execution, and account authorization', ['manage_connections']),
  clarify: ts('Ask the user clarifying questions', ['clarify']),
  code_execution: ts('Run Python scripts that call tools programmatically', ['execute_code']),
  delegation: ts('Spawn subagents with isolated context for complex subtasks', ['delegate_task']),
  workflow: ts('Run JavaScript workflow orchestration scripts over subagents (and optional fresh-agent Ralph loop)', ['workflow', 'ralph']),

  // scenario combos
  debugging: ts('Debugging toolkit', ['terminal', 'process_manage'], ['web', 'file']),
  safe: ts('Safe toolkit without terminal access', [], ['web', 'vision', 'image_gen']),

  // coding posture (auto-selected by workspace)
  coding: ts('Coding-focused toolset', CODING_TOOLS, [], { posture: true }),

  // full CLI / cron toolsets
  'deapth-cli': ts('Full interactive CLI toolset', CORE_TOOLS),
  'deapth-cron': ts('Default cron toolset', CORE_TOOLS),
}

/** Default-off toolsets (adapted from Hermes `_DEFAULT_OFF_TOOLSETS`). */
export const DEFAULT_OFF_TOOLSETS: ReadonlySet<string> = new Set([
  'spotify', 'discord', 'discord_admin', 'video', 'video_gen', 'a2a', 'kanban',
])

/**
 * Resolve a toolset: expand includes (recursively, cycle-safe), returning the tool-name list.
 * Adapted from Hermes `resolve_toolset`.
 */
export function resolveToolset(name: string, visited: ReadonlySet<string> = new Set()): string[] {
  const def = TOOLSETS[name]
  if (!def || visited.has(name)) return []
  const next = new Set(visited)
  next.add(name)
  const tools = [...def.tools]
  for (const included of def.includes ?? []) {
    tools.push(...resolveToolset(included, next))
  }
  return tools
}

/**
 * Session tool selection: expand enabled toolsets (including includes), subtract disabled toolsets.
 * Adapted from Hermes `_select_tool_names`. Returns the tool-name set.
 */
export function selectToolNames(enabled?: readonly string[], disabled?: readonly string[]): Set<string> {
  const selected = new Set<string>()
  for (const name of enabled ?? []) {
    for (const tool of resolveToolset(name)) selected.add(tool)
  }
  for (const name of disabled ?? []) {
    for (const tool of resolveToolset(name)) selected.delete(tool)
  }
  return selected
}
