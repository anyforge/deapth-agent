/**
 * Session: a live handle over an append-only event log.
 * Adapted from a similar implementation's `reference` `Session` semantics: monotonic seq, append validated before commit,
 * events immutable, the store publishes committed events via session/event.
 */

import type { SessionEvent, SessionHeader, SessionHeaderMeta, SessionId, SessionSeq, SessionUsage } from './types.ts'

/** Optional per-append metadata (start/end time + usage), serialized to the event top level. */
export interface SessionAppendMeta {
  readonly startedAt?: number
  readonly finishedAt?: number
  readonly usage?: SessionUsage
}

export interface Session {
  readonly id: SessionId
  readonly header: SessionHeader
  /** Seq of the last committed event (-1 when there are none). */
  readonly seq: SessionSeq | -1
  /** Append one event (with optional metadata), returning its seq. */
  append(type: string, data: unknown, meta?: SessionAppendMeta): SessionSeq
  /** Read events in a seq range (inclusive). */
  events(from?: SessionSeq, to?: SessionSeq): SessionEvent[]
  /** Truncate: remove events with seq >= fromSeq (/undo). Returns the number removed. */
  truncate?(fromSeq: SessionSeq | number): number
}

export { SessionHeaderMeta, SESSION_FORMAT_VERSION } from './types.ts'
