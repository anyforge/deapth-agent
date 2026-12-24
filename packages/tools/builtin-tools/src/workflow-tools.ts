/**
 * Model-facing workflow / ralph tools (Phase C).
 * - workflow: run a JS orchestration script (parse/execute/caps/cancel live behind the ctx.workflowEngine seam);
 * - ralph: a fresh-context loop over a fixed script (off by default; enabled only on explicit request).
 * Session log: workflow/run-start|phase|log|agent-start|agent-end|run-end are appended to the parent session.
 */
import type { Context } from '@deapth/cordis'
import type { Session } from '@deapth/session'
import type { ToolDefinition } from '@deapth/tools'
import '@deapth/session-store'
import '@deapth/workflow'
import '@deapth/subagents'
import type { WorkflowMeta, WorkflowRun, WorkflowRunInfo, WorkflowAgentInfo, WorkflowAgentEndInfo, WorkflowResultInfo, WorkflowResult } from '@deapth/workflow'
import { SessionId } from '@deapth/session'

export interface WorkflowToolsConfig {
  enabled?: boolean
  maxResultChars?: number
  ralphEnabled?: boolean
  ralphProvider?: string
  ralphMaxRounds?: number
  ralphMaxHandoffChars?: number
  ralphMaxResultChars?: number
}

const WORKFLOW_DESCRIPTION = `Run a JavaScript workflow script that orchestrates subagents at scale. Use this for work that fans out across many independent pieces — an audit over many files, a migration, multi-angle research, adversarial verification of findings — where you write the orchestration as a script instead of delegating turn by turn.

The workflow's identity rides the \`meta\` parameter as JSON: required \`name\` (short kebab-case) and \`description\` strings, optional \`whenToUse\` string and \`phases\` array (\`{title, detail?, provider?, model?}\`). The \`script\` parameter is the plain JavaScript body ONLY (NOT TypeScript, and NO \`export const meta\` statement — meta is a parameter, not code), running with top-level await; end with \`return <value>\` — the value must be JSON-serializable and is this tool's result.

Script-body hooks:
- \`agent(prompt, opts?): Promise<any>\` — run one subagent to completion. Without \`opts.schema\` it resolves to the child's final text; with \`opts.schema\` (object-rooted JSON Schema using ONLY type/properties/required/additionalProperties/items/enum/const/oneOf) it resolves to the validated object. Resolves \`null\` when the child fails (filter with \`.filter(Boolean)\`). Other opts: \`label\`, \`phase\`, and independent \`provider\`/\`model\` overrides. Anything else is rejected loudly.
- \`pipeline(items, ...stages): Promise<any[]>\` — per-item independent stages, NO barrier between stages (prefer for multi-stage work). Each stage receives \`(prev, item, index)\`. An ordinary stage throw drops that ITEM to \`null\` and skips remaining stages.
- \`parallel(thunks): Promise<any[]>\` — run zero-argument functions concurrently and await ALL (barrier). A throwing thunk resolves to \`null\`.
- \`phase(title)\` — progress phase; \`log(message)\` — narrate progress; \`args\` — the tool call's \`args\` input verbatim.

Misused hooks (bad arguments, unknown options, unsupported schemas, tripped caps) throw fatal errors that kill the script — never dissolve into per-item \`null\`. Constraints: concurrency and total-agent caps apply; no filesystem/network/timers/Node APIs are provided — the agents do the work, the script only coordinates them. The call runs foreground and returns when the script finishes.`

interface Recorder {
  attach(run: WorkflowRun, session: Session | undefined): void
}

function createWorkflowRecorder(ctx: Context): Recorder {
  const active = new Map<string, Session>()
  const append = (session: Session, type: string, data: Record<string, unknown>) => {
    try { session.append(type, data) } catch { /* recording failure never affects execution */ }
  }
  const maker = ctx as unknown as { on?: (name: string, cb: (...args: any[]) => void) => unknown }
  try {
    maker.on?.('workflow/phase', (info: WorkflowRunInfo, title: string) => {
      const s = active.get(info.id); if (s) append(s, 'workflow/phase', { run_id: info.id, title })
    })
    maker.on?.('workflow/log', (info: WorkflowRunInfo, message: string) => {
      const s = active.get(info.id); if (s) append(s, 'workflow/log', { run_id: info.id, message })
    })
    maker.on?.('workflow/agent-start', (info: WorkflowRunInfo, agent: WorkflowAgentInfo) => {
      const s = active.get(info.id); if (s) append(s, 'workflow/agent-start', { run_id: info.id, seq: agent.seq, label: agent.label, ...(agent.phase ? { phase: agent.phase } : {}), child_id: agent.childId })
    })
    maker.on?.('workflow/agent-end', (info: WorkflowRunInfo, agent: WorkflowAgentEndInfo) => {
      const s = active.get(info.id); if (s) append(s, 'workflow/agent-end', { run_id: info.id, seq: agent.seq, outcome: agent.outcome })
    })
    maker.on?.('workflow/end', (info: WorkflowRunInfo, result: WorkflowResultInfo) => {
      const s = active.get(info.id)
      if (s) append(s, 'workflow/run-end', { run_id: info.id, stop_reason: result.stopReason, ...(result.error ? { error: result.error } : {}), agents_started: result.agentsStarted })
      active.delete(info.id)
    })
  } catch { /* listener registration best-effort */ }
  return {
    attach(run, session) {
      if (!session) return
      active.set(run.id, session)
      append(session, 'workflow/run-start', { run_id: run.id, name: run.meta.name, description: run.meta.description })
    },
  }
}

function renderWorkflowResult(name: string, result: WorkflowResult, maxChars: number): string {
  const rendered = JSON.stringify(result.value ?? null, null, 2)
  const clipped = rendered.length > maxChars
    ? `${rendered.slice(0, maxChars)}\n… [truncated: ${rendered.length - maxChars} more characters]`
    : rendered
  return `workflow "${name}" completed (${result.agentsStarted} agent${result.agentsStarted === 1 ? '' : 's'}).\nReturn value:\n${clipped}`
}

export function buildWorkflowTool(ctx: Context, config: WorkflowToolsConfig = {}): ToolDefinition {
  const recorder = createWorkflowRecorder(ctx)
  const maxResultChars = Math.max(1, config.maxResultChars ?? 50000)
  return {
    name: 'workflow',
    description: WORKFLOW_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        script: { type: 'string', description: 'Plain JavaScript body (top-level await allowed; end with `return <json-value>`). Do NOT include export const meta.' },
        meta: {
          type: 'object',
          description: 'Workflow identity block (JSON).',
          properties: {
            name: { type: 'string', description: 'Short kebab-case workflow name' },
            description: { type: 'string', description: 'What the workflow does' },
            whenToUse: { type: 'string', description: 'Optional guidance on when to use it' },
            phases: { type: 'array', items: { type: 'object', description: 'Phase descriptor object ({title, detail?, provider?, model?})' }, description: 'Optional progress phase descriptors' },
          },
          required: ['name', 'description'],
        },
        args: { type: 'object', description: 'Optional plain-JSON arguments exposed to the script as the `args` global.' },
      },
      required: ['script', 'meta'],
    },
    execute: async (args: { script?: string; meta?: WorkflowMeta; args?: Record<string, unknown> }, context) => {
      const session = context.sessionId ? ctx.sessions.get(SessionId(context.sessionId)) as Session | undefined : undefined
      let run: WorkflowRun
      try {
        run = ctx.workflowEngine.start({
          script: String(args.script ?? ''),
          meta: args.meta as WorkflowMeta,
          ...(args.args !== undefined ? { args: args.args } : {}),
          ...(context.sessionId ? { parentSessionId: context.sessionId } : {}),
          ...(context.allowedTools ? { allowedTools: context.allowedTools } : {}),
        })
      } catch (e) {
        throw new Error(`workflow rejected: ${String((e as Error)?.message ?? e)}`)
      }
      recorder.attach(run, session)
      try {
        const result = await run.result
        if (result.stopReason === 'completed') {
          return renderWorkflowResult(run.meta.name, result, maxResultChars)
        }
        if (result.stopReason === 'cancelled') {
          throw new Error(`workflow run was cancelled${result.error ? ` (${result.error})` : ''}`)
        }
        throw new Error(`workflow run failed: ${result.error ?? 'unknown error'}`)
      } finally {
        await run.dispose()
      }
    },
  }
}

// ── Ralph (fixed fresh-context loop; off by default) ──────────────────────────────────
const RALPH_META: WorkflowMeta = {
  name: 'ralph-loop',
  description: 'Iterate toward one objective with a fresh child and bounded structured handoff per round.',
  phases: [{ title: 'Fresh-agent rounds', detail: 'One clean child context per Ralph round.' }],
}

const RALPH_SCRIPT = String.raw`
const reportSchema = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['continue', 'complete', 'blocked'] },
    summary: { type: 'string' },
    evidence: { type: 'array', items: { type: 'string' } },
    nextSteps: { type: 'array', items: { type: 'string' } },
    blocker: { type: 'string' },
  },
  required: ['status', 'summary', 'evidence', 'nextSteps', 'blocker'],
  additionalProperties: false,
}

function normalizedText(value) {
  return typeof value === 'string' && value.length > 0 && value === value.trim()
}
function normalizedList(value) {
  return Array.isArray(value) && value.every(normalizedText)
}
function validateReport(report) {
  if (report === null || typeof report !== 'object' || Array.isArray(report)) {
    throw new Error('Ralph child returned no structured round report')
  }
  if (!normalizedText(report.summary)) throw new Error('Ralph round report summary must be non-empty and normalized')
  if (!normalizedList(report.evidence) || !normalizedList(report.nextSteps)) throw new Error('Ralph round report evidence and nextSteps must contain only non-empty normalized strings')
  if (typeof report.blocker !== 'string' || report.blocker !== report.blocker.trim()) throw new Error('Ralph round report blocker must be a normalized string')
  switch (report.status) {
    case 'continue':
      if (report.nextSteps.length === 0 || report.blocker !== '') throw new Error('a continuing Ralph report needs nextSteps and an empty blocker')
      break
    case 'complete':
      if (report.evidence.length === 0 || report.nextSteps.length !== 0 || report.blocker !== '') throw new Error('a complete Ralph report needs evidence, no nextSteps, and an empty blocker')
      break
    case 'blocked':
      if (!normalizedText(report.blocker)) throw new Error('a blocked Ralph report needs a concrete blocker')
      break
    default:
      throw new Error('Ralph round report status is invalid')
  }
  const serialized = JSON.stringify(report)
  if (serialized.length > args.maxHandoffChars) throw new Error('Ralph round report exceeds maxHandoffChars (' + serialized.length + ' > ' + args.maxHandoffChars + ')')
  return report
}

let previous
phase('Fresh-agent rounds')
for (let round = 1; round <= args.maxRounds; round += 1) {
  const prior = previous === undefined ? '(none — this is the first round)' : JSON.stringify(previous)
  const prompt = [
    'You are one fresh worker in a foreground Ralph loop. You receive no parent conversation and no prior child session. Do not call the ralph tool: this round already is its worker.',
    'Immutable objective:\n' + args.objective,
    'Ralph round: ' + round + ' of ' + args.maxRounds + '.',
    'The shared workspace and its current working tree are the long-term memory and source of truth. Inspect them before acting, preserve existing work, perform concrete in-scope work, and verify what you change. Treat the previous report only as a bounded handoff; confirm it against the workspace.',
    'Previous structured handoff:\n' + prior,
    'Return one report with exact normalized strings. Use status continue with at least one nextSteps entry while useful work remains; complete only with concrete evidence and no nextSteps; blocked only when no meaningful progress is possible without human input or an external-state change. blocker must be empty unless blocked.',
  ].join('\n\n')
  const rawReport = await agent(prompt, { label: 'Ralph round ' + round, phase: 'Fresh-agent rounds', schema: reportSchema })
  if (rawReport === null) return { status: 'round-failed', roundsStarted: round, lastReport: previous ?? null }
  const report = validateReport(rawReport)
  if (report.status === 'complete') return { status: 'complete', roundsStarted: round, report }
  if (report.status === 'blocked') return { status: 'blocked', roundsStarted: round, report }
  previous = report
}
return { status: 'budget-limited', roundsStarted: args.maxRounds, report: previous }
`

type RalphRoundStatus = 'continue' | 'complete' | 'blocked'
interface RalphRoundReport { status: RalphRoundStatus; summary: string; evidence: string[]; nextSteps: string[]; blocker: string }
type RalphTerminal =
  | { status: 'complete' | 'blocked'; roundsStarted: number; report: RalphRoundReport }
  | { status: 'budget-limited'; roundsStarted: number; report: RalphRoundReport }
  | { status: 'round-failed'; roundsStarted: number; lastReport: RalphRoundReport | null }

function isRecord(v: unknown): v is Record<string, unknown> { return typeof v === 'object' && v !== null && !Array.isArray(v) }
function normalizedText(v: unknown): v is string { return typeof v === 'string' && v.length > 0 && v === v.trim() }
function normalizedList(v: unknown): v is string[] { return Array.isArray(v) && v.every(normalizedText) }

function readReport(value: unknown, expectedStatus: RalphRoundStatus, maxChars: number): RalphRoundReport {
  if (!isRecord(value)
    || Object.keys(value).sort().join(',') !== 'blocker,evidence,nextSteps,status,summary'
    || value.status !== expectedStatus
    || !normalizedText(value.summary)
    || !normalizedList(value.evidence)
    || !normalizedList(value.nextSteps)
    || typeof value.blocker !== 'string'
    || value.blocker !== value.blocker.trim()) {
    throw new Error('Ralph workflow returned a malformed round report')
  }
  const report: RalphRoundReport = { status: expectedStatus, summary: value.summary, evidence: value.evidence, nextSteps: value.nextSteps, blocker: value.blocker }
  if (expectedStatus === 'continue' && (report.nextSteps.length === 0 || report.blocker !== '')) throw new Error('Ralph workflow returned an invalid continuing report')
  if (expectedStatus === 'complete' && (report.evidence.length === 0 || report.nextSteps.length !== 0 || report.blocker !== '')) throw new Error('Ralph workflow returned an invalid completion report')
  if (expectedStatus === 'blocked' && !normalizedText(report.blocker)) throw new Error('Ralph workflow returned an invalid blocked report')
  const chars = JSON.stringify(report).length
  if (chars > maxChars) throw new Error(`Ralph workflow returned an oversized handoff (${chars} > ${maxChars})`)
  return report
}

function readRunResult(value: unknown, maxRounds: number, maxHandoffChars: number): RalphTerminal {
  if (!isRecord(value) || typeof value.roundsStarted !== 'number' || !Number.isSafeInteger(value.roundsStarted) || value.roundsStarted < 1 || value.roundsStarted > maxRounds) {
    throw new Error('Ralph workflow returned a malformed terminal result')
  }
  const roundsStarted = value.roundsStarted
  switch (value.status) {
    case 'complete':
      if (Object.keys(value).sort().join(',') !== 'report,roundsStarted,status') throw new Error('Ralph workflow returned a malformed terminal result')
      return { status: 'complete', roundsStarted, report: readReport(value.report, 'complete', maxHandoffChars) }
    case 'blocked':
      if (Object.keys(value).sort().join(',') !== 'report,roundsStarted,status') throw new Error('Ralph workflow returned a malformed terminal result')
      return { status: 'blocked', roundsStarted, report: readReport(value.report, 'blocked', maxHandoffChars) }
    case 'budget-limited':
      if (Object.keys(value).sort().join(',') !== 'report,roundsStarted,status') throw new Error('Ralph workflow returned a malformed terminal result')
      if (roundsStarted !== maxRounds) throw new Error('Ralph workflow returned budget-limited before the round limit')
      return { status: 'budget-limited', roundsStarted, report: readReport(value.report, 'continue', maxHandoffChars) }
    case 'round-failed':
      if (Object.keys(value).sort().join(',') !== 'lastReport,roundsStarted,status') throw new Error('Ralph workflow returned a malformed terminal result')
      if (roundsStarted === 1) {
        if (value.lastReport !== null) throw new Error('Ralph workflow returned an invalid first-round failure')
        return { status: 'round-failed', roundsStarted, lastReport: null }
      }
      return { status: 'round-failed', roundsStarted, lastReport: readReport(value.lastReport, 'continue', maxHandoffChars) }
    default:
      throw new Error('Ralph workflow returned an unknown terminal status')
  }
}

export function buildRalphTool(ctx: Context, config: WorkflowToolsConfig = {}): ToolDefinition {
  const recorder = createWorkflowRecorder(ctx)
  const defaultMaxRounds = 256
  const ceiling = Math.max(1, Math.trunc(config.ralphMaxRounds ?? defaultMaxRounds))
  const maxHandoffChars = Math.max(1, Math.trunc(config.ralphMaxHandoffChars ?? 16384))
  const maxResultChars = Math.max(1, Math.trunc(config.ralphMaxResultChars ?? 16384))
  const providerId = (config.ralphProvider ?? 'spawn-in-process').trim() || 'spawn-in-process'
  return {
    name: 'ralph',
    description: 'Run a foreground fresh-agent Ralph loop toward one immutable objective. Use ONLY when the direct human explicitly asks for Ralph or fresh-agent iteration. Each round opens a new child with no parent conversation or prior child session; the shared workspace is long-term memory, and only a bounded structured report crosses rounds. Returns when a worker reports completion or a concrete blocker, or at the round limit.',
    parameters: {
      type: 'object',
      properties: {
        objective: { type: 'string', description: 'Immutable objective for all rounds.' },
        maxRounds: { type: 'integer', description: `Round limit (default/ceiling ${ceiling}).` },
      },
      required: ['objective'],
    },
    execute: async (args: { objective?: string; maxRounds?: number }, context) => {
      const objective = String(args.objective ?? '').trim()
      if (!objective) throw new Error('ralph requires a non-empty objective')
      const maxRounds = args.maxRounds === undefined ? ceiling : Number(args.maxRounds)
      if (!Number.isSafeInteger(maxRounds) || maxRounds < 1) throw new Error('ralph maxRounds must be a positive integer')
      if (maxRounds > ceiling) throw new Error(`ralph maxRounds ${maxRounds} exceeds the deployment ceiling ${ceiling}`)
      let provider
      try { provider = ctx.subagents.provider(providerId) } catch (e) { throw new Error(`ralph subagent provider "${providerId}" is not registered: ${String((e as Error)?.message ?? e)}`) }
      if (!provider.capabilities?.outputSchema) throw new Error(`ralph subagent provider "${providerId}" does not support structured output`)
      if (provider.capabilities?.inheritsParentContext) throw new Error(`ralph subagent provider "${providerId}" inherits parent context; ralph requires a fresh provider`)
      const session = context.sessionId ? ctx.sessions.get(SessionId(context.sessionId)) as Session | undefined : undefined
      let run: WorkflowRun
      try {
        run = ctx.workflowEngine.start({
          script: RALPH_SCRIPT,
          meta: RALPH_META,
          args: { objective, maxRounds, maxHandoffChars },
          subagentProvider: providerId,
          ...(context.sessionId ? { parentSessionId: context.sessionId } : {}),
          ...(context.allowedTools ? { allowedTools: context.allowedTools } : {}),
        })
      } catch (e) {
        throw new Error(`ralph rejected: ${String((e as Error)?.message ?? e)}`)
      }
      recorder.attach(run, session)
      try {
        const result = await run.result
        if (result.stopReason !== 'completed') throw new Error(`ralph run ${result.stopReason === 'cancelled' ? 'cancelled' : 'failed'}: ${result.error ?? 'unknown error'}`)
        const terminal = readRunResult(result.value, maxRounds, maxHandoffChars)
        if (terminal.status === 'round-failed') throw new Error(`ralph round ${terminal.roundsStarted} failed before returning a structured report`)
        const rendered = JSON.stringify(terminal, null, 2)
        return rendered.length > maxResultChars ? `${rendered.slice(0, maxResultChars)}\n… [truncated: ${rendered.length - maxResultChars} more characters]` : rendered
      } finally {
        await run.dispose()
      }
    },
  }
}
