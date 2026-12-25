/** Single source of truth for rebindable desktop shortcuts (adapted from Hermes keybinds/actions + i18n labels). */
import type { OsKind } from './combos'

export type ShortcutCategory = 'composer' | 'session' | 'navigation' | 'view' | 'profiles'

export interface ShortcutAction {
  id: string
  category: ShortcutCategory
  en: string
  zh: string
  /** Canonical defaults for macOS. Windows/Linux differences are resolved in defaultsForAction(). */
  defaults: string[]
  /** Allow firing while typing in an input / textarea / contenteditable. */
  allowInInput?: boolean
}

export const SHORTCUT_CATEGORIES: ReadonlyArray<{ id: ShortcutCategory; en: string; zh: string }> = [
  { id: 'composer', en: 'Composer', zh: '输入区' },
  { id: 'session', en: 'Session', zh: '会话' },
  { id: 'navigation', en: 'Navigation', zh: '导航' },
  { id: 'view', en: 'View', zh: '视图' },
  { id: 'profiles', en: 'Profiles', zh: 'Profile' },
]

export const SHORTCUT_ACTIONS: readonly ShortcutAction[] = [
  // ── Composer ──
  { id: 'composer.focus', category: 'composer', en: 'Focus composer', zh: '聚焦输入框（非输入态）', defaults: ['/', 'enter'] },
  { id: 'composer.modelPicker', category: 'composer', en: 'Open model picker', zh: '打开模型选择器', defaults: ['mod+shift+m'] },
  { id: 'composer.voice', category: 'composer', en: 'Start / stop voice', zh: '开始 / 停止语音', defaults: ['mod+shift+v'] },
  { id: 'composer.reasoningUp', category: 'composer', en: 'Reasoning level up', zh: '提高推理强度', defaults: [] },
  { id: 'composer.reasoningDown', category: 'composer', en: 'Reasoning level down', zh: '降低推理强度', defaults: [] },
  { id: 'composer.dictate', category: 'composer', en: 'Start / stop dictation', zh: '开始 / 停止听写', defaults: [] },

  // ── Session ──
  { id: 'session.new', category: 'session', en: 'New session', zh: '新建会话', defaults: ['mod+n'] },
  { id: 'session.next', category: 'session', en: 'Next session', zh: '下一个会话', defaults: [] },
  { id: 'session.prev', category: 'session', en: 'Previous session', zh: '上一个会话', defaults: [] },
  { id: 'session.focusSearch', category: 'session', en: 'Search sessions', zh: '搜索会话', defaults: ['mod+shift+f'] },
  { id: 'session.togglePin', category: 'session', en: 'Pin / unpin current session', zh: '固定 / 取消固定当前会话', defaults: [] },
  { id: 'session.archive', category: 'session', en: 'Archive current session', zh: '归档当前会话', defaults: [] },
  { id: 'conversation.scrollPageUp', category: 'session', en: 'Scroll conversation up one page', zh: '会话向上翻页', defaults: ['pageup'] },
  { id: 'conversation.scrollPageDown', category: 'session', en: 'Scroll conversation down one page', zh: '会话向下翻页', defaults: ['pagedown'] },

  // ── Navigation ──
  { id: 'nav.commandPalette', category: 'navigation', en: 'Open command palette', zh: '打开命令面板', defaults: ['mod+k', 'mod+p'], allowInInput: true },
  { id: 'nav.settings', category: 'navigation', en: 'Open settings', zh: '打开设置', defaults: ['mod+,'] },
  { id: 'keybinds.openPanel', category: 'navigation', en: 'Open keyboard shortcuts', zh: '打开快捷键设置', defaults: ['mod+/'] },
  { id: 'nav.back', category: 'navigation', en: 'Go back (preview browser)', zh: '返回（预览浏览器）', defaults: ['mod+['] },
  { id: 'nav.forward', category: 'navigation', en: 'Go forward (preview browser)', zh: '前进（预览浏览器）', defaults: ['mod+]'] },
  { id: 'view.tab.1', category: 'navigation', en: 'Inspector: Trace', zh: '检查器：Trace', defaults: ['mod+1'] },
  { id: 'view.tab.2', category: 'navigation', en: 'Inspector: Browser', zh: '检查器：Browser', defaults: ['mod+2'] },
  { id: 'view.tab.3', category: 'navigation', en: 'Inspector: Files', zh: '检查器：Files', defaults: ['mod+3'] },
  { id: 'view.tab.4', category: 'navigation', en: 'Inspector: Artifacts', zh: '检查器：Artifacts', defaults: ['mod+4'] },

  // ── View ──
  { id: 'view.toggleSidebar', category: 'view', en: 'Toggle sessions sidebar', zh: '切换会话侧栏', defaults: ['mod+b'] },
  { id: 'view.toggleInspector', category: 'view', en: 'Toggle inspector panel', zh: '切换检查器面板', defaults: ['mod+j'] },
  { id: 'view.showBrowser', category: 'view', en: 'Open browser preview', zh: '打开浏览器预览', defaults: ['mod+shift+l'] },
  { id: 'view.findInPage', category: 'view', en: 'Find in conversation', zh: '会话内查找', defaults: ['mod+f'], allowInInput: true },
  { id: 'view.collapseGroups', category: 'view', en: 'Collapse / expand all groups', zh: '折叠 / 展开全部分组', defaults: ['mod+shift+g'] },
  { id: 'view.cycleSidebarGrouping', category: 'view', en: 'Cycle sidebar group collapse', zh: '循环侧栏分组折叠', defaults: [] },
  { id: 'appearance.toggleMode', category: 'view', en: 'Toggle light / dark', zh: '切换浅色 / 深色主题', defaults: ['shift+x'] },

  // ── Profiles ──
  { id: 'profile.next', category: 'profiles', en: 'Next profile', zh: '下一个 Profile', defaults: ['mod+shift+]'] },
  { id: 'profile.prev', category: 'profiles', en: 'Previous profile', zh: '上一个 Profile', defaults: ['mod+shift+['] },
  { id: 'profile.default', category: 'profiles', en: 'Switch to default profile', zh: '回到 default Profile', defaults: ['mod+d'] },
]

const ACTION_BY_ID = new Map(SHORTCUT_ACTIONS.map((a) => [a.id, a]))
export function getShortcutAction(id: string): ShortcutAction | undefined { return ACTION_BY_ID.get(id) }

/** Per-OS defaults: history chords use Alt+←/→ off macOS (mirrors Hermes). */
export function defaultsForAction(a: ShortcutAction, os: OsKind): string[] {
  if (os !== 'mac') {
    if (a.id === 'nav.back') return ['alt+left']
    if (a.id === 'nav.forward') return ['alt+right']
  }
  return a.defaults
}

export function labelForAction(a: { en: string; zh: string }, lang: string): string {
  return String(lang || '').toLowerCase().startsWith('zh') ? a.zh : a.en
}
