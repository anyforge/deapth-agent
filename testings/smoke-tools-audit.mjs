// Smoke: built-in tools audit (schema/description/English canonical/parameter descriptions/error fallback/toolset consistency/path fixes).
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '../packages/boot/app-boot/lib/index.js'
import { CORE_TOOLS, resolveToolset } from '../packages/tools/toolsets/lib/index.js'

const home = mkdtempSync(join(tmpdir(), 'deapth-tools-audit-'))
const proj = mkdtempSync(join(tmpdir(), 'deapth-tools-proj-'))
writeFileSync(join(home, 'config.yaml'), '')
process.env.DEAPTH_HOME = home
process.env.DEAPTH_APP = 'deapth-cli'
let pass = 0
const failures = []
const check = (name, ok, detail) => { if (ok) { pass++; console.log(`  ✓ ${name}`) } else { failures.push(name); console.log(`  ✗ ${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`) } }

const ctx = await boot({ configPath: join(home, 'config.yaml') })
ctx.gateway?.setSink?.(() => {})
const tools = ctx.tools.list()
const cjk = /[\u4e00-\u9fff]/
const runTool = async (name, args) => {
  try {
    const r = await ctx.tools.execute([{ id: '1', name, args }], { sessionId: 'audit', cwd: proj, workspaceRoot: proj, projectDir: proj, artifactDir: join(home, 'workspace', 'default', 'artifacts') })
    return { ok: true, text: String(r[0]?.content ?? ''), isError: Boolean(r[0]?.isError) }
  } catch (e) { return { ok: false, error: String(e?.message ?? e) } }
}

console.log('1) 工具清单 / schema / 描述规范')
{
  check('tool count >= 35 (actual 41 incl plugin tools)', tools.length >= 35, tools.length)
  const names = tools.map((t) => t.name)
  check('tool names unique + non-empty', new Set(names).size === names.length && names.every((n) => typeof n === 'string' && /^[a-z][a-z0-9_-]*$/.test(n)), names.filter((n, i) => names.indexOf(n) !== i))
  const badDesc = tools.filter((t) => typeof t.description !== 'string' || t.description.trim().length < 10 || cjk.test(t.description) || /TODO|FIXME|占位|stub/i.test(t.description)).map((t) => t.name)
  check('every tool has substantive English-only description', badDesc.length === 0, badDesc)
  const badSchema = tools.filter((t) => !t.parameters || typeof t.parameters !== 'object' || t.parameters.type !== 'object').map((t) => t.name)
  check('every tool parameters is an object JSON schema', badSchema.length === 0, badSchema)
  const missingPropDesc = []
  const badRequired = []
  for (const t of tools) {
    const props = t.parameters?.properties ?? {}
    for (const [k, v] of Object.entries(props)) {
      if (!v || typeof v !== 'object' || typeof v.description !== 'string' || !v.description.trim()) missingPropDesc.push(`${t.name}.${k}`)
      if (cjk.test(JSON.stringify(v))) missingPropDesc.push(`${t.name}.${k}(cjk)`)
    }
    for (const req of (t.parameters?.required ?? [])) {
      if (!(req in props)) badRequired.push(`${t.name}.${req}`)
    }
  }
  check('every parameter property has a description (English canonical)', missingPropDesc.length === 0, missingPropDesc.slice(0, 20))
  check('required entries exist in properties', badRequired.length === 0, badRequired)
}

console.log('2) 工具集一致性 / 路径修复')
{
  const names = new Set(tools.map((t) => t.name))
  const optionalAbsent = new Set(['ralph', 'computer_use'])
  const missing = CORE_TOOLS.filter((n) => !names.has(n) && !optionalAbsent.has(n))
  check('CORE_TOOLS registered (except default-off ralph / plugin-only computer_use)', missing.length === 0, missing)
  const cliSet = resolveToolset('deapth-cli')
  check('deapth-cli toolset resolves core tools', cliSet.length >= CORE_TOOLS.length && cliSet.includes('terminal') && cliSet.includes('workflow'))
  const tts = tools.find((t) => t.name === 'text_to_speech')
  check('text_to_speech default path uses DEAPTH_HOME states/cache (not stale ~/.deapth/cache)', !JSON.stringify(tts?.parameters ?? '').includes('~/.deapth/cache/audio') && !JSON.stringify(tts?.description ?? '').includes('~/.deapth/cache/audio'), tts?.parameters?.properties?.output_path?.description)
}

console.log('3) 错误兜底（缺参 / 不存在 / 非法操作不崩溃）')
{
  const ex = await runTool('execute_code', {})
  check('execute_code {} returns structured error (no throw)', ex.ok && /code/.test(ex.text), ex)
  const term = await runTool('terminal', {})
  check('terminal {} returns actionable error', term.ok && /command/i.test(term.text), term)
  const wf = await runTool('write_file', { path: '', content: '' })
  check('write_file empty path rejected cleanly', wf.ok && /rejected|failed|error|invalid|path/i.test(wf.text), wf)
  const rf = await runTool('read_file', { path: join(proj, 'does-not-exist.txt') })
  check('read_file missing file returns error text', rf.ok && /failed|no such|enoent|rejected/i.test(rf.text), rf)
  const sv = await runTool('skill_view', {})
  check('skill_view {} errors instead of fake success', (sv.ok && /not found|missing|required|invalid|undefined/i.test(sv.text)) || (!sv.ok), sv)
  const todo = await runTool('todo_list', {})
  check('todo_list {} works with empty list (no side effects)', todo.ok && !todo.isError, todo)
  const sbad = await runTool('skill_market', { action: 'nope' })
  check('skill_market unknown action returns error payload', sbad.ok && /unknown action/i.test(sbad.text), sbad)
  const wfbad = await runTool('workflow', {})
  check('workflow {} fails loudly (no silent success)', (!wfbad.ok && String(wfbad.error || '').length > 0) || /error|required|script/i.test(wfbad.text), wfbad)
}

try { ctx.fiber.dispose() } catch { /* ignore */ }
delete process.env.DEAPTH_APP
rmSync(home, { recursive: true, force: true })
rmSync(proj, { recursive: true, force: true })
const total = pass + failures.length
console.log(`${failures.length ? '✗' : '✓'} ${pass}/${total} passed`)
process.exit(failures.length ? 1 : 0)
