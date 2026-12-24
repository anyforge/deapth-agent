// Generic provider infrastructure smoke: capabilities diagnostics, hot-reload interface, plugin disposer/fallback notes.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
const home = mkdtempSync(join(tmpdir(), 'deapth-caps-'))
writeFileSync(join(home, 'config.yaml'), 'model:\n  provider: deepseek\n  model: deepseek-chat\n')
const cli = 'apps/deapth-cli/bin/deapth.mjs'
const run = (args) => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 60000, env: { ...process.env, DEAPTH_HOME: home } })
const raw = run(['plugins', 'capabilities', '--json'])
const report = JSON.parse(raw)
for (const seam of ['webSearch', 'browser', 'imageGen', 'videoGen']) {
  assert.ok(Array.isArray(report.seams[seam]) && report.seams[seam].length > 0, `${seam} should have providers`)
  assert.ok(report.seams[seam].every((p) => typeof p.available === 'boolean'), `${seam} provider availability`)
}
assert.ok(report.services.plan.provider && report.services.cron.provider && report.services.context.provider)
assert.ok(report.services.memory.provider)
assert.ok(Array.isArray(report.seams.llm.providers))
for (const k of ['delegation','cron','observability','terminal','oauth','tuiWidget']) assert.ok(Array.isArray(report.pluginCapabilities[k]), `pluginCapabilities.${k}`)
assert.ok(report.fallbacks && report.fallbacks.memory && report.fallbacks.cron)
assert.ok(Array.isArray(report.seams.lsp))
const txt = run(['plugins', 'capabilities'])
assert.ok(txt.includes('plan: provider=') && txt.includes('webSearch:'))
const reloadHelp = run(['plugins', 'reload'])
assert.ok(/reload requested/i.test(reloadHelp))
rmSync(home, { recursive: true, force: true })
console.log(`SMOKE plugins-capabilities OK (llm routes=${report.seams.llm.providers.length})`)
