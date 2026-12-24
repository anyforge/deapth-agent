# 插件开发教程

本教程带你从零编写一个 Deapth Gateway 插件：注册一个自定义工具，并可选注册 Web 搜索 provider / 斜杠命令等。

## 1. 创建目录与清单

```bash
mkdir -p ~/.deapth/plugins/hello-plugin
```

`~/.deapth/plugins/hello-plugin/plugin.json`：

```json
{
  "name": "hello-plugin",
  "version": "0.1.0",
  "kind": "standalone",
  "entry": "index.mjs",
  "description": "A simple hello tool plugin for Deapth"
}
```

## 2. 编写入口模块

`~/.deapth/plugins/hello-plugin/index.mjs`：

```js
export const name = 'hello-plugin'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const disposeTool = ctx.tools.register({
    name: 'hello_world',
    description: 'Return a friendly greeting. Use this to verify that the plugin is loaded.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Name to greet' },
      },
      additionalProperties: false,
    },
    async execute(args = {}) {
      const who = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : 'Deapth'
      return JSON.stringify({ ok: true, message: `Hello, ${who}!` })
    },
  })

  // Optional: register a slash command / prompt section depending on APIs injected by Deapth.
  return () => { disposeTool?.() }
}
```

> Deapth 插件 API 由 `ctx` 注入：`tools`（注册工具）、`web`（搜索/抓取 provider）、`llm`（模型适配器）、`approval`（策略 provider）、`skills`（技能源/provider）等。使用前请声明 `inject`，并在回调中保存注销函数用于清理。

## 3. 启用并重启网关

编辑 `~/.deapth/config.yaml`：

```yaml
plugins:
  enabled:
    - hello-plugin
  disabled: []
```

重启桌面端网关或在 Gateways 页点击 Restart gateway。然后在对话中询问“调用 hello_world 工具”，或在桌面端 Agents & Tools → Tools 列表看到 `hello_world`。

也可以直接在桌面端 Workbench → Plugins 上传 ZIP：把 `hello-plugin/` 打包成 zip 上传即可。

## 4. 开发指南：可选能力

### 注册 Web 搜索 Provider

```js
export const name = 'my-search'
export const inject = ['web']

export function apply(ctx) {
  return ctx.web.registerSearchProvider({
    id: 'my-search',
    title: 'My Search',
    description: 'Example search provider',
    available: () => true,
    ready: () => true,
    async search(req) {
      const res = await fetch(`https://example.com/search?q=${encodeURIComponent(req.query)}`)
      const data = await res.json()
      return {
        sources: (data.items ?? []).map((it) => ({
          url: String(it.url ?? ''),
          title: String(it.title ?? ''),
          snippet: String(it.snippet ?? ''),
        })),
      }
    },
  })
}
```

### 注册斜杠命令 / Prompt Section / 其他扩展

插件 API 由桌面端与网关的 `pluginLoader` 统一注入；常用扩展点包括：

- `ctx.tools.register(definition)`：注册工具；
- `ctx.web.registerSearchProvider / registerFetchProvider`：Web 搜索/抓取；
- `ctx.llm.registerAdapter(routes, adapter)`：注册模型适配器；
- `ctx.approval.registerPolicyProvider`：审批策略；
- `ctx.skills.registerSkillProvider`：动态技能源；
- `ctx.channels.registerAdapter`：消息频道适配器；
- `registerSkill`、`registerModelProvider` 等插件贡献 API（需要通过插件权限声明）。

> 具体权限由插件 manifest 的 `permissions` 声明；未声明权限时敏感注册 API 会被拒绝。

## 5. 常见问题

- **插件没加载**：检查 `plugins.enabled` 是否包含 manifest `name` 或目录名；查看 `~/.deapth/logs/deapth-<app>.log`；确保入口存在且可被 Node ESM 导入；
- **插件报错影响其他插件**：插件 loader 对单个插件加载失败做隔离并记录日志；
- **`duplicate tool`**：工具名全局唯一，避免与其他工具重名；
- **改了插件代码**：重启网关或使用 Plugins → Delete + 重新上传/重载；
- **UI 插件**：放在 `~/.deapth/plugins/ui/<id>/plugin.json`；桌面端会校验 manifest 并在沙箱 iframe 中预览，权限需要在 manifest 中声明。

## 6. 发布与分享

- 把插件目录打包为 zip（包含 manifest + 入口 + 依赖文件，不要带 `node_modules` 之外无关的大文件）即可在 Plugins 页上传；
- 推送到 GitHub 后，用户也可以通过 Plugins 页在线检索并 Install；
- 插件是纯 Node ESM，无需 Deapth 内部构建即可分发。
