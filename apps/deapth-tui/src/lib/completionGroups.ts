import type { CompletionItem } from '../app/interfaces.js'

export interface CompletionGroup {
  key: string
  icon: string
  label: string
  rank: number
}

const GROUPS: Record<string, CompletionGroup> = {
  command: { key: 'command', icon: '[>]', label: '内置命令', rank: 0 },
  help: { key: 'help', icon: '[?]', label: '帮助', rank: 1 },
  skill: { key: 'skill', icon: '[*]', label: '技能', rank: 2 },
  mcp: { key: 'mcp', icon: '[@]', label: 'MCP', rank: 3 },
  tool: { key: 'tool', icon: '[#]', label: '工具', rank: 4 },
  widget: { key: 'widget', icon: '[+]', label: '组件', rank: 5 },
  arg: { key: 'arg', icon: '[:]', label: '参数', rank: 6 },
  other: { key: 'other', icon: '[~]', label: '其他', rank: 7 },
}

const HELP_NAMES = new Set(['/help', '/usage', '/shortcuts', '/keys'])

export function completionGroup(item: CompletionItem): CompletionGroup {
  if (item.kind === 'skill') return GROUPS.skill!
  if (item.kind === 'mcp') return GROUPS.mcp!
  if (item.kind === 'tool') return GROUPS.tool!
  if (item.kind === 'widget') return GROUPS.widget!
  if (item.kind === 'arg') return GROUPS.arg!
  const head = item.text.trim().toLowerCase().split(/\s+/)[0] ?? ''
  if (item.kind === 'help' || HELP_NAMES.has(head)) return GROUPS.help!
  if (item.kind === 'command') return GROUPS.command!
  // fallback: unrecognized kind (or missing kind, locally added items) all go into the "other" group, guaranteeing a default icon/label/order.
  return GROUPS.other ?? { key: 'other', icon: '[~]', label: '其他', rank: 99 }
}

export function completionGroupRank(item: CompletionItem): number {
  return completionGroup(item).rank
}

/** Stable by group rank, preserving backend/relevance order inside each group. */
export function sortCompletionItems(items: CompletionItem[]): CompletionItem[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => completionGroupRank(a.item) - completionGroupRank(b.item) || a.index - b.index)
    .map(x => x.item)
}
