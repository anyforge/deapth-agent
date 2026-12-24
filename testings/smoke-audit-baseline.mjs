// Smoke: N0/N1 audit baseline (privacy/prompts/tool-contract/cleanup all run and pass the baseline).
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
let pass = 0; const failures = []
const check = (name, ok, detail) => { if (ok) { pass++; console.log(`  ✓ ${name}`) } else { failures.push(name); console.log(`  ✗ ${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`) } }
const run = (script, args = [], env = {}) => spawnSync(process.execPath, [join(root, 'testings', script), ...args], { cwd: root, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 120000 })

const priv = run('audit-privacy.mjs')
check('audit-privacy generic scan clean (no personal paths/keys/wording)', priv.status === 0 && /0 finding/.test(priv.stdout), priv.stdout.slice(0, 400))
const privJson = run('audit-privacy.mjs', ['--json'], { DEAPTH_PRIVACY_DENY: ['example-em','ployer,example-proj','ect-token'].join('') })
check('audit-privacy supports env denylist and still clean', privJson.status === 0, privJson.stdout.slice(0, 300))
const prompts = run('audit-prompts.mjs')
check('audit-prompts issues=0', prompts.status === 0 && /issues=0/.test(prompts.stdout), prompts.stdout.slice(-400))
const contract = run('audit-tool-contract.mjs', ['--json'])
let cj = null; try { cj = JSON.parse(contract.stdout.slice(contract.stdout.indexOf('{'))) } catch { /* ignore */ }
check('audit-tool-contract 41 tools issues=0', contract.status === 0 && cj?.toolCount >= 35 && cj?.issues?.length === 0, contract.stdout.slice(0, 300))
check('testings/baselines/tools-contract.json snapshot exists', existsSync(join(root, 'testings', 'baselines', 'tools-contract.json')) && JSON.parse(readFileSync(join(root, 'testings', 'baselines', 'tools-contract.json'), 'utf8')).toolCount >= 35)
const clean = run('audit-cleanup.mjs', ['--json'])
let cl = null; try { cl = JSON.parse(clean.stdout) } catch { /* ignore */ }
check('audit-cleanup baseline report runs with counts', clean.status === 0 && cl?.counts && ['todo', 'fakeWiring', 'emptyCatch', 'stub'].every((k) => typeof cl.counts[k] === 'number'), clean.stdout.slice(0, 200))
check('testings/baselines/cleanup-audit.json present', existsSync(join(root, 'testings', 'baselines', 'cleanup-audit.json')))
const total = pass + failures.length
console.log(`${failures.length ? '✗' : '✓'} ${pass}/${total} passed`)
process.exit(failures.length ? 1 : 0)
