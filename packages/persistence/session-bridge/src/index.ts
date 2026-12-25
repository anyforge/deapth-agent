/**
 * Session persistence bridge: routes session-store events to the jsonl truth layer + sqlite index layer.
 * Adapted from a similar implementation's `session-data-persisted`: persistence is the plugin's job, listening to session/flush to persist.
 * Timing design: events persist incrementally by seq on `session/flush`; `session/created` pre-creates the handle,
 * and pendingCreates dedupes against flush's lazy creation to avoid a duplicate create throwing AlreadyExists.
 */

import { Context, Service } from '@deapth/cordis'
// import session-store to load the `session/*` event module augmentation (Events interface extension)
import { SessionStoreService } from '@deapth/session-store'
import type { Session } from '@deapth/session'
import { SessionAlreadyExistsError } from '@deapth/session-persistence'
import type { SessionHandle } from '@deapth/session-persistence'
import type { SessionQueryService } from '@deapth/session-query'

export class SessionBridge extends Service {
  static inject = ['sessionPersistence', 'sessions', 'sessionQuery'] as const

  private readonly handles = new Map<string, SessionHandle>()
  /** Per-session last persisted seq (-1 = none yet). */
  private readonly persistedSeq = new Map<string, number>()
  /** Per-session in-flight create promise (dedup: flush reuses the create already initiated by created). */
  private readonly pendingCreates = new Map<string, Promise<SessionHandle>>()
  /** Per-session flush serial chain: concurrent flushes would each compute newEvents and append, causing duplicate jsonl lines. */
  private readonly flushChains = new Map<string, Promise<void>>()

  constructor(ctx: Context) {
    super(ctx, 'sessionBridge')

    ctx.on('session/created', (session: Session) => {
      const key = String(session.id)
      const creating = this.openOrCreate(session)
      this.pendingCreates.set(key, creating)
      void creating
        .then((handle) => {
          this.handles.set(key, handle)
        })
        .catch((error) => {
          // create/open failure (IO error etc.): must not end as an unhandled rejection; the flush side still rethrows when awaiting the same promise.
          ctx.logger?.error?.('session persistence open/create failed for %s: %s', key, (error as Error)?.message ?? error)
        })
        .finally(() => {
          this.pendingCreates.delete(key)
        })
    })

    ctx.on('session/flush', (session: Session) => {
      const key = String(session.id)
      // serialize flushes of the same session: concurrent flushes would recompute newEvents and append duplicate lines to jsonl.
      const prev = this.flushChains.get(key) ?? Promise.resolve()
      const run = prev.then(() => this.flushOnce(session))
      // keep an error-swallowing version on the chain, so one failure doesn't pollute later flushes; run itself still rethrows upward.
      this.flushChains.set(key, run.then(() => undefined, () => undefined))
      return run
    })

    // Incremental durability: persist shortly after each committed event (debounced) instead of waiting for the
    // turn-end flush, so a crash mid-turn loses at most the debounce window instead of the whole turn.
    const pendingPerEvent = new Map<string, ReturnType<typeof setTimeout>>()
    ctx.on('session/event', (session: Session) => {
      const key = String(session.id)
      if (pendingPerEvent.has(key)) return
      const timer = setTimeout(() => {
        pendingPerEvent.delete(key)
        const prev = this.flushChains.get(key) ?? Promise.resolve()
        const run = prev.then(() => this.flushOnce(session))
        this.flushChains.set(key, run.then(() => undefined, () => undefined))
        run.catch(() => { /* best-effort; the turn-end flush reports errors */ })
      }, 500)
      ;(timer as unknown as { unref?: () => void }).unref?.()
      pendingPerEvent.set(key, timer)
    })

    ctx.on('session/disposed', (session: Session) => {
      const key = String(session.id)
      const handle = this.handles.get(key)
      if (handle) {
        this.handles.delete(key)
        this.persistedSeq.delete(key)
        void handle.close()
      }
    })
    // explicitly close all open session handles on service/context dispose (avoid FileHandle leaks + ERR_INVALID_STATE on GC)
    ctx.effect(() => () => {
      for (const [key, handle] of this.handles) {
        this.handles.delete(key)
        this.persistedSeq.delete(key)
        void handle.close().catch(() => undefined)
      }
    })
  }

  /** Create a stored session; if it already exists (resumed session), open a write handle and continue instead (adapted from Hermes resume semantics). */
  private async openOrCreate(session: Session): Promise<SessionHandle> {
    try {
      return await this.ctx.sessionPersistence.create(session.header)
    } catch (error) {
      if (!(error instanceof SessionAlreadyExistsError)) throw error
      const handle = await this.ctx.sessionPersistence.open(session.id, 'write')
      // resume: use the last persisted seq as the baseline, avoiding replaying old events.
      const inspection = await handle.read().catch(() => undefined)
      const lastSeq = inspection?.events.length ? inspection.events[inspection.events.length - 1]!.seq : -1
      this.persistedSeq.set(String(session.id), lastSeq)
      return handle
    }
  }

  /** Rewrite the persisted log after truncation (undo): prefer atomic rewriteEvents (temp file + rename), else fall back to delete+create+append. */
  async rewrite(session: Session): Promise<void> {
    const key = String(session.id)
    const events = session.events()
    const persistence = this.ctx.sessionPersistence as unknown as {
      rewriteEvents?: (id: unknown, events: readonly unknown[]) => Promise<void>
    }
    if (typeof persistence.rewriteEvents === 'function') {
      await persistence.rewriteEvents(session.id, events)
      this.persistedSeq.set(key, session.seq)
      return
    }
    const prev = this.handles.get(key) ?? (await this.pendingCreates.get(key))
    if (prev) await prev.close().catch(() => undefined)
    this.handles.delete(key)
    this.persistedSeq.delete(key)
    await this.ctx.sessionPersistence.delete(session.id).catch(() => undefined)
    const handle = await this.ctx.sessionPersistence.create(session.header)
    if (events.length) await handle.append(events)
    this.handles.set(key, handle)
    this.persistedSeq.set(key, session.seq)
  }

  /** Single flush: append the seq delta to jsonl, then rebuild the disposable index. */
  private async flushOnce(session: Session): Promise<void> {
    const key = String(session.id)
    let handle = this.handles.get(key)
    if (!handle) {
      const pending = this.pendingCreates.get(key)
      handle = pending ? await pending : await this.openOrCreate(session)
      this.handles.set(key, handle)
    }
    const last = this.persistedSeq.get(key) ?? -1
    const newEvents = session.events().filter((e) => e.seq > last)
    if (newEvents.length > 0) {
      await handle.append(newEvents)
      this.persistedSeq.set(key, newEvents[newEvents.length - 1]!.seq)
    }
    try {
      this.ctx.sessionQuery.index(session.id, session.header, session.events())
    } catch (error) {
      // the index layer is disposable: an index failure must never block persisting to the jsonl truth layer.
      this.ctx.logger?.warn?.('session query index failed for %s: %s', key, (error as Error)?.message ?? error)
    }
  }
}

export default SessionBridge
