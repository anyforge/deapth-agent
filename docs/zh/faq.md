# FAQ 常见问题

## 桌面端启动时说已有网关占用了锁，怎么办？

桌面端会自动探测并接管旧版本/失联网关；若仍提示占用，说明另一个客户端（例如 TUI）正在使用同一 Profile 的网关。可以：
- 关闭另一个客户端后重试；
- 或在 Gateways 页点击 **Restart gateway**；
- 或为桌面端切换到另一个 Profile。

## 桌面端连通但说话没有回复？

1. 检查 Models & Providers 中当前 provider/model 与凭证；
2. 点击 **Test** 与 `Test runtime`，确认 Base URL、key env 存在；
3. 查看 About & Diagnostics / 日志 `~/.deapth/logs/`。

## 改了设置为什么不生效？

大部分设置保存即热生效（审批、工具、Agent 循环上限、重试、委派、记忆、Cron、MCP、技能市场源、模型名称/视觉/上下文窗口、Voice）。

**需要重启网关的配置**（LLM adapter / 启动期接线在网关启动时构建一次）：

- LLM 连接参数：`model.base_url`、`api_key`、`key_env`、`models`、`temperature`、`top_p`、`max_tokens`、`reasoning_effort`、headers / `extra_body`、`fallback`、`credential_pool`、`model_providers.*`，以及 `llm.api_timeout_seconds` / `streaming_idle_timeout_seconds` / `credential_cooldown_*`；
- `skills.create_dir / auto_load / write_approval / project_discovery`、`plugins.enabled/disabled`、`terminal.*`；
- Profile 切换后需要重启桌面端使网关绑定新 Profile。

当"仅启动期生效"的配置与运行中网关启动时不一致，Workbench 会显示 **Restart required** 横幅和 **Restart gateway** 按钮。`model.test` 每次读现盘配置，不重启也能测试。详见 [配置说明](/zh/guide/configuration#模型-secrets-与热更新)。

## 视觉分析不可用？

- 确认当前模型或兜底视觉模型在 Models 页被标记为 `Vision ✓`；
- 如检测不准，在 provider/模型配置中手动写入 `vision` / `context_length` 或设置 `model.vision`；
- 确认 `vision_analyze` 所需的模型端点有 API Key（Secrets & Env）。

## 技能上传 ZIP 被拒绝？

- 每个技能目录必须包含带 YAML frontmatter 的 `SKILL.md`；
- 不能和已安装技能重名（同分类或同 id 都会判重）；
- ZIP 大小上限 25 MB，解压体积/文件数也有上限。

## MCP 安装失败？

- JSON 必须是 `mcpServers`、单对象或数组形式之一；
- stdio 需要 `command`（不允许 `mcp-remote` 这类包装器）；
- HTTP 的 `url` 与 header 鉴权 token 会转换到 Secrets，检查该 Profile 的 `.env` 中变量是否存在；
- 可在卡片上点 **Test** 查看错误详情。

## 如何只给某个 Profile 启用技能/MCP/插件？

进入 Profiles → 对应 Profile 的 **Configure**，勾选启用或禁用即可；技能会被移动到 `skills-disabled/`，MCP 写入该 Profile 的 `servers.json`，插件写入该 Profile 的 `config.yaml`。

## 文档站如何部署？

仓库包含 `.github/workflows/docs.yml`：推送到 `main` 且 `docs/**` 变更时自动构建 `docs/` 并部署到 GitHub Pages。若绑定自定义域名，请把 workflow 中 `DOCS_BASE` 设为 `/` 并添加 CNAME。

## 已知限制 / 明确不支持的边界

部分能力会明确返回不支持或受限，而不是假装成功：

- `session_search`：当前运行时无参数调用不支持，返回显式结构化错误；
- `wake.status`：未配置 wake 服务时返回不支持；
- `session.automation`：`/goal`、`/loop`、`/heartbeat` 自动化 RPC 当前运行时未实现（显式响应）；
- `terminal.resize`：非 PTY 后端下不支持或为空操作；
- Windows sandbox：相比 POSIX sandbox 能力有限，Windows 上请依赖审批与 workspace 边界。

这些边界由自动化 smoke 套件校验（`testings/smoke-tools-contract.mjs`、`testings/smoke-cleanup.mjs`）。
