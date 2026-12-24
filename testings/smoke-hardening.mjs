// Smoke: N5 bug/tolerance/fallback (search_files missing rg, session_search role filtering, tool boundary errors, timeout/exception fallback).
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boot } from '../packages/boot/app-boot/lib/index.js'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const home = mkdtempSync(join(tmpdir(), 'deapth-hardening-'))
writeFileSync(join(home, 'config.yaml'), '')
process.env.DEAPTH_HOME = home
process.env.DEAPTH_APP = 'deapth-cli'
let pass = 0; const failures = []
const check = (name, ok, detail) => { if (ok) { pass++; console.log(`  ✓ ${name}`) } else { failures.push(name); console.log(`  ✗ ${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`) } }
const parseMaybe = (v) => { if (v && typeof v === 'object') return v; try { return JSON.parse(String(v)) } catch { return null } }
try {
  const ctx = await boot({ configPath: join(home, 'config.yaml') })
  ctx.gateway?.setSink?.(() => {})
  const tools = new Map(ctx.tools.list().map((t) => [t.name, t]))

  console.log('1) search_files：ripgrep 缺失/超时必须显式报错，不能返回空成功')
  const work = mkdtempSync(join(tmpdir(), 'deapth-hardening-files-'))
  writeFileSync(join(work, 'sample.txt'), 'alpha needle line\nsecond line\n')
  const oldPath = process.env.PATH
  try {
    process.env.PATH = '/nonexistent-deapth-bin'
    const missing = parseMaybe(await tools.get('search_files').execute({ pattern: 'needle', path: work }, { cwd: work }))
    check('missing rg uses built-in JS fallback or structured error', Boolean(missing && ((Array.isArray(missing.matches) && missing.matches.length > 0 && missing.backend === 'js-fallback') || (typeof missing.error === 'string' && /ripgrep|rg/.test(missing.error)))), missing)
  } finally { process.env.PATH = oldPath }
  const found = parseMaybe(await tools.get('search_files').execute({ pattern: 'needle', path: work }, { cwd: work }))
  check('search_files normal content search still works', found && Array.isArray(found.matches) && found.matches.length >= 1 && /needle/.test(found.matches[0].content), found)

  console.log('2) session_search：默认 user/assistant 过滤正确，显式 role_filter 生效')
  ctx.sessionQuery.index('sess-role-hardening', { createdAt: Date.now() }, [
    { seq: 1, type: 'user/message', data: { content: 'alpha question marker' } },
    { seq: 2, type: 'assistant/message', data: { content: 'alpha answer marker' } },
    { seq: 3, type: 'tool/result', data: { content: 'alpha tool marker' } },
  ])
  const ss = tools.get('session_search')
  const ssDefault = await ss.execute({ query: 'alpha' }, {})
  const rolesDefault = (ssDefault.results ?? []).map((r) => r.matched_role).sort()
  check('session_search default excludes tool events and returns user+assistant', ssDefault.success === true && rolesDefault.length === 2 && rolesDefault.includes('user/message') && rolesDefault.includes('assistant/message') && !rolesDefault.includes('tool/result'), rolesDefault)
  const ssTool = await ss.execute({ query: 'alpha', role_filter: 'tool' }, {})
  check('session_search role_filter=tool returns only tool events', ssTool.success === true && ssTool.results.length === 1 && ssTool.results[0].matched_role === 'tool/result', ssTool.results)
  const ssUser = await ss.execute({ query: 'alpha', role_filter: 'user' }, {})
  check('session_search role_filter=user returns only user events', ssUser.success === true && ssUser.results.length === 1 && ssUser.results[0].matched_role === 'user/message', ssUser.results)

  console.log('3) 边界/异常兜底（不抛异常、返回结构化错误）')
  const readMissing = await tools.get('read_file').execute({ path: join(work, 'nope.txt') }, { cwd: work })
  check('read_file missing file returns structured failure text', typeof readMissing === 'string' && /failed|no such|ENOENT/i.test(readMissing), readMissing)
  const sfEmpty = parseMaybe(await tools.get('search_files').execute({ pattern: '', path: work }, { cwd: work }))
  check('search_files empty content pattern returns explicit error', sfEmpty && typeof sfEmpty.error === 'string', sfEmpty)
  const sfBadPath = parseMaybe(await tools.get('search_files').execute({ pattern: 'x', path: join(work, 'missing-dir') }, { cwd: work }))
  check('search_files missing path returns explicit error', sfBadPath && /not found/i.test(String(sfBadPath.error)), sfBadPath)
  const pmUnknown = parseMaybe(await tools.get('process_manage').execute({ action: 'bogus' }, {}))
  check('process_manage unknown action returns structured error', pmUnknown && typeof pmUnknown.error === 'string' && /Unknown process action/i.test(pmUnknown.error), pmUnknown)
  const smEmpty = await tools.get('skill_manage').execute({ operations: [] }, {})
  check('skill_manage empty operations returns structured failure (no throw)', smEmpty && smEmpty.success === false && /operations/i.test(String(smEmpty.message)), smEmpty)
  const adminUnknown = parseMaybe(await tools.get('memory_admin').execute({ action: 'bogus' }, {}))
  check('memory_admin unknown action returns structured error', adminUnknown && typeof adminUnknown.error === 'string' && /unknown action/i.test(adminUnknown.error), adminUnknown)
  const visionMissing = parseMaybe(await tools.get('vision_analyze').execute({ image_url: '', question: '' }, {}))
  check('vision_analyze missing inputs returns structured error (no throw)', visionMissing && visionMissing.success === false && /required/i.test(String(visionMissing.error)), visionMissing)
  const browserBad = await tools.get('browser_exec').execute({ code: 'print(1)', session: '../bad session' }, {})
  check('browser_exec rejects invalid session name cleanly', browserBad && browserBad.ok === false && /Invalid session name/.test(String(browserBad.error)), browserBad)

  console.log('4) 并发/取消兜底：execution_code 无审批时升级必须 fail-closed')
  const execSrc = await import('node:fs').then((m) => m.readFileSync(join(root, 'packages/tools/builtin-tools/src/execute-code-tool.ts'), 'utf8'))
  check('execute_code escalation fails closed when approval service unavailable', /sandbox escalation requires the approval service/.test(execSrc) && /if \(!approval\)/.test(execSrc))

  rmSync(work, { recursive: true, force: true })
  try { ctx.fiber.dispose() } catch { /* ignore */ }
} finally {
  delete process.env.DEAPTH_APP
  rmSync(home, { recursive: true, force: true })
}
const total = pass + failures.length
console.log(`${failures.length ? '✗' : '✓'} ${pass}/${total} passed`)
process.exit(failures.length ? 1 : 0)
