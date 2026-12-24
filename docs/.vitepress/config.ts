import { defineConfig } from 'vitepress'

const base = process.env.DOCS_BASE || '/'

const sharedTheme = {
  logo: '/logo.svg',
  outline: { level: [2, 3] as [number, number], label: 'On this page' },
  docFooter: { prev: 'Previous', next: 'Next' },
  returnToTopLabel: 'Back to top',
  sidebarMenuLabel: 'Menu',
  darkModeSwitchLabel: 'Appearance',
  lightModeSwitchTitle: 'Switch to light',
  darkModeSwitchTitle: 'Switch to dark',
  socialLinks: [{ icon: 'github' as const, link: 'https://github.com/AnyForge/deapth-agent' }],
}

const enSidebar = [
  {
    text: 'Getting Started',
    items: [
      { text: 'What is Deapth', link: '/guide/introduction' },
      { text: 'Installation', link: '/guide/installation' },
      { text: 'Quickstart', link: '/guide/quickstart' },
      { text: 'Configuration', link: '/guide/configuration' },
      { text: 'Models & Providers', link: '/guide/models' },
      { text: 'Workspaces & Profiles', link: '/guide/workspaces-profiles' },
      { text: 'Desktop & Gateway', link: '/guide/gateway' },
      { text: 'Security & Approvals', link: '/guide/security' },
      { text: 'Workflow Recipes', link: '/guide/workflows' },
      { text: 'Voice', link: '/guide/voice' },
      { text: 'Upgrade, Migration & Uninstall', link: '/guide/upgrade-uninstall' },
    ],
  },
  {
    text: 'Interfaces',
    items: [
      { text: 'CLI', link: '/cli/' },
      { text: 'TUI', link: '/tui/' },
      { text: 'Deapth Desktop GUI', link: '/gui/' },
    ],
  },
  {
    text: 'Capabilities & Extensions',
    items: [
      { text: 'Skills', link: '/skills/' },
      { text: 'MCP Servers', link: '/mcp/' },
      { text: 'Plugins', link: '/plugins/' },
      { text: 'Plugin Development', link: '/plugins/development' },
      { text: 'Plugin API & Permissions', link: '/plugins/api' },
      { text: 'Cron Jobs', link: '/cron/' },
      { text: 'Memory', link: '/memory/' },
    ],
  },
  {
    text: 'Reference & Development',
    items: [
      { text: 'config.yaml Reference', link: '/reference/config' },
      { text: 'Settings Overview', link: '/reference/settings' },
      { text: 'Slash Commands', link: '/reference/slash' },
      { text: 'Tools & Toolsets', link: '/reference/tools' },
      { text: 'Gateway RPC Protocol', link: '/reference/rpc' },
      { text: 'Architecture & Development', link: '/development/' },
      { text: 'FAQ', link: '/faq' },
    ],
  },
]

const zhSidebar = [
  {
    text: '开始',
    items: [
      { text: '产品介绍', link: '/zh/guide/introduction' },
      { text: '安装', link: '/zh/guide/installation' },
      { text: '快速开始', link: '/zh/guide/quickstart' },
      { text: '核心配置', link: '/zh/guide/configuration' },
      { text: '模型与提供商', link: '/zh/guide/models' },
      { text: '工作区与 Profile', link: '/zh/guide/workspaces-profiles' },
      { text: '桌面端与网关', link: '/zh/guide/gateway' },
      { text: '安全与审批', link: '/zh/guide/security' },
      { text: '实战工作流', link: '/zh/guide/workflows' },
      { text: '语音配置', link: '/zh/guide/voice' },
      { text: '升级、迁移与卸载', link: '/zh/guide/upgrade-uninstall' },
    ],
  },
  {
    text: '使用界面',
    items: [
      { text: 'CLI 命令行', link: '/zh/cli/' },
      { text: 'TUI 终端界面', link: '/zh/tui/' },
      { text: 'Deapth Desktop GUI', link: '/zh/gui/' },
    ],
  },
  {
    text: '能力与扩展',
    items: [
      { text: '技能 Skills', link: '/zh/skills/' },
      { text: 'MCP 服务器', link: '/zh/mcp/' },
      { text: '插件 Plugins', link: '/zh/plugins/' },
      { text: '插件开发教程', link: '/zh/plugins/development' },
      { text: '插件 API 与权限', link: '/zh/plugins/api' },
      { text: '定时任务 Cron', link: '/zh/cron/' },
      { text: '记忆 Memory', link: '/zh/memory/' },
    ],
  },
  {
    text: '参考与开发',
    items: [
      { text: 'config.yaml 参考', link: '/zh/reference/config' },
      { text: '设置项总览', link: '/zh/reference/settings' },
      { text: '斜杠命令参考', link: '/zh/reference/slash' },
      { text: '工具与工具集', link: '/zh/reference/tools' },
      { text: 'Gateway RPC 协议', link: '/zh/reference/rpc' },
      { text: '架构与开发', link: '/zh/development/' },
      { text: 'FAQ 常见问题', link: '/zh/faq' },
    ],
  },
]

export default defineConfig({
  base,
  srcExclude: ['todo', 'README.md'],
  title: 'Deapth',
  description: 'The more human craft you put in, the more intelligence you get. Local-first self-improve AI agent with CLI, TUI, Desktop, skills, MCP, plugins and cron.',
  cleanUrls: true,
  appearance: 'dark',
  lastUpdated: true,
  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: `${base}logo.svg` }],
    ['link', { rel: 'preconnect', href: 'https://fonts.googleapis.com' }],
    ['link', { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: '' }],
    ['link', { rel: 'stylesheet', href: 'https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500;600&display=swap' }],
    ['meta', { name: 'theme-color', content: '#03080a' }],
    ['meta', { property: 'og:title', content: 'Deapth' }],
    ['meta', { property: 'og:description', content: 'The more human craft you put in, the more intelligence you get. Local-first self-improve AI agent.' }],
  ],
  themeConfig: {
    ...sharedTheme,
    nav: [
      { text: 'Guide', link: '/guide/introduction', activeMatch: '/guide/' },
      { text: 'CLI', link: '/cli/' },
      { text: 'TUI', link: '/tui/' },
      { text: 'GUI', link: '/gui/' },
      { text: 'Extensions', link: '/skills/', activeMatch: '/(skills|mcp|plugins|cron|memory)/' },
      { text: 'Reference', link: '/reference/config', activeMatch: '/reference/' },
    ],
    sidebar: enSidebar,
    search: {
      provider: 'local',
      options: {
        locales: {
          root: {
            translations: {
              button: { buttonText: 'Search docs', buttonAriaLabel: 'Search docs' },
              modal: { noResultsText: 'No results found', resetButtonTitle: 'Reset search', footer: { selectText: 'Select', navigateText: 'Navigate', closeText: 'Close' } },
            },
          },
          zh: {
            translations: {
              button: { buttonText: '搜索文档', buttonAriaLabel: '搜索文档' },
              modal: { noResultsText: '没有找到相关结果', resetButtonTitle: '清除查询条件', footer: { selectText: '选择', navigateText: '切换', closeText: '关闭' } },
            },
          },
        },
      },
    },
    footer: { message: 'The more human craft you put in, the more intelligence you get · Apache-2.0', copyright: 'Copyright © 2026 AnyForge' },
  },
  locales: {
    root: {
      label: 'English',
      lang: 'en-US',
      link: '/',
      themeConfig: {
        ...sharedTheme,
        nav: [
          { text: 'Guide', link: '/guide/introduction', activeMatch: '/guide/' },
          { text: 'CLI', link: '/cli/' },
          { text: 'TUI', link: '/tui/' },
          { text: 'GUI', link: '/gui/' },
          { text: 'Extensions', link: '/skills/', activeMatch: '/(skills|mcp|plugins|cron|memory)/' },
          { text: 'Reference', link: '/reference/config', activeMatch: '/reference/' },
        ],
        sidebar: enSidebar,
      },
    },
    zh: {
      label: '简体中文',
      lang: 'zh-CN',
      link: '/zh/',
      themeConfig: {
        ...sharedTheme,
        outline: { level: [2, 3] as [number, number], label: '本页目录' },
        docFooter: { prev: '上一页', next: '下一页' },
        returnToTopLabel: '回到顶部',
        sidebarMenuLabel: '菜单',
        darkModeSwitchLabel: '外观',
        lightModeSwitchTitle: '切换到浅色',
        darkModeSwitchTitle: '切换到深色',
        nav: [
          { text: '指南', link: '/zh/guide/introduction', activeMatch: '/zh/guide/' },
          { text: 'CLI', link: '/zh/cli/' },
          { text: 'TUI', link: '/zh/tui/' },
          { text: 'GUI', link: '/zh/gui/' },
          { text: '扩展', link: '/zh/skills/', activeMatch: '/zh/(skills|mcp|plugins|cron|memory)/' },
          { text: '参考', link: '/zh/reference/config', activeMatch: '/zh/reference/' },
        ],
        sidebar: zhSidebar,
        footer: { message: '有多少人工，就有多少智能 · Apache-2.0', copyright: 'Copyright © 2026 AnyForge' },
      },
    },
  },
})
