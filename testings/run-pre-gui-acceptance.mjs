#!/usr/bin/env node
// pre-GUI overall acceptance: build + contract-generation check + audit gate + acceptance specifics + full smoke.
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const skipBuild = process.argv.includes('--no-build')
const env = { ...process.env, HOME: process.env.HOME || homedir() }
const steps = []
if (!skipBuild) steps.push(['pnpm build', 'pnpm', ['build', '--silent']])
steps.push(
  ['gui build', 'pnpm', ['gui:build']],
  ['gen-deapth-contract --check', process.execPath, ['testings/gen-deapth-contract.mjs', '--check']],
  ['audit gate', 'pnpm', ['audit:gate']],
  ['acceptance smoke', process.execPath, ['testings/smoke-pre-gui-acceptance.mjs']],
  ['gui smoke', 'pnpm', ['gui:smoke']],
  ['full smoke', 'pnpm', ['smoke']],
)
let failed = 0
for (const [label, cmd, args] of steps) {
  console.log(`\n━━━ ${label} ━━━`)
  const r = spawnSync(cmd, args, { cwd: root, env, stdio: 'inherit', timeout: 900_000 })
  if (r.status !== 0) { failed++; console.log(`✗ ${label} failed (exit ${r.status ?? 'timeout'})`) } else { console.log(`✓ ${label} ok`) }
}
console.log(`\n${failed ? '✗' : '✓'} pre-GUI acceptance: ${steps.length - failed}/${steps.length} stages passed`)
process.exit(failed ? 1 : 0)
