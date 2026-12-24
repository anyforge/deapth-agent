/**
 * @deapth/execution-file — the filesystem section: read_file / write_file / patch / search_files.
 * Path policy goes through @deapth/scope's SandboxPolicyService (judged by the session's workspaceRoot + sandbox mode):
 * - reads are unrestricted by default (restricted when workspace.restrict_reads=true);
 * - write/edit/delete is denied outright in read-only, and workspace-write only allows workspaceRoot/artifactDir/additional/tmp;
 * - an out-of-bounds write can take a one-shot escalation via escalate=true (danger-full-access, this call only).
 */
import { readFile, writeFile, stat, readdir } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import type { ToolDefinition, ToolExecutionContext } from '@deapth/tools'
import type { Context } from '@deapth/cordis'
import { PathScopeError, SandboxDeniedError, type SandboxPolicyContext, type SandboxPolicyService } from '@deapth/scope'
import '@deapth/scope'
import '@deapth/approval'
import { patchTool, searchFilesTool } from './file-tools.ts'

export { patchTool, searchFilesTool }

/** Relative paths resolve against the session cwd (context.cwd); absolute paths / ~ go to the policy. */
function absolutize(p: string, context?: ToolExecutionContext): string {
  if (!p || p === '~' || p.startsWith('~/') || isAbsolute(p)) return p
  return resolve(context?.cwd ?? process.cwd(), p)
}

function policyCtx(context: ToolExecutionContext | undefined, escalated = false): SandboxPolicyContext {
  const root = context?.workspaceRoot ?? context?.cwd
  return {
    ...(context?.sessionId ? { sessionId: context.sessionId } : {}),
    ...(root ? { workspaceRoot: root } : {}),
    ...(context?.cwd ? { cwd: context.cwd } : {}),
    ...(context?.artifactDir ? { artifactDir: context.artifactDir } : {}),
    ...(context?.workspaceDir ? { workspaceDir: context.workspaceDir } : {}),
    ...(escalated ? { escalated: true } : {}),
  }
}

const APPROVAL_HINT = 'To retry with one-call elevated access (danger-full-access), call again with escalate=true (requires user approval), or choose a path inside the workspace.'

export function buildFileTools(ctx: Context): ToolDefinition[] {
  const approval = ctx.approval
  const sandbox: SandboxPolicyService | undefined = (ctx as unknown as { sandboxPolicy?: SandboxPolicyService }).sandboxPolicy

  const readPolicy = (raw: string, context?: ToolExecutionContext): string => {
    const abs = absolutize(raw, context)
    if (sandbox) return sandbox.readPath(abs, policyCtx(context))
    return ctx.scope.checkRead(abs)
  }

  /** Write-path check + same-round escalation; returns the final path or an error message. */
  const checkWrite = async (
    raw: string,
    escalate: unknown,
    context: ToolExecutionContext,
    label: string,
  ): Promise<{ path: string; escalated?: boolean } | { error: string }> => {
    if (!sandbox) {
      try {
        return { path: ctx.scope.checkWrite(absolutize(raw, context)) }
      } catch (e) {
        return { error: `${label} rejected: ${e instanceof Error ? e.message : String(e)}` }
      }
    }
    const abs = absolutize(raw, context)
    const base = sandbox.resolve(policyCtx(context, false))
    try {
      return { path: sandbox.checkWrite(abs, base) }
    } catch (e) {
      if (!(e instanceof SandboxDeniedError)) {
        return { error: `${label} failed: ${e instanceof Error ? e.message : String(e)}` }
      }
      if (escalate !== true || !base.escalationEnabled) {
        return {
          error: `${label} rejected: ${e.message}. ${base.escalationEnabled ? APPROVAL_HINT : 'Sandbox escalation is disabled by config.'}`,
        }
      }
      const sessionKey = context.sessionId ?? ''
      const description = `sandbox escalation: ${base.mode} → danger-full-access for ${label} ${abs}`
      const verdict = await approval.requestEscalation(sessionKey, description, {
        sessionKey,
        gateway: true,
        ...(context.unattended ? { unattended: true, unattendedKind: context.unattended } : {}),
      })
      if (verdict.approvalPending) {
        const approved = await approval.waitForApproval(sessionKey, verdict.requestId ?? '', verdict.patternKey ?? '')
        if (!approved) {
          return { error: `BLOCKED: sandbox escalation was denied or timed out (${e.message}). Do not retry; ask the user.` }
        }
      } else if (!verdict.approved) {
        return { error: verdict.message ?? `BLOCKED: sandbox escalation denied (${e.message}).` }
      }
      try {
        const elevated = sandbox.resolve(policyCtx(context, true))
        return { path: sandbox.checkWrite(abs, elevated), escalated: true }
      } catch (e2) {
        return { error: `${label} rejected: ${e2 instanceof Error ? e2.message : String(e2)}` }
      }
    }
  }

  const readFileTool: ToolDefinition = {
    name: 'read_file',
    description: 'Read a text file with line numbers and pagination, or list a directory. Use this instead of cat/head/tail/ls in terminal. Output format: \'LINE_NUM|CONTENT\'.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File to read, or a directory to list with each entry\'s type and size (absolute, relative, or ~/path)' },
        offset: { type: 'integer', description: 'Line number to start reading from (1-indexed); negative reads the last N lines', default: 1 },
        limit: { type: 'integer', description: 'Maximum number of lines to read.', default: 2000, maximum: 2000 },
      },
      required: ['path'],
    },
    execute: async (args: { path: string; offset?: number; limit?: number }, context?: ToolExecutionContext) => {
      try {
        const p = readPolicy(args.path, context)
        const st = await stat(p)
        if (st.isDirectory()) {
          const entries = await readdir(p, { withFileTypes: true })
          const list = entries.map((e) => ({ name: e.name, type: e.isDirectory() ? 'dir' : 'file' }))
          return {
            content: entries.map((e) => `${e.isDirectory() ? 'dir ' : 'file'} ${e.name}`).join('\n'),
            value: { path: p, kind: 'directory', entries: list },
          }
        }
        const raw = await readFile(p, 'utf8')
        const lines = raw.replace(/^\uFEFF/, '').split('\n')
        if (lines.length && lines[lines.length - 1] === '') lines.pop()
        const offset = args.offset ?? 1
        const limit = Math.min(Math.max(args.limit ?? 2000, 1), 2000)
        let numbered: Array<[number, string]>
        if (offset < 0) {
          const n = Math.min(-offset, lines.length)
          numbered = lines.slice(lines.length - n).map((l, i) => [lines.length - n + i + 1, l])
        } else {
          numbered = lines.slice(Math.max(0, offset - 1), Math.max(0, offset - 1) + limit).map((l, i) => [Math.max(1, offset) + i, l])
        }
        const numberedText = numbered.map(([n, l]) => `${n}|${l}`).join('\n')
        return {
          content: numberedText,
          value: {
            path: p,
            kind: 'file',
            offset: numbered.length ? numbered[0]![0] : Math.max(1, offset),
            total_lines: lines.length,
            returned_lines: numbered.length,
            content: numbered.map(([, l]) => l).join('\n'),
          },
        }
      } catch (error) {
        if (error instanceof PathScopeError || error instanceof SandboxDeniedError) return `read_file rejected: ${error.message}`
        return `read_file failed: ${error instanceof Error ? error.message : String(error)}`
      }
    },
  }

  const writeFileTool: ToolDefinition = {
    name: 'write_file',
    description: 'Write a text file (overwrites existing content).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the file to write (will be created if it doesn\'t exist, overwritten if it does)' },
        content: { type: 'string', description: 'Complete content to write to the file' },
        escalate: { type: 'boolean', description: 'Retry a sandbox-denied write with danger-full-access for this one call (requires user approval).', default: false },
      },
      required: ['path', 'content'],
    },
    execute: async (args: { path: string; content: string; escalate?: boolean }, context: ToolExecutionContext = {}) => {
      try {
        const checked = await checkWrite(args.path, args.escalate, context, 'write_file')
        if ('error' in checked) return checked.error
        const p = checked.path
        const sessionKey = context.sessionId ?? ''
        const verdict = await approval.checkWrite(p, { sessionKey, gateway: true, ...(context.subagent ? { subagent: true } : {}), ...(context.unattended ? { unattended: true, unattendedKind: context.unattended } : {}) })
        if (verdict.approvalPending) {
          const approved = await approval.waitForApproval(sessionKey, verdict.requestId ?? '', verdict.patternKey ?? '')
          if (!approved) {
            return `BLOCKED: write was denied or approval timed out (${verdict.description ?? 'dangerous path'}). Do not retry or write elsewhere; wait for user instructions.`
          }
        } else if (!verdict.approved) {
          return verdict.message ?? 'write was blocked.'
        }
        await writeFile(p, args.content, 'utf8')
        const content = `written ${p}${checked.escalated ? ' (one-call escalation: danger-full-access)' : ''}`
        return { content, value: { success: true, path: p, ...(checked.escalated ? { escalated: true } : {}) } }
      } catch (error) {
        if (error instanceof PathScopeError || error instanceof SandboxDeniedError) return `write_file rejected: ${error.message}`
        return `write_file failed: ${error instanceof Error ? error.message : String(error)}`
      }
    },
  }

  // patch: first sandbox-write-check the target path(s) (all files for V4A, including one-shot escalation), then run the original patch implementation
  const guardedPatch: ToolDefinition = {
    ...patchTool,
    execute: async (rawArgs, context) => {
      const a = (rawArgs ?? {}) as { path?: string; patch?: string; escalate?: boolean; old_string?: string; new_string?: string }
      // shapes must be mutually exclusive: patch=V4A whole-file patch; path+old_string+new_string=single-file replace.
      // the old implementation accepted path+patch but only validated path, while the executor wrote any V4A patch target → sandbox escape.
      const hasV4A = typeof a.patch === 'string' && a.patch.length > 0
      if (hasV4A && (a.path !== undefined || a.old_string !== undefined || a.new_string !== undefined)) {
        return 'patch rejected: provide either `patch` (V4A) or `path` + `old_string` + `new_string`, not both.'
      }
      const targets: string[] = hasV4A
        ? [...a.patch!.matchAll(/^\*\*\* (?:Update|Add|Delete|Move) File: (.+)$/gm)].map((m) => m[1]!.trim()).filter(Boolean)
        : a.path ? [a.path] : []
      if (hasV4A && targets.length === 0) {
        return 'patch rejected: V4A patch contains no Update/Add/Delete/Move File headers.'
      }
      for (const target of targets) {
        const abs = absolutize(target, context)
        let resolved = abs
        if (sandbox) {
          const base = sandbox.resolve(policyCtx(context, false))
          try {
            resolved = sandbox.checkWrite(abs, base)
          } catch (e) {
            if (!(e instanceof SandboxDeniedError)) return `patch rejected: ${e instanceof Error ? e.message : String(e)}`
            if (a.escalate !== true || !base.escalationEnabled) {
              return `patch rejected: ${e.message}. ${base.escalationEnabled ? APPROVAL_HINT : 'Sandbox escalation is disabled by config.'}`
            }
            const sessionKey = context?.sessionId ?? ''
            const verdict = await approval.requestEscalation(sessionKey, `sandbox escalation: ${base.mode} → danger-full-access for patch ${abs}`, {
              sessionKey,
              gateway: true,
              ...(context?.unattended ? { unattended: true, unattendedKind: context.unattended } : {}),
            })
            if (verdict.approvalPending) {
              const ok = await approval.waitForApproval(sessionKey, verdict.requestId ?? '', verdict.patternKey ?? '')
              if (!ok) return `BLOCKED: sandbox escalation was denied or timed out (${e.message}). Do not retry; ask the user.`
            } else if (!verdict.approved) {
              return verdict.message ?? `BLOCKED: sandbox escalation denied: ${e.message}.`
            }
            try {
              resolved = sandbox.checkWrite(abs, sandbox.resolve(policyCtx(context, true)))
            } catch (e2) {
              return `patch rejected: ${e2 instanceof Error ? e2.message : String(e2)}`
            }
          }
        } else {
          try {
            resolved = ctx.scope.checkWrite(abs)
          } catch (e) {
            return `patch rejected: ${e instanceof Error ? e.message : String(e)}`
          }
        }
        // dangerous-path approval: consistent with write_file (.ssh/config, shell rc, protected instruction files, etc.).
        const sessionKey = context?.sessionId ?? ''
        const verdict = await approval.checkWrite(resolved, {
          sessionKey,
          gateway: true,
          ...(context?.subagent ? { subagent: true } : {}),
          ...(context?.unattended ? { unattended: true, unattendedKind: context.unattended } : {}),
        })
        if (verdict.approvalPending) {
          const ok = await approval.waitForApproval(sessionKey, verdict.requestId ?? '', verdict.patternKey ?? '')
          if (!ok) {
            return `BLOCKED: patch was denied or approval timed out (${verdict.description ?? 'dangerous path'}). Do not retry or write elsewhere; wait for user instructions.`
          }
        } else if (!verdict.approved) {
          return verdict.message ?? 'patch was blocked.'
        }
      }
      return patchTool.execute(rawArgs, context)
    },
  }

  // search_files: a read tool; also checked against the read scope when restrict_reads=true
  const guardedSearch: ToolDefinition = {
    ...searchFilesTool,
    execute: async (rawArgs, context) => {
      const a = (rawArgs ?? {}) as { path?: string }
      try {
        readPolicy(a.path ?? '.', context)
      } catch (e) {
        if (e instanceof PathScopeError || e instanceof SandboxDeniedError) return `search_files rejected: ${e.message}`
        return `search_files failed: ${e instanceof Error ? e.message : String(e)}`
      }
      return searchFilesTool.execute(rawArgs, context)
    },
  }

  return [readFileTool, writeFileTool, guardedPatch, guardedSearch]
}
