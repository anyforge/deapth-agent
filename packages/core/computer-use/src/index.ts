/** Exclusive computer-use provider registry (adapted from a similar implementation's computer-use): records a single registered provider name, providing no model tools itself. */
import { Context, Service } from '@deapth/cordis'

declare module '@deapth/cordis' {
  interface Context { computerUse: ComputerUseService }
}

export class ComputerUseService extends Service {
  private current: string | null = null
  private currentTools: string[] = []
  constructor(ctx: Context) { super(ctx, 'computerUse') }

  /** Take the exclusive provider slot; throw and report the occupant when taken; the disposer releases only the slot it holds. */
  register(name: string, options?: { tools?: readonly string[] }): () => void {
    const id = String(name ?? '').trim()
    if (!id) throw new Error('computer-use provider requires a name')
    if (this.current !== null) throw new Error(`computer-use provider '${id}' cannot register: '${this.current}' is already registered`)
    this.current = id
    this.currentTools = Array.isArray(options?.tools) ? options.tools.map(String).filter(Boolean) : []
    let released = false
    return () => {
      if (released) return
      released = true
      if (this.current === id) { this.current = null; this.currentTools = [] }
    }
  }

  get providerName(): string | null { return this.current }
  /** Tool names/wildcard patterns the current provider declares (for the computer_use toolset's dynamic membership). */
  get toolPatterns(): readonly string[] { return this.currentTools }
}

declare module '@deapth/cordis' {
  interface Context { computerUse: ComputerUseService }
}
export default ComputerUseService
