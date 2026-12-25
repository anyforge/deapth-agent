/**
 * Self-improvement (`ctx.selfImprove`): post-turn background review → restrained lesson extraction → learning graph → system-prompt injection.
 * Adapted from Hermes `agent/background_review.py` (background review, restrained extraction) + `agent/learning_graph.py` (lessons organized as a graph) +
 * the curation semantics of `agent/curator.py` (dedup / over-limit eviction / categorization; no LLM merge).
 *
 * Structure:
 * - `store`: LessonStore (structured entries, fingerprint dedup, over-limit eviction, graph build);
 * - `record`/`list`/`lessons`: user-explicit recording + reads;
 * - `buildLessonsContext()`: render the system-prompt snippet (cross-session injection);
 * - `buildLearningGraph()`: nodes = lessons, edges = declared + lexical associations;
 * - `afterTurn()`: fire-and-forget background review after a turn ends (calls the LLM to summarize/extract, restrained to high-signal lessons only).
 */

import { Context, Service } from '@deapth/cordis'
import type { Message, StreamChunk } from '@deapth/llm'
import { LessonStore } from './store.ts'
import type { LearningGraph, Lesson } from './store.ts'

export * from './store.ts'
export { LessonStore }

export interface SelfImproveConfig {
  /** Lesson storage dir (where lessons.md lives). */
  dir: string
  /** Background review switch (default true). */
  enabled?: boolean
  /** LLM provider for review (defaults to the primary provider). */
  provider?: string
  /** LLM model for review (defaults to the primary model). */
  model?: string
  /** Restraint: max new lessons per review (default 3). */
  maxLessonsPerReview?: number
  /** Trigger one automatic review every N user turns (adapted from Hermes memory.nudge_interval; 0 disables; default 10). */
  nudgeInterval?: number
  /** Trigger one review every N tool-call iterations (adapted from Hermes skills.creation_nudge_interval; 0 disables; default 15). */
  creationNudgeInterval?: number
  /** Total lesson cap (default 200). */
  maxLessons?: number
  /** Character cap on the transcript submitted for review (default 30000). */
  maxTranscriptChars?: number
}

const DEFAULT_MAX_LESSONS_PER_REVIEW = 3
const DEFAULT_MAX_LESSONS = 200
const DEFAULT_MAX_TRANSCRIPT_CHARS = 30000
/** An overly short lesson isn't a rule, it's noise (the lower bound of restrained extraction). */
const MIN_LESSON_TEXT = 20

/**
 * Background-review prompt: the core semantics of restrained extraction (same as Hermes `_LESSON_LAYER_BLOCK` + `_DO_NOT_CAPTURE_BLOCK`).
 * Only high-signal lessons are recorded; "Nothing to save" is the correct default, not a failure.
 */
const REVIEW_PROMPT = `You are reviewing a conversation that just finished to extract reusable LESSONS.

A lesson is a generalizable rule for how to do a class of task correctly and efficiently — the procedure, the commands/tools that work, the order, and the pitfalls that cost time, each stated as an imperative rule plus ONE clause of why (the mechanism). A future session should be able to follow it and produce the right result on the first try.

Restraint — save ONLY high-signal lessons. Most turns produce nothing worth saving, and that is the correct outcome. Do NOT capture:
  • Environment-dependent failures (missing binaries, fresh-install errors, 'command not found', unconfigured credentials). The user can fix these — they are not durable rules.
  • Negative claims about tools or features ('X tool is broken', 'cannot use Y'). These harden into refusals long after the problem is fixed.
  • Session-specific transient errors that resolved before the conversation ended. If retrying worked, the lesson is the retry pattern, not the failure.
  • One-off task narratives. A one-time request is not a class of work that warrants a lesson.
  • Unresolved failures — if the session ended without finding a working method, do NOT write the attempts up as a recommended approach.

Capture when:
  • The user corrected your style, tone, format, workflow, or approach (e.g. 'stop doing X', 'do it this way').
  • A non-trivial technique, fix, workaround, or debugging path emerged that a future session would benefit from.
  • A concrete pitfall was hit that cost real time — generalize it into a rule.

A lesson is NOT a narrative of what happened. No dates, no session IDs, no quoted user chatter — the rule must stand without the incident behind it. The same lesson learned twice is ONE rule; do not duplicate an existing lesson.

Output STRICT JSON only, no prose:
{"lessons": [{"category": "<class-level topic, lowercase-hyphenated>", "text": "<the imperative rule + why, one or two sentences>", "related": ["<existing lesson id this extends>"]}]}

If nothing is worth saving, output {"lessons": []}.`

interface ReviewLesson {
  text?: unknown
  category?: unknown
  related?: unknown
}

/** Parse `{"lessons": [...]}` from an LLM reply (tolerates surrounding prose). */
function parseReviewResponse(text: string): ReviewLesson[] {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return []
  let data: unknown
  try {
    data = JSON.parse(text.slice(start, end + 1))
  } catch {
    return []
  }
  if (typeof data !== 'object' || data === null) return []
  const lessons = (data as { lessons?: unknown }).lessons
  if (!Array.isArray(lessons)) return []
  return lessons.filter((l): l is ReviewLesson => typeof l === 'object' && l !== null)
}

export class SelfImproveService extends Service {
  static inject = ['llm'] as const

  readonly store: LessonStore
  private readonly enabled: boolean
  private readonly provider: string
  private readonly model: string
  private readonly maxLessonsPerReview: number
  private readonly nudgeInterval: number
  private readonly creationNudgeInterval: number
  private readonly turnsSinceReview = new Map<string, number>()
  private readonly itersSinceReview = new Map<string, number>()
  private readonly maxTranscriptChars: number
  private readonly ready: Promise<void>
  private reviewInFlight = false

  constructor(ctx: Context, config: SelfImproveConfig) {
    super(ctx, 'selfImprove')
    this.store = new LessonStore(config.dir, { maxLessons: config.maxLessons ?? DEFAULT_MAX_LESSONS })
    this.enabled = config.enabled ?? true
    this.provider = config.provider ?? 'default'
    this.model = config.model ?? 'gpt-4o-mini'
    this.maxLessonsPerReview = Math.max(1, Math.trunc(config.maxLessonsPerReview ?? DEFAULT_MAX_LESSONS_PER_REVIEW))
    this.maxTranscriptChars = config.maxTranscriptChars ?? DEFAULT_MAX_TRANSCRIPT_CHARS
    this.nudgeInterval = Math.max(0, Math.trunc(config.nudgeInterval ?? 10))
    this.creationNudgeInterval = Math.max(0, Math.trunc(config.creationNudgeInterval ?? 15))
    this.ready = this.store.loadFromDisk()
  }

  async [Service.init](): Promise<void> {
    await this.ready
  }

  /** User-explicitly record one lesson (source='user'), restrained dedup. Returns whether it persisted. */
  async record(lesson: string, category?: string): Promise<boolean> {
    await this.ready
    return (await this.store.add(lesson, { category, source: 'user' })).added
  }

  /** Read all lessons (lessons.md source). */
  async list(): Promise<string> {
    await this.ready
    return this.store.serialize()
  }

  /** Current lesson list (structured). */
  async lessons(): Promise<Lesson[]> {
    await this.ready
    return this.store.all()
  }

  /** Learning graph: nodes = lessons, edges = declared + lexical associations. */
  async buildLearningGraph(): Promise<LearningGraph> {
    await this.ready
    return this.store.buildGraph()
  }

  /** Render the system-prompt snippet (`''` when empty, restrained truncation). */
  async buildLessonsContext(): Promise<string> {
    await this.ready
    return this.store.renderContext()
  }

  /**
   * Triggered after a turn ends (called by agent-loop, fire-and-forget). Adapted from Hermes's cadence:
   * - review only once every N user turns (memory.nudge_interval=10) or every M tool-call iterations (skills.creation_nudge_interval=15);
   * - an explicit user call (no opts) triggers immediately;
   * - single-flight: no re-trigger while a review is running, and no counter reset (checked again next round).
   */
  afterTurn(transcript: string, opts?: { sessionId?: string; toolIterations?: number; usedSkillManage?: boolean; usedMemory?: boolean }): void {
    if (!this.enabled) return
    if (!opts || !opts.sessionId) {
      if (this.reviewInFlight) return
      this.startReview(transcript, 'explicit')
      return
    }
    const sid = opts.sessionId
    let turns = (this.turnsSinceReview.get(sid) ?? 0) + 1
    let iters = (this.itersSinceReview.get(sid) ?? 0) + Math.max(0, opts.toolIterations ?? 0)
    if (opts.usedMemory) turns = 0
    if (opts.usedSkillManage) iters = 0
    const memoryDue = this.nudgeInterval > 0 && turns >= this.nudgeInterval
    const skillDue = this.creationNudgeInterval > 0 && iters >= this.creationNudgeInterval
    this.turnsSinceReview.set(sid, turns)
    this.itersSinceReview.set(sid, iters)
    if (!memoryDue && !skillDue) return
    if (this.reviewInFlight) {
      this.ctx.logger.debug('[selfImprove] review due (turns=%d iters=%d) but previous review still running; defer', turns, iters)
      return
    }
    if (memoryDue) this.turnsSinceReview.set(sid, 0)
    if (skillDue) this.itersSinceReview.set(sid, 0)
    this.ctx.logger.info('[selfImprove] background review due session=%s turns=%d iters=%d (memoryDue=%s skillDue=%s)', sid, turns, iters, memoryDue, skillDue)
    this.startReview(transcript, `cadence:${memoryDue ? 'memory' : ''}${skillDue ? 'skills' : ''}`)
  }

  private startReview(transcript: string, reason: string): void {
    this.reviewInFlight = true
    this.ctx.logger.debug('[selfImprove] starting background review (%s)', reason)
    void this.runReview(transcript).finally(() => {
      this.reviewInFlight = false
    })
  }

  /** Background review: call the LLM to summarize/extract lessons, restrained to high-signal ones, deduped on persist. */
  private async runReview(transcript: string): Promise<void> {
    try {
      await this.ready
      const existing = this.store.renderIndex()
      const response = await this.callLlm(transcript, existing)
      const parsed = parseReviewResponse(response)
      let added = 0
      const savedCats: string[] = []
      for (const item of parsed.slice(0, this.maxLessonsPerReview)) {
        const text = typeof item.text === 'string' ? item.text.trim() : ''
        if (text.length < MIN_LESSON_TEXT) continue
        const category = typeof item.category === 'string' && item.category.trim() ? item.category.trim() : 'general'
        const related = Array.isArray(item.related)
          ? item.related.filter((r): r is string => typeof r === 'string' && r.trim() !== '')
          : []
        const res = await this.store.add(text, { category, source: 'agent', related })
        if (res.added) {
          added++
          savedCats.push(category)
        }
      }
      if (added > 0) {
        this.ctx.logger.info('[selfImprove] background review saved %d lesson(s)', added)
        // adapted from Hermes `review.summary`: the background-review result is shown as a system line in the conversation
        const cats = [...new Set(savedCats)]
        const summary = `💡 Self-improvement review: ${added} lesson${added > 1 ? 's' : ''} saved${cats.length ? ` (${cats.join(', ')})` : ''}`
        try {
          this.ctx.emit('self-improve/review', summary)
        } catch { /* ignore when no listener */ }
      }
    } catch (e) {
      this.ctx.logger.warn('[selfImprove] background review failed: %s', (e as Error)?.message ?? e)
    }
  }

  /** Call the LLM for a review summary (same streaming-aggregation pattern as compaction). */
  private async callLlm(transcript: string, existingIndex: string): Promise<string> {
    const messages: Message[] = [
      { role: 'system', content: REVIEW_PROMPT },
      {
        role: 'user',
        content:
          `EXISTING LESSONS (do not duplicate; use their ids for "related"):\n${existingIndex}\n\n` +
          `CONVERSATION:\n${transcript.slice(0, this.maxTranscriptChars)}`,
      },
    ]
    const chunks: StreamChunk[] = []
    const auxProvider = ((this.ctx as unknown as { agentLoop?: { provider?: string } }).agentLoop?.provider) || this.provider
    const auxModel = ((this.ctx as unknown as { agentLoop?: { model?: string } }).agentLoop?.model) || this.model
    for await (const chunk of this.ctx.llm.stream({ provider: auxProvider, model: auxModel, messages, reasoningEffort: 'off', signal: AbortSignal.timeout(60_000) })) {
      chunks.push(chunk)
      if (chunk.type === 'error') break
    }
    const text = chunks
      .filter((c): c is Extract<StreamChunk, { type: 'text-delta' }> => c.type === 'text-delta')
      .map((c) => c.text)
      .join('')
    if (!text.trim()) throw new Error('review returned empty response')
    return text
  }
}

export default SelfImproveService

declare module '@deapth/cordis' {
  interface Context {
    selfImprove: SelfImproveService
  }

  interface Events {
    /** Summary line when the background self-improvement review produced output (saved lessons); the gateway turns it into a review.summary event for the TUI. */
    'self-improve/review'(summary: string): void
  }
}
