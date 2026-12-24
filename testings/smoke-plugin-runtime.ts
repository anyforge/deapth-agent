/**
 * Smoke: @deapth/runtime (node/python detection) + @deapth/plugin-loader (dynamic loading from ~/.deapth/plugins/).
 * Runs source directly via tsx, builds fake plugins in a temp dir, and verifies _default_on / enabled / disabled semantics and the loader entry mechanism.
 */

import { Context } from '../vendor/cordis/lib/index.js'
import { Loader } from '../vendor/loader/lib/index.js'
import { RuntimeService } from '../packages/core/runtime/src/index.ts'
import { PluginLoaderService, discoverPlugins } from '../packages/plugins/plugin-loader/src/index.ts'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'deapth-smoke-'))

function writePlugin(rel: string, name: string, kind: string, flag: string) {
  const dir = join(root, rel)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'plugin.yaml'), `name: ${name}\nkind: ${kind}\n`)
  writeFileSync(join(dir, 'index.mjs'), `export default function (ctx) { globalThis[${JSON.stringify(flag)}] = true }\n`)
}

writePlugin('plugins/fake-plugin', 'fake-plugin', 'standalone', '__fakePluginLoaded')
writePlugin('plugins/optin-standalone', 'optin-standalone', 'standalone', '__optinLoaded')
writePlugin('plugins/model-providers/fake-provider', 'fake-provider', 'model-provider', '__fakeProviderLoaded')
writePlugin('plugins/model-providers/disabled-provider', 'disabled-provider', 'model-provider', '__disabledProviderLoaded')
writePlugin('plugins/_hidden', 'hidden', 'standalone', '__hiddenLoaded')

const opts = { dir: join(root, 'plugins'), enabled: ['fake-plugin'], disabled: ['disabled-provider'] }

// 1) discovery semantics (pure function)
const discovered = discoverPlugins(opts)
console.log('discovered:', discovered.map((d) => `${d.key}:${d.enabled ? 'on' : 'off'}`).join(', '))
const byKey = Object.fromEntries(discovered.map((d) => [d.key, d]))
assert.equal(byKey['fake-plugin'].enabled, true, 'explicitly-enabled standalone should be on')
assert.equal(byKey['model-providers/fake-provider'].defaultOn, true, 'model-provider should be default-on')
assert.equal(byKey['model-providers/fake-provider'].enabled, true)
assert.equal(byKey['model-providers/disabled-provider'].disabled, true)
assert.equal(byKey['model-providers/disabled-provider'].enabled, false, 'disabled wins over default-on')
assert.equal(byKey['optin-standalone'].enabled, false, 'standalone without enabled entry stays off')
assert.equal(discovered.some((d) => d.dirName === 'hidden'), false, '_hidden dir skipped')

// 2) runtime detection
const ctx = new Context()
await ctx.plugin(Loader)
await ctx.plugin(RuntimeService)
assert.match(ctx.runtimeInfo.nodeVersion, /^\d+\.\d+\.\d+$/)
assert.equal(ctx.runtimeInfo.nodeVersion, process.versions.node.replace(/^v/, ''))
assert.ok(ctx.runtimeInfo.nodePath.length > 0)
console.log('runtime.node  :', ctx.runtimeInfo.nodeVersion, '@', ctx.runtimeInfo.nodePath)
assert.ok(ctx.runtimeInfo.pythonVersion.length > 0, 'python version should be detected')
assert.ok(ctx.runtimeInfo.pythonPath.length > 0, 'python path should be detected')
console.log('runtime.python:', ctx.runtimeInfo.pythonVersion, '@', ctx.runtimeInfo.pythonPath)

// 3) plugin loading (reference-implementation loader entry mechanism)
await ctx.plugin(PluginLoaderService, opts)
await ctx.loader.await()
assert.equal(globalThis.__fakePluginLoaded, true, 'enabled standalone plugin should load')
assert.equal(globalThis.__fakeProviderLoaded, true, 'default-on model-provider plugin should load')
assert.equal(globalThis.__optinLoaded, undefined, 'non-enabled standalone must not load')
assert.equal(globalThis.__disabledProviderLoaded, undefined, 'disabled provider must not load')
assert.equal(globalThis.__hiddenLoaded, undefined, 'hidden dir must not load')
assert.ok(ctx.loader.resolve('fake-plugin'), 'entry registered under stable id')
assert.ok(ctx.loader.resolve('model-providers/fake-provider'))

console.log('SMOKE OK')
