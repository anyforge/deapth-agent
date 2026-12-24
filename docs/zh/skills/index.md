# 技能 Skills

Deapth 的技能是带 YAML frontmatter 的 `SKILL.md` 目录。技能目录可以包含脚本、模板、参考文档等子目录，按需加载，不常驻上下文。

## 目录结构

```
skills/
├── <skill-name>/
│   ├── SKILL.md
│   ├── references/
│   ├── templates/
│   ├── scripts/
│   └── assets/
└── <category>/
    └── <skill-name>/
        └── SKILL.md
```

`SKILL.md` 必须包含 frontmatter：

```markdown
---
name: my-skill
description: Short description used for discovery and prompt listing
---

# My Skill

Instructions...
```

## 增删改查（CLI）

```bash
deapth skills list
deapth skills view <name>
deapth skills create <name> --description "..." --body "..."
deapth skills search <query>
deapth skills inspect <name>
deapth skills uninstall <name>
deapth skills list-files <name>
deapth skills write-file <name> scripts/run.sh "..."
deapth skills remove-file <name> scripts/run.sh
```

批量操作可通过 `deapth skills manage '<json>'`，支持 `create / patch / write_file / remove_file / rename / delete / list_files`，并在文件锁保护下原子执行、失败回滚。

## 增删改查（GUI）

Workbench → Skills：

- **Upload skill ZIP**：
  - 单个技能 ZIP：根目录 `SKILL.md` 或 `my-skill/SKILL.md`；
  - 多技能平铺 ZIP：`skill-a/SKILL.md`、`skill-b/SKILL.md`；
  - 带分类 ZIP：`category/skill-a/SKILL.md`；
  - 可附加可选分类（单技能/平铺 ZIP 未指定分类时）；
  - 校验：ZIP 安全解压、大小/文件数/路径穿越、frontmatter 与技能名合法性；
  - 判重：ZIP 内重名、与已安装技能重名、目标目录存在都拒绝；全部通过后才写入；
- **Search online skills**：
  - 内置源与自定义源管理（启用/禁用、新建源）；
  - 结果按源分组展示在可滚动容器；
  - 未安装卡片可 Install 并选择 Uncategorized / Existing category / New category；
  - 已安装技能显示 Installed（按 id/name/frontmatter 判重）；
- **已安装**：按分类卡片网格展示，仅保留 Delete（带确认）。

## 在线市场源

默认内置源：

| 源 | 说明 | 默认启用 |
| --- | --- | --- |
| SkillHub (`skillhub`) | api.skillhub.cn 公开 API | 是 |
| ModelScope (`modelscope`) | ModelScope 技能 API | 是 |
| ClawHub (`clawhub`) | clawhub.ai | 是 |
| QwenPaw (`qwenpaw`) | AgentScope 平台 | 否 |
| skills.sh (`skills_sh`) | skills.sh（需要 token） | 否 |
| GitHub | 直接 `github:owner/repo` 安装 | 仅安装 |

CLI：

```bash
deapth skills sources
deapth skills search pdf --source skillhub,modelscope
deapth skills install skillhub:pdf
deapth skills info skillhub:pdf
deapth skills update --all
```

在 GUI 中可以创建自定义源：填写 Source ID、显示名、协议类型（复用内置协议）、Base URL、Token env；后端 `skills.market.providers.<id>` 写入配置并热重建 provider。

## 项目本地技能与信任

- `skills.project_discovery: true` 时，会加载 `states/skills-trust.json` 中已 trust 的项目技能根；
- 使用 `deapth skills trust <path>` 添加信任，`deapth skills untrust <path>` 移除；
- 项目本地技能以 `project` 分类出现在列表中。

## 配置项

| 配置 | 说明 |
| --- | --- |
| `skills.create_dir` | 技能根目录（默认 `~/.deapth/skills`） |
| `skills.auto_load` | 始终注入全文的技能名列表 |
| `skills.write_approval` | `skill_manage` 写操作是否经过审批门 |
| `skills.ledger` | 技能加载使用账本（写入 `states/skills-ledger.jsonl`） |
| `skills.project_discovery` | 是否发现已 trust 的项目本地技能根 |

> `skills.*` 属于启动期配置，修改后重启网关生效。
