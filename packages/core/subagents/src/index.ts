/**
 * @deapth/subagents — the subagent capability seam (`ctx.subagents`, adapted from a similar implementation's `packages/subagent/subagent`).
 *
 * A named provider registry: built-in `spawn-in-process` (the in-process driver registered by @deapth/delegate),
 * with fork / ACP / external-SDK providers registerable later.
 * Declared capabilities are validated before start; unsupported ones fail loudly (never accepted then silently ignored).
 */
import { Service } from '@deapth/cordis'
import type { Context } from '@deapth/cordis'

declare module '@deapth/cordis' {
  interface Context {
    subagents: SubagentService
  }
}

export interface SubagentCapabilities {
  /** Supports structured-output output_schema validation. */
  outputSchema?: boolean
  /** Supports maxDepth/depthLimit depth limiting. */
  depthLimit?: boolean
  /** Supports narrowing/filtering the child's toolsets (toolFilter). */
  toolFilter?: boolean
  /** Supports a per-child persona. */
  persona?: boolean
  /** Supports background/async start (Phase B2). */
  background?: boolean
  /** Supports continue to append instructions after completion. */
  continue?: boolean
  /** Supports in-run steer/stop control. */
  steer?: boolean
  /** The subagent inherits the parent session context (fork); scenarios requiring a fresh child (e.g. Ralph) are refused. */
  inheritsParentContext?: boolean
}

export interface SubagentStartRequest {
  parentSessionId?: string
  goal: string
  prompt: string
  context?: string
  images?: string[]
  outputSchema?: unknown
  role?: 'leaf' | 'orchestrator'
  toolsets?: readonly string[]
  /** The parent session's actually-enabled toolsets (unset = inherit all available tools). */
  allowedTools?: readonly string[]
  /** The final tool allowlist resolved for the child (toolFilter-enforced; passed by Delegate). */
  resolvedTools?: readonly string[]
  model?: string
  provider?: string
  reasoningEffort?: string | null
  maxIterations?: number
  timeoutSeconds?: number
  signal?: AbortSignal
  instructions?: string
  meta?: Record<string, unknown>
  /** Progress callbacks (optional for provider implementations). */
  callbacks?: {
    /** Called immediately after the child is published/created (the workflow agent-start event gets the real childId). */
    onStart?: (info: { sessionId: string }) => void
    onActivity?: () => void
    onThinking?: (text: string) => void
    onToolStart?: (call: { id: string; name: string; args?: Record<string, unknown> }) => void
    onToolEnd?: (result: { id: string; name: string; isError: boolean; content?: string }) => void
  }
}

export interface SubagentStartResult {
  text: string
  status: 'completed' | 'stopped' | 'timeout' | 'failed' | 'error'
  sessionId?: string
  error?: string
  schemaValid?: boolean
  schemaErrors?: string[]
}

export interface SubagentContinueRequest {
  subagentId: string
  message: string
  parentSessionId?: string
  signal?: AbortSignal
  callbacks?: SubagentStartRequest['callbacks']
}

export interface SubagentProvider {
  readonly id: string
  readonly name?: string
  readonly capabilities: SubagentCapabilities
  start(req: SubagentStartRequest): Promise<SubagentStartResult>
  continue?(req: SubagentContinueRequest): Promise<SubagentStartResult>
  /** In-run steer (queued course-correction); returns true when accepted. */
  steer?(subagentId: string, message: string): boolean
  /** Force-stop a running external-provider session. */
  stop?(subagentId: string, reason?: string): void
  dispose?(): void | Promise<void>
}

export class SubagentError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message ? `${code}: ${message}` : code)
    this.name = 'SubagentError'
  }
}

export class SubagentService extends Service {
  static inject = [] as const
  private readonly providers = new Map<string, SubagentProvider>()
  private defaultProviderId = 'spawn-in-process'

  constructor(ctx: Context) {
    super(ctx, 'subagents')
  }

  registerProvider(provider: SubagentProvider): () => void {
    const id = String(provider?.id ?? '').trim()
    if (!id) throw new SubagentError('SUBAGENT_INVALID_PROVIDER', 'provider requires an id')
    if (typeof provider.start !== 'function') throw new SubagentError('SUBAGENT_INVALID_PROVIDER', `provider '${id}' requires start()`)
    const prev = this.providers.get(id)
    this.providers.set(id, provider)
    if (!this.providers.has(this.defaultProviderId)) this.defaultProviderId = id
    return () => {
      if (this.providers.get(id) === provider) {
        this.providers.delete(id)
        if (this.defaultProviderId === id) this.defaultProviderId = this.providers.keys().next().value ?? 'spawn-in-process'
      }
    }
  }

  listProviders(): Array<{ id: string; name?: string; capabilities: SubagentCapabilities; default?: boolean }> {
    return [...this.providers.values()].map((p) => ({ id: p.id, ...(p.name ? { name: p.name } : {}), capabilities: p.capabilities, ...(p.id === this.defaultProviderId ? { default: true } : {}) }))
  }

  provider(id?: string): SubagentProvider {
    const wanted = id ?? this.defaultProviderId
    const p = this.providers.get(wanted)
    if (!p) throw new SubagentError('SUBAGENT_PROVIDER_NOT_FOUND', `unknown subagent provider '${wanted}' (available: ${[...this.providers.keys()].join(', ') || 'none'})`)
    return p
  }

  hasProvider(id: string): boolean { return this.providers.has(id) }
  defaultProvider(): string { return this.defaultProviderId }
  setDefaultProvider(id: string): void {
    if (!this.providers.has(id)) throw new SubagentError('SUBAGENT_PROVIDER_NOT_FOUND', `unknown subagent provider '${id}'`)
    this.defaultProviderId = id
  }

  capabilities(id?: string): SubagentCapabilities {
    return this.provider(id).capabilities ?? {}
  }

  /** Validate required capabilities; throw SUBAGENT_UNSUPPORTED_CAPABILITY when unsupported (fail-loud). */
  assertCapabilities(id: string | undefined, needed: readonly (keyof SubagentCapabilities)[]): void {
    if (!needed.length) return
    const p = this.provider(id)
    const caps = p.capabilities ?? {}
    const missing = needed.filter((k) => caps[k] !== true)
    if (missing.length) {
      throw new SubagentError(
        'SUBAGENT_UNSUPPORTED_CAPABILITY',
        `provider '${p.id}' does not support required capabilit${missing.length === 1 ? 'y' : 'ies'}: ${missing.join(', ')}`,
      )
    }
  }
}

export default SubagentService
