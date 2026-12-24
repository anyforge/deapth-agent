/**
 * Event-sourced session (the Session interface implementation). Adapted from a similar implementation's `reference` `Session` class:
 * append-only log, monotonic seq, append commits then emits `session/event` through the publish hook.
 */

import { SessionSeq } from '@deapth/session'
import type { Session as SessionInterface, SessionAppendMeta, SessionEvent, SessionHeader, SessionId } from '@deapth/session'

/** Publish hook attached by the store at enter(); an unentered session's append doesn't publish. */
export type PublishHook = (event: SessionEvent) => void

export class Session implements SessionInterface {
  readonly id: SessionId
  readonly header: SessionHeader
  private log: SessionEvent[] = []
  private _seq: SessionSeq | -1 = -1
  private publishHook?: PublishHook

  constructor(id: SessionId, header: SessionHeader, seed?: readonly SessionEvent[]) {
    this.id = id
    this.header = header
    if (seed && seed.length > 0) {
      this.log = [...seed]
      this._seq = seed[seed.length - 1]!.seq
    }
  }

  get seq(): SessionSeq | -1 {
    return this._seq
  }

  /** Set by the store at enter(); internal use. */
  _setPublish(hook: PublishHook | undefined): void {
    this.publishHook = hook
  }

  append(type: string, data: unknown, meta?: SessionAppendMeta): SessionSeq {
    const seq = SessionSeq(this._seq === -1 ? 0 : this._seq + 1)
    const event: SessionEvent = Object.freeze({
      seq,
      type,
      data,
      ...(meta?.startedAt !== undefined ? { startedAt: meta.startedAt } : {}),
      ...(meta?.finishedAt !== undefined ? { finishedAt: meta.finishedAt } : {}),
      ...(meta?.usage !== undefined ? { usage: meta.usage } : {}),
    })
    this.log.push(event)
    this._seq = seq
    this.publishHook?.(event)
    return seq
  }

  /** Truncate: remove events with seq >= fromSeq and rewind seq (for /undo). Returns the number removed. */
  truncate(fromSeq: SessionSeq | number): number {
    const before = this.log.length
    this.log = this.log.filter((e) => e.seq < fromSeq)
    this._seq = this.log.length ? this.log[this.log.length - 1]!.seq : -1
    return before - this.log.length
  }

  events(from?: SessionSeq, to?: SessionSeq): SessionEvent[] {
    const f: number = from ?? 0
    const t: number = to ?? (this._seq === -1 ? 0 : this._seq)
    return this.log.filter((e) => e.seq >= f && e.seq <= t)
  }
}
