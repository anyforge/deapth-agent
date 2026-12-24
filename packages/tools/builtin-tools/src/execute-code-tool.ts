/**
 * execute_code tool — TS/JS script execution.
 * Adapted from Hermes tools/code_execution_tool.py:
 *   - schema: `code` (required) + `escalate`; each call is a fresh process with no persistent state.
 *   - handler: calls the @deapth/execution-sandbox subprocess sandbox, returning a JSON string (status/output/exit_code/duration).
 *   - config: config.code_execution.{mode,timeout} wired (adapted from the Hermes code_execution section).
 */

import type { ToolDefinition } from '@deapth/tools'
import type { Context } from '@deapth/cordis'
import { KernelManager, DEFAULT_TIMEOUT } from '@deapth/execution-sandbox'
import { SandboxUnavailableError, resolveConfinement, type SandboxPolicyContext, type SandboxPolicyService } from '@deapth/scope'
// import approval to load the `ctx.approval` module augmentation (for the execute_code approval gate)
import '@deapth/approval'
import '@deapth/execution-subprocess'

export interface ExecuteCodeConfig {
  mode?: string
  timeout?: number
  /** PTC: max nested tool calls per run (default 50, adapted from Hermes max_tool_calls). */
  maxToolCalls?: number
  /** PTC: tools the script can call (default 7; empty array disables PTC; recursive/subagent/interactive tools hard-denied). */
  scriptTools?: string[]
  /** PTC: max concurrency for read-only tools (default 4). */
  maxParallelCalls?: number
  /** Persistent session kernel (default true; falls back to a one-shot subprocess without a sessionId). */
  persistentKernel?: boolean
  /** kernel idle-reclaim seconds (default 1800). */
  kernelIdleTimeout?: number
  /** Max resident kernels (default 4). */
  maxSessionKernels?: number
  /** Per-stream head+tail truncation budget for stdout/stderr (bytes, default 50000 = 50 KB). */
  maxStdoutBytes?: number
  /** Hard cap on the raw output buffer (bytes, default 8 MiB, to prevent OOM). */
  maxBufferBytes?: number
  /** Spillover dir for full output when over the cap (usually <home>/states/cache/exec). */
  spillDir?: string
}

/** Hermes-style PTC: default tool allowlist callable inside an execute_code script via globalThis.tools. */
export const PTC_ALLOWED_TOOLS = [
  'read_file',
  'write_file',
  'search_files',
  'patch',
  'terminal',
  'web_search',
  'web_fetch',
] as const

/** Read-only, safely-concurrent PTC tools (the rest run serially/exclusively). */
export const PTC_PARALLEL_TOOLS = ['read_file', 'search_files', 'web_search', 'web_fetch'] as const

/** Tools never callable inside a script even with script_tools configured (recursion/subagent/interactive/cron tasks). */
export const PTC_HARD_DENIED_TOOLS = ['execute_code', 'delegate_task', 'clarify', 'cronjob_manage'] as const

/** Phase 2: map common execute_code failures to an actionable recovery hint (bounded scan, first match wins). */
export function failureHintFor(r: { status?: string; error?: string; output?: string; kernel_state_lost?: boolean; kernel_error?: string }): string | undefined {
  const text = `${r.error ?? ''}\n${r.kernel_error ?? ''}\n${r.status === 'success' ? '' : (r.output ?? '')}`.slice(0, 4000)
  if (!text.trim() && r.status === 'success') return undefined
  if (r.status === 'timeout' || r.kernel_state_lost) {
    return 'The persistent kernel was killed after timeout/cancellation; in-memory state is gone. Re-run any required setup in the next call (or use a fresh variable name after reset).'
  }
  if (/static import|one-shot mode/i.test(text)) {
    return 'Top-level static import statements are not supported in the persistent REPL kernel; this call ran in a fresh one-shot subprocess (no state persisted). Use dynamic import() / await import() for stateful work.'
  }
  if (/already been declared/i.test(text)) {
    return 'Top-level const/let bindings persist across execute_code calls in this session. Use a new variable name, assign to the existing binding, or pass reset: true to discard kernel state.'
  }
  if (/Cannot use import statement outside a module/i.test(text)) {
    return 'The persistent REPL does not support static import statements. Use `const mod = await import("...")`, or disable persistent_kernel for a one-shot script.'
  }
  if (/\btools\b.*is not defined|tools is not a function/i.test(text)) {
    return '`tools` is only exposed when PTC is enabled (non-empty code_execution.script_tools) and only contains allowlisted tools. Check `Object.keys(tools)` and the configured allowlist.'
  }
  if (/tools\.[A-Za-z0-9_$]+ is not a function|tools['\"][^'\"]+['\"] is not a function/i.test(text)) {
    return 'That tool is not in the execute_code script allowlist. Inspect `Object.keys(tools)` and code_execution.script_tools; call only allowlisted tools via `await tools.name({ ... })`.'
  }
  if (/tool call limit exceeded/i.test(text)) {
    return 'Nested tool-call budget reached for this execute_code run. Raise code_execution.max_tool_calls or batch fewer tool calls per script.'
  }
  if (/TypeError:.*(string indices|string indices must be integers)|Cannot read properties of undefined \(reading '(matches|content|data|results|output)'\)/i.test(text)) {
    return 'Tool results are parsed JSON when the tool returns valid JSON, otherwise plain strings. Check `typeof result` / keys before accessing fields; do not assume every tool returns an object.'
  }
  if (/ERR_MODULE_NOT_FOUND|Cannot find package|Cannot find module/i.test(text)) {
    return 'Module not found in the execute_code runtime. Prefer Node built-ins or dynamic import() of installed project dependencies; use terminal() for external project environments.'
  }
  if (/TypeScript strip failed|stripTypeScriptTypes|Unsupported syntax/i.test(text)) {
    return 'Only erasable TypeScript is supported (type annotations/interfaces/type aliases). Avoid enum/namespace/parameter properties; write plain JS or run a TS toolchain via terminal.'
  }
  if (/is not defined/i.test(text)) {
    return 'A referenced variable/function is not defined. If it came from an earlier cell, the kernel may have been reset/timed out; re-run its setup. Persistent top-level state only survives within the same session without reset.'
  }
  if (/kernel is busy/i.test(text)) {
    return 'This session kernel is currently executing another cell; retry after the previous execute_code call finishes.'
  }
  if (/SUBPROCESS_UNAVAILABLE|sandbox temp dir failed/i.test(text)) {
    return 'The execute_code subprocess runtime is unavailable; check the Deapth subprocess service and sandbox configuration.'
  }
  return undefined
}

function buildDescription(scriptTools: readonly string[]): string {
  const list = scriptTools.length ? scriptTools.join(', ') : 'none (PTC disabled)'
  return (
    'Run a TS/JS script (Node native type stripping; erasable type annotations such as type annotations/interface/type aliases are supported). ' +
    'Use it for calculations, data processing, or batch operations in a single script; ' +
    'print the final result to stdout with console.log / print — only stdout (merged with stderr) is returned.\n\n' +
    'By default, calls in the same session share a persistent Node kernel (strict REPL semantics): top-level const/let/var, globalThis, dynamic import() and top-level await persist across calls. ' +
    'Repeated const/let declarations fail as syntax errors — use distinct names or pass reset: true to discard the kernel state and start fresh. ' +
    'Top-level static import statements are not supported by the REPL: code containing one automatically runs in a fresh one-shot subprocess (no persisted state); use dynamic import() / await import() for stateful work. ' +
    'Set code_execution.persistent_kernel: false to use a fresh subprocess each call. ' +
    'Per-call timeout follows tool timeout (default 300s); a timed-out persistent kernel is killed and its state is lost. stdout over 50KB is head/tail truncated; when spillDir is configured, the full output is saved and the result includes stdout_spill_path/stdout_bytes_omitted/warning. ' +
    'Use terminal for persistent shell state or shell commands; use read_file / write_file for file I/O.\n\n' +
    'PTC tool calls: the script also has a global `tools` object with async functions for allowlisted Deapth tools. ' +
    'Call them with an arguments object, e.g. `const r = await tools.read_file({ path: "a.ts" });` or ' +
    '`await tools.search_files({ pattern: "foo", path: "src" })`. ' +
    `Allowed tools in this session: ${list}. ` +
    'Read-only tools (read_file, search_files, web_search, web_fetch) may run concurrently via Promise.all (bounded); write_file, patch, terminal run exclusively/serially. ' +
    'Nested calls go through the normal approval/sandbox checks and are capped (default 50 per run). ' +
    'Only what you print to stdout returns to the model; intermediate tool results stay in the script. ' +
    'Tool results are parsed JSON when the tool returns valid JSON, otherwise a string. ' +
    'Do not call execute_code or non-allowlisted tools from inside the script.'
  )
}

export function buildExecuteCodeTool(config: ExecuteCodeConfig = {}, ctx?: Context): ToolDefinition {
  const timeout = config.timeout && config.timeout > 0 ? config.timeout : DEFAULT_TIMEOUT
  const mode = config.mode === 'strict' ? 'strict' : 'project'
  const maxToolCalls = config.maxToolCalls && config.maxToolCalls > 0 ? Math.trunc(config.maxToolCalls) : 50
  const maxParallelCalls = config.maxParallelCalls && config.maxParallelCalls > 0 ? Math.trunc(config.maxParallelCalls) : 4
  const hardDenied = new Set<string>(PTC_HARD_DENIED_TOOLS)
  const configuredScriptTools = [...new Set(
    (config.scriptTools === undefined ? PTC_ALLOWED_TOOLS : config.scriptTools)
      .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
      .map((n) => n.trim())
      .filter((n) => !hardDenied.has(n)),
  )]
  const description = buildDescription(configuredScriptTools)
  const kernels = new KernelManager({ idleTimeoutSec: config.kernelIdleTimeout, maxKernels: config.maxSessionKernels })
  try {
    const effect = (ctx as unknown as { effect?: (fn: () => () => void) => void } | undefined)?.effect
    if (typeof effect === 'function') effect.call(ctx, () => () => kernels.dispose())
    else {
      const onDispose = (ctx as unknown as { on?: (event: string, cb: () => void) => void } | undefined)?.on
      if (typeof onDispose === 'function') onDispose.call(ctx, 'dispose', () => kernels.dispose())
    }
  } catch { /* lifecycle best-effort */ }
  // capture ctx.approval at construction (like terminal's wiring); the execute closure references it directly.
  const approval = ctx?.approval ?? null
  const subprocess = (ctx as unknown as { subprocess?: import('@deapth/execution-subprocess').SubprocessService } | undefined)?.subprocess
  const sandbox: SandboxPolicyService | undefined = (ctx as unknown as { sandboxPolicy?: SandboxPolicyService } | undefined)?.sandboxPolicy
  const logger = (ctx as unknown as { logger?: { info?: (msg: string, fields?: Record<string, unknown>) => void; debug?: (msg: string, fields?: Record<string, unknown>) => void } } | undefined)?.logger

  return {
    name: 'execute_code',
    description,
    parameters: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          description: 'TS/JS code to execute; print the final result to stdout with console.log.',
        },
        escalate: {
          type: 'boolean',
          description: 'Retry inside danger-full-access for this one call (requires user approval).',
          default: false,
        },
        reset: {
          type: 'boolean',
          description: 'Discard the persistent session kernel state before running this code (restarts the kernel).',
          default: false,
        },
      },
      required: ['code'],
    },
    serialOnly: true, // arbitrary code may have side effects, run serially
    maxResultSizeChars: 100_000,
    executionTimeout: timeout,
    async execute(rawArgs, context = {}) {
      const a = (rawArgs ?? {}) as { code?: unknown; escalate?: unknown; reset?: unknown }
      const code = a.code
      if (code == null || typeof code !== 'string' || !code.trim()) {
        return JSON.stringify({
          status: 'error',
          error: 'execute_code requires a non-empty string `code`. Use terminal(command=...) to run shell commands.',
        })
      }

      // approval gate: approve the whole script once (a script can spawn subprocesses / modify files, bypassing terminal command approval).
      // gateway async bridge: checkExecuteCode hangs pending → waitForApproval blocks until answered (fail-closed).
      if (approval) {
        const sessionKey = context.sessionId ?? ''
        const verdict = await approval.checkExecuteCode(code, { sessionKey, gateway: true, ...(context.subagent ? { subagent: true } : {}), ...(context.unattended ? { unattended: true, unattendedKind: context.unattended } : {}) })
        if (verdict.approvalPending) {
          const ok = await approval.waitForApproval(sessionKey, verdict.requestId ?? '', verdict.patternKey ?? '')
          if (!ok) {
            return JSON.stringify({
              status: 'error',
              error: `BLOCKED: code execution was denied or approval timed out (${verdict.description ?? 'execute_code'}). Do not retry or rewrite the script; wait for user instructions.`,
            })
          }
        } else if (!verdict.approved) {
          return JSON.stringify({ status: 'error', error: verdict.message ?? 'code execution was blocked.' })
        }
      }

      // sandbox policy: wrap the node process with the same resolution; out-of-bounds writes / escalation follow the session policy and approval
      let sandboxPrefix: { command: string; args: string[] } | undefined
      let confinementNoteText = ''
      if (sandbox) {
        const root = context?.workspaceRoot ?? context?.cwd
        const pctx: SandboxPolicyContext = {
          ...(context?.sessionId ? { sessionId: context.sessionId } : {}),
          ...(root ? { workspaceRoot: root } : {}),
          ...(context?.cwd ? { cwd: context.cwd } : {}),
          ...(context?.artifactDir ? { artifactDir: context.artifactDir } : {}),
        }
        const base = sandbox.resolve(pctx)
        let escalated = false
        if (a.escalate === true && base.mode !== 'danger-full-access') {
          if (!base.escalationEnabled) {
            return JSON.stringify({ status: 'error', error: 'BLOCKED: sandbox escalation is disabled by config.' })
          }
          if (!approval) {
            return JSON.stringify({ status: 'error', error: 'BLOCKED: sandbox escalation requires the approval service, which is unavailable.' })
          }
          const sessionKey = context?.sessionId ?? ''
          const desc = `sandbox escalation: ${base.mode} → danger-full-access for execute_code`
          const verdict = await approval.requestEscalation(sessionKey, desc, {
            sessionKey,
            gateway: true,
            ...(context?.unattended ? { unattended: true, unattendedKind: context.unattended } : {}),
          })
          if (!verdict) {
            return JSON.stringify({ status: 'error', error: 'BLOCKED: sandbox escalation approval returned no decision.' })
          }
          if (verdict.approvalPending) {
            const ok = await approval.waitForApproval(sessionKey, verdict.requestId ?? '', verdict.patternKey ?? '')
            if (!ok) return JSON.stringify({ status: 'error', error: 'BLOCKED: sandbox escalation was denied or timed out.' })
            escalated = true
          } else if (!verdict.approved) {
            return JSON.stringify({ status: 'error', error: verdict.message ?? 'BLOCKED: sandbox escalation denied.' })
          } else {
            escalated = true
          }
        }
        const effective = sandbox.resolve({ ...pctx, ...(escalated ? { escalated: true } : {}) })
        try {
          const confinement = resolveConfinement(effective)
          if (confinement.backend === 'windows-sandbox') throw new SandboxUnavailableError('SANDBOX_UNAVAILABLE: execute_code Windows Sandbox runner is terminal-only; use terminal or danger-full-access')
          sandboxPrefix = confinement.prefix
          if (confinement.enforcement !== 'full' && confinement.note) confinementNoteText = confinement.note
        } catch (e) {
          if (e instanceof SandboxUnavailableError) {
            return JSON.stringify({ status: 'error', error: e.message, enforcement: 'none' })
          }
          throw e
        }
      }
      // PTC: expose globals for the configured allowlisted tools (intersected with the session's actually-available tools)
      const toolSvc = (ctx as unknown as {
        tools?: {
          get?: (name: string) => unknown
          isAvailable?: (name: string) => boolean
          execute?: (calls: Array<{ id: string; name: string; args: unknown }>, context: unknown) => Promise<Array<{ content?: string; isError?: boolean; value?: unknown }>>
        }
      } | undefined)?.tools
      const scriptTools = configuredScriptTools.filter((name) => {
        if (hardDenied.has(name)) return false
        if (!toolSvc?.get || !toolSvc.get(name)) return false
        try { if (toolSvc.isAvailable && !toolSvc.isAvailable(name)) return false } catch { /* ignore probe failures */ }
        if (context?.allowedTools && !context.allowedTools.includes(name)) return false
        return true
      })
      const parallelScriptTools = PTC_PARALLEL_TOOLS.filter((name) => scriptTools.includes(name))
      const toolCallLog: Array<{ tool: string; ok: boolean; duration_ms: number }> = []
      // PTC nested calls must pass the same plugin/plan gates as agent-loop's top level (a single tool execution can't bypass them).
      const getCtxService = (name: string): unknown => {
        try { return (ctx as unknown as { get?: (n: string) => unknown } | undefined)?.get?.(name) } catch { return undefined }
      }
      const pluginLoader = getCtxService('pluginLoader') as { runHook?: (name: string, payload: Record<string, unknown>) => Promise<Record<string, unknown> | undefined> } | undefined
      const planMode = getCtxService('planMode') as { isActive?: (sid?: string) => boolean; checkToolAsync?: (sid: string | undefined, name: string, args: unknown) => Promise<{ allow: boolean; reason?: string }> } | undefined
      let toolSeq = 0
      const dispatchPtc = async (name: string, args: unknown, signal?: AbortSignal): Promise<unknown> => {
        const callStarted = Date.now()
        let ok = false
        try {
          if (hardDenied.has(name) || !scriptTools.includes(name)) {
            throw new Error(`tool '${name}' is not allowed inside execute_code (allowed: ${scriptTools.join(', ') || 'none'})`)
          }
          if (context?.allowedTools && !context.allowedTools.includes(name)) {
            throw new Error(`tool '${name}' is not enabled in this session`)
          }
          if (!toolSvc?.execute) throw new Error('tool service unavailable inside execute_code')
          const sid = String(context?.sessionId ?? '')
          let planBlock: string | undefined
          try {
            if (planMode?.isActive?.(sid)) {
              const verdict = await planMode.checkToolAsync?.(sid, name, args)
              if (verdict && verdict.allow === false) planBlock = verdict.reason ?? 'tool not allowed while planning'
            }
          } catch { /* plan gate failure never blocks tool execution */ }
          if (planBlock) throw new Error(`blocked by plan mode: ${planBlock}`)
          let hookBlock: string | undefined
          try {
            if (pluginLoader?.runHook) {
              const sess = (getCtxService('sessions') as { get?: (id: string) => unknown } | undefined)?.get?.(sid)
              const pre = await pluginLoader.runHook('pre_tool_call', {
                sessionId: sid,
                tools: [name],
                args: [args],
                ...(sess ? { session: sess } : {}),
              })
              if (pre && pre.action === 'block') hookBlock = String(pre.reason ?? 'policy')
            }
          } catch { /* plugin hook failure never blocks tool execution */ }
          if (hookBlock) throw new Error(`blocked by plugin hook: ${hookBlock}`)
          const childContext = { ...(context ?? {}), ...(signal ? { signal } : {}) }
          const results = await toolSvc.execute([{ id: `ptc_${++toolSeq}`, name, args }], childContext)
          const r = results?.[0]
          if (!r) throw new Error(`tool '${name}' returned no result`)
          const content = String(r.content ?? '')
          if (r.isError) throw new Error(content || `tool '${name}' failed`)
          ok = true
          if (r.value !== undefined) return r.value
          try { return JSON.parse(content) } catch { return content }
        } finally {
          const durationMs = Math.max(0, Date.now() - callStarted)
          toolCallLog.push({ tool: name, ok, duration_ms: durationMs })
          try { logger?.info?.(`[execute_code/ptc] tool=${name} ok=${ok} duration_ms=${durationMs} session=${context?.sessionId ?? ''}`) } catch { /* logging must never break tool execution */ }
        }
      }
      const toolBridge = scriptTools.length > 0
        ? { tools: scriptTools, maxToolCalls, parallelTools: parallelScriptTools, maxParallelCalls, dispatch: dispatchPtc }
        : undefined
      if (!subprocess) {
        return JSON.stringify({ status: 'error', error: 'SUBPROCESS_UNAVAILABLE: execute_code requires ctx.subprocess' })
      }
      const result = await kernels.execute({
        code,
        subprocess,
        mode,
        timeout,
        maxStdoutBytes: config.maxStdoutBytes,
        maxBufferBytes: config.maxBufferBytes,
        ...(config.spillDir ? { spillDir: config.spillDir } : {}),
        ...(context?.cwd ? { cwd: context.cwd } : {}),
        ...(context?.sessionId ? { sessionId: context.sessionId } : {}),
        ...(sandboxPrefix ? { sandboxPrefix } : {}),
        ...(toolBridge ? { toolBridge } : {}),
        ...(context?.signal ? { signal: context.signal } : {}),
        persistent: config.persistentKernel !== false,
        reset: a.reset === true,
      })
      const finalResult: Record<string, unknown> = {
        ...result,
        ...(confinementNoteText ? { sandbox_note: confinementNoteText } : {}),
      }
      if (toolCallLog.length > 0) finalResult.tool_call_log = toolCallLog
      const hint = failureHintFor(result)
      if (hint) finalResult.hint = hint
      try {
        if (result.kernel_fallback) logger?.debug?.(`[execute_code] kernel fallback primary->one-shot session=${context?.sessionId ?? ''} reason=${String(result.kernel_error ?? '').slice(0, 160)}`)
        if (result.kernel_reset || result.kernel_state_lost) logger?.info?.(`[execute_code] kernel reset/lost session=${context?.sessionId ?? ''} reset=${Boolean(result.kernel_reset)} lost=${Boolean(result.kernel_state_lost)}`)
      } catch { /* logging must never break tool execution */ }
      return JSON.stringify(finalResult)
    },
  }
}

export default buildExecuteCodeTool
