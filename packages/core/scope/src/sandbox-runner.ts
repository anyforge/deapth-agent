/**
 * Platform-level sandbox runner (adapted from similar implementations' `sandbox/sandbox-local` + `shell/bash-sandbox`):
 * - macOS: Seatbelt `/usr/bin/sandbox-exec -p <SBPL profile>` (full enforcement);
 * - Linux: bubblewrap `bwrap` (ro-bind / + bind only the writable roots; SANDBOX_UNAVAILABLE if unusable);
 * - Windows: no runner for now (explicitly SANDBOX_UNAVAILABLE, never silently runs bare);
 * - startup probe + fail-closed: throws SandboxUnavailableError (code=SANDBOX_UNAVAILABLE) when no runner is usable;
 * - when explicitly disabled (sandbox.enabled=false or backend=none) or failClosed=false + allowUnsandboxedIfUnavailable=true,
 *   returns enforcement='none' with a note, never pretending to be confined.
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { SandboxUnavailableError, type ResolvedSandboxPolicy } from './sandbox-policy.ts'

export type SandboxEnforcement = 'full' | 'partial' | 'none'

export interface SandboxPrefix {
  command: string
  args: string[]
}

export interface SandboxConfinement {
  backend: 'seatbelt' | 'bwrap' | 'windows-sandbox' | 'none'
  enforcement: SandboxEnforcement
  /** Prefix (prepended before the real executable/args); none when enforcement is none. */
  prefix?: SandboxPrefix
  note?: string
}

const probeCache = new Map<string, boolean>()

function probeSeatbelt(): boolean {
  const cached = probeCache.get('seatbelt')
  if (cached !== undefined) return cached
  let ok = false
  try {
    ok = existsSync('/usr/bin/sandbox-exec') &&
      spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], { timeout: 4000 }).status === 0
  } catch { ok = false }
  probeCache.set('seatbelt', ok)
  return ok
}

function probeWindowsSandbox(): boolean {
  if (process.platform !== 'win32') return false
  try { return existsSync('C:\\Windows\\System32\\WindowsSandbox.exe') } catch { return false }
}

function probeBwrap(): boolean {
  const cached = probeCache.get('bwrap')
  if (cached !== undefined) return cached
  let ok = false
  try {
    const r = spawnSync('bwrap', ['--ro-bind', '/', '/', '/usr/bin/true'], { timeout: 4000 })
    ok = r.status === 0
  } catch { ok = false }
  probeCache.set('bwrap', ok)
  return ok
}

function sbplQuote(p: string): string {
  return `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

export function buildSeatbeltProfile(policy: ResolvedSandboxPolicy): string {
  const lines = ['(version 1)', '(allow default)']
  if (policy.mode === 'danger-full-access') return lines.join('\n')
  if (policy.sandbox.network === 'deny') lines.push('(deny network*)')
  if (policy.mode === 'read-only') {
    lines.push('(deny file-write*)')
    lines.push('(allow file-write* (literal "/dev/null"))')
    return lines.join('\n')
  }
  // workspace-write: deny all writes, then allow only workspace/artifact/additional/temp
  lines.push('(deny file-write*)')
  const allow = [...policy.writableRoots, ...policy.tempRoots].filter(Boolean)
  const seen = new Set<string>()
  for (const root of allow) {
    if (!root || seen.has(root)) continue
    seen.add(root)
    lines.push(`(allow file-write* (subpath ${sbplQuote(root)}))`)
  }
  lines.push('(allow file-write* (literal "/dev/null"))')
  return lines.join('\n')
}

function resolveBackend(policy: ResolvedSandboxPolicy): 'seatbelt' | 'bwrap' | 'windows-sandbox' | null {
  const want = policy.sandbox.backend
  if (want === 'seatbelt') return process.platform === 'darwin' && probeSeatbelt() ? 'seatbelt' : null
  if (want === 'bwrap') return process.platform === 'linux' && probeBwrap() ? 'bwrap' : null
  if (want === 'windows-sandbox') return process.platform === 'win32' && probeWindowsSandbox() ? 'windows-sandbox' : null
  if (process.platform === 'darwin') return probeSeatbelt() ? 'seatbelt' : null
  if (process.platform === 'linux') return probeBwrap() ? 'bwrap' : null
  if (process.platform === 'win32') return probeWindowsSandbox() ? 'windows-sandbox' : null
  return null
}

/**
 * Resolve the confinement for the current policy (may throw SandboxUnavailableError).
 * Callers: terminal / background spawn / execute_code.
 */
export function resolveConfinement(policy: ResolvedSandboxPolicy): SandboxConfinement {
  if (policy.mode === 'danger-full-access') return { backend: 'none', enforcement: 'none' }
  if (!policy.sandbox.enabled) return { backend: 'none', enforcement: 'none', note: 'sandbox disabled by config' }
  const backend = resolveBackend(policy)
  if (!backend) {
    const reason = `no usable sandbox runner for backend "${policy.sandbox.backend}" on ${process.platform}` +
      (process.platform === 'linux' ? ' (install bubblewrap/bwrap)' : '') +
      (process.platform === 'win32' ? ' (Windows sandbox enforcement is unavailable)' : '')
    if (policy.sandbox.failClosed || !policy.sandbox.allowUnsandboxedIfUnavailable) {
      throw new SandboxUnavailableError(`SANDBOX_UNAVAILABLE: ${reason}; refusing to run command unconfined`)
    }
    return { backend: 'none', enforcement: 'none', note: `SANDBOX_UNAVAILABLE fallback (unconfined): ${reason}` }
  }
  if (backend === 'seatbelt') {
    const profile = buildSeatbeltProfile(policy)
    return { backend: 'seatbelt', enforcement: 'full', prefix: { command: '/usr/bin/sandbox-exec', args: ['-p', profile] } }
  }
  if (backend === 'windows-sandbox') {
    return { backend: 'windows-sandbox', enforcement: 'full', prefix: { command: '__deapth_windows_sandbox__', args: [] }, note: 'Windows Sandbox (disposable VM)' }
  }
  // bwrap: ro-bind / then bind only the writable roots (writable at their original paths), and handle /dev, /proc
  const args: string[] = ['--ro-bind', '/', '/']
  if (existsSync('/dev')) args.push('--dev-bind', '/dev', '/dev')
  if (existsSync('/proc')) args.push('--proc', '/proc')
  if (policy.sandbox.network === 'deny') args.push('--unshare-net')
  const seen = new Set<string>()
  for (const root of [...policy.writableRoots, ...policy.tempRoots]) {
    if (!root || seen.has(root) || !existsSync(root)) continue
    seen.add(root)
    args.push('--bind', root, root)
  }
  args.push('--die-with-parent', '--')
  return { backend: 'bwrap', enforcement: 'full', prefix: { command: 'bwrap', args } }
}

/** Wrap a shell command into confined spawn params. */
export function confinedShellSpawn(
  shell: string,
  command: string,
  confinement: SandboxConfinement,
): { command: string; args: string[]; shell: boolean } {
  if (!confinement.prefix) return { command, args: [], shell: true }
  return {
    command: confinement.prefix.command,
    args: [...confinement.prefix.args, shell, '-c', command],
    shell: false,
  }
}

/** Prefix an arbitrary executable (e.g. node). */
export function confinedExecSpawn(
  executable: string,
  args: string[],
  confinement: SandboxConfinement,
): { command: string; args: string[] } {
  if (!confinement.prefix) return { command: executable, args }
  return { command: confinement.prefix.command, args: [...confinement.prefix.args, executable, ...args] }
}

export function confinementNote(c: SandboxConfinement): string {
  if (c.enforcement === 'none' && !c.note) return 'sandbox: unconfined (none)'
  return c.note ? `[sandbox] ${c.note}` : `[sandbox: ${c.backend}/${c.enforcement}]`
}
