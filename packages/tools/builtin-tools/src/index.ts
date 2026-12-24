/**
 * Built-in tools: web_search + service exposure (memory/skills/delegate), plus the assembled file/shell section tools.
 * Adapted from the Hermes toolset: web search and exposing core services as LLM-callable tools.
 * Filesystem tools moved to @deapth/execution-file; terminal + process_manage to @deapth/execution-shell;
 * the sandbox (runCode) to @deapth/execution-sandbox.
 */

import { Context, Service } from '@deapth/cordis'
import type { ToolDefinition } from '@deapth/tools'
// import service packages to load the `ctx.memory` / `ctx.skills` / `ctx.delegate` / `ctx.mcp` module augmentations
import '@deapth/memory'
import type { MemoryOperation } from '@deapth/memory'
import '@deapth/skills'
import '@deapth/delegate'
import '@deapth/mcp'
import '@deapth/platform'
import '@deapth/scope'
import '@deapth/approval'
import { buildFileTools } from '@deapth/execution-file'
import { buildTerminalTool, buildProcessManageTool } from '@deapth/execution-shell'
import { toolDefinitions } from './plan-tools.ts'
import { buildCronjobManageTool } from './cron-tools.ts'
import { RecallToolsService } from './recall-tools.ts'
import { buildMemoryV2Tools } from './memory-v2-tools.ts'
import { buildSkillMarketTool } from './skill-market-tool.ts'
import { mediaTools } from './media-tools.ts'
import { browserTools, configureBrowser, configureApproval } from '@deapth/browser-harness'
import { buildConnectionTools } from './connection-tools.ts'
import { buildWorkflowTool, buildRalphTool } from './workflow-tools.ts'
import { buildOntologyTool } from './ontology-tool.ts'
import { buildExecuteCodeTool, type ExecuteCodeConfig } from './execute-code-tool.ts'
import { buildWebTools } from './web-tools.ts'
import type { WebToolsConfig } from './web-tools.ts'
import { lspTool } from './lsp-tool.ts'

export { RecallToolsService }
export { setClarifyCallback, setChannelClarifyCallback } from './plan-tools.ts'
export { vaultAdd, vaultList, vaultRemove, normalizeOrigin, vaultDir, vaultItem } from '@deapth/browser-harness'
export { setBrowserCdpUrl, localBrowserStatus, stopLocalBrowser, setVaultPromptCallback } from '@deapth/browser-harness'

export class BuiltinToolsService extends Service {
  static inject = ['tools', 'platform', 'memory', 'skills', 'delegate', 'mcp', 'scope', 'sandboxPolicy', 'approval', 'cron', 'web', 'processes', 'sessions', 'workflowEngine', 'subagents', 'subprocess'] as const

  constructor(ctx: Context, config: {
    enabled?: readonly string[]
    codeExecution?: ExecuteCodeConfig
    browser?: {
      cdpUrl?: string
      backend?: string
      autoLaunch?: boolean
      executablePath?: string
      userDataDir?: string
      chromiumArgs?: string[]
      headed?: boolean
      inactivityTimeoutSeconds?: number
      engine?: string
      cloudProvider?: string
      useRealProfile?: boolean
      realProfileSource?: string
    }
    web?: WebToolsConfig
    terminal?: {
      timeout?: number
      timeoutCap?: number
      maxOutputChars?: number
      completionOutputChars?: number
      maxWaitSeconds?: number
      maxBufferBytes?: number
    }
    workflow?: {
      enabled?: boolean
      maxResultChars?: number
      ralphEnabled?: boolean
      ralphProvider?: string
      ralphMaxRounds?: number
      ralphMaxHandoffChars?: number
      ralphMaxResultChars?: number
    }
  } = {}) {
    super(ctx, 'builtinTools')
    // toolset filter: register only tools within the enabled set (undefined = register all)
    const enabled = config.enabled ? new Set(config.enabled) : undefined
    // config.browser (browser.cdp_url / backend) → read by the browser tools
    configureBrowser(config.browser ?? {})
    // ctx.approval → the browser tools' approval gate (browser_exec / browser_vault)
    configureApproval(ctx.approval)

    // terminal + filesystem + sandbox section tools (already split under packages/execution/)
    // config.terminal.timeout / timeout_cap → the terminal tool's default timeout and hard ceiling;
    // config.terminal.{max_output_chars,completion_output_chars,max_wait_seconds,max_buffer_bytes}
    // → process_manage scrollback / completion tail / wait cap / foreground output buffer.
    const terminal = buildTerminalTool(ctx, config.terminal)
    const processManage = buildProcessManageTool(ctx, config.terminal)
    const fileTools = buildFileTools(ctx)

    // adapted from the reference implementation: web_search(queries[])/web_fetch(url) built on the ctx.web service; the old web_extract is no longer registered
    const webTools = buildWebTools(ctx, config.web ?? {})

    const memoryTool: ToolDefinition = {
      name: 'memory',
      description:
        'Maintain durable curated memory (MEMORY.md personal notes / USER.md user profile / project-level AGENTS.md·CLAUDE.md): target=memory|user are global files; target=project writes to the nearest project memory file upward from cwd (creates AGENTS.md if absent). ' +
        'Actions: action=read (read full text), action=consolidate (compact near capacity: merge duplicates and drop expired transient items); by default use operations for atomic batch add/patch/remove (char budget is checked against the final result). Use memory_search / memory_recall for retrieval and the ontology tool for entities/relations/events. ' +
        'Prefix entries by type for retrieval: [fact], [pref], [person], [project], [event], [procedure], [goal], [constraint], [identity]. ' +
        'Be restrained: store only stable, high-signal facts that persist across sessions, not task steps or transient state (use skills or session_search for those). Writes are approval-gated (config memory.write_approval).',
      parameters: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            enum: ['memory', 'user', 'project'],
            description: 'Target file: memory=global MEMORY.md; user=global USER.md; project=project-level AGENTS.md/CLAUDE.md',
          },
          action: {
            type: 'string',
            enum: ['read', 'consolidate'],
            description: 'Optional top-level action (operations ignored when action is set): read=read full text; consolidate=compact near capacity (merge duplicates/clear expired transient items). Use memory_search for retrieval.',
          },
          operations: {
            type: 'array',
            description: 'Atomic batch changes for target (one change = single-element array). Char budget is checked against the final result, so old entries can be removed and new ones added in the same batch.',
            items: {
              type: 'object',
              properties: {
                action: { type: 'string', enum: ['add', 'patch', 'remove'], description: 'add=new entry; patch=replace old_text with content (keeps the rest of the entry); remove=delete the whole entry matching old_text' },
                content: { type: 'string', description: 'Required for add/patch: add=new entry text; patch=replacement text for old_text' },
                old_text: { type: 'string', description: 'Required for patch/remove: exact text copied from the existing entry; patch replaces this span (must occur once), remove deletes the whole entry' },
              },
              required: ['action'],
              additionalProperties: false,
            },
          },
        },
        required: ['target'],
      },
      execute: async (args: { target?: string; action?: string; operations?: MemoryOperation[] }, context?: { cwd?: string; projectDir?: string }) => {
        try {
          const target = String(args.target ?? 'memory')
          const action = args.action
          const cwd = context?.projectDir ?? context?.cwd ?? process.cwd()
          if (action === 'read') {
            if (target === 'project') {
              const r = await this.ctx.memory.projectRead(cwd)
              return `${r.message}${r.content ? `\n${r.content}` : ''}`
            }
            const kind = target === 'user' ? 'user' : 'memory'
            const text = await this.ctx.memory.get(kind)
            return text || `(${kind} is empty)`
          }
          if (action === 'consolidate') {
            if (target === 'project') return 'consolidate only applies to memory/user; project docs are edited directly.'
            const kind = target === 'user' ? 'user' : 'memory'
            const r = await this.ctx.memory.consolidate(kind)
            return `Consolidated ${kind}: removed ${r.removed} entr${r.removed === 1 ? 'y' : 'ies'}; ${r.before} → ${r.after} chars.`
          }
          if (!args.operations?.length) {
            return 'operations is required (or use action=read|search|consolidate).'
          }
          if (target === 'project') {
            const out: string[] = []
            for (const op of args.operations) {
              const res =
                op.action === 'add'
                  ? await this.ctx.memory.projectAdd(cwd, String(op.content ?? ''))
                  : op.action === 'patch'
                    ? await this.ctx.memory.projectPatch(cwd, String(op.old_text ?? ''), String(op.content ?? ''))
                    : op.action === 'remove'
                      ? await this.ctx.memory.projectRemove(cwd, String(op.old_text ?? ''))
                      : { ok: false, message: `unsupported operation '${String((op as { action?: unknown }).action)}'` }
              out.push(res.ok ? res.message : `error: ${res.message}`)
            }
            return out.join('\n')
          }
          const kind = target === 'user' ? 'user' : 'memory'
          const r = await this.ctx.memory.applyBatch(kind, args.operations ?? [])
          const usage = r.usage ? `（${r.usage}）` : ''
          if (r.success) return `${r.message ?? 'written'}${usage}`
          const extras = r.currentEntries?.length
            ? `\ncurrent_entries:\n${r.currentEntries.map((e) => `- ${e}`).join('\n')}`
            : ''
          return `${r.message ?? 'write failed'}${extras}`
        } catch (error) {
          return `memory failed: ${error instanceof Error ? error.message : String(error)}`
        }
      },
    }

    const skillsList: ToolDefinition = {
      name: 'skills_list',
      description: 'List available skills (optional category filter, or fuzzy query over name/description; returns qualified category/name — description).',
      parameters: {
        type: 'object',
        properties: {
          category: { type: 'string', description: 'Optional category filter to narrow results' },
          query: { type: 'string', description: 'Optional fuzzy search over skill name and description (ranked)' },
        },
      },
      execute: async (args: { category?: string; query?: string }) => {
        try {
          const q = args.query?.trim()
          if (q) {
            const hits = await this.ctx.skills.search(q, 20)
            if (args.category?.trim()) {
              const cat = args.category.trim()
              return hits.filter((h) => h.category === cat).map((h) => `${h.name}${h.description ? ` — ${h.description}` : ''}`).join('\n') || `(no skills matching '${q}')`
            }
            return hits.map((h) => `${h.name}${h.description ? ` — ${h.description}` : ''}`).join('\n') || `(no skills matching '${q}')`
          }
          const cat = args.category?.trim()
          if (cat) {
            const metas = await this.ctx.skills.listMeta()
            return metas.filter((m) => m.category === cat).map((m) => m.name).join('\n') || '(no skills)'
          }
          return (await this.ctx.skills.list()).join('\n') || '(no skills)'
        } catch (error) {
          return `skills_list failed: ${error instanceof Error ? error.message : String(error)}`
        }
      },
    }

    const skillView: ToolDefinition = {
      name: 'skill_view',
      description: 'Load a skill SKILL.md; pass file_path (relative to the skill directory, e.g. references/api.md) to read a supporting file.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Skill name (from skills_list).' },
          file_path: { type: 'string', description: "Optional supporting file inside the skill (e.g. 'references/api.md'); default SKILL.md." },
        },
        required: ['name'],
      },
      execute: async (args: { name: string; file_path?: string }) => {
        try {
          if (typeof args.file_path === 'string' && args.file_path.trim()) {
            const r = await this.ctx.skills.loadFile(args.name, args.file_path.trim())
            return r.ok ? (r.content ?? '') : (r.message ?? `file not found for skill '${args.name}'`)
          }
          const content = await this.ctx.skills.load(args.name)
          return content || `skill '${args.name}' not found (use skills_list to see available skills).`
        } catch (error) {
          return `skill_view failed: ${error instanceof Error ? error.message : String(error)}`
        }
      },
    }

    const delegateTask: ToolDefinition = {
      name: 'delegate_task',
      description: 'Spawn one or more subagents in isolated child contexts and return their final results. Each tasks[] entry is one subagent (may run in parallel); action controls running subagents (list/steer/stop/continue).',
      parameters: {
        type: 'object',
        properties: {
          tasks: {
            type: 'array',
            minItems: 1,
            description: 'One subagent per entry; required for spawn; multiple entries run in parallel.',
            items: {
              type: 'object',
              properties: {
                goal: { type: 'string', description: 'What this subagent must accomplish. Be specific and self-contained.' },
                context: { type: 'string', description: 'Background this subagent needs: file paths, error messages, constraints. Each subagent only sees its own context, so repeat shared background in every task.' },
                output_schema: { type: 'object', description: 'JSON Schema the subagent final answer must satisfy (sent to the subagent upfront; the parent performs one bounded correction retry). Keep it permissive and require only fields you actually read.' },
                images: { type: 'array', items: { type: 'string', description: 'Local image path or http(s) URL' }, description: 'Images the subagent must see: local paths or http(s) URLs (screenshots, designs, charts). Do not put text files here — put their paths in context.' },
                role: { type: 'string', enum: ['leaf', 'orchestrator'], description: "Default leaf (cannot delegate further); orchestrator requires delegation.max_spawn_depth>1 to spawn children (children still obey the full blocked-tools policy)." },
                subagent_provider: { type: 'string', description: "Optional subagent provider route (e.g. acp for an external ACP agent; default spawn-in-process). Unsupported required capabilities fail loudly before start." },
              },
              required: ['goal'],
            },
          },
          action: {
            type: 'string',
            enum: ['spawn', 'list', 'steer', 'stop', 'continue'],
            default: 'spawn',
            description: "Online control of running subagents: 'list'=list id/goal/status; 'steer'=queue a correction message for a subagent (does not stop it); 'stop'=end a subagent early (partial result still returned); 'continue'=append an instruction to a completed subagent (continues its own conversation and returns like spawn). Control actions return immediately; only spawn requires tasks.",
          },
          background: {
            type: 'boolean',
            default: false,
            description: "For spawn only: when true, return task_id immediately without waiting; each subagent result is delivered via CompletionQueue as a new turn when the parent is idle; use action='list' to check progress.",
          },
          subagent_id: { type: 'string', description: "Required for action='steer'/'stop'/'continue' (id from spawn response or action='list')." },
          message: { type: 'string', description: "Required for action='steer': correction delivered as a user message after the subagent's current tool call; be explicit. For action='continue': the next instruction for the subagent." },
        },
        required: [],
      },
      execute: async (args: {
        tasks?: Array<{ goal: string; context?: string; output_schema?: unknown; images?: string[]; role?: 'leaf' | 'orchestrator'; subagent_provider?: string }>
        action?: 'spawn' | 'list' | 'steer' | 'stop' | 'continue'
        subagent_id?: string
        message?: string
        background?: boolean
      }, context) => {
        const action = args.action ?? 'spawn'
        const opts = { parentSessionId: context.sessionId, ...(context.allowedTools ? { allowedTools: context.allowedTools } : {}) }
        switch (action) {
          case 'spawn':
            return args.background === true
              ? this.ctx.delegate.spawnBackground(args.tasks ?? [], opts)
              : this.ctx.delegate.spawn(args.tasks ?? [], opts)
          case 'list':
            return this.ctx.delegate.list()
          case 'steer':
            return this.ctx.delegate.steer(args.subagent_id ?? '', args.message ?? '')
          case 'stop':
            return this.ctx.delegate.stop(args.subagent_id ?? '')
          case 'continue':
            return this.ctx.delegate.continueChild(args.subagent_id ?? '', args.message ?? '', opts)
        }
      },
    }

    const executeCodeTool = buildExecuteCodeTool(config.codeExecution, ctx)
    const builtins = [terminal, ...webTools, memoryTool, skillsList, skillView, delegateTask, executeCodeTool]
    const connectionTools = buildConnectionTools(ctx)
    const ontologyTool = buildOntologyTool(this.ctx.memory)
    const memoryV2Tools = buildMemoryV2Tools(this.ctx)
    const skillMarketTool = buildSkillMarketTool(this.ctx)
    const cronjobManageTool = buildCronjobManageTool(this.ctx)
    const workflowTools: ToolDefinition[] = []
    if (config.workflow?.enabled !== false) workflowTools.push(buildWorkflowTool(this.ctx, config.workflow ?? {}))
    if (config.workflow?.ralphEnabled === true) workflowTools.push(buildRalphTool(this.ctx, config.workflow ?? {}))
    const allTools = [...builtins, ...fileTools, ...toolDefinitions, processManage, cronjobManageTool, ...mediaTools, ...browserTools, lspTool, ...connectionTools, ontologyTool, ...memoryV2Tools, skillMarketTool, ...workflowTools]
    for (const tool of allTools) {
      if (enabled && !enabled.has(tool.name)) continue
      this.ctx.tools.register(tool)
    }
  }
}

export default BuiltinToolsService

declare module '@deapth/cordis' {
  interface Context {
    builtinTools: BuiltinToolsService
  }
}

