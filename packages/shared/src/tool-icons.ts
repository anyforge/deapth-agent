/**
 * tool name → display icon (adapted from Hermes tool registry's emoji conventions).
 * thinking / tools / skills / MCP each carry a leading icon in the TUI to distinguish their type.
 */
export const THINKING_ICON = '🧠'
export const SKILL_ICON = '⚡'
export const MCP_ICON = '🔌'
export const DEFAULT_TOOL_ICON = '⚡'

const TOOL_ICONS: Record<string, string> = {
  terminal: '💻',
  process_manage: '⚙️',
  execute_code: '🐍',
  read_file: '📄',
  write_file: '📝',
  patch: '🩹',
  search_files: '🔍',
  browser_exec: '🌐',
  browser_cdp: '🧪',
  browser_dialog: '💬',
  browser_vault: '🔐',
  clarify: '❓',
  delegate_task: '🔀',
  computer_use: '🖱️',
  manage_connections: '🔗',
  cronjob_manage: '⏰',
  memory: '🧠',
  memory_search: '🔎',
  skill_market: '🛍️',
  memory_admin: '🧠',
  memory_get: '📄',
  memory_timeline: '🧭',
  memory_recall: '📚',
  memory_consolidate: '🧩',
  memory_forget: '🗑️',
  memory_status: '📊',
  memory_audit: '🧾',
  memory_doctor: '🩺',
  memory_mode: '🎛️',
  memory_reflect: '🪞',
  ontology: '🕸️',
  skills_list: '📚',
  skill_view: '📖',
  skill_manage: '✏️',
  todo_list: '📋',
  web_search: '🔎',
  web_extract: '📰',
  vision_analyze: '👁️',
  image_generate: '🎨',
  text_to_speech: '🔊',
  session_search: '🗂️',
  exit_plan_mode: '🗺️',
  video_generate: '🎬',
  video_analyze: '🎥',
  x_search: '𝕏'
}

/** Get a tool's icon; unlisted ones get the default ⚡, MCP/connector tools (with a `:` or `mcp__` prefix) get 🔌. */
export const toolIcon = (name: string | undefined | null): string => {
  const key = String(name ?? '')
    .trim()
    .toLowerCase()

  const known = TOOL_ICONS[key]

  if (known) {
    return known
  }

  if (key.startsWith('mcp__') || key.includes(':')) {
    return MCP_ICON
  }

  return DEFAULT_TOOL_ICON
}
