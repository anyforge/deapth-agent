/**
 * Session persistence Service definition (`ctx.sessionPersistence`).
 * Structure adapted from a similar implementation's `reference`: backends store SessionEvents in an event-sourced log and metadata in a header,
 * and callers address a stored session via the SessionHandle returned by `create`/`open`.
 */

import { Context, Service } from '@deapth/cordis'
import type { SessionEvent, SessionHeader, SessionId } from '@deapth/session'

export type SessionAccess = 'read' | 'write'

/** Session already exists (id conflict on create). */
export class SessionAlreadyExistsError extends Error {
  name = 'SessionAlreadyExistsError'
  constructor(readonly id: SessionId) {
    super(`session "${String(id)}" already exists`)
  }
}

/** Write ownership already held by someone else. */
export class SessionAlreadyOwnedError extends Error {
  name = 'SessionAlreadyOwnedError'
  constructor(readonly id: SessionId) {
    super(`session "${String(id)}" is already owned`)
  }
}

/** Session not found. */
export class SessionPersistenceNotFoundError extends Error {
  name = 'SessionPersistenceNotFoundError'
  constructor(readonly id: SessionId) {
    super(`session "${String(id)}" not found`)
  }
}

/** Lightweight stored-session observation (returned by stat/list, doesn't read the full event log). */
export interface SessionPersistenceSnapshot {
  readonly header: SessionHeader
  readonly eventCount?: number
  readonly sizeBytes?: number
}

/** Full session read: metadata + the complete event log. */
export interface SessionInspection {
  readonly header: SessionHeader
  readonly events: readonly SessionEvent[]
}

/** A handle to one stored session. */
export interface SessionHandle {
  readonly id: SessionId
  readonly access: SessionAccess
  /** Append events (write handle only). */
  append(events: readonly SessionEvent[]): Promise<void>
  /** Read the full session (header + all events). */
  read(): Promise<SessionInspection>
  /** Persistence barrier: flush buffered events to durable storage. */
  flush(): Promise<void>
  /** Close the handle; a write handle also releases write ownership. */
  close(): Promise<void>
}

declare module '@deapth/cordis' {
  interface Context {
    sessionPersistence: SessionPersistence
  }
}

/**
 * Append-only session persistence. Events are continuous from seq 0 and never rewritten; `append` is best-effort persistence,
 * `flush` is the durability barrier.
 */
export abstract class SessionPersistence extends Service {
  constructor(ctx: Context) {
    super(ctx, 'sessionPersistence')
  }

  /** Create a stored session and take write ownership. */
  abstract create(header: SessionHeader): Promise<SessionHandle>
  /** Open an existing session (read or write). */
  abstract open(id: SessionId, access: SessionAccess): Promise<SessionHandle>
  /** Flush all live write handles to disk (one durability barrier). */
  abstract flush(): Promise<void>
  /** Observe a stored session (no log read, no ownership); undefined when missing. */
  abstract stat(id: SessionId): Promise<SessionPersistenceSnapshot | undefined>
  /** List all visible stored sessions. */
  abstract list(): Promise<readonly SessionPersistenceSnapshot[]>
  /** Delete a stored session (idempotent when missing). */
  abstract delete(id: SessionId): Promise<void>
  /** Atomically rewrite a session's event log (for undo truncation; optional backend feature — callers fall back to delete+create when absent). */
  rewriteEvents?(id: SessionId, events: readonly SessionEvent[]): Promise<void>
}

export default SessionPersistence
