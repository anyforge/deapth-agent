/**
 * Event-sourced session service: `ctx.sessions` (the Session implementation + SessionStore service).
 * Persistence is a plugin responsibility (listen to session/event, drain on session/flush).
 */

export { Session, type PublishHook } from './session.ts'
export { SessionStoreService } from './store.ts'
export { SessionStoreService as default } from './store.ts'
