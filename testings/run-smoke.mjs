#!/usr/bin/env node
// N6 offline smoke gate: run testings/smoke-*.mjs (excluding scripts that need a real browser / external environment).
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
// scripts that need a real Chrome/Cua environment and non-deterministic external scripts; the rest must all pass.
const EXCLUDE = new Map([
  ['smoke-browser-computer.mjs', 'requires real Chrome/cua-driver desktop environment (see docs/quality-gates.md)'],
])
const files = readdirSync(join(root, 'testings')).filter((f) => /^smoke-.*\.mjs$/.test(f)).sort()
const skipped = []
let failed = 0
let passed = 0
for (const f of files) {
  if (EXCLUDE.has(f)) { skipped.push(f); continue }
  const r = spawnSync(process.execPath, [join(root, 'testings', f)], { cwd: root, env: process.env, encoding: 'utf8', timeout: 180_000 })
  if (r.status === 0) {
    passed += 1
    const last = (r.stdout ?? '').trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] ?? ''
    console.log(`✓ ${f}${last ? ` — ${last}` : ''}`)
  } else {
    failed += 1
    console.log(`✗ ${f} (exit ${r.status ?? 'timeout'})`)
    const lines = `${r.stdout ?? ''}\n${r.stderr ?? ''}`.split(/\r?\n/).filter((l) => /✗|Error|Assertion|fatal/.test(l)).slice(-8)
    for (const l of lines) console.log(`    ${l.length > 220 ? l.slice(0, 220) : l}`)
  }
}
for (const f of skipped) console.log(`○ ${f} (skipped: ${EXCLUDE.get(f)})`)
console.log(`SMOKE ${failed ? 'FAILED' : 'OK'}: ${passed}/${passed + failed} passed${skipped.length ? `, ${skipped.length} skipped` : ''}`)
process.exit(failed ? 1 : 0)
