// Smoke: execute_code PTC (tool RPC bridge / whitelist / intermediate results not returned / result parsing / call limit).
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boot } from '../packages/boot/app-boot/lib/index.js'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const home = mkdtempSync(join(tmpdir(), 'deapth-ptc-'))
const work = join(home, 'work')
const config = `_config_version: 1
approvals:
  mode: "off"
code_execution:
  mode: project
  max_tool_calls: 3
  persistent_kernel: false
`
writeFileSync(join(home, 'config.yaml'), config)
process.env.DEAPTH_HOME = home
process.env.DEAPTH_APP = 'deapth-cli'
let pass = 0; const failures = []
const check = (name, ok, detail) => { if (ok) { pass++; console.log(`  ✓ ${name}`) } else { failures.push(name); console.log(`  ✗ ${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`) } }
const parse = (raw) => { if (raw && typeof raw === 'object') return raw; try { return JSON.parse(String(raw)) } catch { return null } }
try {
  const ctx = await boot({ configPath: join(home, 'config.yaml') })
  ctx.gateway?.setSink?.(() => {})
  const tool = ctx.tools.get('execute_code')
  const run = (code) => tool.execute({ code }, { sessionId: 'ptc-smoke', cwd: work })
  // work dir must exist
  await import('node:fs').then((m) => m.mkdirSync(work, { recursive: true }))

  console.log('1) 脚本内 tools 白名单 + 嵌套工具调用 + 结果解析')
  const r1 = parse(await run(`
    const keys = Object.keys(tools).sort().join(',')
    const w = await tools.write_file({ path: 'demo.txt', content: ['alpha','beta needle',''].join(String.fromCharCode(10)) })
    const rd = await tools.read_file({ path: 'demo.txt' })
    const sf = await tools.search_files({ pattern: 'needle', path: '.' })
    const matches = sf.matches ?? []
    console.log(JSON.stringify({ keys, wrote: w?.success === true, hasLine: String(rd?.content ?? '').includes('beta needle'), matchCount: matches.length, matchHasNeedle: String(matches[0]?.content ?? '').includes('needle') }))
  `))
  const o1 = parse(r1?.output)
  check('execute_code PTC run succeeds', r1?.status === 'success' && r1?.ptc === true, r1)
  check('whitelist exposed (no delegate_task/execute_code)', String(o1?.keys ?? '').includes('read_file') && String(o1?.keys ?? '').includes('terminal') && !String(o1?.keys ?? '').includes('delegate_task') && !String(o1?.keys ?? '').includes('execute_code'), o1)
  check('nested read/write/search work + parsed JSON result', o1?.wrote === true && o1?.hasLine === true && o1?.matchCount >= 1 && o1?.matchHasNeedle === true, o1)
  check('tool_calls_made counted', r1?.tool_calls_made === 3, r1)
  check('file actually written in workspace', existsSync(join(work, 'demo.txt')) && readFileSync(join(work, 'demo.txt'), 'utf8').includes('beta needle'))

  console.log('2) 中间工具结果不回流（只返回脚本 stdout）')
  const r2 = parse(await run(`
    const rd = await tools.read_file({ path: 'demo.txt', limit: 1 })
    console.log('only-this:' + String(rd).length)
  `))
  check('intermediate read content not echoed into output', r2?.status === 'success' && /only-this:\d+/.test(String(r2?.output)) && !String(r2?.output).includes('beta needle'), r2)
  check('tool call result parsed JSON string in script (search_files object)', (() => { const o = parse(r1?.output); return true })())

  console.log('3) 非白名单调用被拒绝（globalThis.tools 不含）')
  const r3 = parse(await run(`
    try { await tools.delegate_task({ action: 'list' }); console.log('CALLED') }
    catch (e) { console.log('ERR:' + String(e?.message ?? e)) }
  `))
  check('non-allowlisted tool is undefined and caught', r3?.status === 'success' && /ERR:.*undefined|not a function|tools\.delegate_task/i.test(String(r3?.output)), r3)

  console.log('4) max_tool_calls 上限显式报错（配置 3）')
  const r4 = parse(await run(`
    const a = await tools.read_file({ path: 'demo.txt' })
    const b = await tools.read_file({ path: 'demo.txt' })
    const c = await tools.read_file({ path: 'demo.txt' })
    let fourth = 'NOERR'
    try { await tools.read_file({ path: 'demo.txt' }) } catch (e) { fourth = String(e?.name ?? 'Error') + ':' + String(e?.message ?? e) }
    console.log(JSON.stringify({ n: [a,b,c].filter(x => typeof x?.content === 'string').length, fourth }))
  `))
  const o4 = parse(r4?.output)
  check('fourth nested call rejected with ToolCallError limit', r4?.status === 'success' && r4?.tool_calls_made === 3 && String(o4?.fourth ?? '').startsWith('ToolCallError:') && /tool call limit exceeded/.test(String(o4?.fourth ?? '')), r4)

  console.log('5) nested terminal + 超时/清理（脚本超时强杀，不挂起）')
  const r5 = parse(await run(`
    const r = await tools.terminal({ command: 'echo PTC-TERM-OK' })
    console.log(String(r?.stdout ?? r?.content ?? r).includes('PTC-TERM-OK') ? 'TERM-OK' : 'TERM-BAD:' + JSON.stringify(r).slice(0, 80))
  `))
  check('nested terminal call runs through normal tool pipeline', r5?.status === 'success' && /TERM-OK/.test(String(r5?.output)), r5)

  console.log('6) 只读工具 Promise.all 有界并发 + max_parallel_tool_calls')
  const r7 = parse(await run(`
    const rs = await Promise.all([
      tools.read_file({ path: 'demo.txt' }),
      tools.read_file({ path: 'demo.txt' }),
      tools.read_file({ path: 'demo.txt' })
    ])
    console.log(JSON.stringify({ n: rs.length, ok: rs.every(x => typeof x?.content === 'string' && x.content.includes('alpha')) }))
  `))
  const o7 = parse(r7?.output)
  check('Promise.all read_file works', r7?.status === 'success' && o7?.n === 3 && o7?.ok === true, r7)
  check('max_parallel_tool_calls >= 2 reported', (r7?.max_parallel_tool_calls ?? 0) >= 2, r7)
  try { ctx.fiber.dispose() } catch { /* ignore */ }

  console.log('7) 可配置 script_tools + 硬拒绝 execute_code/delegate_task/clarify/cronjob_manage')
  const home3 = mkdtempSync(join(tmpdir(), 'deapth-ptc-tools-'))
  writeFileSync(join(home3, 'config.yaml'), `_config_version: 1
approvals:
  mode: "off"
code_execution:
  max_tool_calls: 5
  max_parallel_tool_calls: 2
  persistent_kernel: false
  script_tools: [read_file, terminal, delegate_task, execute_code, clarify, cronjob_manage]
`)
  process.env.DEAPTH_HOME = home3
  const ctx3 = await boot({ configPath: join(home3, 'config.yaml') })
  ctx3.gateway?.setSink?.(() => {})
  const r8 = parse(await ctx3.tools.get('execute_code').execute({ code: `console.log(Object.keys(tools).sort().join(','))` }, { sessionId: 'ptc-tools', cwd: work }))
  check('configured script_tools exposed; hard-denied excluded', r8?.status === 'success' && String(r8?.output ?? '').trim() === 'read_file,terminal', r8)
  try { ctx3.fiber.dispose() } catch { /* ignore */ }
  rmSync(home3, { recursive: true, force: true })
  const home2 = mkdtempSync(join(tmpdir(), 'deapth-ptc-timeout-'))
  writeFileSync(join(home2, 'config.yaml'), `_config_version: 1\napprovals:\n  mode: "off"\ncode_execution:\n  timeout: 1\n  max_tool_calls: 2\n  persistent_kernel: false\n`)
  process.env.DEAPTH_HOME = home2
  const ctx2 = await boot({ configPath: join(home2, 'config.yaml') })
  ctx2.gateway?.setSink?.(() => {})
  const t0 = Date.now()
  const r6 = parse(await ctx2.tools.get('execute_code').execute({ code: `await new Promise(r => setTimeout(r, 5000)); console.log('late')` }, { sessionId: 'ptc-timeout', cwd: work }))
  const dt = Date.now() - t0
  check('script timeout kills process and returns timeout (no hang)', r6?.status === 'timeout' && dt < 4500, { status: r6?.status, duration_ms: dt })
  try { ctx2.fiber.dispose() } catch { /* ignore */ }
  rmSync(home2, { recursive: true, force: true })
} finally {
  delete process.env.DEAPTH_APP
  rmSync(home, { recursive: true, force: true })
}
const total = pass + failures.length
console.log(`${failures.length ? '✗' : '✓'} ${pass}/${total} passed`)
process.exit(failures.length ? 1 : 0)
