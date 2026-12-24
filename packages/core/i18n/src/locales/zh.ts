/** Chinese message dictionary — key set strictly mirrors en.ts (type-checked by dict.ts). */

import type { en } from './en.ts'

export const zh: Record<keyof typeof en, string> = {
  // ── CLI ────────────────────────────────────────────────────────────────────
  'cli.help': `deapth — deapth 智能体命令行工具

用法：
  deapth                          交互式对话（默认）
  deapth chat [--session <id>]    交互式对话 REPL
  deapth run "<prompt>"           单次对话，流式输出到 stdout
  deapth tui | deapth --tui         启动终端界面（React + Ink）

  deapth sessions list            列出会话
  deapth sessions resume <id>     恢复会话并继续对话
  deapth sessions rename <id> <title>   设置会话显示名
  deapth sessions export <id> [out]     导出会话（header + events）为 JSON
  deapth sessions optimize        从 jsonl 真相层重建 FTS 索引
  deapth sessions repair [--check-only] 扫描/修复损坏的 jsonl 行

  deapth skills list              列出技能
  deapth skills view <name>       打印技能的 SKILL.md
  deapth skills manage '<json>'   调用 skill_manage 工具

  deapth config get <key>         读取配置值（点分路径）
  deapth config set <key> <value> 写入配置值
  deapth config show              打印整个 config.yaml
  deapth config path              打印 config.yaml 路径
  deapth config migrate           补全缺失的默认配置段
  deapth locale [zh|en]           查看或切换界面语言（i18n.locale）

  deapth cron list                列出定时任务
  deapth cron status              定时任务状态摘要
  deapth cron pause <job>         暂停任务
  deapth cron resume <job>        恢复任务
  deapth cron run <job>           立即触发任务

  deapth memory get <target>      读取 MEMORY.md / USER.md（target: memory|user）
  deapth memory set <target> <text>  覆盖写 MEMORY.md / USER.md

  deapth approvals pending        列出待审批项
  deapth approvals approve <id>   批准一个待审批请求
  deapth approvals deny <id>      拒绝一个待审批请求

  deapth mcp list                 列出 MCP 服务器
  deapth mcp install <name> <url|command>  安装 MCP 服务器
  deapth mcp remove <name>        移除 MCP 服务器

  deapth curator status           合并候选 + 归档技能

  deapth doctor                   启动全部服务 + 健康检查
  deapth logs                     列出 ~/.deapth/logs 并查看最新日志尾部
  deapth status                   内核状态摘要
  deapth model                    当前模型（provider/model）
  deapth tools                    列出已注册工具
  deapth usage [--session <id>]   会话 token 统计

  deapth --version                打印版本
  deapth --help                   显示本帮助
`,
  'cli.unknownCommand': '未知命令: {cmd}',
  'cli.chatBanner': 'deapth — 交互式对话',
  'cli.chatHint': '输入 /help 查看命令，/exit 退出',
  'cli.replHelp': [
    '  /exit, /quit     退出',
    '  /<技能> <参数>   调用技能',
    '  <文本>           与智能体对话',
    '',
  ].join('\n'),
  'cli.replNoApproval': '（无待处理审批）',
  'cli.approvalTitle': '⚠️  审批请求',
  'cli.approvalDesc': '说明',
  'cli.approvalCmd': '命令',
  'cli.approvalPrompt': '请回复',
  'cli.autoDenied': '需要审批（{desc}）— 非交互模式自动拒绝',
  'cli.resumedSession': '已恢复会话 {id}',
  'cli.noSessions': '暂无会话',
  'cli.localeSet': '语言已切换为 {locale}',
  'cli.localeCurrent': '当前语言: {locale}',
  'cli.localeUsage': '用法: deapth locale <zh|en>',
  'cli.configSet': '已设置 {key}',
  'cli.configUpdated': '配置已更新（新增: {added}）。',
  'cli.configUpToDate': '配置已是最新。',

  // ── TUI ────────────────────────────────────────────────────────────────────
  'tui.bannerTagline': '智能体终端',
  'tui.conn.error': '错误',
  'tui.conn.connecting': '连接中…',
  'tui.conn.connected': '已连接',
  'tui.conn.offline': '离线',
  'tui.streaming': '流式输出中',
  'tui.busy': '（忙碌…）',
  'tui.help': [
    '/help              显示本帮助',
    '/sessions          列出并恢复会话',
    '/skills            列出技能',
    '/compress          压缩上下文',
    '/learn <需求>      从需求中学习技能',
    '/<技能> <参数>     调用技能',
    '/exit, /quit       退出',
    '<文本>             与智能体对话',
  ].join('\n'),
  'tui.sessionsTitle': '会话',
  'tui.sessionsEmpty': '（暂无会话）— 先对话，再 /sessions · esc 返回',
  'tui.sessionsHint': '↑/↓ 选择 · enter 恢复 · esc 返回',
  'tui.events': '条事件',
  'tui.approvalTitle': '⚠  需要审批',
  'tui.approveOnce': '[1] 批准一次',
  'tui.approveSession': '[2] 批准本会话',
  'tui.approveAlways': '[3] 永久批准',
  'tui.deny': '[4] 拒绝',
  'tui.thinkingLabel': '🧠 思考（{chars} 字 · {tok} tok）· ctrl+t {action}',
  'tui.thinkingFold': '折叠',
  'tui.thinkingUnfold': '展开',
  'tui.usage.ttft': '⏱ 首 tok {ttft}',
  'tui.usage.in': '输入 {in}',
  'tui.usage.out': '输出 {out}',
  'tui.usage.cache': '缓存 {cache}',
  'tui.requiresTty': 'deapth --tui 需要在终端（TTY）中运行',
  'tui.noApproval': '（无待处理审批）',
  'tui.resumeUsage': '用法: /resume <会话ID>',
  'tui.resumedSession': '已恢复会话 {id}',
  'tui.resumedMock': '已恢复会话 {id}（模拟）',
  'tui.slashNotConnected': '（模拟模式：斜杠命令未连接）',
  'cli.cleanupDryRun': 'dry-run：未删除任何文件。加 --yes 确认清理；已注册 workspace、当前会话与未过期缓存不会被触碰。',
  'gw.side.process_done': '[后台进程完成]',
  'gw.side.subagent_done': '[后台子代理完成]',
  'gw.side.task_done': '[后台任务完成]',
  'gw.side.failed': '[失败] {error}',
  'gw.side.cancelled': '[已取消]',
  'gw.sandbox.usage': '用法: /sandbox [status | read-only | workspace-write | danger-full-access]\n当前模式与 workspace 根也可用 `deapth sandbox status` 查看。',
} as const
