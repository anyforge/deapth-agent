---
name: dynamic-workflow
description: Scripted fan-out orchestration with the workflow tool (parallel / pipeline / adversarial verification).
---

# Dynamic Workflow（Deapth）

用 `workflow` 工具把大规模扇出写成可复查的 JavaScript 编排脚本：父上下文只保留最终返回值，中间结果留在脚本与工作区里。

## 何时用
- 可拆分单元很多（>~10）：逐文件审计、迁移、多角度调研、批量核对。
- 需要脚本化的并行 / 流水线 / 多轮验证（如 generate → refute → keep）。
- 单元之间无强串行依赖；强串行链路直接用普通工具。

## 何时不用
- 小任务：直接做或 `delegate_task` 一两个子代理。
- 需要跨进程/重启存活的长期任务：用 `cronjob` 或后台 `delegate_task(background=true)`（durable ledger + auto_resume）。
- 需要人工澄清的流程：`clarify` 子代理拿不到。

## 脚本约定
- `meta` 作为工具参数（`name`/`description`/可选 `whenToUse`/`phases`），**不要**在脚本里写 `export const meta`。
- `script` 只写函数体（普通 JS，顶层 await，最后 `return <JSON 值>`）。
- 可用 hook：
  - `await agent(prompt, { label?, phase?, provider?, model?, schema? })` → 子代理最终文本；带 `schema` 时返回校验后的对象；子代理失败返回 `null`（用 `.filter(Boolean)`）。
  - `pipeline(items, ...stages)` → 每项独立流水线，无 stage 屏障；stage 签名 `(prev, item, index)`；普通 throw 把该项降为 `null`。
  - `parallel(thunks)` → 并发跑零参函数并等全部（屏障）；throw 的 thunk 降为 `null`。
  - `phase(title)` / `log(message)` / `args`。
- 非法参数/未知 option/不支持的 schema/超 cap 会抛致命错误终止脚本，不会吞成 `null`。
- 线程内没有 fs/网络/timers/Node API：取数据用工具/子代理，脚本只编排。

## 推荐形态
1. **扇出-汇总**：`parallel` 对每个文件/端点调 `agent`；对每个结果用 `schema` 约束 `{verdict, issues[]}` 便于机械汇总。
2. **流水线**：`pipeline(units, planStage, actStage, verifyStage)`，避免整体屏障。
3. **对抗验证**：每个 finding 派 2 个独立 refuter，只有 refuter 不能反驳的才保留。
4. 结果用 `args` 传输入，最终返回结构化 `{ findings, summary, stats }`。

## 成本与上限
默认 `max_concurrent_agents` 按 CPU 自动、`max_total_agents=1000`、`max_items_per_call=4096`；配置在 `workflow.*`。脚本内 `agentsStarted` 超过单次上限会 fatal。

## Ralph
`ralph` 工具默认关闭（`workflow.ralph_enabled: true` 才可用）：仅在用户明确要求 fresh-agent 迭代时用；每轮全新上下文，只通过有界结构化 handoff（`continue|complete|blocked`）传递状态，共享工作区是长期记忆。
