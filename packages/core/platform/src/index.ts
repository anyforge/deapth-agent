/**
 * `@deapth/platform` — cross-platform runtime adaptation (`ctx.platform`).
 * Adapted from Hermes's OS/Shell detection semantics:
 *   - `terminal_backends/local.py`: `_IS_WINDOWS`, `_SPAWN_COMPATIBLE_SHELLS`, `_find_shell`,
 *     `_msys_to_windows_path` / `_windows_to_msys_path` / `_bash_safe_path`;
 *   - `hermes_platform/host/runtime.py`: WSL / Termux / container detection;
 *   - `tools/code_execution_tool.py` + `terminal_backends/process_registry_termination.py`:
 *     Windows has no SIGTERM/SIGKILL; the process tree is killed with `taskkill /T /F`.
 *
 * The detection result is frozen into the singleton `platform` at module load; `PlatformService` mounts the same info onto `ctx.platform`
 * for cordis services to use via dependency injection; pure functions without `ctx` (sandbox/process registry) import the singleton directly.
 */

import { Context, Service } from '@deapth/cordis'
import { homedir, tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { accessSync, constants, existsSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type OsName = 'darwin' | 'linux' | 'win32'
/** sh-family (supports `-lic` login calls) + Windows native shells. */
export type ShellName =
  | 'bash' | 'zsh' | 'sh' | 'dash' | 'ksh' | 'mksh'
  | 'cmd' | 'powershell' | 'pwsh'

/** An immutable platform snapshot. */
export interface PlatformInfo {
  /** Normalized OS: darwin | linux | win32. */
  os: OsName
  isWindows: boolean
  isMacos: boolean
  isLinux: boolean
  /** WSL (/proc/version contains microsoft). */
  isWsl: boolean
  /** Termux (TERMUX_VERSION or PREFIX contains com.termux/files/usr). */
  isTermux: boolean
  /** Container (KUBERNETES_SERVICE_HOST / /.dockerenv / /run/.containerenv / cgroup markers). */
  isContainer: boolean
  /** HOME directory (`os.homedir()`). */
  home: string
  /** System temp directory. */
  tempDir: string
  /** Absolute path of the current Node executable (the sandbox subprocess uses it instead of hardcoding `node`). */
  nodePath: string
  /** Path separator: `/` or `\\`. */
  pathSep: string
  /** Path-list delimiter: `:` or `;` (for splitting PATH). */
  pathDelimiter: string
  /** Platform newline: `\n` or `\r\n`. */
  eol: string
  /** Absolute path of the detected shell. */
  shell: string
  /** shell name (path basename without .exe). */
  shellName: ShellName
  /** Whether the shell supports `-lic` login-interactive calls (sh-family; false for fish/csh/cmd/powershell). */
  shellIsLogin: boolean
  /** Graceful termination signal; null on Windows (use `killTree`). */
  sigTerm: NodeJS.Signals | null
  /** Force termination signal; null on Windows (use `killTree`). */
  sigKill: NodeJS.Signals | null
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

function detectOs(): OsName {
  const p = process.platform
  if (p === 'darwin') return 'darwin'
  if (p === 'linux') return 'linux'
  if (p === 'win32') return 'win32'
  // rare-platform fallback: merge by prefix, avoiding a downstream branch breaking on an empty os.
  if (p.startsWith('win')) return 'win32'
  if (p.startsWith('linux')) return 'linux'
  return 'linux'
}

function readProc(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

function detectWsl(): boolean {
  return readProc('/proc/version').toLowerCase().includes('microsoft')
}

function detectTermux(): boolean {
  const prefix = process.env.PREFIX ?? ''
  return Boolean(process.env.TERMUX_VERSION || prefix.includes('com.termux/files/usr'))
}

function detectContainer(): boolean {
  if (process.env.KUBERNETES_SERVICE_HOST) return true
  if (existsSync('/.dockerenv') || existsSync('/run/.containerenv')) return true
  const cgroup = readProc('/proc/1/cgroup')
  const markers = ['docker', 'podman', '/lxc/', 'kubepods', 'containerd', 'crio']
  if (markers.some((m) => cgroup.includes(m))) return true
  // cgroup v2: only look at the root mount, avoiding misjudging "host running containers" as being inside a container.
  const mountinfo = readProc('/proc/self/mountinfo')
  const rootMounts = mountinfo
    .split('\n')
    .filter((line) => {
      const f = line.split(' ')
      return f.length >= 5 && f[4] === '/'
    })
    .join('\n')
  return ['kubepods', 'containerd', 'crio'].some((m) => rootMounts.includes(m))
}

/** Find an executable in PATH (Windows also tries .exe/.cmd/.bat). */
function whichSync(bin: string, os: OsName, pathDelimiter: string): string | null {
  const exts = os === 'win32' ? ['', '.exe', '.cmd', '.bat'] : ['']
  const pathEnv = process.env.PATH ?? ''
  for (const dir of pathEnv.split(pathDelimiter)) {
    if (!dir) continue
    for (const ext of exts) {
      const candidate = join(dir, bin + ext)
      try {
        accessSync(candidate, constants.X_OK)
        return candidate
      } catch {
        // on Windows X_OK is basically existence; fall back once more with existsSync to avoid false misses.
        if (os === 'win32' && existsSync(candidate)) return candidate
      }
    }
  }
  return null
}

/** sh-family shells (support `-lic` login calls, adapted from Hermes `_SPAWN_COMPATIBLE_SHELLS`). */
const SH_FAMILY = new Set<string>(['bash', 'zsh', 'sh', 'dash', 'ksh', 'mksh'])

function basenameNoExt(p: string): string {
  const base = p.split(/[\\/]/).pop() ?? ''
  return base.replace(/\.exe$/i, '')
}

interface ShellDetect {
  shell: string
  shellName: ShellName
  shellIsLogin: boolean
}

function detectShell(os: OsName, pathDelimiter: string): ShellDetect {
  if (os === 'win32') {
    // Windows: prefer Git Bash (Hermes requires bash on Windows), fall back pwsh → powershell → cmd.
    const bash = whichSync('bash', os, pathDelimiter)
    if (bash) return { shell: bash, shellName: 'bash', shellIsLogin: true }
    const pwsh = whichSync('pwsh', os, pathDelimiter)
    if (pwsh) return { shell: pwsh, shellName: 'pwsh', shellIsLogin: false }
    const powershell = whichSync('powershell', os, pathDelimiter)
    if (powershell) return { shell: powershell, shellName: 'powershell', shellIsLogin: false }
    const comspec = process.env.ComSpec ?? process.env.COMSPEC ?? 'C:\\Windows\\System32\\cmd.exe'
    return { shell: comspec, shellName: 'cmd', shellIsLogin: false }
  }

  // POSIX: use $SHELL if it's an executable sh-family shell; otherwise which bash; then /bin/bash → /bin/sh.
  const userShell = process.env.SHELL ?? ''
  if (userShell && SH_FAMILY.has(basenameNoExt(userShell))) {
    try {
      accessSync(userShell, constants.X_OK)
      return { shell: userShell, shellName: basenameNoExt(userShell) as ShellName, shellIsLogin: true }
    } catch {
      /* fall through */
    }
  }
  const bash = whichSync('bash', os, pathDelimiter)
  if (bash) return { shell: bash, shellName: 'bash', shellIsLogin: true }
  if (existsSync('/bin/bash')) return { shell: '/bin/bash', shellName: 'bash', shellIsLogin: true }
  return { shell: '/bin/sh', shellName: 'sh', shellIsLogin: true }
}

function detectPlatform(): PlatformInfo {
  const os = detectOs()
  const pathSep = os === 'win32' ? '\\' : '/'
  const pathDelimiter = os === 'win32' ? ';' : ':'
  const shell = detectShell(os, pathDelimiter)
  return Object.freeze({
    os,
    isWindows: os === 'win32',
    isMacos: os === 'darwin',
    isLinux: os === 'linux',
    isWsl: os === 'linux' && detectWsl(),
    isTermux: detectTermux(),
    isContainer: detectContainer(),
    home: homedir(),
    tempDir: tmpdir(),
    nodePath: process.execPath,
    pathSep,
    pathDelimiter,
    eol: os === 'win32' ? '\r\n' : '\n',
    ...shell,
    // Windows has no POSIX signals: Node only does TerminateProcess for SIGTERM/SIGKILL; the process tree is killed with killTree.
    sigTerm: os === 'win32' ? null : 'SIGTERM',
    sigKill: os === 'win32' ? null : 'SIGKILL',
  })
}

/** Module-level frozen singleton: pure functions (sandbox/process registry) import it directly. */
export const platform: Readonly<PlatformInfo> = detectPlatform()

// ---------------------------------------------------------------------------
// path helpers (adapted from terminal_backends/local.py)
// ---------------------------------------------------------------------------

/** `/c/Users/x` / `/cygdrive/c/..` / `/mnt/c/..` → `C:\Users\x`; returns as-is for non-Windows / empty / multi-segment POSIX paths. */
export function msysToWindowsPath(cwd: string): string {
  if (!platform.isWindows || !cwd) return cwd
  const m = cwd.match(/^\/(?:(?:cygdrive|mnt)\/)?([a-zA-Z])(\/.*)?$/)
  if (!m) return cwd
  const tail = (m[2] ?? '').replace(/\//g, '\\')
  return `${m[1].toUpperCase()}:${tail || '\\'}`
}

/** Native `C:\Users\x` → Git Bash `/c/Users/x`; returns as-is for non-Windows / non-drive-letter paths. */
export function windowsToMsysPath(cwd: string): string {
  if (!platform.isWindows || !cwd) return cwd
  const m = cwd.match(/^([a-zA-Z]):[\\/]*(.*)$/)
  if (!m) return cwd
  const tail = (m[2] ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
  return `/${m[1].toLowerCase()}/${tail}`
}

/** Path safe to embed in a Git Bash script: `C:\Users\x` → `/c/Users/x`, backslashes normalized to `/`; as-is on non-Windows. */
export function bashSafePath(p: string): string {
  if (!platform.isWindows || !p) return p
  return windowsToMsysPath(p).replace(/\\/g, '/')
}

/** `~` / `~/...` → HOME; the rest is left to the caller's path.resolve semantics (this only does HOME expansion). */
export function expandUser(p: string): string {
  if (p === '~') return platform.home
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(platform.home, p.slice(2))
  return p
}

/** CRLF/CR → LF (normalize newlines after cross-platform file reads). */
export function toLf(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

/** Persist text with the platform newline (normalize to `platform.eol` before writing). */
export function toPlatformEol(text: string): string {
  return toLf(text).replace(/\n/g, platform.eol)
}

// ---------------------------------------------------------------------------
// signal helpers (adapted from process_registry_termination.py)
// ---------------------------------------------------------------------------

/**
 * Force-kill the Windows process tree: `taskkill /PID <pid> /T /F`; a no-op on POSIX (callers use `child.kill(signal)`).
 * Idempotent: when the pid is already dead taskkill exits non-zero, silently ignored.
 */
export function killTree(pid: number): void {
  if (!platform.isWindows || !pid) return
  try {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  } catch {
    /* taskkill unavailable or pid already dead: ignore. */
  }
}

// ---------------------------------------------------------------------------
// cordis Service
// ---------------------------------------------------------------------------

declare module '@deapth/cordis' {
  interface Context {
    platform: PlatformService
  }
}

/**
 * `ctx.platform`: expose the module-level `platform` snapshot as a cordis service for terminal/sandbox/process-management etc.
 * to use via dependency injection. Detection runs only once (see the singleton); the service instance is just a facade over the same read-only data.
 */
export class PlatformService extends Service {
  readonly info: Readonly<PlatformInfo> = platform
  readonly os: OsName = platform.os
  readonly isWindows = platform.isWindows
  readonly isMacos = platform.isMacos
  readonly isLinux = platform.isLinux
  readonly isWsl = platform.isWsl
  readonly isTermux = platform.isTermux
  readonly isContainer = platform.isContainer
  readonly home = platform.home
  readonly tempDir = platform.tempDir
  readonly nodePath = platform.nodePath
  readonly pathSep = platform.pathSep
  readonly pathDelimiter = platform.pathDelimiter
  readonly eol = platform.eol
  readonly shell = platform.shell
  readonly shellName = platform.shellName
  readonly shellIsLogin = platform.shellIsLogin
  readonly sigTerm = platform.sigTerm
  readonly sigKill = platform.sigKill

  constructor(ctx: Context) {
    super(ctx, 'platform')
  }

  msysToWindowsPath = msysToWindowsPath
  windowsToMsysPath = windowsToMsysPath
  bashSafePath = bashSafePath
  expandUser = expandUser
  toLf = toLf
  toPlatformEol = toPlatformEol
  killTree = killTree
}

export default PlatformService
