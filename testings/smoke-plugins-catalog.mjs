// Official plugin catalog smoke: plugins list/search/info/help and availability of key plugins/tools/providers.
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
const cli = 'apps/deapth-cli/bin/deapth.mjs'
const run = (args) => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 30000 })
const list = run(['plugins', 'list'])
for (const name of ['feishu', 'homeassistant', 'lsp', 'mcp-serve', 'memory-wiki', 'agent-importers', 'image-gen-openai', 'video-gen-fal', 'mcp-rea']) {
  assert.ok(list.includes(name), `plugins list should include ${name}`)
}
const search = JSON.parse(run(['plugins', 'search', '--json']))
assert.ok(search.some((p) => p.name === 'homeassistant'))
assert.ok(search.some((p) => p.name === 'image-gen-openai'))
const info = JSON.parse(run(['plugins', 'info', 'homeassistant']))
assert.equal(info.name, 'homeassistant')
const help = run(['--help'])
assert.ok(help.includes('Plugin commands:') && help.includes('import-agent') && help.includes('mcp-serve'))
const sub = run(['help', 'import-agent'])
assert.ok(sub.includes('from plugin agent-importers'))
console.log(`SMOKE plugins-catalog OK (${search.length} plugins)`)
