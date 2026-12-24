// Hot-reload and config-refresh contract test: user plugin enable/disable -> tools actually register/unregister after pluginLoader.reload().
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
const home = mkdtempSync(join(tmpdir(), 'deapth-reload-'))
const plug = join(home, 'plugins', 'demo-reload')
mkdirSync(plug, { recursive: true })
writeFileSync(join(plug, 'plugin.yaml'), 'name: demo-reload\nkind: backend\nversion: 1.0.0\nentry: index.mjs\n')
writeFileSync(join(plug, 'index.mjs'), `export function register(api) {\n  api.registerTool({ name: 'demo_reload_tool', description: 'reload test', parameters: { type: 'object', properties: {} }, execute: async () => ({ ok: true }) })\n}\n`)
const cfgWith = (enabled) => `model:\n  provider: deepseek\n  model: deepseek-chat\nplugins:\n  enabled: [${enabled ? 'demo-reload' : ''}]\n`
writeFileSync(join(home, 'config.yaml'), cfgWith(true))
process.env.DEAPTH_HOME = home
const { boot } = await import('../packages/boot/app-boot/lib/index.js')
let ctx
try {
  ctx = await boot()
  const has = () => ctx.tools.list().some((t) => t.name === 'demo_reload_tool')
  assert.equal(has(), true, 'enabled plugin tool should be registered')
  writeFileSync(join(home, 'config.yaml'), cfgWith(false))
  const r1 = await ctx.pluginLoader.reload()
  assert.equal(r1.configRefreshed, true, 'reload should refresh config from disk')
  assert.equal(has(), false, 'disabled plugin tool should be unregistered after reload')
  writeFileSync(join(home, 'config.yaml'), cfgWith(true))
  await ctx.pluginLoader.reload()
  assert.equal(has(), true, 're-enabled plugin tool should be registered after reload')
  console.log('SMOKE plugins-reload OK (disable -> reload -> tool removed -> enable -> reload -> tool restored)')
} finally {
  try { ctx?.fiber?.dispose?.() } catch { /* ignore */ }
  rmSync(home, { recursive: true, force: true })
}
process.exit(0)
