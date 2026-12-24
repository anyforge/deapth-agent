/**
 * @deapth/workflow — the workflow capability seam (`ctx.workflowEngine`).
 *
 * Adapted from a similar implementation's `reference`: an engine provider (e.g. worker_thread) runs a model-written
 * JavaScript orchestration script; `workflow/*` events are observation-only, exposing no run control.
 */
import { Service } from '@deapth/cordis'
import type { Context } from '@deapth/cordis'

declare module '@deapth/cordis' {
  interface Context {
    workflowEngine: WorkflowEngine
  }
}

export type WorkflowRunId = string

export interface WorkflowPhase {
  title: string
  detail?: string
  provider?: string
  model?: string
}

export interface WorkflowMeta {
  name: string
  description: string
  whenToUse?: string
  phases?: WorkflowPhase[]
}

export type WorkflowStopReason = 'completed' | 'cancelled' | 'error'

export interface WorkflowResult {
  value: unknown
  stopReason: WorkflowStopReason
  error?: string
  agentsStarted: number
}

export interface WorkflowRunInfo {
  id: WorkflowRunId
  meta: WorkflowMeta
  parentSessionId?: string
}

export interface WorkflowAgentInfo {
  seq: number
  label: string
  phase?: string
  childId: string
}

export type WorkflowAgentOutcome = 'completed' | 'failed' | 'cancelled'

export interface WorkflowAgentEndInfo extends WorkflowAgentInfo {
  outcome: WorkflowAgentOutcome
}

export interface WorkflowResultInfo {
  stopReason: WorkflowStopReason
  error?: string
  agentsStarted: number
}

export type WorkflowEventName =
  | 'workflow/start'
  | 'workflow/phase'
  | 'workflow/log'
  | 'workflow/agent-start'
  | 'workflow/agent-end'
  | 'workflow/end'

export interface WorkflowStartRequest {
  script: string
  meta: WorkflowMeta
  args?: unknown
  subagentProvider?: string
  maxTotalAgents?: number
  parentSessionId?: string
  allowedTools?: readonly string[]
  signal?: AbortSignal
}

export interface WorkflowRun {
  readonly id: WorkflowRunId
  readonly meta: WorkflowMeta
  readonly result: Promise<WorkflowResult>
  cancel(reason?: string): void
  dispose(): Promise<void>
}

export type WorkflowErrorCode =
  | 'SCRIPT_PARSE'
  | 'META_INVALID'
  | 'INVALID_ARGUMENT'
  | 'UNSUPPORTED_OPTION'
  | 'UNSUPPORTED_SCHEMA'
  | 'AGENT_CAP'
  | 'ITEM_CAP'
  | 'AGENT_START'
  | 'AGENT_RESULT'
  | 'RESULT_UNSERIALIZABLE'
  | 'CANCELLED'

export class WorkflowError extends Error {
  readonly code: WorkflowErrorCode
  readonly fatal: boolean
  constructor(message: string, code: WorkflowErrorCode, options?: ErrorOptions & { fatal?: boolean }) {
    super(message, options)
    this.name = 'WorkflowError'
    this.code = code
    this.fatal = options?.fatal ?? true
  }
}

export function isFatalWorkflowError(error: unknown): boolean {
  return error instanceof WorkflowError && error.fatal
}

export abstract class WorkflowEngine extends Service {
  constructor(ctx: Context) {
    super(ctx, 'workflowEngine')
  }

  abstract start(request: WorkflowStartRequest): WorkflowRun

  protected emitWorkflowEvent(name: WorkflowEventName, ...args: unknown[]): void {
    try {
      const emitter = this.ctx as unknown as { emit?: (event: string, ...payload: unknown[]) => void }
      emitter.emit?.(name, ...args)
    } catch { /* listener failures never break engine */ }
  }
}

export default WorkflowEngine
