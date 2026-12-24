/**
 * Session store service (`ctx.sessions`). Adapted from a similar implementation's `reference` store:
 * enter (join + attach the publish hook) / announce (emit session/created) / flush (emit the session/flush persist checkpoint) / get / list.
 */

import { Context, Service } from '@deapth/cordis'
import type { Session, SessionStore, SessionId, SessionEvent } from '@deapth/session'
import { Session as SessionImpl } from './session.ts'

declare module '@deapth/cordis' {
  interface Context {
    sessions: SessionStore
  }

  interface Events {
    /** Fired after the session enters and is announced (read-only creation announcement). A throwing sync listener vetoes the creation and rolls back. */
    'session/created'(session: Session): void
    /** Fired once when the session leaves the store. */
    'session/disposed'(session: Session): void
    /** Published fire-and-forget, one per event, after each append commit. */
    'session/event'(session: Session, event: SessionEvent): void
    /** Persist checkpoint: all listeners run in parallel; the caller awaits them. */
    'session/flush'(session: Session): Promise<void> | void
  }
}

export class SessionStoreService extends Service implements SessionStore {
  private entries = new Map<SessionId, Session>()

  constructor(ctx: Context) {
    super(ctx, 'sessions')
  }

  enter(session: Session): () => void {
    if (this.entries.has(session.id)) {
      throw new Error(`session "${String(session.id)}" is already in the store`)
    }
    this.entries.set(session.id, session)
    // attach the publish hook: committed appends emit session/event through here
    ;(session as SessionImpl)._setPublish((event) => {
      this.ctx.emit('session/event', session, event)
    })

    let detached = false
    return () => {
      if (detached) return
      detached = true
      ;(session as SessionImpl)._setPublish(undefined)
      this.entries.delete(session.id)
      this.ctx.emit('session/disposed', session)
    }
  }

  announce(session: Session): void {
    if (this.entries.get(session.id) !== session) {
      throw new Error(`session "${String(session.id)}" is not in the store`)
    }
    this.ctx.emit('session/created', session)
  }

  async flush(session: Session): Promise<boolean> {
    await this.ctx.parallel('session/flush', session)
    return true
  }

  get(id: SessionId): Session | undefined {
    return this.entries.get(id)
  }

  list(): Session[] {
    return [...this.entries.values()]
  }
}

export default SessionStoreService
