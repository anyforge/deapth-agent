# 插件 Plugins

Deapth 插件是可独立分发的 Node ESM 目录，可扩展工具、模型提供商、Web provider、审批策略、斜杠命令、技能 provider、频道等能力。支持 **Gateway 插件** 与 **UI 插件** 两类。

## 目录与清单

网关插件放在 `~/.deapth/plugins/<name>/`：

```
plugins/
└── my-plugin/
    ├── plugin.json        # 或 plugin.yaml / plugin.yml
    └── index.mjs          # 或 index.js / index.cjs，或 manifest.entry
```

UI 插件放在 `~/.deapth/plugins/ui/<id>/`，必须包含 `plugin.json`（供 Electron 桌面端加载）。

清单示例（`plugin.json`）：

```json
{
  "name": "my-plugin",
  "version": "1.0.0",
  "kind": "standalone",
  "entry": "index.mjs",
  "description": "Example Deapth plugin"
}
```

启用规则：`plugins.disabled` 优先；`kind: "model-provider"` 默认启用；其他插件需在 `plugins.enabled` 中显式启用。

## 增删改查（GUI）

Workbench → Plugins：

- **配置**：`plugins.enabled`、`plugins.disabled`、`plugins.clone_timeout_seconds`；
- **Upload plugin ZIP**：
  - 单插件 ZIP（根或单目录，manifest + 入口）；
  - 多插件平铺 ZIP（`plugin-a/plugin.json`、`plugin-b/plugin.json`）；
  - UI 插件路径 `ui/<id>/plugin.json`；
  - 校验 manifest、gateway 入口存在、UI 插件 plugin.json、重名与已有插件冲突；原子写入；
- **Search online plugins**：GitHub 仓库搜索，结果卡片（owner/★/分支/描述），Installed 标记，Install 下载 zipball 后走同一校验安装流程；结果区域可滚动；
- **已安装卡片**：
  - Gateway plugins：名称、版本、描述、kind、entry 状态、contributes；Delete；
  - UI plugins：id、版本、permissions、contributes、Preview（有入口时）、Delete。

## 增删改查（CLI）

```bash
deapth plugins list
deapth plugins validate <path>
deapth plugins install <path|git|zip>
deapth plugins remove <name>
deapth plugins enable <name>
deapth plugins disable <name>
deapth plugins search <query>
deapth plugins update
```

## 配置项

| 配置 | 说明 |
| --- | --- |
| `plugins.enabled` | 显式启用的插件名单 |
| `plugins.disabled` | 禁用的插件名单（优先于 enabled） |
| `plugins.clone_timeout_seconds` | 在线安装/下载插件包的超时（秒，默认 120） |

`plugins.enabled/disabled` 为启动期配置；`clone_timeout_seconds` 在下载安装时实时读取。

## UI 插件

UI 插件目录 `~/.deapth/plugins/ui/<id>/plugin.json` 由 Electron 主进程扫描并校验，桌面端 Workbench → Plugins 显示 UI 插件卡片并提供沙箱 iframe 预览（`sandbox="allow-scripts"`）。

开发插件的详细教程（生命周期、示例）见 [插件开发教程](/zh/plugins/development)，完整注册 API 与权限矩阵见 [插件 API 权限参考](/zh/plugins/api)。
