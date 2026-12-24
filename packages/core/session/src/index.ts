/**
 * Session definitions: types + the `Session`/`SessionStore` interfaces + the `ctx.sessions` and `session/*` event declarations.
 * This package provides only types and interfaces, no service — the session-store plugin provides `ctx.sessions`.
 */

import type { Session } from './session.ts'
import type { SessionStore } from './store.ts'

export * from './types.ts'
export type { Session, SessionAppendMeta } from './session.ts'
export type { SessionStore } from './store.ts'
