// Smoke: N4 cleanup (audit-cleanup --strict all-zero + known-limitations + no STUB_RESULTS).
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
let pass = 0; const failures = []
const check = (name, ok, detail) => { if (ok) { pass++; console.log(`  ✓ ${name}`) } else { failures.push(name); console.log(`  ✗ ${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`) } }
const run = (script, args = []) => spawnSync(process.execPath, [join(root, 'testings', script), ...args], { cwd: root, env: process.env, encoding: 'utf8', timeout: 120000 })
const clean = run('audit-cleanup.mjs', ['--strict'])
check('audit-cleanup --strict passes (todo/fakeWiring/emptyCatch/stub all zero)', clean.status === 0 && /todo=0 fakeWiring=0 emptyCatch=0 stub=0/.test(clean.stdout), clean.stdout.slice(0, 400))
const gw = readFileSync(join(root, 'packages/gateway/gateway/src/index.ts'), 'utf8')
check('gateway STUB_RESULTS removed (no fake empty success)', !gw.includes('STUB_RESULTS') && gw.includes('-32601'))
const extra = readFileSync(join(root, 'packages/gateway/gateway/src/extra-rpc.ts'), 'utf8')
for (const c of ['setup.runtime_check', 'session.status', 'terminal.resize', 'subagent.roster', 'agents.list']) check(`extra-rpc implements ${c}`, extra.includes(`case '${c}'`))
check('FAQ known-limitations section covers key boundaries', existsSync(join(root, 'docs/faq.md')) && ['session_search', 'wake.status', 'session.automation', 'terminal.resize', 'Windows sandbox'].every((x) => readFileSync(join(root, 'docs/faq.md'), 'utf8').includes(x)))
const cron = readFileSync(join(root, 'packages/core/cron/src/index.ts'), 'utf8')
check('cron standalone no-runner path returns explicit error (not not_wired)', !cron.includes("status: 'not_wired'") && cron.includes('agent runner unavailable'))
check('silent catches fixed', !readFileSync(join(root, 'apps/deapth-cli/src/gateway.ts'), 'utf8').includes('} catch {}\n    this.child') && !readFileSync(join(root, 'packages/workflow/workflow-worker-thread/src/index.ts'), 'utf8').includes('catch (_) {}'))
const total = pass + failures.length
console.log(`${failures.length ? '✗' : '✓'} ${pass}/${total} passed`)
process.exit(failures.length ? 1 : 0)
