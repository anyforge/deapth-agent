# 工作区与 Profile

Deapth 用 **Workspace** 管理任务空间与产物，用 **Profile** 管理身份与独立数据目录。

## Workspace

Workspace 代表一个任务空间：

- 拥有独立工作目录（`workspace/<id>`）、产物区 `artifacts/`、会话列表；
- 通过界面右上角或侧栏切换；
- 支持新建、重命名、切换当前、删除（非破坏性，保留文件与会话）；
- 可绑定一个真实项目目录（`projectDir`）作为默认 cwd/项目上下文。

常用 CLI：

```bash
deapth workspace list
deapth workspace new "Research"
deapth workspace use research
deapth workspace show
deapth workspace rename <id> "New Name"
deapth workspace bind-project <id> /path/to/project
deapth workspace remove <id>
```

桌面端 **Workbench → Workspaces** 支持刷新、切换、重命名、删除与新建。

## Profile

Profile 是**身份 + 独立数据目录**：

- 每个 Profile 有独立的 `config.yaml`、`skills/`、`mcp/`、`plugins/`、`persona/`、`memories/`、`sessions/` 等；
- 默认 Profile 为 `default`，数据直接在 `~/.deapth`；
- 其他 Profile 位于 `~/.deapth/profiles/<name>/`；
- 当前 Profile 记录在 `profiles/active.json`（或 `DEAPTH_PROFILE` 环境变量）。

### 创建与切换

```bash
deapth profile list
deapth profile use work
deapth profile create research --persona "A careful research assistant"
deapth profile show work
deapth profile rename research research-2
deapth profile delete old-profile
```

桌面端 **Workbench → Profiles**：

- **Reload**、已有 Profile 卡片（Switch / Rename / Delete / Configure）；
- **New profile** 表单：
  - Profile name；
  - **Copy assets from**：从 `default` 或已有 Profile 拷贝 `config.yaml、skills、mcp、plugins、persona`（不拷贝 sessions/logs/states）；
  - Persona 四块：**Identity / Soul / Rules / Tools**，每块带说明与示例；
  - 保存为 `persona/persona.md`。

### Profile 独立配置

每个 Profile 的 **Configure** 面板可管理：

- **Skills**：勾选启用 -> 保留在 `skills/`；取消启用 -> 移动到 `skills-disabled/`；
- **MCP servers**：勾选启用/禁用，写回该 Profile 的 `mcp/servers.json` 的 `enabled` 字段；
- **Plugins**：勾选启用/禁用，写回该 Profile 的 `config.yaml` 的 `plugins.enabled / plugins.disabled`。

> 修改当前激活 Profile 的配置后，重启网关（桌面端退出重开或点击 Gateways → Restart gateway）生效；切换 Profile 后也需要重启桌面端让网关绑定到新 Profile 的 home。

## 路由与隔离

- 频道/连接器可以把消息路由到指定 Profile 与 Workspace；
- 每个 Workspace 可以独立设置审批策略（workspace approval）；
- Secrets 属于 Profile 私有 `.env`，不会泄露到其他 Profile。
