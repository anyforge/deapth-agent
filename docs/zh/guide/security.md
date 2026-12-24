# 安全与审批

Deapth 在本地运行，但仍需要明确的操作边界。安全模型包含审批门、Secrets 管理、工具开关、审批超时与拒绝熔断。

## 审批模式

```yaml
approvals:
  mode: smart          # manual | smart | off
  timeout: 300
  cron_mode: deny      # deny | approve
  denial_breaker_threshold: 3
```

- **manual**：危险操作总是询问用户；
- **smart**：由 guardian 策略评估（未注册 guardian 时回退人工审批）；
- **off**：自动批准（等价 YOLO，仅建议隔离环境使用）。

可在桌面端 **Agents & Tools → Approvals & tools** 中切换模式（热生效），CLI 会话可用 `--yolo` / `--safe-mode` 临时覆盖。

- `approvals.timeout`：审批超时秒数，超时按 fail-closed 处理；
- `approvals.cron_mode`：无人值守 cron 上下文的策略（deny 拒绝 / approve 放行）；
- `approvals.denial_breaker_threshold`：连续被 guardian 拒绝的熔断阈值（0 关闭）。

CLI：

```bash
deapth approval list
deapth approval allow <pattern>
```

## Secrets & Env

桌面端 **Workbench → Secrets & Env** 提供集中管理：

- 列出 `.env` 与进程环境中相关变量，以及被哪些 provider 引用；
- **Add secret**：写入 `~/.deapth/.env`（0600）；
- **Edit**：点击后读取当前值并允许修改（值按需读取，不在列表里批量暴露）；
- **Delete**：删除变量并刷新模型凭据；
- Provider 的 `Key env var` 可从 Secrets 名称中选择或手动输入。

> 请勿把 API Key 直接写入 `config.yaml` 或提交到 Git；模型提供商、MCP、Voice 均支持 `key_env` 引用 Secrets。

## 工具开关

桌面端 **Agents & Tools → Tool & approval settings**：

- 查看全部工具与可用状态；
- 搜索过滤、启用/禁用（持久化到 `agent.disabled_tools`）；
- 工具并发/超时/可用性探测 TTL 可配置并热生效。

## Profile 与工作区隔离

- 每个 Profile 独立 `.env`、技能、MCP、插件、记忆和会话；
- Workspace 可独立配置审批策略；
- 工作区目录与产物区隔离，默认沙箱可写边界为 Workspace。

## 文件与命令安全

- 工具调用受审批、scope、路径沙箱与危险命令检测约束；
- `skill_manage` 在开启 `skills.write_approval` 时会通过审批门请求确认；
- MCP 安装会校验命令/参数，阻断已知恶意模式与 shell 注入/持久化写法；
- 日志与诊断输出会按配置进行脱敏。
