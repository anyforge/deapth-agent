/** lsp tool: semantic code navigation (adapted from a similar implementation's tool-lsp: 4 read-only queries; 1-based on the model side, 0-based UTF-16 internally). */
import { resolve } from 'node:path'
import type { ToolDefinition, ToolExecutionContext } from '@deapth/tools'
import { LspError, queryLsp, type LspOperation } from '@deapth/lsp'

const OPS: LspOperation[] = ['goToDefinition', 'findReferences', 'goToImplementation', 'hover']

export const lspTool: ToolDefinition = {
  name: 'lsp',
  description:
    'Semantic code navigation through configured language servers (LSP): goToDefinition, findReferences, goToImplementation, hover. Read-only. ' +
    'Use this instead of grep for cross-file symbols, types, implementations and docs. Requires an LSP provider configured for the file extension (lsp.servers in config.yaml). ' +
    'Line and column are 1-based in this tool (converted to LSP zero-based UTF-16 internally).',
  parameters: {
    type: 'object',
    properties: {
      operation: { type: 'string', enum: OPS, description: 'Semantic query to run.' },
      file_path: { type: 'string', description: 'Source file path (absolute or relative to workspace_root).' },
      line: { type: 'integer', minimum: 1, description: '1-based line of the symbol/cursor.' },
      column: { type: 'integer', minimum: 1, description: '1-based column of the symbol/cursor.' },
      workspace_root: { type: 'string', description: 'Workspace root (defaults to the session project/cwd).' },
    },
    required: ['operation', 'file_path', 'line', 'column'],
  },
  serialOnly: false,
  maxResultSizeChars: 100_000,
  async execute(args, context: ToolExecutionContext) {
    const a = (args ?? {}) as { operation?: string; file_path?: string; line?: number; column?: number; workspace_root?: string }
    const operation = String(a.operation ?? '') as LspOperation
    if (!OPS.includes(operation)) return { success: false, error: `operation must be one of ${OPS.join(', ')}`, error_code: 'LSP_UNSUPPORTED_OPERATION' }
    const filePathRaw = String(a.file_path ?? '').trim()
    if (!filePathRaw) return { success: false, error: 'file_path is required', error_code: 'LSP_UNSUPPORTED_OPERATION' }
    const line = Math.floor(Number(a.line ?? 0))
    const column = Math.floor(Number(a.column ?? 0))
    if (!Number.isFinite(line) || line < 1 || !Number.isFinite(column) || column < 1) return { success: false, error: 'line and column must be >= 1 (1-based)', error_code: 'LSP_UNSUPPORTED_OPERATION' }
    const workspaceRoot = resolve(String(a.workspace_root ?? context.projectDir ?? context.cwd ?? process.cwd()))
    const filePath = resolve(workspaceRoot, filePathRaw)
    try {
      const result = await queryLsp({ operation, filePath, position: { line: line - 1, character: column - 1 }, workspaceRoot }, context.signal)
      if (result.kind === 'locations') {
        const locations = result.locations.map((l) => {
          let path = l.uri
          try { path = decodeURIComponent(new URL(l.uri).pathname) } catch { /* keep uri */ }
          return { uri: l.uri, path, range: { start: { line: l.range.start.line + 1, column: l.range.start.character + 1 }, end: { line: l.range.end.line + 1, column: l.range.end.character + 1 } } }
        })
        return { success: true, operation, count: locations.length, locations, resolved_workspace_uri: result.resolvedWorkspaceUri }
      }
      if (!result.hover) return { success: true, operation, hover: null }
      const r = result.hover.range ? { start: { line: result.hover.range.start.line + 1, column: result.hover.range.start.character + 1 }, end: { line: result.hover.range.end.line + 1, column: result.hover.range.end.character + 1 } } : undefined
      return { success: true, operation, hover: { contents: result.hover.contents, ...(r ? { range: r } : {}) } }
    } catch (e) {
      if (e instanceof LspError) {
        return { success: false, error: e.message, error_code: e.code, ...(e.code === 'LSP_UNAVAILABLE' ? { hint: '配置 ~/.deapth/config.yaml 的 lsp.servers，或安装对应语言服务器（typescript-language-server / pyright-langserver / gopls / rust-analyzer）' } : {}) }
      }
      return { success: false, error: String((e as Error)?.message ?? e), error_code: 'LSP_SERVER_ERROR' }
    }
  },
}
