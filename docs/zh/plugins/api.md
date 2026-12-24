# 插件 API 与权限参考

Deapth 插件通过 `apply(ctx, config)` 接收一组扩展 API。所有注册函数返回 disposer（清理函数），卸载或热重载时会自动调用。敏感 API 需要 manifest 声明对应 `permissions`。

## 生命周期与清单

```json
{
  "name": "my-plugin",
  "version": "1.0.0",
  "kind": "standalone",
  "entry": "index.mjs",
  "permissions": ["tools", "web", "slash"],
  "description": "Example plugin"
}
```

入口模块导出：

```js
export const name = 'my-plugin'
export const inject = ['tools', 'web']
export function apply(ctx, config) { /* register...; return optional cleanup */ }
```

- `kind: "model-provider"` 的插件默认启用；其余需 `plugins.enabled` 显式启用；`plugins.disabled` 优先级更高；
- `apply` 可返回清理函数；注册 API 也各自返回 disposer；
- 单个插件加载失败会被隔离并记录日志，不影响其他插件与核心功能。

## 权限与 API 对照

| 权限 | API | 说明 |
| --- | --- | --- |
| `tools` | `ctx.tools.register(tool)` 或 `registerTool` | 注册工具定义（名称/描述/参数 schema/execute） |
| `hooks` | `ctx.hooks.registerHook(name, cb)` | 注册生命周期 Hook |
| `prompts` | `ctx.prompts.registerSystemPromptSection(section)` | 向系统提示注入区块（id/content/order/condition/budget） |
| `slash` | `ctx.slash.registerSlashCommand(cmd)` | 注册斜杠命令 |
| `cli` | `ctx.cli.registerCliCommand(cmd)` | 注册 CLI 子命令 |
| `skills` | `ctx.skills.registerSkill / registerSkillProvider` | 注册外部技能目录或动态技能 provider |
| `web` | `ctx.web.registerSearchProvider / registerFetchProvider` | 注册 Web 搜索/抓取 provider |
| `browser` | `ctx.browser.registerBrowserProvider` | 注册浏览器后端 |
| `media` | `ctx.imageGen.registerImageGenProvider` / `ctx.videoGen.registerVideoGenProvider` | 注册图片/视频生成 provider |
| `llm` | `ctx.llm.registerAdapter(routes, adapter, meta)` 或 `registerModelProvider` | 注册模型适配器/模型 provider |
| `memory` | `ctx.memory.registerMemoryProvider / registerMemoryBackend` | 注册记忆 provider / 存储后端 |
| `plan` | `ctx.plan.registerPlanProvider` | 注册 plan 模式 provider |
| `delegation` | `ctx.delegation.registerDelegationProvider` | 注册子代理委派 provider |
| `cron` | `ctx.cron.registerCronProvider` | 注册外部/混合定时调度 provider |
| `approval` | `ctx.approval.registerPolicyProvider` | 注册审批策略 provider |
| `context` | `ctx.contextEngine.registerContextEngine` | 注册上下文引擎（压缩/裁剪/请求组装） |
| `mcp` | `ctx.mcp.registerMcpServer(def)` | 注册 MCP 服务器 |
| `observability` | `registerObservabilityHook / registerObservabilitySink` | 注册可观测性 Hook/Sink |
| `terminal` | `ctx.terminal.registerTerminalBackend` | 注册终端执行后端 |
| `oauth` | `ctx.oauth.registerOAuthFlow` | 注册 OAuth 流程 |
| `vault` | `ctx.vault.registerVaultProvider` | 注册 Vault provider |
| `secrets` | `ctx.secrets.registerSecretProvider` | 注册 Secret provider |
| `channels` | `ctx.channels.registerAdapter` | 注册消息频道适配器 |
| `storage` | `sessionStore` 相关注册 | 注册会话存储后端 |
| `computer-use` | `ctx.computerUse.registerComputerUseProvider` | 注册 Computer Use provider |
| `ui` | `ctx.tui.registerTuiWidget` | 注册 TUI widget |
| `lsp` | `ctx.lsp.registerLspProvider` | 注册 LSP provider |

> 插件 API 名称与权限映射来自 `packages/plugins/plugin-loader`。未声明权限时调用对应注册函数会被拒绝。

## 工具示例（完整参数）

```js
export const name = 'weather-plugin'
export const inject = ['tools']

export function apply(ctx) {
  const dispose = ctx.tools.register({
    name: 'weather_lookup',
    description: 'Look up current weather for a city.',
    parameters: {
      type: 'object',
      properties: {
        city: { type: 'string', description: 'City name, e.g. "Shanghai"' },
      },
      required: ['city'],
      additionalProperties: false,
    },
    async execute(args, context) {
      const city = String(args?.city ?? '').trim()
      if (!city) return 'city is required'
      return JSON.stringify({ city, condition: 'sunny', temperature_c: 23 })
    },
  })
  return () => dispose?.()
}
```

## 贡献能力（capability）

插件还可以使用通用贡献 API（`registerSimplePluginCapability(kind, value)` 等）声明自身提供的能力，供宿主或其他插件发现；具体注册名以 `pluginCapabilities()` 为准。

## 调试与验证

```bash
deapth plugins list
deapth plugins validate ~/.deapth/plugins/my-plugin
```

- 查看 `~/.deapth/logs/deapth-<app>.log` 中的 `[plugin-loader]` 日志；
- 修改插件代码后重启网关，或在 Desktop → Plugins 重新上传；
- 使用 `ctx.logger?.info/warn` 记录插件日志。
