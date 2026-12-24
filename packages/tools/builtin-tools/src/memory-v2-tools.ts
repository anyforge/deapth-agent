/** Memory v2 tools: memory_search / memory_get / memory_timeline / memory_recall / memory_consolidate / memory_audit / memory_status / memory_check + memory_forget. */
import type { ToolDefinition } from '@deapth/tools'
import type { Context } from '@deapth/cordis'

export function buildMemoryV2Tools(ctx: Context): ToolDefinition[] {
  const mem = (): Context['memory'] => ctx.memory

  const memorySearch: ToolDefinition = {
    name: 'memory_search',
    description: 'Search the long-term memory index (curated/project memory, observations, summaries, facts, entity events). Fuses lexical + graph + time retrieval; returns id/kind/title/summary/time/score/total/next_offset (paginate with offset). memory_recall is budget-limited; if it reports dropped/truncated, page this index and drill down with memory_get.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Natural-language or keyword query' },
        kinds: { type: 'array', items: { type: 'string', description: 'Memory kind name' }, description: 'Optional kind filter (observation/summary/fact/memory/user/project/page/entity/event/relation)' },
        project_key: { type: 'string', description: 'Optional project directory/key filter' },
        session_id: { type: 'string', description: 'Optional session id filter' },
        type: { type: 'string', description: 'Optional type filter (e.g. decision/bugfix)' },
        top_k: { type: 'integer', description: 'Number of hits to return (default from config, max 100)' },
        offset: { type: 'integer', description: 'Pagination offset (default 0; use previous next_offset to continue)' },
      },
      required: ['query'],
    },
    execute: async (args: { query: string; kinds?: string[]; project_key?: string; session_id?: string; type?: string; top_k?: number; offset?: number }, context?: { sessionId?: string; projectDir?: string }) => {
      try {
        const r = await mem().searchV2(String(args.query ?? ''), {
          ...(args.kinds?.length ? { kinds: args.kinds } : {}),
          ...(args.project_key ? { projectKey: args.project_key } : {}),
          ...(args.session_id ? { sessionId: args.session_id } : {}),
          ...(args.type ? { type: args.type } : {}),
          ...(args.top_k ? { topK: args.top_k } : {}),
          ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
        })
        if (!r.hits.length) return JSON.stringify({ hits: [], degraded: r.degraded, routes: r.routes, total: r.total, offset: r.offset, next_offset: r.next_offset, note: 'no_match' })
        return JSON.stringify({ degraded: r.degraded, routes: r.routes, total: r.total, offset: r.offset, next_offset: r.next_offset, hits: r.hits.map((h) => ({ id: h.id, kind: h.kind, type: h.type, title: h.title, summary: h.summary ?? h.text.slice(0, 240), mentioned_at: h.mentioned_at, status: h.status, project_key: h.project_key, score: h.score, reasons: h.reasons })) })
      } catch (e) { return `memory_search failed: ${e instanceof Error ? e.message : String(e)}` }
    },
  }

  const memoryGet: ToolDefinition = {
    name: 'memory_get',
    description: 'Get detailed memory entries by id (observation/summary/fact/entity/event/page etc). ids may be an array or comma-separated; max 100. With include_blobs=true, also returns associated full blob originals (long fields/large tool outputs preserved verbatim).',
    parameters: {
      type: 'object',
      properties: { ids: { oneOf: [{ type: 'array', items: { type: 'string', description: 'Memory entry id' } }, { type: 'string' }], description: 'Array of ids or comma-separated ids' }, include_blobs: { type: 'boolean', description: 'true = include associated full blob original text' } },
      required: ['ids'],
    },
    execute: async (args: { ids?: string[] | string; include_blobs?: boolean }) => {
      try {
        const ids = Array.isArray(args.ids) ? args.ids : String(args.ids ?? '').split(',').map((s) => s.trim()).filter(Boolean)
        const docs = await mem().v2.get(ids, args.include_blobs === true)
        return JSON.stringify({ found: docs.length, docs })
      } catch (e) { return `memory_get failed: ${e instanceof Error ? e.message : String(e)}` }
    },
  }

  const memoryTimeline: ToolDefinition = {
    name: 'memory_timeline',
    description: 'View the memory timeline around an observation/keyword/time anchor (observation/summary/fact) to understand event ordering.',
    parameters: {
      type: 'object',
      properties: {
        anchor: { type: 'string', description: 'Anchor id or query term' },
        query: { type: 'string', description: 'Locate anchor via search query' },
        before: { type: 'integer', description: 'Items before anchor (default 5)' },
        after: { type: 'integer', description: 'Items after anchor (default 5)' },
        session_id: { type: 'string', description: 'Optional session id filter.' },
        project_key: { type: 'string', description: 'Optional project directory/key filter.' },
        limit: { type: 'integer', description: 'Maximum entries returned (default 20)' },
      },
    },
    execute: async (args: Record<string, unknown>) => {
      try {
        const docs = await mem().memoryTimeline({
          ...(typeof args.anchor === 'string' ? { anchor: args.anchor } : {}),
          ...(typeof args.query === 'string' ? { query: args.query } : {}),
          ...(typeof args.before === 'number' ? { before: args.before } : {}),
          ...(typeof args.after === 'number' ? { after: args.after } : {}),
          ...(typeof args.session_id === 'string' ? { sessionId: args.session_id } : {}),
          ...(typeof args.project_key === 'string' ? { projectKey: args.project_key } : {}),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        })
        return JSON.stringify({ count: docs.length, docs: docs.map((d) => ({ id: d.id, kind: d.kind, title: d.title, mentioned_at: d.mentioned_at, summary: d.summary ?? d.text.slice(0, 160), status: d.status })) })
      } catch (e) { return `memory_timeline failed: ${e instanceof Error ? e.message : String(e)}` }
    },
  }

  const memoryRecall: ToolDefinition = {
    name: 'memory_recall',
    description: 'Server-side context assembly: retrieve the most relevant memories and compress them into an injectable text block with [id] refs under a token budget/quota and cross-turn dedupe. Budget limits do not mean no memories exist: dropped/truncated/next_offset/hint point to memory_search pagination or memory_get drill-down; recently injected items return RECENTLY_INJECTED.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Question/topic to recall' },
        budget_tokens: { type: 'integer', description: 'Context budget (default from config: 1600)' },
        kinds: { type: 'array', items: { type: 'string', description: 'Memory kind name' }, description: 'Optional kind filter.' },
        project_key: { type: 'string', description: 'Optional project directory/key filter.' },
        session_id: { type: 'string', description: 'Optional session id filter.' },
      },
      required: ['query'],
    },
    execute: async (args: { query: string; budget_tokens?: number; kinds?: string[]; project_key?: string; session_id?: string }, context?: { sessionId?: string; projectDir?: string }) => {
      try {
        const r = await mem().memoryRecall(String(args.query ?? ''), {
          ...(typeof args.budget_tokens === 'number' ? { budgetTokens: args.budget_tokens } : {}),
          ...(args.kinds?.length ? { kinds: args.kinds } : {}),
          ...(args.project_key ? { projectKey: args.project_key } : {}),
          sessionId: args.session_id ?? context?.sessionId,
        })
        return JSON.stringify(r)
      } catch (e) { return `memory_recall failed: ${e instanceof Error ? e.message : String(e)}` }
    },
  }

  const memoryAdmin: ToolDefinition = {
    name: 'memory_admin',
    description: 'Unified memory maintenance/admin entry: action=status (mode/index/budget/lifecycle) | audit (duplicates/no-source/stale/loss) | doctor (check and repair JSONL tail/rebuild index) | rebuild (rebuild SQLite read model) | mode (switch simple/standard/advanced) | consolidate (dedupe/conflict deprecate/refresh pages, optional dry_run and LLM conflict resolution) | reflect (refresh pages / generate cited reflection) | prune (archive old/low-value items; days) | compact (archive deprecated JSONL rows) | forget (soft-forget ids).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'audit', 'doctor', 'rebuild', 'mode', 'consolidate', 'reflect', 'prune', 'compact', 'forget'], description: 'Admin action to run' },
        mode: { type: 'string', enum: ['simple', 'standard', 'advanced'], description: 'Target mode for action=mode' },
        dry_run: { type: 'boolean', description: 'For action=consolidate: preview only, do not write' },
        days: { type: 'integer', description: 'Retention days for action=prune' },
        ids: { oneOf: [{ type: 'array', items: { type: 'string', description: 'Memory entry id' } }, { type: 'string' }], description: 'Memory id list or comma-separated ids for action=forget' },
        reason: { type: 'string', description: 'Reason for action=forget' },
      },
      required: ['action'],
    },
    execute: async (args: { action: string; mode?: string; dry_run?: boolean; days?: number; ids?: string[] | string; reason?: string }) => {
      try {
        switch (args.action) {
          case 'status': return JSON.stringify(await mem().memoryStatus())
          case 'audit': return JSON.stringify(await mem().memoryAudit())
          case 'doctor': return JSON.stringify(await mem().memoryDoctor())
          case 'rebuild': return JSON.stringify(await mem().memoryRebuild())
          case 'mode': {
            if (!args.mode) return JSON.stringify({ error: 'mode is required for action=mode' })
            const prev = (await mem().memoryStatus()).mode
            return JSON.stringify({ previous: prev, mode: mem().memoryMode(String(args.mode)) })
          }
          case 'consolidate': return JSON.stringify(await mem().memoryConsolidate({ dryRun: args.dry_run === true }))
          case 'reflect': return JSON.stringify(await mem().memoryReflect())
          case 'prune': return JSON.stringify(await mem().memoryPrune(typeof args.days === 'number' ? args.days : undefined))
          case 'compact': return JSON.stringify(await mem().memoryCompact())
          case 'forget': {
            const ids = Array.isArray(args.ids) ? args.ids : String(args.ids ?? '').split(',').map((x) => x.trim()).filter(Boolean)
            return JSON.stringify(mem().v2.forget(ids, args.reason ?? 'user_forget'))
          }
          default: return JSON.stringify({ error: `unknown action: ${args.action}` })
        }
      } catch (e) { return `memory_admin(${args.action}) failed: ${e instanceof Error ? e.message : String(e)}` }
    },
  }

  return [memorySearch, memoryGet, memoryTimeline, memoryRecall, memoryAdmin]
}
