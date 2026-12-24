// Smoke: execute_code Phase 2 (stdout spill / failure hint / nested-call observable tool_call_log / one-shot path spill).
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '../packages/boot/app-boot/lib/index.js'

const parse = (raw) => { if (raw && typeof raw === 'object') return raw; try { return JSON.parse(String(raw)) } catch { return { raw } } }
let pass = 0; const failures = []
const check = (name, ok, detail) => { if (ok) { pass++; console.log(`  ✓ ${name}`) } else { failures.push(name); console.log(`  ✗ ${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`) } }
function mkHome(overrides = {}) {
  const home = mkdtempSync(join(tmpdir(), 'deapth-ptc2-'))
  mkdirSync(join(home, 'work'), { recursive: true })
  const cfg = { timeout: 1, max_stdout_bytes: 500, max_tool_calls: 3, persistent_kernel: true, ...overrides }
  const lines = Object.entries(cfg).map(([k, v]) => `  ${k}: ${typeof v === 'string' ? JSON.stringify(v) : v}`).join('\n')
  writeFileSync(join(home, 'config.yaml'), `_config_version: 1\napprovals:\n  mode: "off"\ncode_execution:\n${lines}\n`)
  return home
}
const runMake = (ctx, sessionId, cwd) => async (code, extra = {}) => parse(await ctx.tools.get('execute_code').execute({ code, ...extra }, { sessionId, cwd }))

let home
try {
  home = mkHome()
  process.env.DEAPTH_HOME = home; process.env.DEAPTH_APP = 'deapth-cli'
  const ctx = await boot({ configPath: join(home, 'config.yaml') }); ctx.gateway?.setSink?.(()=>{})
  const work = join(home, 'work')
  const run = runMake(ctx, 'p2-s1', work)

  console.log('1) stdout 超限：head/tail + 完整输出 spill + warning 路径')
  const fullMarker = 'HEAD-MARKER-' + 'A'.repeat(4000) + '-TAIL-MARKER'
  let r = await run(`console.log(${JSON.stringify(fullMarker)})`)
  check('output truncated metadata', r.status === 'success' && r.stdout_truncated === true && r.stdout_bytes_total > 4000 && r.stdout_bytes_omitted > 0, { status: r.status, trunc: r.stdout_truncated, total: r.stdout_bytes_total, omitted: r.stdout_bytes_omitted })
  check('stdout_spill_path under states/cache/exec', typeof r.stdout_spill_path === 'string' && r.stdout_spill_path.startsWith(join(home, 'states', 'cache', 'exec')) && existsSync(r.stdout_spill_path), r.stdout_spill_path)
  check('warning mentions spill path', typeof r.warning === 'string' && r.warning.includes(String(r.stdout_spill_path)) && /truncated/i.test(r.warning), r.warning)
  const spilled = r.stdout_spill_path && existsSync(r.stdout_spill_path) ? readFileSync(r.stdout_spill_path, 'utf8') : ''
  check('spill file contains full output', spilled.includes('HEAD-MARKER-') && spilled.includes('-TAIL-MARKER') && spilled.includes('A'.repeat(4000)), { len: spilled.length })
  if (r.stdout_spill_path && process.platform !== 'win32') check('spill file owner-only (0600)', (statSync(r.stdout_spill_path).mode & 0o777) === 0o600, (statSync(r.stdout_spill_path).mode & 0o777).toString(8))

  console.log('2) 失败 hint：重声明 / 非白名单工具 / TypeScript strip / 超时')
  await run(`const px = 1; console.log('px')`)
  r = await run(`const px = 2; console.log('bad')`)
  check('redeclaration hint', r.status === 'error' && typeof r.hint === 'string' && /persist across execute_code calls|reset: true/i.test(r.hint), r)
  r = await run(`try { await tools.delegate_task({ action: 'list' }) } catch (e) { console.log('caught') }`)
  check('script catches non-allowlisted tool (no crash)', r.status === 'success' && /caught/.test(r.output), r)
  r = await run(`enum E { A }`)
  check('TS non-erasable syntax fails with hint', r.status === 'error' && /erasable TypeScript/i.test(String(r.hint ?? '')), r)
  r = await run(`await new Promise(res => setTimeout(res, 5000))`)
  check('timeout result has state-lost hint', r.status === 'timeout' && r.kernel_state_lost === true && /in-memory state is gone/i.test(String(r.hint ?? '')), r)

  console.log('3) 嵌套调用可观测：tool_call_log + 统计')
  r = await run(`const rd = await tools.read_file({ path: '../config.yaml' }); console.log('ok=' + String(rd?.content ?? '').includes('_config_version'))`)
  check('successful nested call recorded in tool_call_log', r.status === 'success' && /ok=true/.test(r.output) && Array.isArray(r.tool_call_log) && r.tool_call_log.length === 1 && r.tool_call_log[0].tool === 'read_file' && r.tool_call_log[0].ok === true && typeof r.tool_call_log[0].duration_ms === 'number', { status: r.status, output: r.output, log: r.tool_call_log })
  check('tool_calls_made matches log', r.tool_calls_made === 1, r.tool_calls_made)
  try { ctx.fiber.dispose() } catch { /* ignore */ }
  rmSync(home, { recursive: true, force: true }); home = null

  console.log('4) persistent_kernel:false 一次性子进程也走 spill')
  home = mkHome({ persistent_kernel: false, max_stdout_bytes: 300 })
  process.env.DEAPTH_HOME = home
  const ctx2 = await boot({ configPath: join(home, 'config.yaml') }); ctx2.gateway?.setSink?.(()=>{})
  const run2 = runMake(ctx2, 'p2-off', join(home, 'work'))
  const big = 'ONE-SHOT-' + 'B'.repeat(2000) + '-END'
  r = await run2(`console.log(${JSON.stringify(big)})`)
  check('one-shot spill works', r.status === 'success' && r.stdout_truncated === true && typeof r.stdout_spill_path === 'string' && existsSync(r.stdout_spill_path) && /truncated/i.test(String(r.warning ?? '')), { status: r.status, spill: r.stdout_spill_path, warning: r.warning })
  check('one-shot spill full content', Boolean(r.stdout_spill_path) && readFileSync(r.stdout_spill_path, 'utf8').includes('B'.repeat(2000)), r.stdout_spill_path)
  try { ctx2.fiber.dispose() } catch { /* ignore */ }
  rmSync(home, { recursive: true, force: true }); home = null
} finally {
  if (home) rmSync(home, { recursive: true, force: true })
}
const total = pass + failures.length
console.log(`${failures.length ? '✗' : '✓'} ${pass}/${total} passed`)
process.exit(failures.length ? 1 : 0)
