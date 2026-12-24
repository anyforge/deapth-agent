/**
 * User plugin-directory scan (pure function, unit-testable). Adapted from Hermes's plugin-discovery semantics:
 *
 * - directory convention (Hermes `providers._scan_home_layer` + `pm/plugins_state.py`):
 *   - `plugins/model-providers/<name>/`: nested model-provider slot;
 *   - `plugins/<name>/`: flat directory (only `kind: model-provider` plugins are enabled by default);
 *   - skip `_`/`.`-prefixed directories and non-directories.
 * - manifest: `plugin.yaml` / `plugin.yml` / `plugin.json` (Hermes native `plugin.yaml`);
 *   fields `name` (defaults to dir name), `kind` (defaults to `standalone`), `entry` (entry module, defaults to index.*).
 * - `_default_on` semantics (Hermes `plugins_cmd._default_on`, user source):
 *   - only `kind: model-provider` is enabled by default: nested slots case-insensitive, flat dirs exact-match
 *     (Hermes `providers._declares_model_provider_kind`);
 *   - `plugins.disabled` takes precedence over the default enable (name spellings: manifest name / dir name / `model-providers/<dir>`);
 *   - the rest (standalone/backend/platform, user source) require explicit `plugins.enabled`.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'

export interface PluginManifest {
  name?: string
  kind?: string
  version?: string
  description?: string
  /** Entry module relative path (relative to the plugin dir); defaults to probing index.mjs / index.js / index.cjs. */
  entry?: string
  [key: string]: unknown
}

export interface DiscoveredPlugin {
  /** Directory leaf name. */
  dirName: string
  /** Unique key: nested `model-providers/<name>`, flat `<name>`. */
  key: string
  /** Directory absolute path. */
  dir: string
  /** Entry module absolute path; null without an entry. */
  entry: string | null
  /** manifest `name` (defaults to the dir name). */
  name: string
  /** manifest `kind` (defaults to `standalone`). */
  kind: string
  /** Whether in a model-providers/ nested slot. */
  nested: boolean
  /** Whether enabled by default (kind == model-provider). */
  defaultOn: boolean
  /** Whether disabled by plugins.disabled. */
  disabled: boolean
  /** Whether explicitly enabled by plugins.enabled. */
  explicitlyEnabled: boolean
  /** Whether ultimately loaded: !disabled && (defaultOn || explicitlyEnabled). */
  enabled: boolean
  /** Whether from the bundled official plugin dir. */
  bundled?: boolean
  /** Included plugin-name list when kind=bundle. */
  includes?: string[]
}

export interface ScanOptions {
  /** User plugin root dir (default ~/.deapth/plugins). */
  dir: string
  /** plugins.enabled allowlist (explicitly enabled standalone plugin names). */
  enabled?: string[]
  /** plugins.disabled denylist (takes precedence over the default enable). */
  disabled?: string[]
  /** Bundled official plugin dir (repo/plugins); same-name user plugins override bundled. */
  bundledDir?: string
}

const MANIFEST_FILES = ['plugin.yaml', 'plugin.yml', 'plugin.json'] as const
/** Entry probe order; must be node-native importable ESM/CJS (no .ts). */
const ENTRY_CANDIDATES = ['index.mjs', 'index.js', 'index.cjs'] as const

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** Read and parse the manifest; returns an empty object without a manifest or on parse failure (name falls back to dir name, kind to standalone). */
function readManifest(dir: string): PluginManifest {
  for (const file of MANIFEST_FILES) {
    const p = join(dir, file)
    if (!existsSync(p)) continue
    try {
      const text = readFileSync(p, 'utf8')
      const parsed = file.endsWith('.json') ? JSON.parse(text) : parseYaml(text)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as PluginManifest
    } catch {
      // corrupt manifest: the discovery layer skips it (same as Hermes's "malformed manifest is no provider").
    }
  }
  return {}
}

function resolveEntry(dir: string, manifest: PluginManifest): string | null {
  if (typeof manifest.entry === 'string' && manifest.entry.trim() !== '') {
    const p = resolve(dir, manifest.entry.trim())
    return existsSync(p) ? p : null
  }
  for (const candidate of ENTRY_CANDIDATES) {
    const p = join(dir, candidate)
    if (existsSync(p)) return p
  }
  return null
}

/** All plugin subdirectories under a dir (skipping `_`/`.`-prefixed and non-directories), sorted by path. */
function childPluginDirs(base: string): string[] {
  if (!isDir(base)) return []
  try {
    return readdirSync(base)
      .filter((name) => !name.startsWith('_') && !name.startsWith('.'))
      .map((name) => join(base, name))
      .filter(isDir)
      .sort()
  } catch {
    return []
  }
}

function hasPluginManifest(dir: string): boolean {
  return MANIFEST_FILES.some((f) => existsSync(join(dir, f)))
}

function classify(dir: string, nested: boolean, enabledList: Set<string>, disabledList: Set<string>, bundled = false): DiscoveredPlugin {
  const dirName = basename(dir)
  const manifest = readManifest(dir)
  const name = typeof manifest.name === 'string' && manifest.name.trim() !== '' ? manifest.name.trim() : dirName
  const kind = typeof manifest.kind === 'string' && manifest.kind.trim() !== '' ? manifest.kind.trim() : 'standalone'
  // nested slots case-insensitive; flat dirs exact-match (Hermes `_declares_model_provider_kind`).
  const isModelProvider = nested ? kind.toLowerCase() === 'model-provider' : kind === 'model-provider'
  const key = nested ? `model-providers/${dirName}` : name

  // name spellings (Hermes `_model_provider_disabled` / `providers._plugin_disabled`):
  // manifest name / dir name / `model-providers/<dir>`.
  const spellings = new Set<string>([name, dirName, `model-providers/${dirName}`])
  const explicitlyEnabled = [...enabledList].some((s) => spellings.has(s))
  const disabled = [...disabledList].some((s) => spellings.has(s))

  const defaultOnFinal = isModelProvider || (bundled && manifest.default_enabled === true)
  const includes = Array.isArray(manifest.includes) ? manifest.includes.filter((x): x is string => typeof x === 'string') : undefined
  return {
    dirName,
    key,
    dir,
    entry: resolveEntry(dir, manifest),
    name,
    kind,
    nested,
    defaultOn: isModelProvider,
    disabled,
    explicitlyEnabled,
    enabled: !disabled && (defaultOnFinal || explicitlyEnabled),
    bundled,
    ...(includes ? { includes } : {}),
  }
}

/** Scan the plugin root, returning the plugin list in discovery order (bundled official plugins first, same-name user plugins overriding bundled). */
export function discoverPlugins(options: ScanOptions): DiscoveredPlugin[] {
  const enabledList = new Set((options.enabled ?? []).filter((s): s is string => typeof s === 'string' && s.trim() !== ''))
  const disabledList = new Set((options.disabled ?? []).filter((s): s is string => typeof s === 'string' && s.trim() !== ''))
  const out: DiscoveredPlugin[] = []
  const pushRoot = (rootDir: string, bundled: boolean): void => {
    const nestedDir = join(rootDir, 'model-providers')
    for (const child of childPluginDirs(nestedDir)) out.push(classify(child, true, enabledList, disabledList, bundled))
    for (const child of childPluginDirs(rootDir)) {
      const bn = basename(child)
      if (bn === 'model-providers') continue
      if (hasPluginManifest(child)) {
        out.push(classify(child, false, enabledList, disabledList, bundled))
      } else {
        // Hermes category dirs (plugins/web/<provider>/, plugins/browser/<provider>/)
        for (const grand of childPluginDirs(child)) {
          if (hasPluginManifest(grand)) out.push(classify(grand, false, enabledList, disabledList, bundled))
        }
      }
    }
  }
  if (options.bundledDir) pushRoot(options.bundledDir, true)
  const before = out.length
  pushRoot(options.dir, false)
  // same-name user plugins override bundled same-name entries (Hermes's later-source-overrides-earlier)
  const userKeys = new Set(out.slice(before).map((p) => p.key))
  if (userKeys.size) {
    for (let i = out.length - 1; i >= 0; i--) {
      if (i < before && userKeys.has(out[i]!.key)) out.splice(i, 1)
    }
  }
  // when a bundle plugin (kind=bundle + includes) is enabled, auto-enable its included plugins (unless explicitly disabled)
  const byName = new Map<string, DiscoveredPlugin>()
  for (const p of out) { byName.set(p.name, p); byName.set(p.key, p) }
  for (const b of out) {
    if (!b.enabled || b.kind !== 'bundle' || !b.includes?.length) continue
    for (const inc of b.includes) {
      const target = byName.get(inc)
      if (!target || target.disabled) continue
      if (!target.enabled) { target.enabled = true; target.explicitlyEnabled = true }
    }
  }
  return out
}
