import type { Session } from './session.ts'
import type { SessionId } from './types.ts'

/**
 * Session store service (`ctx.sessions`). Adapted from a similar implementation's `reference` `SessionStore` interface:
 * enter / announce (announce created) / flush (persist checkpoint) / get / list.
 * Event sourcing: the Session holds an append-only log; persistence is the job of session/flush listeners (jsonl/sqlite backends).
 */
export interface SessionStore {
  /**
   * Add the session to the store (attach the append-publish hook + enter). Writes stay disabled until `announce` succeeds.
   * @returns a detach disposer (unhook + remove from the store).
   * @throws if a session with the same id is already in the store.
   */
  enter(session: Session): () => void

  /** Emit `session/created` exactly once for an entered session; appends are enabled only after it succeeds. */
  announce(session: Session): void

  /** Dispatch the `session/flush` persist checkpoint (returns after all listeners settle). */
  flush(session: Session): Promise<boolean>

  /** Look up a live session by id. */
  get(id: SessionId): Session | undefined

  /** All live sessions (a fresh array). */
  list(): Session[]
}
