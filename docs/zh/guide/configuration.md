# 核心配置

Deapth 的配置核心是 `~/.deapth/config.yaml`（YAML，支持注释）。`DEAPTH_HOME` 可以覆盖数据目录，`DEAPTH_PROFILE` 可以覆盖当前 Profile。

## 配置文件位置

| 文件 | 用途 |
| --- | --- |
| `~/.deapth/config.yaml` | 主配置：模型、工具、技能、MCP、记忆、定时任务、审批、插件等 |
| `~/.deapth/.env` | Secrets / 环境变量（0600，写入后 UI 不回显值） |
| `~/.deapth/persona/persona.md` | Profile 人格：Identity / Soul / Rules / Tools |
| `~/.deapth/mcp/servers.json` | MCP 服务器配置 |
| `~/.deapth/plugins/` | 插件目录 |
| `~/.deapth/profiles/<name>/` | 其他 Profile 的独立配置与数据 |

## 生成的配置模板

首次安装时（`deapth install` / 尚无配置文件时执行 `deapth config migrate`），`~/.deapth/config.yaml` **直接复制 `config.example.yaml` 生成**——保持完全一致的 v2 分组排版、双语注释和顶层顺序（`_config_version → model → agent → tools → security → memory → runtime → system_prompt → computer_use`）。`config.example.yaml` 是生成文件格式的单一事实来源。

- 已有 v2 配置：`deapth config migrate` 会保留你的注释、已改值与顺序，只把缺失的默认项合并进 YAML Document（先写备份）；
- 旧 v1 扁平配置：备份为 `config.yaml.bak-<ts>` 后重写为 v2 分组格式；
- 密钥不要写进 `config.yaml` —— 用 `.env` + `key_env`（`.env` 权限 `0600`）。

## 常用配置段

```yaml
model:
  provider: deepseek
  model: deepseek-chat
  base_url: https://api.deepseek.com/v1
  key_env: DEEPSEEK_API_KEY
  temperature: 0.2
  top_p: 0.95
  max_tokens: 8192
  context_length: 128000
  reasoning_effort: low   # off | minimal | low | medium | high | xhigh | max

model_providers:
  openai:
    base_url: https://api.openai.com/v1
    key_env: OPENAI_API_KEY
    model: gpt-4.1

agent:
  max_turns: 500
  max_iterations: 0
  auto_recovery_cycles: 5
  verify_on_stop: false

llm:
  max_retries: 3
  retry_base_delay_ms: 2000
  retry_max_delay_ms: 60000
  streaming_idle_timeout_seconds: 120
  api_timeout_seconds: 300

tools:
  max_parallel: 8
  execution_timeout_seconds: 300
  check_fn_ttl_ms: 30000

approvals:
  mode: smart           # manual | smart | off
  timeout: 300
  cron_mode: deny       # deny | approve
  denial_breaker_threshold: 3

memory:
  mode: standard
  entry_max_chars: 1000
  archive_enabled: true
  transient:
    enabled: true
    ttl_days: 7

skills:
  create_dir: ~/.deapth/skills
  auto_load: []
  write_approval: false
  ledger: true
  project_discovery: true

mcp:
  discovery_timeout: 10
  connect_timeout: 30
  call_timeout: 30
  retry_attempts: 0
  retry_delay_ms: 500

voice:
  mode: off             # off | on | all | voice_only
  stt_provider: local   # local | openai | groq | siliconflow | dashscope | custom
  stt_model: tiny
  tts_provider: local
```

## 运行模式与环境变量

| 变量 | 说明 |
| --- | --- |
| `DEAPTH_HOME` | 覆盖数据根目录（默认 `~/.deapth`） |
| `DEAPTH_PROFILE` | 指定本次运行的 Profile |
| `DEAPTH_APP_VERSION` | 桌面端注入，用于网关/运行时版本校验 |
| `DEAPTH_YOLO_MODE` | 进程级自动批准（谨慎） |
| `DEAPTH_LOG_LEVEL` | 日志级别（debug/info/warn/error） |

## 模型、Secrets 与热更新

- 保存即热应用（无需重启）：审批模式/超时/cron 模式/拒绝熔断、工具并发与超时（`tools.*`）、Agent 循环上限与重试退避（`agent.max_turns`、`agent.max_iterations`、`llm.max_retries`、`llm.retry_base_delay_ms` …）、委派限制、记忆选项、Cron 调度/超时、MCP 超时/重试、技能市场源、当前模型名 / provider 切换、`model.context_length`、`model.vision`、Voice/TTS provider 设置；
- 需要重启网关（桌面端：**Gateways → Local gateway → Restart gateway**，或退出重开桌面端；CLI：`deapth gateway restart`）：
  - **LLM 连接参数**：`model.base_url / api_key / key_env / models / api_mode / temperature / top_p / max_tokens / reasoning_effort / reasoning_overrides / default_headers / extra_headers / extra_body / fallback / credential_pool`，任意 `model_providers.*` 改动，以及 `llm.api_timeout_seconds / streaming_idle_timeout_seconds / credential_cooldown_*`，以及 `compression.*`、`fallback.*`、`credential_pool.*`、`self_improve.*`、`approvals.*`、`memory.*` —— LLM adapter 只在网关启动时构建，改配置不会重建；
  - `skills.create_dir / auto_load / write_approval / project_discovery`、`plugins.enabled/disabled`、`terminal.*`；
  - 切换当前 Profile（重启桌面端让网关绑定到新 Profile 的 home）。
- `model.test` / `model.detect` 每次直接读现盘配置，所以 provider 可以先测试再重启；真正对话用的是启动时构建的 adapter。
- 当"仅启动期生效"的配置与网关启动时不一致，桌面端 Workbench 会出现 **Restart required** 提示条并带 **Restart gateway** 按钮（`gateway.restartRequired`）。
- 修改配置后如连接的是远程网关，需要确保修改的是目标网关对应的 profile。

## 配置校验

```bash
deapth config show        # 当前生效配置（敏感值脱敏）
deapth config validate    # 校验配置
deapth config path        # 配置文件路径
```
