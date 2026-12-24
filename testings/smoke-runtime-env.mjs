// Smoke: runtime env — bundled Node + private pnpm prepended to PATH (mirrors Hermes's launcher toolchain injection).
// Covers both the manifest-authoritative path and the conventional-layout fallback, plus idempotency.
// Run: after pnpm build, `node testings/smoke-runtime-env.mjs` (repo root).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { ensureRuntimePath } from '../packages/shared/lib/runtime-env.js'

let pass = 0
const failures = []
const check = (name, ok, detail) => {
  if (ok) { pass += 1; console.log(`  ✓ ${name}`) }
  else { failures.push(name); console.log(`  ✗ ${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`) }
}
const ORIGINAL_PATH = process.env.PATH ?? ''

console.log('1) convention fallback (no manifest)')
{
  const home = mkdtempSync(join(tmpdir(), 'deapth-rt-'))
  const nodeBin = process.platform === 'win32' ? join(home, 'runtime', 'node') : join(home, 'runtime', 'node', 'bin')
  const binDir = join(home, 'runtime', 'bin')
  mkdirSync(nodeBin, { recursive: true })
  mkdirSync(binDir, { recursive: true })
  process.env.DEAPTH_HOME = home
  process.env.PATH = ORIGINAL_PATH
  const prepended = ensureRuntimePath()
  const parts = process.env.PATH.split(delimiter)
  check('prepends node bin + runtime bin', prepended.length === 2 && prepended.includes(nodeBin) && prepended.includes(binDir), prepended)
  check('both dirs land at the FRONT of PATH', parts[0] === nodeBin && parts[1] === binDir, parts.slice(0, 3))
  check('system PATH preserved as tail', process.env.PATH.includes(ORIGINAL_PATH) && process.env.PATH.length > ORIGINAL_PATH.length)
  check('idempotent: second call prepends nothing', ensureRuntimePath().length === 0)
  rmSync(home, { recursive: true, force: true })
}

console.log('2) manifest authoritative (node.path / pnpm.path → dirname)')
{
  const home = mkdtempSync(join(tmpdir(), 'deapth-rtm-'))
  const customNode = join(home, 'tools', 'node', 'node.exe')
  const customPnpm = join(home, 'tools', 'pnpm', 'pnpm')
  mkdirSync(dirname(customNode), { recursive: true })
  mkdirSync(dirname(customPnpm), { recursive: true })
  mkdirSync(join(home, 'runtime'), { recursive: true })
  writeFileSync(join(home, 'runtime', 'manifest.json'), JSON.stringify({ node: { path: customNode }, pnpm: { path: customPnpm } }))
  process.env.DEAPTH_HOME = home
  process.env.PATH = ORIGINAL_PATH
  const prepended = ensureRuntimePath()
  check('prepends the two manifest dirs (not the convention dirs)', prepended.length === 2 && prepended.includes(dirname(customNode)) && prepended.includes(dirname(customPnpm)), prepended)
  check('does NOT use convention dirs when manifest exists', !prepended.includes(join(home, 'runtime', 'node')) && !prepended.includes(join(home, 'runtime', 'bin')))
  rmSync(home, { recursive: true, force: true })
}

console.log('3) missing runtime → no-op')
{
  process.env.DEAPTH_HOME = mkdtempSync(join(tmpdir(), 'deapth-rte-'))
  process.env.PATH = ORIGINAL_PATH
  check('no runtime dirs → PATH unchanged', ensureRuntimePath().length === 0 && process.env.PATH === ORIGINAL_PATH)
}

console.log(`\n${pass} passed, ${failures.length} failed`)
if (failures.length) { console.log(failures.map((f) => `  ✗ ${f}`).join('\n')); process.exit(1) }
process.exit(0)
