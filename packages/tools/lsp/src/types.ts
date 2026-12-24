/** LSP semantic code-navigation seam (adapted from a similar implementation's packages/lsp/lsp): 4 read-only semantic queries, no protocol escape hatch. */
export type LspOperation = 'goToDefinition' | 'findReferences' | 'goToImplementation' | 'hover'
export interface LspPosition { readonly line: number; readonly character: number }
export interface LspRange { readonly start: LspPosition; readonly end: LspPosition }
export interface LspLocation { readonly uri: string; readonly range: LspRange }
export interface LspHover { readonly contents: string; readonly range?: LspRange }
export type LspQueryResult =
  | { readonly kind: 'locations'; readonly locations: readonly LspLocation[]; readonly resolvedWorkspaceUri: string }
  | { readonly kind: 'hover'; readonly hover: LspHover | null }
export interface LspQueryRequest { readonly operation: LspOperation; readonly filePath: string; readonly position: LspPosition; readonly workspaceRoot: string }
export interface LspProviderQuery extends LspQueryRequest { readonly languageId: string }
export interface LspProvider {
  readonly id: string
  readonly extensionToLanguage: Readonly<Record<string, string>>
  query(request: LspProviderQuery, signal?: AbortSignal): Promise<LspQueryResult>
}
export type LspErrorCode = 'LSP_INVALID_PROVIDER' | 'LSP_CONFLICT' | 'LSP_UNAVAILABLE' | 'LSP_DISPOSED' | 'LSP_UNSUPPORTED_OPERATION' | 'LSP_MALFORMED_RESPONSE' | 'LSP_TIMEOUT' | 'LSP_SERVER_ERROR'
export class LspError extends Error {
  constructor(readonly code: LspErrorCode, message: string, readonly detail?: unknown) { super(message); this.name = 'LspError' }
}
