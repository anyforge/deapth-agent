/** LSP provider registry + query dispatch (the module-level implementation of the ctx.lsp seam). */
import { LspError, type LspOperation, type LspProvider, type LspProviderQuery, type LspQueryRequest, type LspQueryResult } from './types.ts'
export * from './types.ts'

const providers = new Map<string, LspProvider>()
const extensionOwners = new Map<string, string>()
const OPS: readonly LspOperation[] = ['goToDefinition', 'findReferences', 'goToImplementation', 'hover']

function validProvider(p: LspProvider): string | null {
  if (!p || typeof p.id !== 'string' || !p.id.trim()) return 'provider id must be a non-empty string'
  if (providers.has(p.id)) return `provider id '${p.id}' is already registered`
  const map = p.extensionToLanguage
  if (!map || typeof map !== 'object' || Object.keys(map).length === 0) return `provider '${p.id}' must declare at least one extension -> languageId mapping`
  for (const [ext, lang] of Object.entries(map)) {
    if (!ext.startsWith('.') || ext !== ext.toLowerCase()) return `provider '${p.id}' extension '${ext}' must be lowercase with leading dot`
    if (typeof lang !== 'string' || !lang) return `provider '${p.id}' extension '${ext}' has invalid languageId`
    const owner = extensionOwners.get(ext)
    if (owner) return `extension '${ext}' is already owned by provider '${owner}'`
  }
  return null
}
/** Atomically register a provider: id + all extensions reserved together; on failure nothing is published. Returns a disposer. */
export function registerLspProvider(provider: LspProvider): () => void {
  const bad = validProvider(provider)
  if (bad) {
    const conflict = bad.includes('already') ? 'LSP_CONFLICT' : 'LSP_INVALID_PROVIDER'
    throw new LspError(conflict as never, bad)
  }
  let disposed = false
  providers.set(provider.id, provider)
  for (const ext of Object.keys(provider.extensionToLanguage)) extensionOwners.set(ext, provider.id)
  return () => {
    if (disposed) return
    disposed = true
    providers.delete(provider.id)
    for (const ext of Object.keys(provider.extensionToLanguage)) if (extensionOwners.get(ext) === provider.id) extensionOwners.delete(ext)
  }
}
export function listLspProviders(): LspProvider[] { return [...providers.values()] }

/** Lazy getter for the subprocess seam (injected by plugin-loader; LSP stdio starts language servers via ctx.subprocess). */
type LspSubprocessLike = { spawn(req: any): any }
let subprocessGetter: (() => LspSubprocessLike | undefined) | undefined
export function setLspSubprocessGetter(getter: () => LspSubprocessLike | undefined): void { subprocessGetter = getter }
export function getLspSubprocess(): LspSubprocessLike | undefined { try { return subprocessGetter?.() } catch { return undefined } }
/** Select a provider by extension and run one semantic query. */
export async function queryLsp(request: LspQueryRequest, signal?: AbortSignal): Promise<LspQueryResult> {
  const op = request.operation
  if (!OPS.includes(op)) throw new LspError('LSP_UNSUPPORTED_OPERATION', `unsupported LSP operation '${String(op)}'`)
  const ext = (() => { const m = /\.[^./\\]+$/.exec(request.filePath); return m ? m[0]!.toLowerCase() : '' })()
  if (!ext) throw new LspError('LSP_UNAVAILABLE', `file '${request.filePath}' has no extension; cannot choose an LSP provider`)
  const ownerId = extensionOwners.get(ext)
  const provider = ownerId ? providers.get(ownerId) : undefined
  if (!provider) throw new LspError('LSP_UNAVAILABLE', `no LSP provider registered for extension '${ext}' (configure lsp.servers or install a provider plugin)`)
  const languageId = provider.extensionToLanguage[ext]
  if (!languageId) throw new LspError('LSP_UNAVAILABLE', `provider '${provider.id}' has no languageId for '${ext}'`)
  if (signal?.aborted) throw new LspError('LSP_TIMEOUT', 'LSP query was aborted')
  return await provider.query({ ...request, languageId }, signal)
}
