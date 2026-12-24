# CLI 命令行

`deapth` 是 Deapth 的命令行入口，适用于脚本、自动化与终端交互。所有命令支持 `--help`，支持 `--profile`、`--workspace`、`--gateway` 等全局选项。

```bash
deapth --help
deapth <command> --help
```

## 全局选项

| 选项 | 说明 |
| --- | --- |
| `--profile <name>` | 使用指定 Profile（覆盖 sticky active profile） |
| `--workspace <name|.>` | 使用指定 Workspace（`.` 绑定当前目录） |
| `--gateway <auto|file>` | 附加到已运行网关（`auto` 读 `~/.deapth/gateway/runtime.json`） |
| `--verbose / -v` | 输出更多调试信息 |
| `--version / -V` | 显示版本 |

## 对话与会话

```bash
# 默认启动交互式 TUI；--cli 可切换经典行模式
deapth
deapth chat

# 单次查询
deapth run "总结这个仓库"
deapth chat -q "解释这个错误" --oneshot
deapth run -Q --format text "hello"      # 静默/纯文本
deapth run --format stream-json "hello"  # JSONL 事件流

# 会话管理
deapth sessions list
deapth sessions resume <id>
deapth sessions rename <id> "New title"
deapth sessions export <id> [output] --format json|jsonl|md
deapth sessions delete <id>
deapth sessions prune
deapth sessions optimize
deapth sessions repair --check-only
```

常用对话选项：

- `-q/--query`、`--query-file`、`--oneshot`
- `-m/--model`、`--provider`、`--base-url`、`--api-key`（仅本次运行）
- `--reasoning none|minimal|low|medium|high|xhigh|max`
- `-t/--toolsets`、`-s/--skills`
- `-r/--resume`、`-c/--continue`、`--in <dir>`、`-w/--worktree`
- `--checkpoints`、`--yolo`、`--safe-mode`、`--max-turns N`
- `--ignore-user-config`、`--ignore-rules`、`--pass-session-id`

## 技能（skills）

```bash
deapth skills list [query] [--json]
deapth skills view <name> [file_path]
deapth skills search <query> [--source skillhub,modelscope,clawhub|all]
deapth skills inspect <name>
deapth skills create <name> [--description D] [--body TEXT]
deapth skills install <path|git-url|github:owner/repo|source:id> [--version V] [--skill N|--all] [--force]
deapth skills update <name...> | --all [--force]
deapth skills info <source:id>
deapth skills sources
deapth skills uninstall <name>
deapth skills manage '<json>'
deapth skills list-files <name>
deapth skills write-file <name> <file_path> <content>
deapth skills remove-file <name> <file_path>
deapth skills check [--json]
deapth skills audit [--json]
deapth skills trust <path> / untrust <path>
```

## 记忆（memory）

```bash
deapth memory get memory|user
deapth memory set memory|user <text>
deapth memory read memory|user
deapth memory search <query>
deapth memory add memory|user|transient <text>
deapth memory project-read
deapth memory project-add <text>
deapth memory consolidate
deapth memory status
deapth memory audit --json
deapth memory doctor
deapth memory rebuild
deapth memory mode <mode>
deapth memory recall <query>
deapth memory prune
deapth memory compact
```

## 配置与模型

```bash
deapth config get <key>
deapth config set <key> <value>
deapth config unset <key>
deapth config show
deapth config path
deapth config validate
deapth model --list
deapth fallback list|add|remove|clear|test
deapth skin list|use
```

## MCP

```bash
deapth mcp list
deapth mcp get <name>
deapth mcp test <name>
deapth mcp install <name> <json|spec>
deapth mcp remove <name>
deapth mcp enable <name>
deapth mcp disable <name>
deapth mcp login <name>
deapth mcp logout <name>
```

## 插件（plugins）

```bash
deapth plugins list
deapth plugins validate <path>
deapth plugins install <path|git|zip>
deapth plugins remove <name>
deapth plugins enable <name>
deapth plugins disable <name>
deapth plugins search <query>
deapth plugins update
deapth plugins adopt
```

## Profile / Workspace / Gateway

```bash
deapth profile list|use|create|delete|show|describe|rename|export|import
deapth workspace list|new|use|show|rename|bind-project|remove
deapth gateway run / status / attach
```

## 其他运维

```bash
deapth status
deapth doctor [--json] [--fix]
deapth bundles list|show|create|delete|reload
deapth curator status|clusters|archived|restore|prune|absorb
deapth cron ...
deapth logs ...
deapth backup ...
```

## 高级与运维命令

注册表中还包含以下领域命令（均支持 `--help`）：

| 领域 | 命令 |
| --- | --- |
| 安装包/组合 | `deapth bundles list|show|create|delete|reload` |
| 技能整理 | `deapth curator status|clusters|archived|restore|prune|absorb` |
| 密钥库 | `deapth vault list|add|remove|key|sources|status` |
| 记忆本体 | `deapth ontology stats|entities|relations|events|neighbors|query` |
| 学习轨迹 | `deapth journey` |
| 皮肤外观 | `deapth skin list|use` |
| 生命周期钩子 | `deapth hooks list`（及配置） |
| 模型回退 | `deapth fallback list|add|remove|clear|test` |
| 审批 | `deapth approval list` / `allow <pattern>` |
| 诊断与状态 | `deapth status`、`deapth doctor [--json] [--fix]`、`deapth logs` |
| 备份恢复 | `deapth backup`（创建/导入/校验/保留） |
| 监控 | `deapth monitoring export` |
| 安全扫描 | `deapth security [--json]` |
| Profile 导入导出 | `deapth profile export|import`、`deapth profile describe` |
| 高级配置 | `deapth config migrate`、`deapth config locale`、`deapth config validate` |
| 网关 | `deapth gateway run|status|attach` |

> 不同版本的命令可能略有增减，以 `deapth <command> --help` 为准。
