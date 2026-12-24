// Smoke: execute_code persistent session kernel (strict REPL semantics, reset, timeout, idle reclamation, LRU, PTC bridge bound per cell).
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '../packages/boot/app-boot/lib/index.js'

function mkHome(overrides = {}) {
  const home = mkdtempSync(join(tmpdir(), 'deapth-kernel-'))
  mkdirSync(join(home, 'work'), { recursive: true })
  const cfg = { timeout: 1, max_tool_calls: 1, persistent_kernel: true, kernel_idle_timeout: 60, max_session_kernels: 2, ...overrides }
  const lines = Object.entries(cfg).map(([k, v]) => `  ${k}: ${typeof v === 'string' ? JSON.stringify(v) : v}`).join('\n')
  writeFileSync(join(home, 'config.yaml'), `_config_version: 1\napprovals:\n  mode: "off"\ncode_execution:\n${lines}\n`)
  return home
}
const parse = (raw) => { if (raw && typeof raw === 'object') return raw; try { return JSON.parse(String(raw)) } catch { return { raw } } }
let pass = 0; const failures = []
const check = (name, ok, detail) => { if (ok) { pass++; console.log(`  ✓ ${name}`) } else { failures.push(name); console.log(`  ✗ ${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`) } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const mkRun = (ctx, sessionId, cwd) => async (code, extra = {}) => parse(await ctx.tools.get('execute_code').execute({ code, ...extra }, { sessionId, cwd }))

let home, ctx
try {
  home = mkHome()
  process.env.DEAPTH_HOME = home; process.env.DEAPTH_APP = 'deapth-cli'
  ctx = await boot({ configPath: join(home, 'config.yaml') }); ctx.gateway?.setSink?.(()=>{})
  const work = join(home, 'work')
  const run = mkRun(ctx, 'kernel-s1', work)

  console.log('1) 持久状态：const/let/var、top-level await、动态 import')
  let r = await run(`const x = 41; console.log('x=' + x)`)
  check('first cell runs in new kernel (kernel_reused false)', r.status === 'success' && r.kernel_reused === false && /x=41/.test(r.output), r)
  const kid = r.kernel_id
  check('kernel_id returned', typeof kid === 'string' && kid.length > 0, r)
  r = await run(`console.log('sum=' + (x + 1))`)
  check('const persists across cells', r.status === 'success' && r.kernel_reused === true && /sum=42/.test(r.output) && r.kernel_id === kid, r)
  r = await run(`let y = 1; console.log('y=' + y)`)
  check('let declaration runs', r.status === 'success' && /y=1/.test(r.output), r)
  r = await run(`y = 2; console.log('y=' + y)`)
  check('let assignment persists', r.status === 'success' && /y=2/.test(r.output), r)
  r = await run(`const os = await import('node:os'); console.log('plat=' + os.platform())`)
  check('top-level await + dynamic import works and persists', r.status === 'success' && /plat=darwin|plat=linux|plat=win32/.test(r.output), r)
  r = await run(`console.log('await=' + await Promise.resolve(5))`)
  check('top-level await expression works', r.status === 'success' && /await=5/.test(r.output), r)

  console.log('2) 严格 REPL 语义：重复 const/redeclare 报错但不挂起，状态仍在')
  r = await run(`const x = 2; console.log('bad')`)
  check('redeclaration returns error (not hang)', r.status === 'error' && /already been declared/.test(String(r.error ?? '')), r)
  r = await run(`console.log('still=' + x)`)
  check('kernel survives redeclaration error; const intact', r.status === 'success' && /still=41/.test(r.output), r)
  r = await run(`import fs from 'node:fs'; console.log('one-shot-import=' + typeof fs.existsSync)`)
  check('static import falls back to one-shot (no state loss in kernel)', r.status === 'success' && /one-shot-import=function/.test(r.output) && r.kernel_fallback === true && r.kernel_reused === false, r)
  r = await run(`console.log('after-import=' + x)`)
  check('persistent kernel still alive after static-import fallback', r.status === 'success' && /after-import=41/.test(r.output) && r.kernel_reused === true, r)

  console.log('3) PTC 工具桥跨 cell 持久 + 每 cell 重新绑定预算/调用')
  r = await run(`const rd1 = await tools.read_file({ path: '../config.yaml' }); console.log('read1=' + String(rd1?.content ?? '').includes('_config_version'))`)
  check('nested tool call works in kernel cell', r.status === 'success' && /read1=true/.test(r.output) && r.tool_calls_made === 1, r)
  r = await run(`const rd2 = await tools.read_file({ path: '../config.yaml' }); console.log('read2=' + String(rd2?.content ?? '').includes('_config_version'))`)
  check('per-cell tool budget resets + tools persist', r.status === 'success' && /read2=true/.test(r.output) && r.tool_calls_made === 1 && r.kernel_reused === true, r)
  r = await run(`console.log('keys=' + Object.keys(tools).sort().join(','))`)
  check('tools global persists across cells', r.status === 'success' && /read_file/.test(r.output) && /terminal/.test(r.output), r)

  console.log('4) reset: true 丢弃旧状态并重建 kernel')
  r = await run(`console.log('before=' + typeof x + ',' + typeof y)`)
  check('pre-reset state exists', r.status === 'success' && /before=number,number/.test(r.output), r)
  r = await run(`console.log('reset=' + typeof x)`, { reset: true })
  check('reset kills old state and marks kernel_reset', r.status === 'success' && /reset=undefined/.test(r.output) && r.kernel_reset === true && r.kernel_reused === false, r)
  r = await run(`const z = 7; console.log('z=' + z)`)
  check('new kernel after reset works', r.status === 'success' && /z=7/.test(r.output), r)
  r = await run(`console.log('z+1=' + (z + 1))`)
  check('state persists in post-reset kernel', r.status === 'success' && /z\+1=8/.test(r.output), r)

  console.log('5) 超时强杀 kernel + 状态丢失 + 下一次自动新建')
  r = await run(`var tvar = 9; console.log('t=' + tvar)`)
  check('tvar set', r.status === 'success' && /t=9/.test(r.output), r)
  const t0 = Date.now()
  r = await run(`await new Promise(r => setTimeout(r, 5000))`)
  check('cell timeout returns timeout + kernel_state_lost', r.status === 'timeout' && r.kernel_state_lost === true && (Date.now() - t0) < 4000, { status: r.status, ms: Date.now() - t0, err: r.error, lost: r.kernel_state_lost })
  r = await run(`console.log('tvar=' + typeof tvar)`)
  check('after timeout new kernel has no old state', r.status === 'success' && /tvar=undefined/.test(r.output) && r.kernel_reused === false, r)

  try { ctx.fiber.dispose() } catch { /* ignore */ }
  rmSync(home, { recursive: true, force: true }); home = null

  console.log('6) 空闲回收（kernel_idle_timeout=1s）')
  const home2 = mkHome({ kernel_idle_timeout: 1 })
  process.env.DEAPTH_HOME = home2
  const ctx2 = await boot({ configPath: join(home2, 'config.yaml') }); ctx2.gateway?.setSink?.(()=>{})
  const run2 = mkRun(ctx2, 'kernel-idle', join(home2, 'work'))
  r = await run2(`var idleVar = 5; console.log('set=' + idleVar)`)
  check('idle test cell set state', r.status === 'success' && /set=5/.test(r.output), r)
  await sleep(1600)
  r = await run2(`console.log('idle=' + typeof idleVar)`)
  check('idle kernel evicted after timeout', r.status === 'success' && /idle=undefined/.test(r.output) && r.kernel_reused === false, r)
  try { ctx2.fiber.dispose() } catch { /* ignore */ }
  rmSync(home2, { recursive: true, force: true })

  console.log('7) max_session_kernels=1 时 LRU 回收')
  const home3 = mkHome({ max_session_kernels: 1 })
  process.env.DEAPTH_HOME = home3
  const ctx3 = await boot({ configPath: join(home3, 'config.yaml') }); ctx3.gateway?.setSink?.(()=>{})
  const work3 = join(home3, 'work')
  const runS1 = mkRun(ctx3, 's1', work3); const runS2 = mkRun(ctx3, 's2', work3)
  r = await runS1(`var a = 1; console.log('a=' + a)`)
  check('s1 kernel set', r.status === 'success' && /a=1/.test(r.output), r)
  r = await runS2(`var b = 2; console.log('b=' + b)`)
  check('s2 kernel set (evicts s1)', r.status === 'success' && /b=2/.test(r.output), r)
  r = await runS1(`console.log('a=' + typeof a)`)
  check('s1 state evicted by max_session_kernels=1', r.status === 'success' && /a=undefined/.test(r.output) && r.kernel_reused === false, r)
  try { ctx3.fiber.dispose() } catch { /* ignore */ }
  rmSync(home3, { recursive: true, force: true })

  console.log('8) persistent_kernel=false 回退无状态')
  const home4 = mkHome({ persistent_kernel: false })
  process.env.DEAPTH_HOME = home4
  const ctx4 = await boot({ configPath: join(home4, 'config.yaml') }); ctx4.gateway?.setSink?.(()=>{})
  const run4 = mkRun(ctx4, 's-off', join(home4, 'work'))
  r = await run4(`const offx = 1; console.log('offx=' + offx)`)
  const r2 = await run4(`console.log('again=' + typeof offx)`)
  check('persistent_kernel:false keeps fresh subprocess behavior', r.status === 'success' && /offx=1/.test(r.output) && r2.status === 'success' && /again=undefined/.test(r2.output) && r2.kernel_id === undefined, { r, r2 })
  try { ctx4.fiber.dispose() } catch { /* ignore */ }
  rmSync(home4, { recursive: true, force: true })
} finally {
  if (home) rmSync(home, { recursive: true, force: true })
}
const total = pass + failures.length
console.log(`${failures.length ? '✗' : '✓'} ${pass}/${total} passed`)
process.exit(failures.length ? 1 : 0)
