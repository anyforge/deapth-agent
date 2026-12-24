// Smoke: after the board split, boot + terminal + read_file + execute_code all work.
// Run: node testings/smoke-execution-split.mjs (from the repo root)
import { boot } from '../packages/boot/app-boot/lib/index.js'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const T = mkdtempSync(join(tmpdir(), 'deapth-split-'))
process.env.DEAPTH_HOME = T
writeFileSync(join(T, 'config.yaml'), '_config_version: 1\nmodel:\n  provider: x\n  model: y\napprovals:\n  mode: "off"\ncron:\n  tick_interval_seconds: 3600\n')

let pass = 0
let fail = 0
function check(name, cond) {
  if (cond) { pass++; console.log(`  \u2714 ${name}`) }
  else { fail++; console.log(`  \u2716 ${name}`) }
}

const ctx = await boot()
console.log('boot OK，已注册工具数 =', ctx.tools.list().length)

check('terminal 已注册', !!ctx.tools.get('terminal'))
check('process_manage 已注册', !!ctx.tools.get('process_manage'))
check('read_file 已注册', !!ctx.tools.get('read_file'))
check('write_file 已注册', !!ctx.tools.get('write_file'))
check('patch 已注册', !!ctx.tools.get('patch'))
check('search_files 已注册', !!ctx.tools.get('search_files'))
check('execute_code 已注册', !!ctx.tools.get('execute_code'))
check('cronjob_manage 已注册', !!ctx.tools.get('cronjob_manage'))

// terminal
const t1 = await ctx.tools.get('terminal').execute({ command: 'echo smoke-ok-$$' })
const t1c = typeof t1 === 'string' ? t1 : String(t1?.content ?? '')
check('terminal 执行', t1c.includes('smoke-ok'))

// read_file (path scope = repo root)
const r1 = await ctx.tools.get('read_file').execute({ path: 'package.json', limit: 3 })
const r1c = typeof r1 === 'string' ? r1 : String(r1?.content ?? '')
check('read_file 执行', r1c.includes('1|'))

// execute_code
const c1 = await ctx.tools.get('execute_code').execute({ code: "console.log('smoke-' + (1+2))" })
const c1j = JSON.parse(c1)
check('execute_code 执行', c1j.status === 'success' && c1j.output.includes('smoke-3'))

// process_manage: background process + poll (verify the shell board's registry move didn't break)
const p1 = await ctx.tools.get('process_manage').execute({ action: 'list' })
check('process_manage list', p1 && Array.isArray(p1.processes))

console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
process.exit(fail > 0 ? 1 : 0)
