/**
 * Bundled runtime probing (`ctx.runtime`). Adapted from Hermes's runtime-probing semantics:
 * probes node / python versions and paths, to locate binaries when the execute_code / terminal sandbox spawns node.
 *
 * - `nodeVersion`/`pythonVersion`: the first `x.y.z` extracted from `<bin> --version` output;
 * - `nodePath`/`pythonPath`: `which node` → `which python3` → `which python` → `process.execPath` fallback.
 *
 * Probed synchronously at construction (a one-time boot cost of ~4 subprocesses), so `ctx.runtime.*` is immediately readable after mounting,
 * with sandbox consumers not waiting for an async init.
 */

import { spawnSync } from 'node:child_process'
import { Context, Service } from '@deapth/cordis'

export interface RuntimeServiceConfig {
  /** Override the node executable path (default: which node → process.execPath). */
  nodePath?: string
  /** Override the python executable path (default: which python3 → which python). */
  pythonPath?: string
}

/** Version regex: take the first `x.y.z` from `v22.11.0` / `Python 3.9.6`. */
const VERSION_RE = /(\d+\.\d+(?:\.\d+)?)/

/** `which <cmd>` (`where` on win32), first non-empty line; undefined on failure. */
function whichSync(cmd: string): string | undefined {
  const locator = process.platform === 'win32' ? 'where' : 'which'
  try {
    const res = spawnSync(locator, [cmd], { encoding: 'utf8', timeout: 10_000 })
    return `${res.stdout ?? ''}`
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean)
  } catch {
    return undefined
  }
}

/** Extract the version from `<cmd> --version`'s combined stdout+stderr; undefined on failure. */
function versionSync(cmd: string): string | undefined {
  if (!cmd) return undefined
  try {
    const res = spawnSync(cmd, ['--version'], { encoding: 'utf8', timeout: 10_000 })
    const out = `${res.stdout ?? ''}\n${res.stderr ?? ''}`
    return out.match(VERSION_RE)?.[1]
  } catch {
    return undefined
  }
}

export class RuntimeService extends Service {
  /** node version (e.g. `26.13.1`, empty string if probing failed). */
  readonly nodeVersion: string
  /** python version (e.g. `3.9.6`, empty string if probing failed). */
  readonly pythonVersion: string
  /** Absolute path to the node executable (for the sandbox spawning node). */
  readonly nodePath: string
  /** Absolute path to the python executable (empty string if probing failed). */
  readonly pythonPath: string

  constructor(ctx: Context, config: RuntimeServiceConfig = {}) {
    // note: can't register as `runtime` — cordis's ReflectService already declared `runtime` at construction
    // as a fiber.runtime mixin accessor (`this.mixin('fiber', ['runtime', 'effect'])`),
    // and `provide('runtime')` would throw "already declared as accessor". So it's exposed as `ctx.runtimeInfo`.
    super(ctx, 'runtimeInfo')

    // node path: explicit override > which node > the current process's node binary (most reliable).
    const nodePath = config.nodePath?.trim() || whichSync('node') || process.execPath || ''
    // python path: explicit override > which python3 > which python.
    const pythonPath = config.pythonPath?.trim() || whichSync('python3') || whichSync('python') || ''

    this.nodePath = nodePath
    this.pythonPath = pythonPath
    this.nodeVersion = versionSync(nodePath) ?? ''
    this.pythonVersion = versionSync(pythonPath) ?? ''

    // node version fallback: use the current process version directly (`process.versions.node` already carries the v prefix).
    if (!this.nodeVersion) {
      this.nodeVersion = (process.versions?.node ?? '').replace(/^v/, '')
    }
  }
}

export default RuntimeService

declare module '@deapth/cordis' {
  interface Context {
    runtimeInfo: RuntimeService
  }
}
