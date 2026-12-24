#!/usr/bin/env node
// N6 unified audit gate: exits 0 only when privacy / prompts / tool-contract / cleanup / rpc-cases all pass.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const run = (name, args = []) => {
  const r = spawnSync(process.execPath, [join(root, 'testings', name), ...args], { cwd: root, env: process.env, encoding: 'utf8', timeout: 180_000 })
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim()
  return { name, ok: r.status === 0, status: r.status, out }
}
const privacyArgs = []
const result = []
result.push(run('audit-privacy.mjs', privacyArgs))
result.push(run('audit-prompts.mjs'))
result.push(run('audit-tool-contract.mjs', ['--json']))
result.push(run('audit-cleanup.mjs', ['--strict']))
result.push(run('audit-rpc-cases.mjs'))
result.push(run('gen-deapth-contract.mjs', ['--check']))
let failed = 0
for (const res of result) {
  const last = res.out.split(/\r?\n/).filter(Boolean).slice(-3).join(' | ')
  console.log(`${res.ok ? '✓' : '✗'} ${res.name}${res.ok ? '' : ` (exit ${res.status})`}${last ? ` — ${last}` : ''}`)
  if (!res.ok) {
    failed += 1
    if (!res.ok) console.log(res.out.split(/\r?\n/).slice(-20).join('\n'))
  }
}
const denyFile = join(homedir(), '.deapth', 'audit-denylist.txt')
if (!process.env.DEAPTH_PRIVACY_DENY && !existsSync(denyFile)) {
  console.log('ℹ privacy denylist 未配置（可设置 DEAPTH_PRIVACY_DENY 或 ~/.deapth/audit-denylist.txt 做项目名扫描）')
}
console.log(failed ? `AUDIT FAILED (${failed}/${result.length})` : `AUDIT OK (${result.length}/${result.length})`)
process.exit(failed ? 1 : 0)
