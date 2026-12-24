/**
 * Plan execution (`ctx.planMode`): plan-mode approval gate.
 * Adapted from similar implementations' `packages/plan/plan-mode`: boolean state + approve method + exit_plan_mode tool.
 * Simplified: doesn't carry over the whole projection / event-sourcing / commands / userQuestions suite,
 * keeps only "boolean state + approve gate + exit_plan_mode tool",
 * and agent-loop in plan mode emits a plan and waits for approval (inject guidance → the model calls exit_plan_mode, blocking until approved).
 */

import { Context, Service } from '@deapth/cordis'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ToolDefinition } from '@deapth/tools'

/** exit_plan_mode tool name (adapted from similar implementations' `EXIT_PLAN_MODE`). */
export const EXIT_PLAN_MODE = 'exit_plan_mode'

/** Default key when no session is specified. */
const DEFAULT_SESSION = '__default__'

/** plan service config (adapted from similar implementations' `PlanModeConfig`; section is the guidance injected while plan mode is active). */
export interface PlanModeConfig {
  /** Guidance injected into the model while plan mode is active; defaults to the built-in default. */
  section?: string
}

/** Plan-mode policy provider (registered via plugin API registerPlanProvider; the core built-in behavior when no provider exists). */
export interface PlanModeProvider {
  id: string
  name?: string
  /** Override the plan-mode guidance injected into the model (defaults to the core default). */
  section?: string
  /** Optional enter/exit plan-mode hooks (sync or async, failure doesn't affect core state). */
  onEnter?: (sessionId?: string) => void | Promise<void>
  onExit?: (sessionId?: string, reason?: string) => void | Promise<void>
  /** Optional normalization/validation on plan submission (throwing rejects the plan and stays in plan mode). */
  reviewPlan?: (plan: string, sessionId?: string) => string | void | Promise<string | void>
  /** Optional hook after a plan is approved. */
  onApprove?: (plan: string, sessionId?: string) => void | Promise<void>
  /** Allowed tool-name allowlist (returning undefined uses the core default: deny known write tools, allow the rest). */
  allowedTools?: readonly string[] | ((sessionId?: string) => readonly string[] | undefined)
  /** Tool-level hard gate: returns boolean or {allow, reason}; undefined falls back to allowedTools / the core default. */
  canUseTool?: (toolName: string, args: unknown, sessionId?: string) => boolean | { allow: boolean; reason?: string } | undefined | Promise<boolean | { allow: boolean; reason?: string } | undefined>
}

/** Built-in default guidance (adapted from similar implementations' `plan:policy` + Hermes `_PLAN_MODE_RULES` semantics). */
const DEFAULT_SECTION = [
  'You are in PLAN MODE — planning only.',
  '- Do not implement code or run mutating commands, commit, or push.',
  '- You may inspect the repo or context with read-only tools when needed.',
  '- Produce a plan, then call `exit_plan_mode` with the complete markdown plan',
  '  (starting with a # heading that names it). Do not start executing until the plan is approved.',
].join('\n')

/** Persisted plan record (~/.deapth/plans/). */
export type PlanStage = 'draft' | 'submitted' | 'approved' | 'executing' | 'done'
export interface PlanRecord { sessionId: string; plan: string; stage: PlanStage; createdAt: number; updatedAt: number; approvedAt?: number }

const PLAN_DENY_DEFAULT = new Set(['write_file', 'patch', 'terminal', 'execute_code', 'delegate_task', 'browser_exec', 'browser_vault', 'image_generate', 'video_generate', 'cronjob_manage', 'ha_call_service'])

/** Pending plan for approval (exit_plan_mode blocks waiting for approve/keepPlanning). */
interface PendingReview {
  plan: string
  resolve: (approved: boolean) => void
}

export class PlanModeService extends Service {
  static inject = ['tools'] as const

  /** Core default guidance (config.section wins). */
  private readonly baseSection: string
  private provider: PlanModeProvider | null = null

  /** Guidance injected into the model while plan mode is active (current provider override wins). */
  get section(): string { return this.provider?.section?.trim() || this.baseSection }

  /** Per-session plan-mode boolean state. */
  private readonly active = new Map<string, boolean>()

  /** Per-session pending plan. */
  private readonly pending = new Map<string, PendingReview>()

  private planDir(): string { return join(process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth'), 'plans') }
  private planFile(sessionId: string): string { return join(this.planDir(), `${sessionId.replace(/[^A-Za-z0-9._-]+/g, '_')}.json`) }

  constructor(ctx: Context, config: PlanModeConfig = {}) {
    super(ctx, 'planMode')
    this.baseSection = config.section?.trim() ? config.section.trim() : DEFAULT_SECTION
    this.ctx.tools.register(this.exitPlanModeTool())
  }

  /** Normalize the session key. */
  private key(sessionId?: string): string {
    return sessionId && sessionId.length > 0 ? sessionId : DEFAULT_SESSION
  }

  /** Register a plan policy provider (later registration overrides; disposer restores the previous/builtin). */
  registerProvider(provider: PlanModeProvider): () => void {
    const id = String(provider?.id ?? '').trim()
    if (!id) throw new Error('plan provider requires an id')
    const prev = this.provider
    this.provider = provider
    return () => { if (this.provider === provider) this.provider = prev }
  }

  /** Currently-active provider id ('builtin' without a plugin). */
  providerId(): string { return this.provider?.id ?? 'builtin' }
  /** Save/overwrite a plan record (default ~/.deapth/plans/<session>.json). */
  savePlan(sessionId: string, plan: string, stage: PlanStage = 'submitted'): PlanRecord {
    const file = this.planFile(sessionId)
    try { mkdirSync(this.planDir(), { recursive: true }) } catch { /* ignore */ }
    let prev: PlanRecord | undefined
    try { if (existsSync(file)) prev = JSON.parse(readFileSync(file, 'utf8')) as PlanRecord } catch { prev = undefined }
    const now = Date.now()
    const rec: PlanRecord = { sessionId, plan, stage, createdAt: prev?.createdAt ?? now, updatedAt: now, ...((stage === 'approved' ? prev?.approvedAt ?? now : prev?.approvedAt) ? { approvedAt: stage === 'approved' ? (prev?.approvedAt ?? now) : prev?.approvedAt } : {}) }
    try { writeFileSync(file, JSON.stringify(rec, null, 2) + '\n'); writeFileSync(join(this.planDir(), `${sessionId.replace(/[^A-Za-z0-9._-]+/g, '_')}.md`), plan + '\n') } catch { /* best-effort */ }
    return rec
  }

  getPlanRecord(sessionId: string): PlanRecord | undefined {
    try { const file = this.planFile(sessionId); if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8')) as PlanRecord } catch { /* ignore */ }
    return undefined
  }

  listPlanRecords(): PlanRecord[] {
    try { return readdirSync(this.planDir()).filter((f) => f.endsWith('.json')).map((f) => { try { return JSON.parse(readFileSync(join(this.planDir(), f), 'utf8')) as PlanRecord } catch { return null } }).filter((x): x is PlanRecord => Boolean(x)) } catch { return [] }
  }

  setPlanStage(sessionId: string, stage: PlanStage, plan?: string): PlanRecord | undefined {
    const rec = this.getPlanRecord(sessionId)
    if (!rec) return undefined
    const next = this.savePlan(sessionId, plan ?? rec.plan, stage)
    if (stage === 'approved' && !next.approvedAt) { next.approvedAt = Date.now(); try { writeFileSync(this.planFile(sessionId), JSON.stringify(next, null, 2) + '\n') } catch { /* ignore */ } }
    return next
  }

  /** Tool hard gate (sync part; the provider's async canUseTool is handled by checkToolAsync). */
  checkToolSync(sessionId: string | undefined, toolName: string, args: unknown): { allow: boolean; reason?: string } | null {
    if (!this.isActive(sessionId)) return { allow: true }
    if (toolName === EXIT_PLAN_MODE) return { allow: true }
    const p = this.provider
    const allowed = typeof p?.allowedTools === 'function' ? p.allowedTools(sessionId) : p?.allowedTools
    if (Array.isArray(allowed)) return allowed.includes(toolName) ? { allow: true } : { allow: false, reason: `plan mode allows only: ${allowed.join(', ')}` }
    if (PLAN_DENY_DEFAULT.has(toolName)) return { allow: false, reason: `plan mode is planning-only; tool '${toolName}' is blocked until the plan is approved (provider may override allowedTools/canUseTool)` }
    return { allow: true }
  }

  /** Async tool gate: supports the provider's sync/async canUseTool, falling back to the default policy on failure. */
  async checkToolAsync(sessionId: string | undefined, toolName: string, args: unknown): Promise<{ allow: boolean; reason?: string }> {
    if (!this.isActive(sessionId)) return { allow: true }
    if (toolName === EXIT_PLAN_MODE) return { allow: true }
    const p = this.provider
    if (p?.canUseTool) {
      try {
        const r = await p.canUseTool(toolName, args, sessionId)
        if (typeof r === 'boolean') return r ? { allow: true } : { allow: false, reason: `tool '${toolName}' denied by plan provider '${p.id}'` }
        if (r && typeof r === 'object') return { allow: Boolean(r.allow), ...(r.reason ? { reason: r.reason } : {}) }
      } catch (e) { return { allow: false, reason: `plan provider '${p.id}' canUseTool failed: ${String((e as Error)?.message ?? e)}` } }
    }
    return this.checkToolSync(sessionId, toolName, args) ?? { allow: true }
  }


  // ── boolean state ──────────────────────────────────────────────

  /** Whether in plan mode. */
  isActive(sessionId?: string): boolean {
    return this.active.get(this.key(sessionId)) ?? false
  }

  /** Enter plan mode. */
  enter(sessionId?: string): void {
    const k = this.key(sessionId)
    this.active.set(k, true)
    try { void Promise.resolve(this.provider?.onEnter?.(k)).catch(() => {}) } catch { /* ignore */ }
  }

  /** Exit plan mode. */
  exit(sessionId?: string): void {
    const k = this.key(sessionId)
    const was = this.active.has(k)
    this.active.delete(k)
    if (was) { try { void Promise.resolve(this.provider?.onExit?.(k, 'exit')).catch(() => {}) } catch { /* ignore */ } }
  }

  // ── approval gate ──────────────────────────────────────────────

  /** Current pending plan text (undefined when none). */
  pendingPlan(sessionId?: string): string | undefined {
    return this.pending.get(this.key(sessionId))?.plan
  }

  /** Whether there is a pending plan. */
  hasPending(sessionId?: string): boolean {
    return this.pending.has(this.key(sessionId))
  }

  /**
   * Approval granted: release the pending plan (exit_plan_mode returns approved=true) and exit plan mode.
   * With no pending plan, only exits plan mode. Returns whether a pending plan was actually released.
   */
  approve(sessionId?: string): boolean {
    const key = this.key(sessionId)
    const review = this.pending.get(key)
    if (review) {
      this.pending.delete(key)
      review.resolve(true)
    }
    this.active.delete(key)
    const saved = this.getPlanRecord(key)
    if (review || saved) {
      try { this.savePlan(key, review?.plan ?? saved?.plan ?? '', 'approved') } catch { /* best-effort */ }
      if (review) { try { void Promise.resolve(this.provider?.onApprove?.(review.plan, key)).catch(() => {}) } catch { /* ignore */ } }
    }
    return review !== undefined
  }

  /** Keep planning: release the pending plan (exit_plan_mode returns approved=false), staying in plan mode. */
  keepPlanning(sessionId?: string): boolean {
    const key = this.key(sessionId)
    const review = this.pending.get(key)
    if (review) {
      this.pending.delete(key)
      review.resolve(false)
    }
    return review !== undefined
  }

  // ── exit_plan_mode tool ───────────────────────────────────

  private exitPlanModeTool(): ToolDefinition {
    return {
      name: EXIT_PLAN_MODE,
      description:
        'Use only in plan mode. Present your plan for the user\'s review and, on approval, leave plan mode. ' +
        'The user may approve (carry out the plan from your next step) or keep planning — ' +
        'their feedback comes back in the tool result; revise and present again.',
      parameters: {
        type: 'object',
        properties: {
          plan: { type: 'string', description: 'The complete plan, as markdown, starting with a # heading that names it.' },
        },
        required: ['plan'],
      },
      serialOnly: true, // blocks waiting for approval, cannot run concurrently
      execute: async (args, context) => {
        const sessionId = context.sessionId ?? DEFAULT_SESSION
        if (!this.isActive(sessionId)) {
          throw new Error(`${EXIT_PLAN_MODE} is only available in plan mode`)
        }
        const plan = String((args as { plan?: unknown }).plan ?? '').trim()
        if (!/^#\s+\S/.test(plan)) {
          throw new Error(`${EXIT_PLAN_MODE} requires a non-empty markdown plan starting with a # heading`)
        }
        let finalPlan = plan
        if (this.provider?.reviewPlan) { try { const r = await this.provider.reviewPlan(plan, sessionId); if (typeof r === 'string' && r.trim()) finalPlan = r.trim() } catch (e) { throw new Error(`plan rejected by provider '${this.provider.id}': ${String((e as Error)?.message ?? e)}`) } }
        try { this.savePlan(sessionId, finalPlan, 'submitted') } catch { /* best-effort */ }
        const approved = await this.requestApproval(sessionId, finalPlan)
        if (approved) {
          this.exit(sessionId)
          return 'Plan approved — plan mode exited; carry out the plan starting with your next step.'
        }
        return 'The user chose to keep planning; revise the plan and present it again.'
      },
    }
  }

  /** Block waiting for approval: approve releases true, keepPlanning releases false. */
  private requestApproval(sessionId: string, plan: string): Promise<boolean> {
    const key = this.key(sessionId)
    // only one pending approval per session at a time; an old request is released as "keep planning" to avoid dangling
    const existing = this.pending.get(key)
    if (existing) {
      this.pending.delete(key)
      existing.resolve(false)
    }
    return new Promise<boolean>((resolve) => {
      this.pending.set(key, { plan, resolve })
    })
  }
}

export default PlanModeService

declare module '@deapth/cordis' {
  interface Context {
    planMode: PlanModeService
  }
}
