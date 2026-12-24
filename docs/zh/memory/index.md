# 记忆 Memory

Deapth 记忆是持久化的分层文本存储，跨会话保存事实、用户偏好与短期上下文。

## 三层记忆

| 层 | 用途 | 说明 |
| --- | --- | --- |
| `memory` | Agent 的长期笔记 | 稳定事实、工作约定 |
| `user` | 用户画像 | 用户身份、偏好、习惯 |
| `transient` | 短期记忆 | 带 TTL，会衰减/过期，可关闭 |

## GUI 管理

Workbench → Memory：

- 分类卡片：`memory / user / transient` 三个标题与卡片网格贴合展示；
- 卡片显示内容（截断，悬停完整），操作 Edit（卡片内多行编辑）/ Delete；
- 新增记忆：多行 `<textarea>` 编辑器 + 分类选择 + Add memory；
- 搜索框：跨记忆搜索；
- 配置：Memory mode、Entry max chars、Archive on cleanup、Transient memory 开关与 TTL 天数。

所有 memory 设置都会热应用：`MemoryService.updateRuntimeConfig` 更新 MemoryStore 的条目截断、归档、transient 提取/TTL 以及 memory mode。

## CLI

```bash
deapth memory get memory
deapth memory get user
deapth memory set memory "Project uses pnpm"
deapth memory add user "Prefers Chinese"
deapth memory search <query>
deapth memory recall <query>
deapth memory status
deapth memory doctor
deapth memory rebuild
deapth memory prune
deapth memory compact
deapth memory mode standard|simple|advanced
```

## 配置

```yaml
memory:
  mode: standard
  entry_max_chars: 1000
  archive_enabled: true
  transient:
    enabled: true
    ttl_days: 7
```

- `mode: simple` 不注入 Memory system 详细说明；
- `entry_max_chars` 限制单条记忆长度；
- `archive_enabled` 清理时保留归档；
- `transient.enabled=false` 不提取/保留 transient 层。

## 工具

Agent 可通过 `memory` / `memory_search` / `memory_get` / `memory_timeline` / `memory_recall` / `memory_admin` 等工具读写、检索与维护记忆；写入受工具审批策略约束。
