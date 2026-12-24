// Smoke: Phase 3.2 structured tool return values (ToolResult.value explicit/derived, redaction, budget, PTC direct consumption).
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '../packages/boot/app-boot/lib/index.js'

const parse = (raw) => { if (raw && typeof raw === 'object') return raw; try { return JSON.parse(String(raw)) } catch { return { raw } } }
let pass = 0; const failures = []
const check = (name, ok, detail) => { if (ok) { pass++; console.log(`  ✓ ${name}`) } else { failures.push(name); console.log(`  ✗ ${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`) } }
const home = mkdtempSync(join(tmpdir(), 'deapth-ptc3-'))
const work = join(home, 'work')
mkdirSync(join(work, 'sub'), { recursive: true })
writeFileSync(join(home, 'config.yaml'), `_config_version: 1\napprovals:\n  mode: "off"\ncode_execution:\n  timeout: 2\n  persistent_kernel: false\n`)
process.env.DEAPTH_HOME = home; process.env.DEAPTH_APP = 'deapth-cli'
try {
  const ctx = await boot({ configPath: join(home, 'config.yaml') })
  ctx.gateway?.setSink?.(()=>{})
  const call = async (name, args, id = 'c1') => {
    const rs = await ctx.tools.execute([{ id, name, args }], { sessionId: 'p3', cwd: work })
    return rs[0]
  }
  console.log('1) read_file / write_file 显式 value + content 兼容')
  let r = await call('write_file', { path: 'a.txt', content: ['alpha', 'beta needle', 'gamma'].join(String.fromCharCode(10)) })
  check('write_file content unchanged', typeof r.content === 'string' && r.content.includes('written'), r.content)
  check('write_file structured value', r.value && r.value.success === true && realpathSync(r.value.path) === realpathSync(join(work, 'a.txt')), r.value)
  r = await call('read_file', { path: 'a.txt' })
  check('read_file content still numbered text', r.content.includes('1|alpha') && r.content.includes('2|beta needle'), r.content)
  check('read_file structured value (raw content, no line numbers)', r.value && r.value.kind === 'file' && r.value.total_lines === 3 && r.value.content === ['alpha', 'beta needle', 'gamma'].join(String.fromCharCode(10)), r.value)
  r = await call('read_file', { path: '.' })
  check('read_file directory structured entries', r.value && r.value.kind === 'directory' && Array.isArray(r.value.entries) && r.value.entries.some((e) => e.name === 'a.txt' && e.type === 'file') && r.value.entries.some((e) => e.name === 'sub' && e.type === 'dir'), r.value)

  console.log('2) JSON 字符串工具自动派生 value（search_files / patch）')
  r = await call('search_files', { pattern: 'needle', path: '.' })
  check('search_files content remains JSON string', typeof r.content === 'string' && r.content.includes('needle'), r.content.slice(0, 120))
  check('search_files derived structured value', r.value && Array.isArray(r.value.matches) && r.value.matches.length >= 1 && r.value.total_count >= 1, r.value)
  r = await call('patch', { path: 'a.txt', old_string: 'beta needle', new_string: 'beta changed' })
  check('patch derived value success', r.value && r.value.success === true && Array.isArray(r.value.files_modified), r.value)

  console.log('3) 脱敏：value 中的 secret 不泄漏')
  const secret = 'sk-' + 'a'.repeat(24)
  await call('write_file', { path: 'secret.txt', content: 'api_key=' + secret })
  r = await call('read_file', { path: 'secret.txt' })
  check('read_file value redacted', r.value && !JSON.stringify(r.value).includes(secret) && /redacted/i.test(JSON.stringify(r.value)), r.value)
  check('read_file content redacted too', !String(r.content).includes(secret), r.content)

  console.log('4) terminal / plain-text 回退')
  r = await call('terminal', { command: 'echo STRUCT-TERM' })
  check('terminal structured value', r.value && r.value.stdout.includes('STRUCT-TERM') && r.value.exit_code === 0 && typeof r.value.stderr === 'string', r.value)
  r = await call('read_file', { path: 'does-not-exist.txt' })
  check('plain-text failure has no structured value', r.value === undefined && /read_file failed/.test(String(r.content)), { value: r.value, content: r.content })

  console.log('5) PTC 直接消费结构化 value')
  const ex = parse(await ctx.tools.get('execute_code').execute({ code: `
    const r = await tools.read_file({ path: 'a.txt' })
    const s = await tools.search_files({ pattern: 'changed', path: '.' })
    console.log(JSON.stringify({ isObject: typeof r === 'object', rawHasNoLineNos: typeof r.content === 'string' && !r.content.includes('1|'), searchMatches: Array.isArray(s.matches) ? s.matches.length : -1 }))
  ` }, { sessionId: 'p3', cwd: work }))
  const out = parse(ex.output)
  check('PTC read_file returns structured object (not numbered string)', ex.status === 'success' && out?.isObject === true && out?.rawHasNoLineNos === true && out?.searchMatches >= 1, { status: ex.status, output: ex.output, ex })
  try { ctx.fiber.dispose() } catch { /* ignore */ }
} finally {
  rmSync(home, { recursive: true, force: true })
}
const total = pass + failures.length
console.log(`${failures.length ? '✗' : '✓'} ${pass}/${total} passed`)
process.exit(failures.length ? 1 : 0)
