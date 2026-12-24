/**
 * Session data model (a trimmed event-sourcing version).
 * Structure adapted from similar implementations' `reference` (append-only log, seq, SessionId/Header/Event),
 * types use deapth's own concise version — doesn't carry over the reference implementation's whole branded/projection/llm machinery,
 * message schema etc. will be refined once the llm package lands.
 */

/** Session id (branded string, a plain string at runtime). */
export type SessionId = string & { readonly __brand: 'SessionId' }

export function SessionId(id: string): SessionId {
  return id as SessionId
}

/** Event sequence number (non-negative safe integer). */
export type SessionSeq = number & { readonly __brand: 'SessionSeq' }

export function SessionSeq(value: number): SessionSeq {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`SessionSeq must be a non-negative safe integer, got ${String(value)}`)
  }
  return value as SessionSeq
}

/** Session origin classification: subagent / side session / rewind-restart. */
export type SessionOrigin = 'subagent' | 'side' | 'rewind' | 'acp'

/** Current session format version, written into every new SessionHeader. */
export const SESSION_FORMAT_VERSION = 1

/** Immutable session metadata (outside the event log). */
export interface SessionHeader {
  readonly version: typeof SESSION_FORMAT_VERSION
  readonly id: SessionId
  /** Unix millisecond timestamp. */
  readonly createdAt: number
  readonly cwd?: string
  /** Project directory (TUI launch dir / repo root): used for project memory and the AGENTS.md chain; defaults to cwd. */
  readonly projectDir?: string
  /** Session artifact dir (workspaceDir/artifacts: shared pastes/uploads/screenshots/browser/cua-screenshots across same-workspace sessions). */
  readonly artifactDir?: string
  /** The subagent's direct creator, or the source of a side/rewind session. */
  readonly parentSession?: SessionId
  /** Whether it carries a fork-inherited event prefix. */
  readonly isSeeded: boolean
  readonly origin?: SessionOrigin
  /** Delegation depth: top level defaults (0), subagent = parent + 1. */
  readonly delegationDepth?: number
  readonly agentPreset?: string
  /** Owning profile (agent identity). */
  readonly profileId?: string
  /** Owning workspace. */
  readonly workspaceId?: string
}

/** Metadata provided by the caller when creating a new session. */
export interface SessionHeaderMeta {
  readonly cwd?: string
  readonly projectDir?: string
  readonly artifactDir?: string
  readonly parentSession?: SessionId
  readonly createdAt?: number
  readonly isSeeded?: boolean
  readonly origin?: SessionOrigin
  readonly delegationDepth?: number
  readonly agentPreset?: string
  readonly profileId?: string
  readonly workspaceId?: string
}

/**
 * Token usage and latency of one LLM call / message (adapted from Hermes's messages table
 * started_at + input/output/cache_read/cache_write/reasoning tokens).
 * All fields optional: stays undefined when the provider doesn't report (no padding with 0, avoiding fabricated billing data).
 */
export interface SessionUsage {
  /** Input (prompt) token count. */
  readonly inputTokens?: number
  /** Output (completion) token count. */
  readonly outputTokens?: number
  /** Cache-read (cached input) token count. */
  readonly cacheReadTokens?: number
  /** Cache-write token count. */
  readonly cacheWriteTokens?: number
  /** Thinking/reasoning token count. */
  readonly reasoningTokens?: number
  /** First-token latency (milliseconds, from request start to the first text-delta). */
  readonly firstTokenMs?: number
}

/**
 * One session event (the core of event sourcing, merge-extensible).
 * Event types are extended via `declare module` (`user/message`, `assistant/message`,
 * `assistant/thinking`, `tool/call`, `tool/result`, `plan/mode` etc., appended per service);
 * the core presets no schema. `ignorable` marks unknown event types, letting older readers safely skip newer events.
 *
 * `startedAt`/`finishedAt` (epoch ms) and `usage` are optional event-level metadata,
 * injected via `Session.append`'s third arg and serialized with the event (the truth layer drops no fields).
 */
export interface SessionEvent {
  readonly seq: SessionSeq
  readonly type: string
  readonly data: unknown
  /** Event start (epoch ms). */
  readonly startedAt?: number
  /** Event end (epoch ms). */
  readonly finishedAt?: number
  /** Token usage + first-token latency (assistant/message, tool/result etc.). */
  readonly usage?: SessionUsage
  readonly ignorable?: boolean
}
